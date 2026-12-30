import type { Readable, Writable } from 'node:stream';
import type { AnyMessage, Stream } from '@agentclientprotocol/sdk';
import { NdjsonLineFramer, type TokenUsage } from '@hagency/harness-core';

const MAX_ACP_LINE_BYTES = 32 * 1024 * 1024;

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function parseOptionalNullableTokenInt(
  value: unknown,
): { readonly valid: true; readonly val?: number | null } | { readonly valid: false } {
  if (value === undefined) return { valid: true };
  if (value === null) return { valid: true, val: null };
  if (isNonNegativeSafeInt(value)) return { valid: true, val: value };
  return { valid: false };
}

/**
 * Validates `PromptResponse.usage` (either direct or preserved under `_meta.__acpRawUsage`
 * before SDK schema stripping) as finite non-negative integers.
 * Never fabricates `0` values when `usage` is absent and never reads `usage_update`.
 */
export function extractValidatedPromptTokenUsage(response: unknown): TokenUsage | undefined {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    return undefined;
  }
  const obj = response as Record<string, unknown>;
  const meta =
    obj._meta && typeof obj._meta === 'object' && !Array.isArray(obj._meta)
      ? (obj._meta as Record<string, unknown>)
      : undefined;
  const rawUsage =
    obj.usage && typeof obj.usage === 'object' && !Array.isArray(obj.usage)
      ? (obj.usage as Record<string, unknown>)
      : meta?.__acpRawUsage &&
          typeof meta.__acpRawUsage === 'object' &&
          !Array.isArray(meta.__acpRawUsage)
        ? (meta.__acpRawUsage as Record<string, unknown>)
        : undefined;
  if (!rawUsage) return undefined;

  if (
    !isNonNegativeSafeInt(rawUsage.inputTokens) ||
    !isNonNegativeSafeInt(rawUsage.outputTokens) ||
    !isNonNegativeSafeInt(rawUsage.totalTokens)
  ) {
    return undefined;
  }

  const thought = parseOptionalNullableTokenInt(rawUsage.thoughtTokens);
  const cachedRead = parseOptionalNullableTokenInt(rawUsage.cachedReadTokens);
  const cachedWrite = parseOptionalNullableTokenInt(rawUsage.cachedWriteTokens);
  if (!thought.valid || !cachedRead.valid || !cachedWrite.valid) {
    return undefined;
  }

  return {
    inputTokens: rawUsage.inputTokens,
    outputTokens: rawUsage.outputTokens,
    totalTokens: rawUsage.totalTokens,
    ...(thought.val !== undefined ? { thoughtTokens: thought.val } : {}),
    ...(cachedRead.val !== undefined ? { cachedReadTokens: cachedRead.val } : {}),
    ...(cachedWrite.val !== undefined ? { cachedWriteTokens: cachedWrite.val } : {}),
  };
}

export function createTolerantAcpStream(
  stdin: Writable,
  stdout: Readable,
  onSkippedLine?: (line: string) => void,
): Stream {
  const parseLine = (rawLine: string): AnyMessage | undefined => {
    let start = 0;
    const end = rawLine.length;
    while (start < end && rawLine.charCodeAt(start) <= 32) start += 1;
    if (start >= end) return undefined;

    if (rawLine.charCodeAt(start) !== 123 /* '{' */) {
      onSkippedLine?.(rawLine.slice(start, end));
      return undefined;
    }

    const slice = start === 0 ? rawLine : rawLine.slice(start, end);
    try {
      const parsed = JSON.parse(slice) as Record<string, unknown>;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        onSkippedLine?.(slice);
        return undefined;
      }
      if (
        typeof parsed.id === 'string' &&
        /^\d+$/.test(parsed.id) &&
        ('result' in parsed || 'error' in parsed)
      ) {
        const asNum = Number(parsed.id);
        if (Number.isSafeInteger(asNum)) {
          parsed.id = asNum;
        }
      }
      // Preserve ACP `result.models` (`{ currentModelId, availableModels }`) and `result.usage`
      // inside `_meta` before `@agentclientprotocol/sdk` Zod schemas strip unknown response keys.
      if (
        parsed.result &&
        typeof parsed.result === 'object' &&
        !Array.isArray(parsed.result)
      ) {
        const resObj = parsed.result as Record<string, unknown>;
        const hasModels =
          'models' in resObj && resObj.models && typeof resObj.models === 'object';
        const hasUsage =
          'usage' in resObj && resObj.usage && typeof resObj.usage === 'object';
        if (hasModels || hasUsage) {
          const existingMeta =
            resObj._meta && typeof resObj._meta === 'object' && !Array.isArray(resObj._meta)
              ? (resObj._meta as Record<string, unknown>)
              : {};
          resObj._meta = {
            ...existingMeta,
            ...(hasModels ? { __acpRawModels: resObj.models } : {}),
            ...(hasUsage ? { __acpRawUsage: resObj.usage } : {}),
          };
        }
      }
      return parsed as unknown as AnyMessage;
    } catch {
      onSkippedLine?.(slice);
      return undefined;
    }
  };

  let cleanupRead: (() => void) | undefined;

  const readable = new ReadableStream<AnyMessage>({
    start(controller) {
      const framer = new NdjsonLineFramer(
        MAX_ACP_LINE_BYTES,
        (line) => {
          const msg = parseLine(line);
          if (msg) {
            controller.enqueue(msg);
            if ((controller.desiredSize ?? 1) <= 0) {
              stdout.pause();
            }
          }
        },
        (err) => {
          cleanupRead?.();
          try {
            controller.error(err);
          } catch {}
        },
      );

      const onData = (chunk: Buffer | string): void => {
        framer.push(chunk);
      };

      const onEnd = (): void => {
        framer.flush();
        cleanupRead?.();
        try {
          controller.close();
        } catch {}
      };

      const onError = (err: Error): void => {
        framer.clear();
        cleanupRead?.();
        try {
          controller.error(err);
        } catch {}
      };

      cleanupRead = (): void => {
        framer.clear();
        stdout.off('data', onData);
        stdout.off('end', onEnd);
        stdout.off('error', onError);
      };

      stdout.on('data', onData);
      stdout.once('end', onEnd);
      stdout.once('error', onError);
    },
    pull() {
      stdout.resume();
    },
    cancel() {
      cleanupRead?.();
    },
  });

  stdin.on('error', () => {});

  const writable = new WritableStream<AnyMessage>({
    write(message) {
      return new Promise<void>((resolve, reject) => {
        if (stdin.destroyed || !stdin.writable) {
          reject(new Error('ACP child stdin is closed'));
          return;
        }
        let settled = false;
        let writeCallbackDone = false;
        let needsDrain = false;
        let drained = false;

        const finish = (err?: Error | null): void => {
          if (settled) return;
          settled = true;
          stdin.off('drain', onDrain);
          stdin.off('close', onClose);
          stdin.off('error', onError);
          if (err) reject(err);
          else resolve();
        };

        const onDrain = (): void => {
          drained = true;
          if (writeCallbackDone) {
            finish();
          }
        };
        const onClose = (): void => finish(new Error('ACP child stdin closed before write settled'));
        const onError = (err: Error): void => finish(err);

        stdin.once('close', onClose);
        stdin.once('error', onError);

        const ok = stdin.write(`${JSON.stringify(message)}\n`, 'utf8', (err) => {
          if (err) {
            finish(err);
            return;
          }
          writeCallbackDone = true;
          if (!needsDrain || drained) {
            finish();
          }
        });

        needsDrain = !ok;
        if (needsDrain && !settled) {
          stdin.once('drain', onDrain);
        } else if (writeCallbackDone && !settled) {
          finish();
        }
      });
    },
    close() {
      return new Promise<void>((resolve) => {
        if (stdin.destroyed || !stdin.writable) {
          resolve();
          return;
        }
        stdin.end(() => resolve());
      });
    },
    abort() {
      stdin.destroy();
    },
  });

  return { readable, writable };
}

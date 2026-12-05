import type { Readable, Writable } from 'node:stream';
import type { AnyMessage, Stream } from '@agentclientprotocol/sdk';
import { NdjsonLineFramer } from '@hagency/subagent-core';

const MAX_ACP_LINE_BYTES = 32 * 1024 * 1024;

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
      // Preserve ACP `result.models` (`{ currentModelId, availableModels }`) inside `_meta`
      // before `@agentclientprotocol/sdk` Zod schemas strip unknown top-level response keys.
      if (
        parsed.result &&
        typeof parsed.result === 'object' &&
        !Array.isArray(parsed.result) &&
        'models' in parsed.result &&
        (parsed.result as Record<string, unknown>).models &&
        typeof (parsed.result as Record<string, unknown>).models === 'object'
      ) {
        const resObj = parsed.result as Record<string, unknown>;
        const existingMeta =
          resObj._meta && typeof resObj._meta === 'object' && !Array.isArray(resObj._meta)
            ? (resObj._meta as Record<string, unknown>)
            : {};
        resObj._meta = {
          ...existingMeta,
          __acpRawModels: resObj.models,
        };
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

  // Prevent uncaught `'error'` events on `stdin` when Node emits stream `'error'` on nextTick
  // after `_write` invokes its callback with an `Error`.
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

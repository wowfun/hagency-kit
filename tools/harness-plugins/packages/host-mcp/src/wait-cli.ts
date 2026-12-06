import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  canonicalizeAllowedRoots,
  DaemonClient,
  ensureDaemonStateDir,
  isExactUuid,
  isPathWithinAllowedRoots,
  MAX_HOST_WAIT_MS,
  MAX_INLINE_OUTPUT_CHARS,
  MAX_RETAINED_TURN_OUTPUT_BYTES,
  resolveDaemonPaths,
  tightenWindowsPrivateDirAcl,
  writeAtomicPrivateJsonFile,
  type WaitSnapshot,
} from '@hagency/subagent-core';
import { formatSnapshotText, type McpDriverMode } from './format.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_BG_WAIT_TIMEOUT_MS = 30 * 60_000;
const MAX_BG_WAIT_TIMEOUT_MS = 2 * 60 * 60_000;
export const DEFAULT_WAIT_CLI_MAX_INLINE_BYTES = 6 * 1024;
const MAX_WAIT_OUTPUT_FILES = 32;
const WAIT_OUTPUT_TTL_MS = 24 * 60 * 60_000;

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'item';
}

function assertSafeExplicitOutputFile(rawPath: string, customStateDir?: string): string {
  if (!rawPath || rawPath.includes('\0')) {
    throw new Error('--output-file must be a non-empty path without NUL bytes.');
  }
  if (/^[/\\]{2}/.test(rawPath)) {
    throw new Error(`--output-file cannot be a UNC or network share path (received "${rawPath}").`);
  }
  if (!isAbsolute(rawPath)) {
    throw new Error(`--output-file must be an absolute file path (received "${rawPath}").`);
  }
  const resolved = resolve(rawPath);
  const parent = dirname(resolved);
  let parentStat: ReturnType<typeof statSync>;
  try {
    parentStat = statSync(parent);
  } catch {
    throw new Error(`--output-file parent directory does not exist: "${parent}".`);
  }
  if (!parentStat.isDirectory()) {
    throw new Error(`--output-file parent must be a directory: "${parent}".`);
  }
  let realParent = parent;
  try {
    realParent = realpathSync(parent);
  } catch {}
  const canonicalTarget = join(realParent, basename(resolved));

  const daemonPaths = resolveDaemonPaths(customStateDir);
  const forbiddenDirs = [daemonPaths.stateDir, daemonPaths.persistDir].filter((d) => {
    try {
      return existsSync(d);
    } catch {
      return false;
    }
  });
  if (forbiddenDirs.length > 0) {
    const canonForbidden = canonicalizeAllowedRoots(forbiddenDirs[0]!, forbiddenDirs.slice(1));
    if (
      isPathWithinAllowedRoots(
        canonicalTarget,
        forbiddenDirs[0]!,
        forbiddenDirs.slice(1),
        canonForbidden,
      )
    ) {
      throw new Error('--output-file cannot point inside internal daemon state directories.');
    }
  }

  try {
    const existingStat = lstatSync(resolved);
    if (existingStat.isSymbolicLink()) {
      throw new Error(`--output-file cannot overwrite a symbolic link: "${resolved}".`);
    }
    if (!existingStat.isFile()) {
      throw new Error(`--output-file must point to a regular file path: "${resolved}".`);
    }
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return resolved;
    }
    throw err;
  }
  return resolved;
}

function tryResolveExistingRetainedTurnOutput(params: {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly minExpectedBytes: number;
  readonly customStateDir?: string;
}):
  | {
      readonly filePath: string;
      readonly byteLength: number;
      readonly outputTruncated: boolean;
      readonly savedChars?: number;
    }
  | undefined {
  if (!params.turnId || !isExactUuid(params.sessionId)) return undefined;
  const safeTurn = params.turnId.trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(safeTurn)) return undefined;
  try {
    const turnDir = join(
      resolveDaemonPaths(params.customStateDir).transcriptsDir,
      params.sessionId,
      'turns',
      safeTurn,
    );
    const metaPath = join(turnDir, 'meta.json');
    const candidate = join(turnDir, 'output.txt');
    if (!existsSync(metaPath) || !existsSync(candidate)) return undefined;
    const rawMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    if (
      typeof rawMeta.completedAt !== 'number' ||
      typeof rawMeta.outputTotalChars !== 'number'
    ) {
      return undefined;
    }
    const st = statSync(candidate);
    if (!st.isFile() || st.size < params.minExpectedBytes) return undefined;
    const outputTruncated = Boolean(rawMeta.outputTruncated);
    if (!outputTruncated && st.size < rawMeta.outputTotalChars) {
      return undefined;
    }
    return {
      filePath: candidate,
      byteLength: st.size,
      outputTruncated,
      savedChars: rawMeta.outputTotalChars,
    };
  } catch {
    return undefined;
  }
}

async function writeBoundedWaitOutputFile(params: {
  readonly fullOutput: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly transcriptFileUri?: string;
  readonly explicitOutputFile?: string;
  readonly pluginDataDir?: string;
  readonly customStateDir?: string;
}): Promise<string> {
  if (params.explicitOutputFile) {
    const outPath = assertSafeExplicitOutputFile(params.explicitOutputFile, params.customStateDir);
    await writeAtomicPrivateJsonFile(outPath, params.fullOutput);
    return outPath;
  }

  let baseDir: string | undefined = params.pluginDataDir ? resolve(params.pluginDataDir) : undefined;
  if (!baseDir && params.transcriptFileUri?.startsWith('file://')) {
    try {
      const stubPath = fileURLToPath(params.transcriptFileUri);
      baseDir = resolve(dirname(stubPath), '..');
    } catch {
      baseDir = undefined;
    }
  }
  if (!baseDir) {
    baseDir = ensureDaemonStateDir(resolveDaemonPaths(params.customStateDir)).stateDir;
  }

  const outDir = join(baseDir, 'wait-outputs');
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    tightenWindowsPrivateDirAcl(outDir);
  } else {
    try {
      chmodSync(outDir, 0o700);
    } catch {}
  }

  try {
    const now = Date.now();
    const entries: Array<{ name: string; full: string; mtimeMs: number }> = [];
    for (const ent of readdirSync(outDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.txt')) continue;
      const full = join(outDir, ent.name);
      try {
        const st = statSync(full);
        if (now - st.mtimeMs > WAIT_OUTPUT_TTL_MS) {
          rmSync(full, { force: true });
        } else {
          entries.push({ name: ent.name, full, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }
    if (entries.length >= MAX_WAIT_OUTPUT_FILES) {
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = entries.length - MAX_WAIT_OUTPUT_FILES + 1;
      for (let i = 0; i < excess; i++) {
        rmSync(entries[i]!.full, { force: true });
      }
    }
  } catch {}

  const fileName = `output-${sanitizeFileSegment(params.sessionId)}-${sanitizeFileSegment(
    params.turnId ?? 'latest',
  )}.txt`;
  const targetFile = join(outDir, fileName);
  await writeAtomicPrivateJsonFile(targetFile, params.fullOutput);
  return targetFile;
}

export async function runWaitCli(
  argv: readonly string[] = process.argv.slice(2),
  io: {
    readonly daemonClient?: DaemonClient;
    readonly defaultDriver?: McpDriverMode;
    readonly writeStdout?: (text: string) => void;
    readonly sliceWaitMs?: number;
    readonly maxInlineBytes?: number;
  } = {},
): Promise<WaitSnapshot | undefined> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: {
      session: { type: 'string' },
      driver: { type: 'string' },
      turn: { type: 'string' },
      'wait-token': { type: 'string' },
      'output-file': { type: 'string' },
      'max-inline-bytes': { type: 'string' },
      'timeout-ms': { type: 'string' },
      'data-dir': { type: 'string' },
      'state-dir': { type: 'string' },
    },
    allowPositionals: true,
    strict: true,
  });

  const rawSession = (typeof values.session === 'string' && values.session) || positionals[0] || '';
  const sessionId = rawSession.trim();
  const waitToken =
    typeof values['wait-token'] === 'string' && values['wait-token'].trim()
      ? values['wait-token'].trim()
      : undefined;
  const explicitOutputFile =
    typeof values['output-file'] === 'string' && values['output-file'].trim()
      ? values['output-file'].trim()
      : undefined;

  if (!sessionId) {
    throw new Error(
      'Usage: wait-entry.mjs --session <sessionUUID> [--wait-token <token>] [--driver acp|codex] [--turn <turnId>] [--output-file <absPath>] [--timeout-ms <ms>]',
    );
  }
  if (!isExactUuid(sessionId)) {
    throw new Error(`wait-entry.mjs requires an exact session UUID (received "${sessionId}").`);
  }
  const customStateDir =
    typeof values['state-dir'] === 'string' && values['state-dir'].trim()
      ? values['state-dir'].trim()
      : undefined;
  if (explicitOutputFile) {
    assertSafeExplicitOutputFile(explicitOutputFile, customStateDir);
  }
  if (values.driver !== undefined && values.driver !== 'acp' && values.driver !== 'codex') {
    throw new Error(`Invalid --driver "${values.driver}": expected "acp" or "codex".`);
  }
  const expectedDriver: McpDriverMode | undefined = values.driver ?? io.defaultDriver;
  const turnId =
    typeof values.turn === 'string' && values.turn.trim() ? values.turn.trim() : undefined;
  const pluginDataDir =
    typeof values['data-dir'] === 'string' && values['data-dir'].trim()
      ? values['data-dir'].trim()
      : undefined;
  const parsedTimeout = Number(values['timeout-ms']);
  const totalBudgetMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? Math.min(Math.max(50, Math.floor(parsedTimeout)), MAX_BG_WAIT_TIMEOUT_MS)
      : DEFAULT_BG_WAIT_TIMEOUT_MS;
  const parsedMaxInline = Number(values['max-inline-bytes']);
  const maxInlineBytes =
    io.maxInlineBytes !== undefined
      ? Math.max(256, Math.floor(io.maxInlineBytes))
      : Number.isFinite(parsedMaxInline) && parsedMaxInline >= 256
        ? Math.floor(parsedMaxInline)
        : DEFAULT_WAIT_CLI_MAX_INLINE_BYTES;
  const maxSliceMs = Math.min(Math.max(50, io.sliceWaitMs ?? 120_000), MAX_HOST_WAIT_MS);

  const client =
    io.daemonClient ??
    new DaemonClient({
      daemonEntryScript: join(__dirname, 'daemon-main.js'),
      ...(customStateDir ? { customStateDir } : {}),
      ...(expectedDriver ? { expectedDriver } : {}),
      autoStart: false,
    });

  const abortCtrl = new AbortController();
  let interruptedBySignal = false;
  let timedOutByDeadline = false;
  const onSig = (): void => {
    interruptedBySignal = true;
    abortCtrl.abort();
  };
  process.once('SIGINT', onSig);
  process.once('SIGTERM', onSig);

  const deadline = Date.now() + totalBudgetMs;
  const deadlineTimer = setTimeout(() => {
    timedOutByDeadline = true;
    abortCtrl.abort();
  }, totalBudgetMs);
  deadlineTimer.unref?.();

  let lastSnap: WaitSnapshot | undefined;
  const write = io.writeStdout ?? ((s: string) => process.stdout.write(`${s}\n`));

  try {
    while (!abortCtrl.signal.aborted) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        timedOutByDeadline = true;
        break;
      }
      const sliceMs = Math.min(remaining, maxSliceMs);
      try {
        lastSnap = await client.wait(sessionId, sliceMs, 0, {
          ...(waitToken ? { waitToken, origin: 'mcp' } : { origin: 'observer' }),
          ...(turnId ? { turnId } : {}),
          signal: abortCtrl.signal,
        });
      } catch (err: unknown) {
        if (abortCtrl.signal.aborted || interruptedBySignal || timedOutByDeadline) {
          break;
        }
        throw err;
      }
      if (lastSnap.status !== 'running') {
        break;
      }
    }

    if (!lastSnap && !interruptedBySignal) {
      const quickCtrl = new AbortController();
      const quickTimer = setTimeout(() => quickCtrl.abort(), 1_500);
      quickTimer.unref?.();
      try {
        lastSnap = await client.wait(sessionId, 0, 0, {
          ...(waitToken ? { waitToken, origin: 'mcp' } : { origin: 'observer' }),
          ...(turnId ? { turnId } : {}),
          signal: quickCtrl.signal,
        });
      } catch {
        // Ignore if daemon is busy/unreachable after deadline
      } finally {
        clearTimeout(quickTimer);
      }
    }

    if (!lastSnap) {
      const exitLabel = interruptedBySignal ? 'interrupted' : 'timeout';
      write(
        [
          `status: running`,
          `waitCliOutcome: ${exitLabel}`,
          `sessionId: ${sessionId}`,
          ...(turnId ? [`turnId: ${turnId}`] : []),
          interruptedBySignal
            ? 'Background waiter exited cleanly on signal while child turn remains running.'
            : `Background waiter reached --timeout-ms=${totalBudgetMs} while child turn remains running.`,
        ].join('\n'),
      );
      return undefined;
    }

    const fullInlineFormatted = formatSnapshotText(lastSnap);
    const shouldSpillLongOutputToFile =
      Boolean(waitToken) &&
      lastSnap.status === 'settled' &&
      lastSnap.output !== undefined &&
      lastSnap.output.length > 0 &&
      (Boolean(lastSnap.outputTruncated) ||
        Buffer.byteLength(fullInlineFormatted, 'utf8') > maxInlineBytes);

    if (shouldSpillLongOutputToFile) {
      const lightweightHeader = formatSnapshotText(lastSnap, { omitOutputBody: true });
      try {
        const firstPageBytes = Buffer.byteLength(lastSnap.output!, 'utf8');
        const existingRetained = !explicitOutputFile
          ? tryResolveExistingRetainedTurnOutput({
              sessionId: lastSnap.session.sessionId,
              turnId: lastSnap.turnId,
              minExpectedBytes: firstPageBytes,
              customStateDir,
            })
          : undefined;

        let savedFilePath: string;
        let totalChars: number;
        let totalBytes: number;
        let spillTruncated = false;
        let nextOffsetHint: number | undefined;

        if (existingRetained) {
          savedFilePath = existingRetained.filePath;
          totalChars =
            lastSnap.outputTotalChars ?? existingRetained.savedChars ?? lastSnap.output!.length;
          totalBytes = existingRetained.byteLength;
          spillTruncated = existingRetained.outputTruncated;
        } else {
          const chunks: string[] = [lastSnap.output!];
          let charOffset = lastSnap.output!.length;
          let accumulatedBytes = firstPageBytes;
          let hasMore = Boolean(lastSnap.outputTruncated);
          while (hasMore && accumulatedBytes < MAX_RETAINED_TURN_OUTPUT_BYTES) {
            const peeked = await client.peek(lastSnap.session.sessionId, 0, 0, {
              origin: 'mcp',
              waitToken,
              ...(lastSnap.turnId ? { turnId: lastSnap.turnId } : {}),
              outputOffset: charOffset,
              outputLimit: MAX_INLINE_OUTPUT_CHARS,
            });
            if (!peeked.outputSlice || peeked.outputSlice.length === 0) {
              break;
            }
            chunks.push(peeked.outputSlice);
            charOffset += peeked.outputSlice.length;
            accumulatedBytes += Buffer.byteLength(peeked.outputSlice, 'utf8');
            hasMore = Boolean(peeked.outputHasMore);
          }
          const fullOutput = chunks.length === 1 ? chunks[0]! : chunks.join('');
          savedFilePath = await writeBoundedWaitOutputFile({
            fullOutput,
            sessionId: lastSnap.session.sessionId,
            turnId: lastSnap.turnId,
            transcriptFileUri: lastSnap.session.transcriptFileUri,
            explicitOutputFile,
            pluginDataDir,
            customStateDir,
          });
          totalChars = lastSnap.outputTotalChars ?? fullOutput.length;
          totalBytes = accumulatedBytes;
          if (hasMore || totalChars > fullOutput.length) {
            spillTruncated = true;
            nextOffsetHint = fullOutput.length;
          }
        }

        const outLines = [
          lightweightHeader,
          `outputChars: ${totalChars}`,
          `outputBytes: ${totalBytes}`,
          ...(spillTruncated ? [`outputTruncated: true`] : []),
          `outputFile: ${savedFilePath}`,
          `[Long final answer (${totalChars} chars, ${totalBytes} B) saved to outputFile to avoid context duplication — call read_file on "${savedFilePath}" to read it.]`,
        ];
        if (spillTruncated) {
          const offPart = nextOffsetHint !== undefined ? `, offset=${nextOffsetHint}` : '';
          outLines.push(
            `[Output exceeded the 2 MiB file cap; call inspect(action="output", sessionId="${lastSnap.session.sessionId}"${
              lastSnap.turnId ? `, turnId="${lastSnap.turnId}"` : ''
            }${offPart}) for remaining slices.]`,
          );
        }
        write(outLines.join('\n'));
        return lastSnap;
      } catch (spillErr: unknown) {
        const errMsg = spillErr instanceof Error ? spillErr.message : String(spillErr);
        write(
          [
            lightweightHeader,
            `outputSpillError: ${errMsg}`,
            `[Failed to write outputFile after turn settled; call inspect(action="output", sessionId="${lastSnap.session.sessionId}"${
              lastSnap.turnId ? `, turnId="${lastSnap.turnId}"` : ''
            }, offset=0) to read the final answer.]`,
          ].join('\n'),
        );
        return lastSnap;
      }
    }

    if (interruptedBySignal || (timedOutByDeadline && lastSnap.status === 'running')) {
      const tag = interruptedBySignal ? 'interrupted' : 'timeout';
      write(`${fullInlineFormatted}\nwaitCliOutcome: ${tag}`);
      return lastSnap;
    }

    write(fullInlineFormatted);
    return lastSnap;
  } finally {
    clearTimeout(deadlineTimer);
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
    if (!io.daemonClient) {
      client.disconnect();
    }
  }
}

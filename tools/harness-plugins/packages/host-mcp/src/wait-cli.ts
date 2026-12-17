import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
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
  readRetainedTurnRecord,
  resolveDaemonPaths,
  tightenWindowsPrivateDirAcl,
  type CallerPrincipalPayload,
  type WaitSnapshot,
} from '@hagency/subagent-core';
import { formatSnapshotText, resolveBundledDaemonEntryScript } from './format.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_BG_WAIT_TIMEOUT_MS = 30 * 60_000;
const MAX_BG_WAIT_TIMEOUT_MS = 2 * 60 * 60_000;
export const DEFAULT_WAIT_CLI_MAX_INLINE_BYTES = 6 * 1024;
const MAX_WAIT_OUTPUT_FILES = 32;
const WAIT_OUTPUT_TTL_MS = 24 * 60 * 60_000;
const OWNED_WAIT_OUTPUT_FILE_RE =
  /^output-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[a-zA-Z0-9_-]+\.txt$/i;

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'item';
}

function resolveWaitOutputsDir(params: {
  readonly transcriptFileUri?: string;
  readonly pluginDataDir?: string;
  readonly customStateDir?: string;
}): string {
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
  return join(baseDir, 'wait-outputs');
}

export function pruneOwnedWaitOutputFiles(
  outDir: string,
  now = Date.now(),
  reserveSlot = false,
): void {
  if (!existsSync(outDir)) return;
  try {
    const ownedNames = readdirSync(outDir, { withFileTypes: true })
      .filter((ent) => ent.isFile() && OWNED_WAIT_OUTPUT_FILE_RE.test(ent.name))
      .map((ent) => ent.name);
    const survivors: Array<{ readonly full: string; readonly mtimeMs: number }> = [];
    for (const name of ownedNames) {
      const full = join(outDir, name);
      try {
        const st = statSync(full);
        if (now - st.mtimeMs > WAIT_OUTPUT_TTL_MS) {
          rmSync(full, { force: true });
        } else {
          survivors.push({ full, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }
    const cap = reserveSlot ? MAX_WAIT_OUTPUT_FILES - 1 : MAX_WAIT_OUTPUT_FILES;
    if (survivors.length > cap) {
      survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = survivors.length - Math.max(0, cap);
      for (let i = 0; i < excess; i += 1) {
        try {
          rmSync(survivors[i]!.full, { force: true });
        } catch {}
      }
    }
  } catch {}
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

async function streamSpillWaitOutputToFile(params: {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly initialOutput: string;
  readonly initialHasMore: boolean;
  readonly transcriptFileUri?: string;
  readonly validatedExplicitOutputFile?: string;
  readonly pluginDataDir?: string;
  readonly customStateDir?: string;
  readonly fetchNextPage: (charOffset: number) => Promise<{
    readonly slice: string;
    readonly hasMore: boolean;
  }>;
}): Promise<{
  readonly savedFilePath: string;
  readonly writtenChars: number;
  readonly writtenBytes: number;
  readonly hasMore: boolean;
}> {
  let targetFile: string;
  if (params.validatedExplicitOutputFile) {
    targetFile = params.validatedExplicitOutputFile;
  } else {
    const outDir = resolveWaitOutputsDir({
      transcriptFileUri: params.transcriptFileUri,
      pluginDataDir: params.pluginDataDir,
      customStateDir: params.customStateDir,
    });
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    if (process.platform === 'win32') {
      tightenWindowsPrivateDirAcl(outDir);
    } else {
      try {
        chmodSync(outDir, 0o700);
      } catch {}
    }
    pruneOwnedWaitOutputFiles(outDir, Date.now(), true);
    const fileName = `output-${sanitizeFileSegment(params.sessionId)}-${sanitizeFileSegment(
      params.turnId ?? 'latest',
    )}.txt`;
    targetFile = join(outDir, fileName);
  }

  const tmpPath = `${targetFile}.${process.pid}-${Date.now()}.tmp`;
  const fd = openSync(tmpPath, 'w', 0o600);
  let writtenChars = 0;
  let writtenBytes = 0;
  let hasMore = params.initialHasMore;
  let succeeded = false;

  try {
    // Fast read-only retained turn check (NEVER constructs RetainedTranscriptStore or triggers eviction!)
    let localFullText: string | undefined;
    if (hasMore && params.transcriptFileUri && params.turnId) {
      const localTurn = readRetainedTurnRecord(
        resolveDaemonPaths(params.customStateDir).transcriptsDir,
        params.sessionId,
        params.turnId,
      );
      if (
        localTurn?.outputText &&
        localTurn.outputText.length >= params.initialOutput.length
      ) {
        localFullText = localTurn.outputText;
        hasMore = Boolean(localTurn.outputTruncated);
      }
    }

    if (localFullText !== undefined) {
      const buf = Buffer.from(localFullText, 'utf8');
      writeSync(fd, buf);
      writtenChars = localFullText.length;
      writtenBytes = buf.byteLength;
    } else {
      const firstBuf = Buffer.from(params.initialOutput, 'utf8');
      writeSync(fd, firstBuf);
      writtenChars = params.initialOutput.length;
      writtenBytes = firstBuf.byteLength;

      while (hasMore && writtenBytes < MAX_RETAINED_TURN_OUTPUT_BYTES) {
        const page = await params.fetchNextPage(writtenChars);
        if (!page.slice || page.slice.length === 0) {
          break;
        }
        const pageBuf = Buffer.from(page.slice, 'utf8');
        writeSync(fd, pageBuf);
        writtenChars += page.slice.length;
        writtenBytes += pageBuf.byteLength;
        hasMore = page.hasMore;
      }
    }

    closeSync(fd);
    if (process.platform !== 'win32') {
      try {
        chmodSync(tmpPath, 0o600);
      } catch {}
    }
    renameSync(tmpPath, targetFile);
    succeeded = true;
    return {
      savedFilePath: targetFile,
      writtenChars,
      writtenBytes,
      hasMore,
    };
  } finally {
    if (!succeeded) {
      try {
        closeSync(fd);
      } catch {}
      try {
        rmSync(tmpPath, { force: true });
      } catch {}
    }
  }
}

export async function runWaitCli(
  argv: readonly string[] = process.argv.slice(2),
  io: {
    readonly daemonClient?: DaemonClient;
    readonly writeStdout?: (text: string) => void;
    readonly sliceWaitMs?: number;
    readonly maxInlineBytes?: number;
  } = {},
): Promise<WaitSnapshot | undefined> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: {
      session: { type: 'string' },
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
      'Usage: wait-entry.mjs --session <sessionUUID> --wait-token <token> [--turn <turnId>] [--output-file <absPath>] [--timeout-ms <ms>]',
    );
  }
  if (!isExactUuid(sessionId)) {
    throw new Error(`wait-entry.mjs requires an exact session UUID (received "${sessionId}").`);
  }
  if (!waitToken) {
    throw new Error('wait-entry.mjs requires --wait-token <token> minted by run or send.');
  }

  const customStateDir =
    typeof values['state-dir'] === 'string' && values['state-dir'].trim()
      ? values['state-dir'].trim()
      : undefined;
  const validatedExplicitOutputFile = explicitOutputFile
    ? assertSafeExplicitOutputFile(explicitOutputFile, customStateDir)
    : undefined;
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

  // Opportunistically clean expired owned automatic spill files on startup even without new spills
  pruneOwnedWaitOutputFiles(
    resolveWaitOutputsDir({ pluginDataDir, customStateDir }),
    Date.now(),
    false,
  );

  const principal: CallerPrincipalPayload = {
    kind: 'waiter',
    boundSessionId: sessionId,
    waitToken,
  };

  const daemonEntryScript = resolveBundledDaemonEntryScript(__dirname);
  const client =
    io.daemonClient ??
    new DaemonClient({
      daemonEntryScript,
      ...(customStateDir ? { customStateDir } : {}),
      defaultPrincipal: principal,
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
        lastSnap = await client.wait(sessionId, sliceMs, {
          principal,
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
        lastSnap = await client.wait(sessionId, 0, {
          principal,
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

    const rawOutputLong =
      lastSnap.status === 'settled' &&
      lastSnap.output !== undefined &&
      lastSnap.output.length > 0 &&
      (Boolean(lastSnap.outputTruncated) ||
        Buffer.byteLength(lastSnap.output, 'utf8') > maxInlineBytes);
    const fullInlineFormatted = rawOutputLong ? '' : formatSnapshotText(lastSnap);
    const shouldSpillLongOutputToFile =
      rawOutputLong ||
      (lastSnap.status === 'settled' &&
        lastSnap.output !== undefined &&
        lastSnap.output.length > 0 &&
        Buffer.byteLength(fullInlineFormatted, 'utf8') > maxInlineBytes);

    if (shouldSpillLongOutputToFile) {
      const lightweightHeader = formatSnapshotText(lastSnap, { omitOutputBody: true });
      try {
        const spilled = await streamSpillWaitOutputToFile({
          sessionId: lastSnap.session.sessionId,
          turnId: lastSnap.turnId,
          initialOutput: lastSnap.output!,
          initialHasMore: Boolean(lastSnap.outputTruncated),
          transcriptFileUri: lastSnap.session.transcriptFileUri,
          validatedExplicitOutputFile,
          pluginDataDir,
          customStateDir,
          fetchNextPage: async (charOffset) => {
            const peeked = await client.peek(lastSnap!.session.sessionId, {
              principal,
              ...(lastSnap!.turnId ? { turnId: lastSnap!.turnId } : {}),
              outputOffset: charOffset,
              outputLimit: MAX_INLINE_OUTPUT_CHARS,
            });
            return {
              slice: peeked.outputSlice ?? '',
              hasMore: Boolean(peeked.outputHasMore),
            };
          },
        });

        const totalChars = lastSnap.outputTotalChars ?? spilled.writtenChars;
        const totalBytes = spilled.writtenBytes;
        const spillTruncated = spilled.hasMore || totalChars > spilled.writtenChars;
        const nextOffsetHint = spillTruncated ? spilled.writtenChars : undefined;
        const lifetimeHint = validatedExplicitOutputFile ? '' : ' (temporary 24h TTL)';

        const outLines = [
          lightweightHeader,
          `outputChars: ${totalChars}`,
          `outputBytes: ${totalBytes}`,
          ...(spillTruncated ? [`outputTruncated: true`] : []),
          `outputFile: ${spilled.savedFilePath}`,
          `[Long final answer (${totalChars} chars, ${totalBytes} B) saved to outputFile${lifetimeHint} to avoid context duplication — call read_file on "${spilled.savedFilePath}" to read it.]`,
        ];
        if (spillTruncated) {
          const offPart = nextOffsetHint !== undefined ? `, offset=${nextOffsetHint}` : '';
          outLines.push(
            `[Output exceeded file cap; call inspect(action="output", sessionId="${lastSnap.session.sessionId}"${
              lastSnap.turnId ? `, turnId="${lastSnap.turnId}"` : ''
            }${offPart}) for remaining slices.]`,
          );
        }
        write(outLines.join('\n'));
        if (!spillTruncated && lastSnap.status === 'settled') {
          await client
            .ackDelivery(lastSnap.session.sessionId, {
              principal,
              ...(lastSnap.turnId ? { turnId: lastSnap.turnId } : {}),
            })
            .catch(() => {});
        }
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
    if (lastSnap.status === 'settled' && !lastSnap.outputTruncated) {
      await client
        .ackDelivery(lastSnap.session.sessionId, {
          principal,
          ...(lastSnap.turnId ? { turnId: lastSnap.turnId } : {}),
        })
        .catch(() => {});
    }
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

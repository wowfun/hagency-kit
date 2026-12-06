import { appendFileSync, closeSync, openSync, readSync, statSync, writeFileSync } from 'node:fs';
import { appendFile, open, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  ensureDaemonStateDir,
  resolveDaemonPaths,
  startDaemonServer,
  type DriverOpenSpec,
  type DriverSessionHandle,
  type DriverSessionSink,
  type SubagentDriver,
  type TargetDescriptor,
  type TargetModelCatalog,
} from '@hagency/subagent-core';

const MAX_LOG_BYTES = 64 * 1024;
const KEEP_LOG_TAIL_BYTES = 32 * 1024;
const MAX_SINGLE_LOG_ENTRY_BYTES = 16 * 1024;

function trimLeadingUtf8ContinuationBytes(buf: Buffer): Buffer {
  let idx = 0;
  while (idx < buf.length && idx < 4 && (buf[idx]! & 0xc0) === 0x80) {
    idx += 1;
  }
  return idx === 0 ? buf : buf.subarray(idx);
}

/**
 * Slices `message` in JS BEFORE UTF-8 `Buffer.from(...)` so multi-megabyte diagnostic strings
 * never allocate an unbounded intermediate `Buffer`.
 */
function sliceLogCharsSurrogateSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff && end < text.length) {
    end -= 1;
  }
  return text.slice(0, end);
}

function formatBoundedLogEntry(message: string): Buffer {
  const preBounded = sliceLogCharsSurrogateSafe(message.trimEnd(), MAX_SINGLE_LOG_ENTRY_BYTES);
  const preTruncated = preBounded.length < message.trimEnd().length;
  const full = Buffer.from(
    `[${new Date().toISOString()}] ${preBounded}${preTruncated ? '... [truncated]' : ''}\n`,
    'utf8',
  );
  if (full.length <= MAX_SINGLE_LOG_ENTRY_BYTES) {
    return full;
  }
  const suffix = Buffer.from('... [truncated]\n', 'utf8');
  let cut = MAX_SINGLE_LOG_ENTRY_BYTES - suffix.length;
  while (cut > 0 && (full[cut]! & 0xc0) === 0x80) {
    cut -= 1;
  }
  return Buffer.concat([full.subarray(0, cut), suffix]);
}

/**
 * Synchronous fallback used ONLY on fatal process teardown (`uncaughtException` / startup error)
 * immediately before `process.exit(1)`.
 */
export function appendRollingLogSync(logFilePath: string, message: string): void {
  try {
    const lineBuf = formatBoundedLogEntry(message);
    const st = statSync(logFilePath, { throwIfNoEntry: false });
    if (st && st.size + lineBuf.length > MAX_LOG_BYTES) {
      const readLen = Math.min(st.size, KEEP_LOG_TAIL_BYTES);
      let tailSlice: Buffer = Buffer.alloc(0);
      if (readLen > 0) {
        const fd = openSync(logFilePath, 'r');
        try {
          const rawTail = Buffer.allocUnsafe(readLen);
          const bytesRead = readSync(fd, rawTail, 0, readLen, Math.max(0, st.size - readLen));
          tailSlice = trimLeadingUtf8ContinuationBytes(rawTail.subarray(0, bytesRead));
        } finally {
          try {
            closeSync(fd);
          } catch {}
        }
      }
      writeFileSync(logFilePath, Buffer.concat([tailSlice, lineBuf]), { mode: 0o600 });
    } else {
      appendFileSync(logFilePath, lineBuf, { mode: 0o600 });
    }
  } catch {
    // Ignore log write failure
  }
}

const logWriteQueues = new Map<string, Promise<void>>();

/**
 * Non-blocking O(1) bounded rolling tail log (`<= 64 KiB` total, `<= 16 KiB` per entry):
 * serializes async `fs/promises` writes per file without blocking the daemon event loop.
 */
export function appendRollingLog(logFilePath: string, message: string): Promise<void> {
  const lineBuf = formatBoundedLogEntry(message);
  const prev = logWriteQueues.get(logFilePath) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      try {
        let size = 0;
        let exists = false;
        try {
          const st = await stat(logFilePath);
          size = st.size;
          exists = true;
        } catch {
          exists = false;
        }
        if (exists && size + lineBuf.length > MAX_LOG_BYTES) {
          const readLen = Math.min(size, KEEP_LOG_TAIL_BYTES);
          let tailSlice: Buffer = Buffer.alloc(0);
          if (readLen > 0) {
            const fh = await open(logFilePath, 'r');
            try {
              const rawTail = Buffer.allocUnsafe(readLen);
              const { bytesRead } = await fh.read(
                rawTail,
                0,
                readLen,
                Math.max(0, size - readLen),
              );
              tailSlice = trimLeadingUtf8ContinuationBytes(rawTail.subarray(0, bytesRead));
            } finally {
              await fh.close().catch(() => {});
            }
          }
          await writeFile(logFilePath, Buffer.concat([tailSlice, lineBuf]), { mode: 0o600 });
        } else {
          await appendFile(logFilePath, lineBuf, { mode: 0o600 });
        }
      } catch {
        // Ignore log write failure
      }
    })
    .finally(() => {
      if (logWriteQueues.get(logFilePath) === next) {
        logWriteQueues.delete(logFilePath);
      }
    });
  logWriteQueues.set(logFilePath, next);
  return next;
}

function createLazyDriver(
  driverId: string,
  resolveOpenDefaults: NonNullable<SubagentDriver['resolveOpenDefaults']>,
  loader: () => Promise<SubagentDriver>,
): SubagentDriver {
  let instancePromise: Promise<SubagentDriver> | undefined;
  const getDriver = (): Promise<SubagentDriver> => {
    if (!instancePromise) {
      instancePromise = loader().catch((err) => {
        instancePromise = undefined;
        throw err;
      });
    }
    return instancePromise;
  };

  return {
    driverId,
    supportsColdResume: driverId === 'acp',
    resolveOpenDefaults,
    async listTargets(
      cwd?: string,
      pluginDataDir?: string,
      callerEnv?: Readonly<Record<string, string>>,
    ): Promise<readonly TargetDescriptor[]> {
      return (await getDriver()).listTargets(cwd, pluginDataDir, callerEnv);
    },
    async probeCatalog(options: {
      readonly targetId?: string;
      readonly cwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly force?: boolean;
    }): Promise<TargetModelCatalog> {
      return (await getDriver()).probeCatalog(options);
    },
    ...(driverId === 'acp'
      ? {
          async listNativeSessions(
            options: Parameters<NonNullable<SubagentDriver['listNativeSessions']>>[0],
          ) {
            const drv = await getDriver();
            if (!drv.listNativeSessions) {
              throw new Error(`Driver "${driverId}" does not support listNativeSessions.`);
            }
            return drv.listNativeSessions(options);
          },
        }
      : {}),
    async openSession(
      spec: DriverOpenSpec,
      sink: DriverSessionSink,
      signal?: AbortSignal,
    ): Promise<DriverSessionHandle> {
      return (await getDriver()).openSession(spec, sink, signal);
    },
  };
}

export async function runDaemonMain(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      'state-dir': { type: 'string' },
      'startup-config': { type: 'string' },
    },
    strict: false,
  });

  const customStateDir = typeof values['state-dir'] === 'string' ? values['state-dir'] : undefined;
  const startupConfigPath =
    typeof values['startup-config'] === 'string' && values['startup-config'].length > 0
      ? values['startup-config']
      : undefined;
  const paths = ensureDaemonStateDir(resolveDaemonPaths(customStateDir));

  let daemon: Awaited<ReturnType<typeof startDaemonServer>> | undefined;
  let fatalExiting = false;

  process.on('uncaughtException', (err) => {
    appendRollingLogSync(
      paths.startupLogFile,
      `[uncaughtException] ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
    );
    if (fatalExiting) return;
    fatalExiting = true;
    const forceTimer = setTimeout(() => {
      process.exit(1);
    }, 1_500);
    forceTimer.unref?.();
    void Promise.resolve(daemon?.close())
      .catch(() => {})
      .finally(() => {
        process.exit(1);
      });
  });
  process.on('unhandledRejection', (reason) => {
    void appendRollingLog(
      paths.startupLogFile,
      `[unhandledRejection] ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`,
    );
  });

  daemon = await startDaemonServer({
    customStateDir,
    ...(startupConfigPath ? { startupConfigPath } : {}),
    drivers: [
      createLazyDriver(
        'acp',
        (config, targetId) => {
          const effTarget = targetId ?? config.acp.defaultTarget;
          const td = effTarget ? config.acp.targetDefaults[effTarget] : undefined;
          return {
            runtime: config.acp.runtime,
            ...(td?.defaultModel ? { model: td.defaultModel } : {}),
            ...(td?.defaultEffort ? { effort: td.defaultEffort } : {}),
          };
        },
        async () => {
          const { AcpSubagentDriver } = await import('@hagency/subagent-driver-acp');
          return new AcpSubagentDriver({ customStateDir });
        },
      ),
      createLazyDriver(
        'codex',
        (config) => ({
          runtime: config.codex.runtime,
          ...(config.codex.defaultModel ? { model: config.codex.defaultModel } : {}),
          ...(config.codex.defaultEffort ? { effort: config.codex.defaultEffort } : {}),
        }),
        async () => {
          const { CodexSubagentDriver } = await import('@hagency/subagent-driver-codex');
          return new CodexSubagentDriver({ customStateDir });
        },
      ),
    ],
  });

  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    void appendRollingLog(paths.startupLogFile, text);
    const cb = rest.find((a) => typeof a === 'function') as ((err?: Error | null) => void) | undefined;
    cb?.(null);
    return true;
  }) as typeof process.stderr.write;

  const shutdown = (): void => {
    void Promise.resolve(daemon?.close()).finally(() => {
      process.exit(0);
    });
  };

  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

const isDirectMain =
  typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectMain) {
  runDaemonMain().catch((err: unknown) => {
    process.stderr.write(
      `[hagency-subagent-daemon] fatal startup error: ${
        err instanceof Error ? err.stack ?? err.message : String(err)
      }\n`,
    );
    process.exit(1);
  });
}

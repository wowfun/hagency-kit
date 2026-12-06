import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, type Stats } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DAEMON_PROTOCOL_VERSION = 10;
export const DAEMON_STORE_SCHEMA_VERSION = 1;
export const MAX_IPC_LINE_BYTES = 32 * 1024 * 1024;

export interface DaemonPaths {
  readonly stateDir: string;
  readonly persistDir: string;
  readonly socketPath: string;
  readonly lockFile: string;
  readonly startupLogFile: string;
  readonly ledgerDir: string;
  readonly transcriptsDir: string;
  readonly conversationDefaultsFile: string;
  readonly catalogCacheFile: string;
}

const tightenedWindowsDirs = new Set<string>();

/**
 * Best-effort user-only NTFS ACL tightening on Windows private state root directories (`SYSTEM`,
 * `Administrators`, and current user with `(OI)(CI)F` inheritance so subdirectories inherit the
 * DACL automatically without repeated `icacls.exe` spawns).
 */
export function tightenWindowsPrivateDirAcl(dirPath: string): void {
  if (process.platform !== 'win32') return;
  const key = resolve(dirPath).toLowerCase();
  if (tightenedWindowsDirs.has(key)) return;
  tightenedWindowsDirs.add(key);

  try {
    const info = userInfo();
    const userSpec =
      process.env.USERDOMAIN && info.username
        ? `${process.env.USERDOMAIN}\\${info.username}`
        : info.username;
    if (!userSpec) return;
    execFileSync(
      'icacls.exe',
      [
        dirPath,
        '/inheritance:r',
        '/grant:r',
        '*S-1-5-18:(OI)(CI)F',
        '*S-1-5-32-544:(OI)(CI)F',
        `${userSpec}:(OI)(CI)F`,
      ],
      { stdio: 'ignore', windowsHide: true, timeout: 3_000 },
    );
  } catch {
    // Best-effort DACL hardening; never block startup on non-standard icacls environments
  }
}

/**
 * Pure path resolver for the local user-private daemon state directory
 * (`$XDG_RUNTIME_DIR` or `/tmp` on POSIX, `%LOCALAPPDATA%\hagency\subagent-state` on Windows;
 * never WSL `/mnt/*` DrvFs where POSIX `AF_UNIX` sockets are unsupported).
 *
 * Performs zero filesystem mutations or subprocess spawns; call `ensureDaemonStateDir(paths)`
 * before creating sockets, locks, or files inside `paths.stateDir`.
 */
export function resolveDaemonPaths(customStateDir?: string): DaemonPaths {
  const v = DAEMON_PROTOCOL_VERSION;
  const s = DAEMON_STORE_SCHEMA_VERSION;

  if (process.platform === 'win32') {
    const username = userInfo().username.replace(/[^a-zA-Z0-9_-]/g, '_');
    const localAppData = process.env.LOCALAPPDATA?.trim();
    const defaultWinDir =
      localAppData && isAbsolute(localAppData)
        ? join(localAppData, 'hagency', 'subagent-state')
        : join(tmpdir(), `hagency-subagent-${username}`);
    const stateDir = customStateDir ? resolve(customStateDir) : defaultWinDir;
    const pipeBase = customStateDir
      ? createHash('sha256').update(stateDir.toLowerCase()).digest('hex').slice(0, 28)
      : username;

    return {
      stateDir,
      persistDir: stateDir,
      socketPath: `\\\\.\\pipe\\hagency-subagent-${pipeBase}-v${v}`,
      lockFile: join(stateDir, `daemon-v${v}.lock`),
      startupLogFile: join(stateDir, `daemon-v${v}.startup.log`),
      ledgerDir: join(stateDir, `pids-v${v}`),
      transcriptsDir: join(stateDir, `transcripts-s${s}`),
      conversationDefaultsFile: join(stateDir, `conversation-defaults-s${s}.json`),
      catalogCacheFile: join(stateDir, `catalog-cache-s${s}.json`),
    };
  }

  const uid = typeof process.getuid === 'function' ? process.getuid() : userInfo().uid;
  const xdgRuntime = process.env.XDG_RUNTIME_DIR;
  const defaultBase =
    xdgRuntime && !xdgRuntime.startsWith('/mnt/')
      ? join(xdgRuntime, 'hagency-subagent')
      : join('/tmp', `hagency-subagent-${uid}`);
  const stateDir = customStateDir ? resolve(customStateDir) : defaultBase;

  let persistDir = stateDir;
  if (!customStateDir) {
    const xdgState = process.env.XDG_STATE_HOME?.trim();
    const home = homedir();
    if (xdgState && isAbsolute(xdgState) && !xdgState.startsWith('/mnt/')) {
      persistDir = join(xdgState, 'hagency', 'subagent-state');
    } else if (home && isAbsolute(home) && !home.startsWith('/mnt/')) {
      persistDir = join(home, '.local', 'state', 'hagency', 'subagent-state');
    }
  }

  return {
    stateDir,
    persistDir,
    socketPath: join(stateDir, `daemon-v${v}.sock`),
    lockFile: join(stateDir, `daemon-v${v}.lock`),
    startupLogFile: join(stateDir, `daemon-v${v}.startup.log`),
    ledgerDir: join(stateDir, `pids-v${v}`),
    transcriptsDir: join(persistDir, `transcripts-s${s}`),
    conversationDefaultsFile: join(persistDir, `conversation-defaults-s${s}.json`),
    catalogCacheFile: join(persistDir, `catalog-cache-s${s}.json`),
  };
}

function assertPosixPrivateStateDir(
  stateDir: string,
  st: Stats,
  verb: 'use' | 'connect to',
): void {
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to use non-directory or symlink daemon state path: ${stateDir}`);
  }
  const uid = process.getuid!();
  if (st.uid !== uid) {
    throw new Error(
      `Refusing to ${verb} daemon state directory "${stateDir}" owned by uid ${st.uid} (expected ${uid}).`,
    );
  }
  // WSL DrvFs mounts (`/mnt/<drive>/`) synthesize mode bits without POSIX chmod support;
  // native POSIX filesystems enforce strict `0700` owner-only access.
  if ((st.mode & 0o077) !== 0 && !stateDir.startsWith('/mnt/')) {
    throw new Error(
      `Refusing to ${verb} daemon socket inside non-private directory "${stateDir}" (mode ${(st.mode & 0o777).toString(8)}; expected 0700).`,
    );
  }
}

function ensurePrivateDirSync(dirPath: string): void {
  if (process.platform === 'win32') {
    mkdirSync(dirPath, { recursive: true });
    tightenWindowsPrivateDirAcl(dirPath);
    return;
  }

  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  let st = lstatSync(dirPath);
  if (!st.isSymbolicLink() && st.isDirectory() && (st.mode & 0o077) !== 0) {
    try {
      chmodSync(dirPath, 0o700);
      st = lstatSync(dirPath);
    } catch {
      // Verified below by `assertPosixPrivateStateDir`
    }
  }
  assertPosixPrivateStateDir(dirPath, st, 'use');
}

/**
 * Ensures `paths.stateDir` and `paths.persistDir` exist as private user-owned directories
 * (`0700` on POSIX, `(OI)(CI)F` user DACL on Windows). Memoizes root ACL tightening per process.
 */
export function ensureDaemonStateDir(paths: DaemonPaths): DaemonPaths {
  ensurePrivateDirSync(paths.stateDir);
  if (paths.persistDir !== paths.stateDir) {
    ensurePrivateDirSync(paths.persistDir);
  }
  return paths;
}

/**
 * Verifies an existing POSIX `paths.stateDir` before attempting any client socket connection
 * (without creating directories when `autoStart` is `false`). Returns `false` if `stateDir`
 * does not exist yet, `true` if verified private and owned by the current UID, or throws if
 * `stateDir` is a symlink, non-directory, owned by another user, or group/world-accessible.
 */
export function verifyPosixStateDirBeforeConnect(paths: DaemonPaths): boolean {
  if (process.platform === 'win32') return true;
  let st: Stats;
  try {
    st = lstatSync(paths.stateDir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
  assertPosixPrivateStateDir(paths.stateDir, st, 'connect to');
  return true;
}

/**
 * Best-effort sweep of obsolete IPC runtime artifacts (`daemon-v<old>.*`, `pids-v<old>`) and
 * retired store schemas (`*-s<old>*` where `old !== DAEMON_STORE_SCHEMA_VERSION`, plus legacy
 * pre-decoupling `transcripts-v*` / `*-v*.json` files), never touching active `s<s>` stores
 * across `DAEMON_PROTOCOL_VERSION` upgrades.
 */
function isDaemonVersionLockLive(rootDir: string, ver: number): boolean {
  try {
    const raw = readFileSync(join(rootDir, `daemon-v${ver}.lock`), 'utf8');
    const parsed = JSON.parse(raw) as { pid?: unknown };
    const pid = typeof parsed?.pid === 'number' ? parsed.pid : -1;
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err: unknown) {
      return (err as NodeJS.ErrnoException)?.code === 'EPERM';
    }
  } catch {
    return false;
  }
}

export function sweepObsoleteDaemonVersionState(paths: DaemonPaths): void {
  const roots =
    paths.persistDir !== paths.stateDir ? [paths.stateDir, paths.persistDir] : [paths.stateDir];
  for (const root of roots) {
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        const ipcMatch = /^(daemon|pids|transcripts|conversation-defaults|catalog-cache)-v(\d+)(?:\.|$)/.exec(
          entry.name,
        );
        const schemaMatch = !ipcMatch
          ? /^(transcripts|conversation-defaults|catalog-cache)-s(\d+)(?:\.|$)/.exec(entry.name)
          : null;

        let shouldRemove = false;
        if (ipcMatch?.[1] && ipcMatch[2]) {
          const kind = ipcMatch[1];
          const ver = Number(ipcMatch[2]);
          if (Number.isFinite(ver)) {
            if (kind === 'daemon' || kind === 'pids') {
              shouldRemove =
                ver !== DAEMON_PROTOCOL_VERSION && !isDaemonVersionLockLive(root, ver);
            } else {
              shouldRemove = true;
            }
          }
        } else if (schemaMatch?.[2]) {
          const schemaVer = Number(schemaMatch[2]);
          if (Number.isFinite(schemaVer) && schemaVer !== DAEMON_STORE_SCHEMA_VERSION) {
            shouldRemove = true;
          }
        }
        if (!shouldRemove) continue;

        const full = join(root, entry.name);
        if (entry.isDirectory() && entry.name.startsWith('transcripts-')) {
          try {
            for (const sub of readdirSync(full, { withFileTypes: true })) {
              if (!sub.isDirectory()) continue;
              const recPath = join(full, sub.name, 'session.json');
              try {
                const rec = JSON.parse(readFileSync(recPath, 'utf8')) as {
                  transcriptFileUri?: string;
                };
                if (rec.transcriptFileUri?.startsWith('file://')) {
                  const stubFile = fileURLToPath(rec.transcriptFileUri);
                  if (/-subagent$/i.test(stubFile)) {
                    rmSync(stubFile, { force: true });
                  }
                }
              } catch {}
            }
          } catch {}
        }
        try {
          rmSync(full, { recursive: true, force: true });
        } catch {}
      }
    } catch {}
  }
}

export interface DaemonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id: number | string;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface DaemonRpcSuccess {
  readonly jsonrpc: '2.0';
  readonly id: number | string;
  readonly result: unknown;
}

export interface DaemonRpcFailure {
  readonly jsonrpc: '2.0';
  readonly id: number | string | null;
  readonly error: {
    readonly code: number;
    readonly message: string;
  };
}

export type DaemonRpcResponse = DaemonRpcSuccess | DaemonRpcFailure;

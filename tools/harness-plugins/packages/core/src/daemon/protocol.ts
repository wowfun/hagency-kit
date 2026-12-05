import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export const DAEMON_PROTOCOL_VERSION = 7;
export const MAX_IPC_LINE_BYTES = 32 * 1024 * 1024;

export interface DaemonPaths {
  readonly stateDir: string;
  readonly socketPath: string;
  readonly lockFile: string;
  readonly startupLogFile: string;
  readonly ledgerDir: string;
  readonly transcriptsDir: string;
  readonly conversationDefaultsFile: string;
  readonly catalogCacheFile: string;
}

const tightenedWindowsDirs = new Set<string>();
const verifiedPosixStateDirs = new Set<string>();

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
      socketPath: `\\\\.\\pipe\\hagency-subagent-${pipeBase}-v${v}`,
      lockFile: join(stateDir, `daemon-v${v}.lock`),
      startupLogFile: join(stateDir, `daemon-v${v}.startup.log`),
      ledgerDir: join(stateDir, `pids-v${v}`),
      transcriptsDir: join(stateDir, `transcripts-v${v}`),
      conversationDefaultsFile: join(stateDir, `conversation-defaults-v${v}.json`),
      catalogCacheFile: join(stateDir, `catalog-cache-v${v}.json`),
    };
  }

  const uid = typeof process.getuid === 'function' ? process.getuid() : userInfo().uid;
  const xdgRuntime = process.env.XDG_RUNTIME_DIR;
  const defaultBase =
    xdgRuntime && !xdgRuntime.startsWith('/mnt/')
      ? join(xdgRuntime, 'hagency-subagent')
      : join('/tmp', `hagency-subagent-${uid}`);
  const stateDir = customStateDir ? resolve(customStateDir) : defaultBase;

  return {
    stateDir,
    socketPath: join(stateDir, `daemon-v${v}.sock`),
    lockFile: join(stateDir, `daemon-v${v}.lock`),
    startupLogFile: join(stateDir, `daemon-v${v}.startup.log`),
    ledgerDir: join(stateDir, `pids-v${v}`),
    transcriptsDir: join(stateDir, `transcripts-v${v}`),
    conversationDefaultsFile: join(stateDir, `conversation-defaults-v${v}.json`),
    catalogCacheFile: join(stateDir, `catalog-cache-v${v}.json`),
  };
}

/**
 * Ensures `paths.stateDir` exists as a private user-owned directory (`0700` on POSIX,
 * `(OI)(CI)F` user DACL on Windows). Memoizes root ACL/mode tightening per process.
 */
export function ensureDaemonStateDir(paths: DaemonPaths): DaemonPaths {
  const { stateDir } = paths;
  if (process.platform === 'win32') {
    mkdirSync(stateDir, { recursive: true });
    tightenWindowsPrivateDirAcl(stateDir);
    return paths;
  }

  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const uid = typeof process.getuid === 'function' ? process.getuid() : userInfo().uid;
  const st = lstatSync(stateDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to use non-directory or symlink daemon state path: ${stateDir}`);
  }
  if (typeof process.getuid === 'function' && st.uid !== uid) {
    throw new Error(
      `Refusing to use daemon state directory "${stateDir}" owned by uid ${st.uid} (expected ${uid}).`,
    );
  }
  if (!verifiedPosixStateDirs.has(stateDir)) {
    verifiedPosixStateDirs.add(stateDir);
    try {
      chmodSync(stateDir, 0o700);
    } catch {
      // Best-effort permission tightening
    }
  }
  return paths;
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

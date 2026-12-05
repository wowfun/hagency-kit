import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';

export const DAEMON_PROTOCOL_VERSION = 6;
export const MAX_IPC_LINE_BYTES = 32 * 1024 * 1024;

export interface DaemonPaths {
  readonly stateDir: string;
  readonly socketPath: string;
  readonly lockFile: string;
  readonly startupLogFile: string;
  readonly ledgerDir: string;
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
 * Resolves a local user-private runtime directory on native OS tmpfs/ext4
 * (`$XDG_RUNTIME_DIR` or `/tmp` on POSIX, Named Pipe on Windows) — never on
 * WSL `/mnt/*` DrvFs where POSIX AF_UNIX sockets are unsupported.
 *
 * Scopes `ledgerDir` per `DAEMON_PROTOCOL_VERSION` so a newer daemon never sweeps
 * child processes owned by a concurrently running older daemon protocol version.
 */
export function resolveDaemonPaths(customStateDir?: string): DaemonPaths {
  if (process.platform === 'win32') {
    const username = userInfo().username.replace(/[^a-zA-Z0-9_-]/g, '_');
    const stateDir = customStateDir
      ? resolve(customStateDir)
      : join(tmpdir(), `hagency-subagent-${username}`);
    mkdirSync(stateDir, { recursive: true });
    const pipeSuffix = customStateDir
      ? createHash('sha256').update(stateDir.toLowerCase()).digest('hex').slice(0, 32)
      : `${username}-v${DAEMON_PROTOCOL_VERSION}`;
    return {
      stateDir,
      socketPath: `\\\\.\\pipe\\hagency-subagent-${pipeSuffix}`,
      lockFile: join(stateDir, `daemon-v${DAEMON_PROTOCOL_VERSION}.lock`),
      startupLogFile: join(stateDir, `daemon-v${DAEMON_PROTOCOL_VERSION}.startup.log`),
      ledgerDir: join(stateDir, `pids-v${DAEMON_PROTOCOL_VERSION}`),
    };
  }

  const uid = typeof process.getuid === 'function' ? process.getuid() : userInfo().uid;
  const xdgRuntime = process.env.XDG_RUNTIME_DIR;
  const defaultBase =
    xdgRuntime && !xdgRuntime.startsWith('/mnt/')
      ? join(xdgRuntime, 'hagency-subagent')
      : join('/tmp', `hagency-subagent-${uid}`);

  const stateDir = customStateDir ? resolve(customStateDir) : defaultBase;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const st = lstatSync(stateDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to use non-directory or symlink daemon state path: ${stateDir}`);
  }
  if (typeof process.getuid === 'function' && st.uid !== uid) {
    throw new Error(
      `Refusing to use daemon state directory "${stateDir}" owned by uid ${st.uid} (expected ${uid}).`,
    );
  }
  try {
    chmodSync(stateDir, 0o700);
  } catch {
    // Best-effort permission tightening
  }

  return {
    stateDir,
    socketPath: join(stateDir, `daemon-v${DAEMON_PROTOCOL_VERSION}.sock`),
    lockFile: join(stateDir, `daemon-v${DAEMON_PROTOCOL_VERSION}.lock`),
    startupLogFile: join(stateDir, `daemon-v${DAEMON_PROTOCOL_VERSION}.startup.log`),
    ledgerDir: join(stateDir, `pids-v${DAEMON_PROTOCOL_VERSION}`),
  };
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

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, type Stats } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NativePrivacyTombstoneStore } from '../state/native-privacy-tombstones.js';
import type { NativeSessionBinding, SessionRole, SideChatAccess } from '../types.js';

export const DAEMON_PROTOCOL_VERSION = 2;
export const DAEMON_STORE_SCHEMA_VERSION = 2;
export const MAX_IPC_LINE_BYTES = 32 * 1024 * 1024;

export interface DaemonPaths {
  readonly stateDir: string;
  readonly persistDir: string;
  readonly socketPath: string;
  readonly lockFile: string;
  readonly startupLogFile: string;
  readonly ledgerDir: string;
  readonly transcriptsDir: string;
}

const tightenedWindowsDirs = new Set<string>();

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

export function resolveDaemonPaths(customStateDir?: string): DaemonPaths {
  const v = DAEMON_PROTOCOL_VERSION;
  const s = DAEMON_STORE_SCHEMA_VERSION;

  if (process.platform === 'win32') {
    const username = userInfo().username.replace(/[^a-zA-Z0-9_-]/g, '_');
    const localAppData = process.env.LOCALAPPDATA?.trim();
    const defaultWinDir =
      localAppData && isAbsolute(localAppData)
        ? join(localAppData, 'hagency', 'extra-harness')
        : join(tmpdir(), `hagency-extra-harness-${username}`);
    const stateDir = customStateDir ? resolve(customStateDir) : defaultWinDir;
    const pipeBase = customStateDir
      ? createHash('sha256').update(stateDir.toLowerCase()).digest('hex').slice(0, 28)
      : username;

    return {
      stateDir,
      persistDir: stateDir,
      socketPath: `\\\\.\\pipe\\hagency-extra-harness-${pipeBase}-v${v}`,
      lockFile: join(stateDir, `daemon-v${v}.lock`),
      startupLogFile: join(stateDir, `daemon-v${v}.startup.log`),
      ledgerDir: join(stateDir, `pids-v${v}`),
      transcriptsDir: join(stateDir, `transcripts-s${s}`),
    };
  }

  const uid = typeof process.getuid === 'function' ? process.getuid() : userInfo().uid;
  const xdgRuntime = process.env.XDG_RUNTIME_DIR;
  const defaultBase =
    xdgRuntime && !xdgRuntime.startsWith('/mnt/')
      ? join(xdgRuntime, 'hagency-extra-harness')
      : join('/tmp', `hagency-extra-harness-${uid}`);
  const stateDir = customStateDir ? resolve(customStateDir) : defaultBase;

  let persistDir = stateDir;
  if (!customStateDir) {
    const xdgState = process.env.XDG_STATE_HOME?.trim();
    const home = homedir();
    if (xdgState && isAbsolute(xdgState) && !xdgState.startsWith('/mnt/')) {
      persistDir = join(xdgState, 'hagency', 'extra-harness');
    } else if (home && isAbsolute(home) && !home.startsWith('/mnt/')) {
      persistDir = join(home, '.local', 'state', 'hagency', 'extra-harness');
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
    } catch {}
  }
  assertPosixPrivateStateDir(dirPath, st, 'use');
}

export function ensureDaemonStateDir(paths: DaemonPaths): DaemonPaths {
  ensurePrivateDirSync(paths.stateDir);
  if (paths.persistDir !== paths.stateDir) {
    ensurePrivateDirSync(paths.persistDir);
  }
  return paths;
}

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
  const anyOlderDaemonLive = (root: string): boolean => {
    for (let v = 1; v < DAEMON_PROTOCOL_VERSION; v += 1) {
      if (isDaemonVersionLockLive(root, v)) return true;
    }
    return false;
  };

  for (const root of roots) {
    const hasLiveOlderDaemon = anyOlderDaemonLive(root) || anyOlderDaemonLive(paths.stateDir);
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        const ipcMatch = /^(daemon|pids)-v(\d+)(?:\.|$)/.exec(entry.name);
        const schemaMatch = !ipcMatch ? /^transcripts-s(\d+)$/.exec(entry.name) : null;

        if (ipcMatch?.[2]) {
          const ver = Number(ipcMatch[2]);
          if (
            Number.isInteger(ver) &&
            ver > 0 &&
            ver < DAEMON_PROTOCOL_VERSION &&
            !isDaemonVersionLockLive(root, ver)
          ) {
            try {
              rmSync(join(root, entry.name), { recursive: true, force: true });
            } catch {}
          }
          continue;
        }

        if (!schemaMatch?.[1]) continue;
        const schemaVer = Number(schemaMatch[1]);
        // Only sweep strictly older inactive transcript schemas; leave current, newer, or live older stores untouched.
        if (
          !Number.isInteger(schemaVer) ||
          schemaVer <= 0 ||
          schemaVer >= DAEMON_STORE_SCHEMA_VERSION ||
          hasLiveOlderDaemon
        ) {
          continue;
        }

        const full = join(root, entry.name);
        if (!entry.isDirectory()) continue;

        let allEntriesTransferred = true;
        try {
          const tombstoneStore = new NativePrivacyTombstoneStore(paths.persistDir);
          const subEntries = readdirSync(full, { withFileTypes: true });
          for (const sub of subEntries) {
            if (!sub.isDirectory()) {
              allEntriesTransferred = false;
              continue;
            }
            const subDir = join(full, sub.name);
            const recPath = join(subDir, 'session.json');
            try {
              const rawRec = JSON.parse(readFileSync(recPath, 'utf8')) as unknown;
              if (!rawRec || typeof rawRec !== 'object' || Array.isArray(rawRec)) {
                allEntriesTransferred = false;
                continue;
              }
              const rec = rawRec as {
                sessionId?: string;
                role?: string;
                sideChatAccess?: string;
                ownerConversationId?: string;
                driver?: string;
                targetId?: string;
                pinnedChoices?: { driver?: string; targetId?: string };
                nativeSessionId?: string;
                nativeBindings?: readonly NativeSessionBinding[];
                deliveryUncertain?: boolean;
                transcriptFileUri?: string;
              };
              const driver =
                typeof rec.pinnedChoices?.driver === 'string'
                  ? rec.pinnedChoices.driver
                  : typeof rec.driver === 'string'
                    ? rec.driver
                    : undefined;
              const targetId =
                typeof rec.pinnedChoices?.targetId === 'string'
                  ? rec.pinnedChoices.targetId
                  : typeof rec.targetId === 'string'
                    ? rec.targetId
                    : undefined;
              const hasRecognizedHeader =
                typeof rec.sessionId === 'string' ||
                typeof rec.role === 'string' ||
                driver !== undefined ||
                Array.isArray(rec.nativeBindings);
              if (!hasRecognizedHeader) {
                allEntriesTransferred = false;
                continue;
              }

              const role: SessionRole = rec.role === 'side_chat' ? 'side_chat' : 'subagent';
              const sideChatAccess: SideChatAccess | undefined =
                role === 'side_chat'
                  ? rec.sideChatAccess === 'ui_private'
                    ? 'ui_private'
                    : 'local_cli'
                  : undefined;
              tombstoneStore.recordSessionTombstones({
                sessionId:
                  typeof rec.sessionId === 'string' && rec.sessionId ? rec.sessionId : sub.name,
                role,
                ...(sideChatAccess ? { sideChatAccess } : {}),
                ...(role === 'subagent' &&
                typeof rec.ownerConversationId === 'string' &&
                rec.ownerConversationId
                  ? { delegationOwnerId: rec.ownerConversationId }
                  : {}),
                ...(driver ? { driver } : {}),
                ...(targetId ? { targetId } : {}),
                ...(typeof rec.nativeSessionId === 'string'
                  ? { nativeSessionId: rec.nativeSessionId }
                  : {}),
                ...(Array.isArray(rec.nativeBindings)
                  ? { nativeBindings: rec.nativeBindings }
                  : {}),
                kind: rec.deliveryUncertain ? 'delivery_uncertain' : 'evicted_retained',
              });
              if (rec.transcriptFileUri?.startsWith('file://')) {
                try {
                  const stubFile = fileURLToPath(rec.transcriptFileUri);
                  if (/\.extra-agent$/i.test(stubFile)) {
                    rmSync(stubFile, { force: true });
                  }
                } catch {}
              }
              rmSync(subDir, { recursive: true, force: true });
            } catch {
              allEntriesTransferred = false;
            }
          }
          if (allEntriesTransferred) {
            rmSync(full, { recursive: true, force: true });
          }
        } catch {
          // Leave older store intact if tombstone journal is unavailable
        }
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
    readonly data?: {
      readonly authErrorCode?: string;
      readonly workspaceFileErrorCode?: string;
      readonly workspaceFileErrorDetails?: Readonly<Record<string, unknown>>;
    };
  };
}

export type DaemonRpcResponse = DaemonRpcSuccess | DaemonRpcFailure;

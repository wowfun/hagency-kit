import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  type Stats,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { absoluteXdgDirectory, type HostEnvironment } from '@hagency/harness-core';
import { NativePrivacyTombstoneStore } from '../state/native-privacy-tombstones.js';
import { getSharedHostEnvironment } from '../state/runtime-env-cache.js';
import type { NativeSessionBinding, SessionRole, SideChatAccess } from '../types.js';

export const DAEMON_PROTOCOL_VERSION = 2;
export const DAEMON_STORE_SCHEMA_VERSION = 2;
export const DAEMON_BUILD_SEQUENCE = 1;
export const MAX_IPC_LINE_BYTES = 32 * 1024 * 1024;

export interface DaemonPaths {
  readonly stateDir: string;
  readonly persistDir: string;
  readonly socketPath: string;
  readonly lockFile: string;
  readonly storeWriterLockFile: string;
  readonly startupLogFile: string;
  readonly ledgerDir: string;
  readonly transcriptsDir: string;
}

const RUNTIME_BUILD_PACKAGES: ReadonlyArray<{
  readonly logicalName: string;
  readonly dirCandidates: readonly string[];
}> = [
  { logicalName: 'harness-core', dirCandidates: ['harness-core'] },
  { logicalName: 'driver-acp', dirCandidates: ['driver-acp'] },
  { logicalName: 'driver-codex', dirCandidates: ['driver-codex'] },
  { logicalName: 'extra-core', dirCandidates: ['extra-core'] },
  { logicalName: 'extra-host-mcp', dirCandidates: ['extra-host-mcp', 'host-mcp'] },
];

function collectRuntimeCodeFiles(dirPath: string, ext: '.js' | '.ts'): string[] {
  const out: string[] = [];
  if (!existsSync(dirPath)) return out;
  const walk = (cur: string): void => {
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'generated') continue;
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(ext) && !entry.name.endsWith('.d.ts')) {
        out.push(full);
      }
    }
  };
  walk(dirPath);
  out.sort();
  return out;
}

let memoizedRuntimeBuildId: string | undefined;

/**
 * Deterministic SHA-256 digest over all runtime `.js` artifacts of
 * `@hagency/{harness-core,driver-acp,driver-codex,extra-core,extra-host-mcp}`
 * loaded by this process. Computed once and constant for the process lifetime.
 */
export function getProcessRuntimeBuildId(): string {
  if (memoizedRuntimeBuildId) return memoizedRuntimeBuildId;
  const here = dirname(fileURLToPath(import.meta.url));
  const packagesParent = resolve(here, '..', '..', '..');
  const hash = createHash('sha256');
  let hashedFiles = 0;

  for (const pkg of RUNTIME_BUILD_PACKAGES) {
    let foundDir = pkg.dirCandidates
      .map((cand) => join(packagesParent, cand))
      .find((p) => existsSync(p));
    if (!foundDir && pkg.logicalName === 'extra-host-mcp') {
      const stagedRuntimeRoot = resolve(packagesParent, '..', '..');
      const rootPkgJson = join(stagedRuntimeRoot, 'package.json');
      if (existsSync(rootPkgJson)) {
        try {
          const parsed = JSON.parse(readFileSync(rootPkgJson, 'utf8')) as { name?: unknown };
          if (parsed.name === '@hagency/extra-host-mcp') {
            foundDir = stagedRuntimeRoot;
          }
        } catch {}
      }
    }
    if (!foundDir) continue;
    const distDir = join(foundDir, 'dist');
    const useDist = existsSync(distDir);
    const codeRoot = useDist ? distDir : join(foundDir, 'src');
    const files = collectRuntimeCodeFiles(codeRoot, useDist ? '.js' : '.ts');
    for (const file of files) {
      const rel = relative(codeRoot, file).replace(/\\/g, '/');
      hash.update(`${pkg.logicalName}/${rel}\0`);
      try {
        hash.update(readFileSync(file));
      } catch {}
      hash.update('\n');
      hashedFiles += 1;
    }
  }

  if (hashedFiles === 0) {
    hash.update(import.meta.url);
  }
  memoizedRuntimeBuildId = hash.digest('hex').slice(0, 32);
  return memoizedRuntimeBuildId;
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

function nativeStateDirectory(path: string | undefined, mountRoot: string): path is string {
  if (!path || !isAbsolute(path)) return false;
  const mount = mountRoot.replace(/\/+$/, '');
  const normalized = resolve(path);
  return normalized !== mount && !normalized.startsWith(mount + '/');
}

// Desktop's WSL app server can omit XDG_RUNTIME_DIR even when a terminal sets it.
export function resolvePosixRuntimeDir(
  uid: number,
  xdg: string | undefined,
  host: HostEnvironment = getSharedHostEnvironment(),
): string | undefined {
  if (nativeStateDirectory(xdg, host.windowsMountRoot)) return xdg;
  if (host.isWsl) {
    const dir = '/run/user/' + uid;
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (st?.isDirectory() && st.uid === uid && (st.mode & 0o077) === 0) return dir;
  }
  return undefined;
}

function defaultPersistDir(stateDir: string, host: HostEnvironment): string {
  const configured = absoluteXdgDirectory(process.env.XDG_STATE_HOME);
  for (const base of [configured, join(homedir(), '.local', 'state')]) {
    if (base && (host.platform === 'win32' || nativeStateDirectory(base, host.windowsMountRoot))) {
      return join(base, 'hagency', 'extra-harness');
    }
  }
  return stateDir;
}

export function resolveDaemonPaths(customStateDir?: string): DaemonPaths {
  const v = DAEMON_PROTOCOL_VERSION;
  const s = DAEMON_STORE_SCHEMA_VERSION;
  const override = customStateDir ? resolve(customStateDir) : undefined;
  const runtime = absoluteXdgDirectory(process.env.XDG_RUNTIME_DIR);
  const host = override ? undefined : getSharedHostEnvironment();
  let stateDir: string;
  let socketPath: string;

  if (process.platform === 'win32') {
    const username = userInfo().username.replace(/[^a-zA-Z0-9_-]/g, '_');
    stateDir = override ?? (runtime
      ? join(runtime, 'hagency-extra-harness')
      : join(tmpdir(), `hagency-extra-harness-${username}`));
    const pipeBase = override
      ? createHash('sha256').update(stateDir.toLowerCase()).digest('hex').slice(0, 28)
      : username;
    socketPath = `\\\\.\\pipe\\hagency-extra-harness-${pipeBase}-v${v}`;
  } else {
    const uid = typeof process.getuid === 'function' ? process.getuid() : userInfo().uid;
    const base = override ? undefined : resolvePosixRuntimeDir(uid, runtime, host);
    stateDir = override ?? (base
      ? join(base, 'hagency-extra-harness')
      : join('/tmp', `hagency-extra-harness-${uid}`));
    socketPath = join(stateDir, `daemon-v${v}.sock`);
  }

  const persistDir = override ?? defaultPersistDir(stateDir, host ?? getSharedHostEnvironment());
  return {
    stateDir,
    persistDir,
    socketPath,
    lockFile: join(stateDir, `daemon-v${v}.lock`),
    storeWriterLockFile: join(persistDir, 'store-writer.lock'),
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

export interface DaemonHelloResult {
  readonly protocolVersion: number;
  readonly buildSequence?: number;
  readonly pid: number;
  readonly activeSessions: number;
  readonly draining: boolean;
  readonly runtimeBuildId: string;
  readonly daemonInstanceId: string;
}

export function isOlderClientBuildSequence(
  targetBuildSequence: unknown,
  daemonBuildSequence: number,
): boolean {
  const clientSeq = typeof targetBuildSequence === 'number' ? targetBuildSequence : 0;
  return clientSeq < daemonBuildSequence;
}

export function shouldClientReplaceDaemon(
  hello: Partial<DaemonHelloResult> | undefined,
  expectedBuildId: string,
  clientBuildSequence: number,
  clientProtocolVersion: number,
): boolean {
  if (!hello) return true;
  if (hello.runtimeBuildId === expectedBuildId) return false;
  const daemonProto =
    typeof hello.protocolVersion === 'number' ? hello.protocolVersion : DAEMON_PROTOCOL_VERSION;
  if (daemonProto > clientProtocolVersion) return false;
  const daemonSeq = typeof hello.buildSequence === 'number' ? hello.buildSequence : 0;
  if (daemonSeq > clientBuildSequence) return false;
  return true;
}

export interface DaemonRpcFailure {
  readonly jsonrpc: '2.0';
  readonly id: number | string | null;
  readonly error: {
    readonly code: number;
    readonly message: string;
    readonly data?: {
      readonly authErrorCode?: string;
      readonly daemonErrorCode?: string;
      readonly workspaceFileErrorCode?: string;
      readonly workspaceFileErrorDetails?: Readonly<Record<string, unknown>>;
    };
  };
}

export type DaemonRpcResponse = DaemonRpcSuccess | DaemonRpcFailure;

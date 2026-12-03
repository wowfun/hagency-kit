import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { connect, type Socket } from 'node:net';
import { resolveGlobalSubagentConfigPath } from '../config.js';
import { NdjsonLineFramer } from '../framing/ndjson-framer.js';
import {
  buildMinimalSystemEnv,
  captureCallerConfigEnv,
  captureSanitizedCallerEnv,
} from '../process/env.js';
import { readLinuxProcStartToken } from '../process/supervisor.js';
import {
  DEFAULT_HOST_WAIT_MS,
  type PeekSessionResult,
  type RespondSessionInput,
  type ResumeSessionInput,
  type RunSessionInput,
} from '../pool/session-pool.js';
import type { SessionSummary, TargetDescriptor, WaitSnapshot } from '../types.js';
import {
  DAEMON_PROTOCOL_VERSION,
  MAX_IPC_LINE_BYTES,
  resolveDaemonPaths,
  type DaemonPaths,
  type DaemonRpcResponse,
} from './protocol.js';

export interface DaemonClientOptions {
  readonly daemonEntryScript: string;
  readonly customStateDir?: string;
  readonly callerOwnerId?: string;
  readonly expectedDriver?: string;
  readonly connectTimeoutMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly autoStart?: boolean;
}

export interface DaemonCallOptions {
  readonly callerOwnerId?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface PeekCallOptions extends DaemonCallOptions {
  readonly outputOffset?: number;
  readonly outputLimit?: number;
  readonly requestId?: string;
  readonly detailsOffset?: number;
  readonly detailsLimit?: number;
}

export interface AcquiredDaemonLock {
  readonly fd: number;
  readonly token: string;
  readonly dev: number;
  readonly ino: number;
}

interface PendingRpc {
  readonly method: string;
  readonly timer: NodeJS.Timeout;
  readonly cleanupAbort?: () => void;
  resolve(value: unknown): void;
  reject(err: Error): void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function acquireExclusiveLock(lockFile: string): AcquiredDaemonLock {
  const fd = openSync(lockFile, 'wx', 0o600);
  const token = randomUUID();
  const startToken = readLinuxProcStartToken(process.pid);
  try {
    writeSync(
      fd,
      JSON.stringify({
        token,
        pid: process.pid,
        ...(startToken ? { startToken } : {}),
        createdAt: Date.now(),
      }),
    );
  } catch {
    // Best-effort metadata write
  }
  let dev = 0;
  let ino = 0;
  try {
    const st = fstatSync(fd);
    dev = st.dev;
    ino = st.ino;
  } catch {}
  return { fd, token, dev, ino };
}

function isStaleOrDeadLauncherLock(lockFile: string, connectTimeoutMs = 8_000): boolean {
  const maxLiveLeaseMs = Math.max(connectTimeoutMs * 4, 30_000);
  try {
    const st = statSync(lockFile);
    const ageMs = Date.now() - st.mtimeMs;
    // Allow 100ms for a fresh locker between `openSync('wx')` and `writeSync(pid)`
    if (ageMs < 100) return false;
    const raw = readFileSync(lockFile, 'utf8').trim();
    if (!raw) return ageMs > 500;
    const parsed = JSON.parse(raw) as { pid?: unknown; startToken?: unknown };
    if (typeof parsed.pid === 'number') {
      if (!isPidAlive(parsed.pid)) return true;
      if (process.platform === 'linux' && typeof parsed.startToken === 'string') {
        const liveStartToken = readLinuxProcStartToken(parsed.pid);
        if (!liveStartToken || liveStartToken !== parsed.startToken) {
          return true;
        }
      }
      return ageMs > maxLiveLeaseMs;
    }
    return ageMs > 1_000;
  } catch {
    return false;
  }
}

export function tryAcquireDaemonLock(
  lockFile: string,
  connectTimeoutMs = 8_000,
): AcquiredDaemonLock | undefined {
  try {
    return acquireExclusiveLock(lockFile);
  } catch {
    if (isStaleOrDeadLauncherLock(lockFile, connectTimeoutMs)) {
      try {
        rmSync(lockFile, { force: true });
        return acquireExclusiveLock(lockFile);
      } catch {}
    }
    return undefined;
  }
}

function isLockStillOwnedOnDisk(lock: AcquiredDaemonLock, lockFile: string): boolean {
  try {
    const st = statSync(lockFile);
    if (lock.ino !== 0 && st.ino !== 0 && (st.dev !== lock.dev || st.ino !== lock.ino)) {
      return false;
    }
    const raw = readFileSync(lockFile, 'utf8').trim();
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { token?: unknown };
    return parsed.token === lock.token;
  } catch {
    return false;
  }
}

export function releaseDaemonLock(lock: AcquiredDaemonLock | undefined, lockFile: string): void {
  if (!lock) return;
  const ownedBeforeClose = isLockStillOwnedOnDisk(lock, lockFile);
  try {
    closeSync(lock.fd);
  } catch {}
  if (!ownedBeforeClose || !isLockStillOwnedOnDisk(lock, lockFile)) {
    return;
  }
  try {
    rmSync(lockFile, { force: true });
  } catch {}
}

function waitRpcTimeout(waitMs: number | undefined, extraMs = 30_000): number {
  return Math.max((waitMs ?? DEFAULT_HOST_WAIT_MS) + extraMs, 60_000);
}

export class DaemonClient {
  private readonly paths: DaemonPaths;
  private nextId = 1;
  private activeSocket: Socket | undefined;
  private connectingPromise: Promise<Socket> | undefined;
  private readonly pendingRpcs = new Map<number, PendingRpc>();

  constructor(private readonly options: DaemonClientOptions) {
    this.paths = resolveDaemonPaths(options.customStateDir);
  }

  private withSessionContext(
    params: Record<string, unknown>,
    callOpts?: DaemonCallOptions,
  ): Record<string, unknown> {
    const owner =
      (typeof params.callerOwnerId === 'string' && params.callerOwnerId) ||
      callOpts?.callerOwnerId ||
      this.options.callerOwnerId;
    const expectedDriver =
      (typeof params.expectedDriver === 'string' && params.expectedDriver) ||
      this.options.expectedDriver;
    return {
      ...params,
      ...(owner ? { callerOwnerId: owner } : {}),
      ...(expectedDriver ? { expectedDriver } : {}),
    };
  }

  async listTargets(
    driver: string,
    cwd?: string,
    pluginDataDir?: string,
    callOpts?: DaemonCallOptions,
  ): Promise<TargetDescriptor[]> {
    const callerEnv = callOpts?.callerEnv ?? captureSanitizedCallerEnv(process.env);
    return (await this.call(
      'targets.list',
      {
        driver,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(pluginDataDir !== undefined ? { pluginDataDir } : {}),
        callerEnv,
      },
      undefined,
      undefined,
      callOpts?.signal,
    )) as TargetDescriptor[];
  }

  async listSessions(
    includeClosed = false,
    driver?: string,
    callOpts?: DaemonCallOptions,
  ): Promise<SessionSummary[]> {
    const effectiveDriver = driver ?? this.options.expectedDriver;
    return (await this.call(
      'sessions.list',
      this.withSessionContext(
        {
          includeClosed,
          ...(effectiveDriver ? { driver: effectiveDriver } : {}),
        },
        callOpts,
      ),
      undefined,
      undefined,
      callOpts?.signal,
    )) as SessionSummary[];
  }

  async run(input: RunSessionInput): Promise<WaitSnapshot> {
    const { waitSignal, ...rest } = input;
    const payload = this.withSessionContext({
      ...rest,
      callerEnv: input.callerEnv ?? captureSanitizedCallerEnv(process.env),
    });
    return (await this.call(
      'sessions.run',
      payload,
      undefined,
      waitRpcTimeout(input.waitMs, 45_000),
      waitSignal,
    )) as WaitSnapshot;
  }

  async resume(input: ResumeSessionInput): Promise<WaitSnapshot> {
    const { waitSignal, callerEnv, configEnv, ...rest } = input;
    const payload = this.withSessionContext({
      ...(rest as unknown as Record<string, unknown>),
      configEnv: configEnv ?? captureCallerConfigEnv(callerEnv ?? process.env),
    });
    return (await this.call(
      'sessions.resume',
      payload,
      undefined,
      waitRpcTimeout(input.waitMs),
      waitSignal,
    )) as WaitSnapshot;
  }

  async steer(
    sessionId: string,
    message: string,
    callOpts?: DaemonCallOptions,
  ): Promise<{ accepted: boolean; reason?: string; session: SessionSummary }> {
    return (await this.call(
      'sessions.steer',
      this.withSessionContext({ sessionId, message }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as { accepted: boolean; reason?: string; session: SessionSummary };
  }

  async wait(
    sessionId: string,
    waitMs?: number,
    afterSeq?: number,
    callOpts?: DaemonCallOptions,
  ): Promise<WaitSnapshot> {
    return (await this.call(
      'sessions.wait',
      this.withSessionContext({ sessionId, waitMs, afterSeq }, callOpts),
      undefined,
      waitRpcTimeout(waitMs),
      callOpts?.signal,
    )) as WaitSnapshot;
  }

  async peek(
    sessionId: string,
    afterSeq?: number,
    limit?: number,
    callOpts?: PeekCallOptions,
  ): Promise<PeekSessionResult> {
    return (await this.call(
      'sessions.peek',
      this.withSessionContext(
        {
          sessionId,
          afterSeq,
          limit,
          ...(callOpts?.outputOffset !== undefined ? { outputOffset: callOpts.outputOffset } : {}),
          ...(callOpts?.outputLimit !== undefined ? { outputLimit: callOpts.outputLimit } : {}),
          ...(callOpts?.requestId !== undefined ? { requestId: callOpts.requestId } : {}),
          ...(callOpts?.detailsOffset !== undefined
            ? { detailsOffset: callOpts.detailsOffset }
            : {}),
          ...(callOpts?.detailsLimit !== undefined ? { detailsLimit: callOpts.detailsLimit } : {}),
        },
        callOpts,
      ),
      undefined,
      undefined,
      callOpts?.signal,
    )) as PeekSessionResult;
  }

  async respond(input: RespondSessionInput): Promise<WaitSnapshot> {
    const { waitSignal, ...rest } = input;
    return (await this.call(
      'sessions.respond',
      this.withSessionContext(rest as unknown as Record<string, unknown>),
      undefined,
      waitRpcTimeout(input.waitMs),
      waitSignal,
    )) as WaitSnapshot;
  }

  async interrupt(sessionId: string, callOpts?: DaemonCallOptions): Promise<SessionSummary> {
    return (await this.call(
      'sessions.interrupt',
      this.withSessionContext({ sessionId }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as SessionSummary;
  }

  async interruptByOwner(
    ownerConversationId: string,
    autoStart = false,
    driver?: string,
  ): Promise<{ interrupted: string[] }> {
    const effectiveDriver = driver ?? this.options.expectedDriver;
    return (await this.call(
      'sessions.interruptByOwner',
      {
        ownerConversationId,
        ...(effectiveDriver ? { driver: effectiveDriver } : {}),
      },
      autoStart,
      15_000,
    )) as { interrupted: string[] };
  }

  async closeSession(sessionId: string, callOpts?: DaemonCallOptions): Promise<SessionSummary> {
    return (await this.call(
      'sessions.close',
      this.withSessionContext({ sessionId }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as SessionSummary;
  }

  async shutdownDaemon(force = true): Promise<void> {
    await this.call('daemon.shutdown', { force }, false, 10_000).catch(() => {});
    this.disconnect();
  }

  disconnect(): void {
    const sock = this.activeSocket;
    this.activeSocket = undefined;
    sock?.destroy();
  }

  private async call(
    method: string,
    params: Record<string, unknown>,
    autoStart = this.options.autoStart ?? true,
    timeoutMs = this.options.rpcTimeoutMs ?? 60_000,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      throw new Error(`Daemon RPC "${method}" aborted before send`);
    }
    const socket = await this.ensureConnectedSocket(autoStart);
    return this.sendRpcOnSocket(socket, method, params, timeoutMs, signal);
  }

  private sendCancelRpcBestEffort(socket: Socket, targetRequestId: number): void {
    if (socket.destroyed || !socket.writable) return;
    const cancelId = this.nextId++;
    socket.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: cancelId,
        method: 'rpc.cancel',
        params: { requestId: targetRequestId },
      })}\n`,
    );
  }

  private sendRpcOnSocket(
    socket: Socket,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const id = this.nextId++;
    const line = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    if (Buffer.byteLength(line, 'utf8') > MAX_IPC_LINE_BYTES) {
      return Promise.reject(
        new Error(`Daemon RPC "${method}" request exceeded ${MAX_IPC_LINE_BYTES} bytes`),
      );
    }

    return new Promise<unknown>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error(`Daemon RPC "${method}" aborted by caller`));
        return;
      }
      if (socket.destroyed || !socket.writable) {
        reject(new Error(`Daemon IPC socket is closed before sending ${method}`));
        return;
      }

      let cleanupAbort: (() => void) | undefined;
      const removePending = (): PendingRpc | undefined => {
        const entry = this.pendingRpcs.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          entry.cleanupAbort?.();
          this.pendingRpcs.delete(id);
          this.updateSocketRefState();
        }
        return entry;
      };

      const timer = setTimeout(() => {
        if (removePending()) {
          this.sendCancelRpcBestEffort(socket, id);
          reject(new Error(`Daemon RPC "${method}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      if (signal) {
        const onAbort = (): void => {
          const entry = removePending();
          if (entry) {
            this.sendCancelRpcBestEffort(socket, id);
            entry.reject(new Error(`Daemon RPC "${method}" cancelled by caller`));
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      this.pendingRpcs.set(id, { method, timer, cleanupAbort, resolve, reject });
      this.updateSocketRefState();

      socket.write(line, (err) => {
        if (err) {
          removePending()?.reject(err);
        }
      });
    });
  }

  private updateSocketRefState(): void {
    if (!this.activeSocket || this.activeSocket.destroyed) return;
    if (this.pendingRpcs.size > 0) {
      this.activeSocket.ref();
    } else {
      this.activeSocket.unref();
    }
  }

  private attachMultiplexedSocket(socket: Socket): void {
    const failAllPending = (err: Error): void => {
      if (this.activeSocket === socket) {
        this.activeSocket = undefined;
      }
      if (this.pendingRpcs.size === 0) return;
      const entries = [...this.pendingRpcs.values()];
      this.pendingRpcs.clear();
      for (const entry of entries) {
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        entry.reject(err);
      }
    };

    const framer = new NdjsonLineFramer(
      MAX_IPC_LINE_BYTES,
      (rawLine) => {
        const trimmed = rawLine.trim();
        if (!trimmed) return;
        let msg: DaemonRpcResponse;
        try {
          msg = JSON.parse(trimmed) as DaemonRpcResponse;
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;

        if ('error' in msg && msg.id === null) {
          socket.destroy();
          failAllPending(new Error(msg.error.message));
          return;
        }

        const numId = typeof msg.id === 'number' ? msg.id : Number(msg.id);
        const entry = this.pendingRpcs.get(numId);
        if (!entry) return;
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        this.pendingRpcs.delete(numId);
        this.updateSocketRefState();

        if ('error' in msg) {
          entry.reject(new Error(msg.error.message));
        } else {
          entry.resolve(msg.result);
        }
      },
      (err) => {
        socket.destroy();
        failAllPending(err);
      },
    );

    socket.on('data', (chunk: Buffer) => {
      framer.push(chunk);
    });
    socket.on('error', (err) => {
      framer.clear();
      failAllPending(err);
    });
    socket.on('close', () => {
      framer.clear();
      failAllPending(new Error('Daemon closed IPC socket before replying'));
    });

    this.activeSocket = socket;
    this.updateSocketRefState();
  }

  private async ensureConnectedSocket(autoStart: boolean): Promise<Socket> {
    if (this.activeSocket && !this.activeSocket.destroyed && this.activeSocket.writable) {
      return this.activeSocket;
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = (async () => {
      const sock = await this.connectOrSpawn(autoStart);
      this.attachMultiplexedSocket(sock);
      return sock;
    })();

    try {
      return await this.connectingPromise;
    } finally {
      this.connectingPromise = undefined;
    }
  }

  private async connectOrSpawn(autoStart: boolean): Promise<Socket> {
    const firstTry = await this.tryConnectOnce();
    if (firstTry) return firstTry;

    if (!autoStart) {
      throw new Error('Subagent session daemon is not running');
    }

    const connectTimeoutMs = this.options.connectTimeoutMs ?? 8_000;
    let spawnedPid: number | undefined;
    let heldLock = tryAcquireDaemonLock(this.paths.lockFile, connectTimeoutMs);
    try {
      if (heldLock !== undefined) {
        const recheck = await this.tryConnectOnce();
        if (recheck) return recheck;
        spawnedPid = this.spawnDetachedDaemon();
      }

      const deadline = Date.now() + connectTimeoutMs;
      let backoffMs = 40;
      while (Date.now() < deadline) {
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs + 20, 150);

        const sock = await this.tryConnectOnce();
        if (sock) return sock;

        // If an earlier launcher exited before binding the socket, re-attempt acquiring the lock!
        if (heldLock === undefined) {
          heldLock = tryAcquireDaemonLock(this.paths.lockFile, connectTimeoutMs);
          if (heldLock !== undefined) {
            const recheck = await this.tryConnectOnce();
            if (recheck) return recheck;
            spawnedPid = this.spawnDetachedDaemon();
          }
        }

        if (spawnedPid !== undefined && !isPidAlive(spawnedPid)) {
          const logTail = this.readStartupLogTail();
          throw new Error(
            `Subagent session daemon exited during startup${logTail ? `: ${logTail}` : ''}`,
          );
        }
      }
    } finally {
      releaseDaemonLock(heldLock, this.paths.lockFile);
    }

    const logTail = this.readStartupLogTail();
    throw new Error(
      `Timed out waiting for subagent session daemon at ${this.paths.socketPath} (protocol v${DAEMON_PROTOCOL_VERSION})${
        logTail ? `: ${logTail}` : ''
      }`,
    );
  }

  private readStartupLogTail(): string {
    let fd: number | undefined;
    try {
      if (!existsSync(this.paths.startupLogFile)) return '';
      fd = openSync(this.paths.startupLogFile, 'r');
      const st = fstatSync(fd);
      if (st.size <= 0) return '';
      const readLen = Math.min(st.size, 2_048);
      const buf = Buffer.alloc(readLen);
      const bytesRead = readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen));
      return buf.subarray(0, bytesRead).toString('utf8').trim().slice(-1_000);
    } catch {
      return '';
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {}
      }
    }
  }

  private tryConnectOnce(): Promise<Socket | undefined> {
    return new Promise<Socket | undefined>((resolve) => {
      const sock = connect(this.paths.socketPath);
      const timer = setTimeout(() => {
        sock.destroy();
        resolve(undefined);
      }, 600);
      sock.once('connect', () => {
        clearTimeout(timer);
        resolve(sock);
      });
      sock.once('error', () => {
        clearTimeout(timer);
        sock.destroy();
        resolve(undefined);
      });
    });
  }

  private spawnDetachedDaemon(): number | undefined {
    const args = [this.options.daemonEntryScript];
    if (this.options.customStateDir) {
      args.push('--state-dir', this.options.customStateDir);
    }
    const globalConfigPath = resolveGlobalSubagentConfigPath(process.env);
    args.push('--global-config', globalConfigPath);

    let errFd: number | 'ignore' = 'ignore';
    try {
      rmSync(this.paths.startupLogFile, { force: true });
      errFd = openSync(this.paths.startupLogFile, 'w', 0o600);
    } catch {
      errFd = 'ignore';
    }

    try {
      const child = spawn(process.execPath, args, {
        detached: true,
        stdio: ['ignore', 'ignore', errFd],
        windowsHide: true,
        env: buildMinimalSystemEnv(process.env),
      });
      child.unref();
      return child.pid;
    } finally {
      if (typeof errFd === 'number') {
        try {
          closeSync(errFd);
        } catch {}
      }
    }
  }
}

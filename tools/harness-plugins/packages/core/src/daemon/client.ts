import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  rmSync,
} from 'node:fs';
import { connect, type Socket } from 'node:net';
import { resolveGlobalHarnessPluginConfigPath, type GlobalPreferencesPatch } from '../config.js';
import { NdjsonLineFramer } from '../framing/ndjson-framer.js';
import {
  DEFAULT_HOST_WAIT_MS,
  type PeekSessionResult,
  type RespondSessionInput,
  type ResumeSessionInput,
  type RunSessionInput,
} from '../pool/session-pool.js';
import {
  buildMinimalSystemEnv,
  captureCallerConfigEnv,
  captureSanitizedCallerEnv,
} from '../process/env.js';
import type { ConversationDefaultsPatch } from '../state/panel-stores.js';
import type {
  CancelScope,
  ConversationPanelSnapshot,
  GlobalPanelSnapshot,
  ReadTranscriptResult,
  SessionSummary,
  TargetDescriptor,
  TargetModelCatalog,
  WaitSnapshot,
} from '../types.js';
import {
  isLockHolderPidAlive,
  releaseDaemonLock,
  tryAcquireDaemonLock,
  type AcquiredDaemonLock,
} from './lock.js';
import {
  DAEMON_PROTOCOL_VERSION,
  ensureDaemonStateDir,
  MAX_IPC_LINE_BYTES,
  resolveDaemonPaths,
  verifyPosixStateDirBeforeConnect,
  type DaemonPaths,
  type DaemonRpcResponse,
} from './protocol.js';

export { releaseDaemonLock, tryAcquireDaemonLock, type AcquiredDaemonLock };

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
  readonly turnId?: string;
  readonly outputOffset?: number;
  readonly outputLimit?: number;
  readonly requestId?: string;
  readonly detailsOffset?: number;
  readonly detailsLimit?: number;
  readonly origin?: 'mcp' | 'ui';
  readonly waitToken?: string;
  readonly viewToken?: string;
}

interface PendingRpc {
  readonly socket: Socket;
  readonly method: string;
  readonly timer: NodeJS.Timeout;
  readonly cleanupAbort?: () => void;
  resolve(value: unknown): void;
  reject(err: Error): void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  private cachedProcessCallerEnv: Readonly<Record<string, string>> | undefined;
  private cachedProcessConfigEnv: Readonly<Record<string, string>> | undefined;

  constructor(private readonly options: DaemonClientOptions) {
    this.paths = resolveDaemonPaths(options.customStateDir);
  }

  private defaultCallerEnv(explicit?: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
    if (explicit) return explicit;
    if (!this.cachedProcessCallerEnv) {
      this.cachedProcessCallerEnv = captureSanitizedCallerEnv(process.env);
    }
    return this.cachedProcessCallerEnv;
  }

  private defaultConfigEnv(explicit?: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
    if (explicit) return captureCallerConfigEnv(explicit);
    if (!this.cachedProcessConfigEnv) {
      this.cachedProcessConfigEnv = captureCallerConfigEnv(process.env);
    }
    return this.cachedProcessConfigEnv;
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
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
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

  async listNativeSessions(
    driver: string,
    callOpts?: DaemonCallOptions & {
      readonly target?: string;
      readonly cwd?: string;
      readonly cursor?: string;
      readonly pluginDataDir?: string;
    },
  ): Promise<import('../types.js').NativeSessionListPage> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'sessions.listNative',
      this.withSessionContext(
        {
          driver,
          ...(callOpts?.target ? { target: callOpts.target } : {}),
          ...(callOpts?.cwd ? { cwd: callOpts.cwd } : {}),
          ...(callOpts?.cursor ? { cursor: callOpts.cursor } : {}),
          ...(callOpts?.pluginDataDir ? { pluginDataDir: callOpts.pluginDataDir } : {}),
          callerEnv,
        },
        callOpts,
      ),
      undefined,
      20_000,
      callOpts?.signal,
    )) as import('../types.js').NativeSessionListPage;
  }

  async importNativeSession(
    input: {
      readonly driver: string;
      readonly nativeSessionId: string;
      readonly cwd: string;
      readonly target?: string;
      readonly name?: string;
      readonly label?: string;
      readonly runtime?: import('../types.js').RuntimePreference;
      readonly permissionTier?: import('../types.js').PermissionTier;
      readonly pluginDataDir?: string;
    },
    callOpts?: DaemonCallOptions,
  ): Promise<SessionSummary> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'sessions.importNative',
      this.withSessionContext(
        {
          ...input,
          callerEnv,
        },
        callOpts,
      ),
      undefined,
      70_000,
      callOpts?.signal,
    )) as SessionSummary;
  }

  async run(input: RunSessionInput): Promise<WaitSnapshot> {
    const { waitSignal, ...rest } = input;
    const payload = this.withSessionContext({
      ...rest,
      callerEnv: this.defaultCallerEnv(input.callerEnv),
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
    const effectiveCallerEnv = this.defaultCallerEnv(callerEnv);
    const payload = this.withSessionContext({
      ...(rest as unknown as Record<string, unknown>),
      callerEnv: effectiveCallerEnv,
      configEnv: configEnv ?? this.defaultConfigEnv(effectiveCallerEnv),
    });
    return (await this.call(
      'sessions.resume',
      payload,
      undefined,
      waitRpcTimeout(input.waitMs, 45_000),
      waitSignal,
    )) as WaitSnapshot;
  }

  async steer(
    sessionId: string,
    message: string,
    callOpts?: DaemonCallOptions & {
      readonly expectedTurnId?: string;
      readonly origin?: 'parent' | 'ui';
    },
  ): Promise<{
    accepted: boolean;
    reason?: string;
    pendingRequestIds?: readonly string[];
    session: SessionSummary;
  }> {
    return (await this.call(
      'sessions.steer',
      this.withSessionContext(
        {
          sessionId,
          message,
          ...(callOpts?.expectedTurnId ? { expectedTurnId: callOpts.expectedTurnId } : {}),
          ...(callOpts?.origin ? { origin: callOpts.origin } : {}),
        },
        callOpts,
      ),
      undefined,
      15_000,
      callOpts?.signal,
    )) as {
      accepted: boolean;
      reason?: string;
      pendingRequestIds?: readonly string[];
      session: SessionSummary;
    };
  }

  async wait(
    sessionId: string,
    waitMs?: number,
    afterSeq?: number,
    callOpts?: DaemonCallOptions & {
      readonly turnId?: string;
      readonly origin?: 'mcp' | 'ui' | 'observer';
      readonly waitToken?: string;
    },
  ): Promise<WaitSnapshot> {
    const baseParams: Record<string, unknown> = {
      sessionId,
      waitMs,
      afterSeq,
      ...(callOpts?.turnId ? { turnId: callOpts.turnId } : {}),
      ...(callOpts?.origin ? { origin: callOpts.origin } : {}),
      ...(callOpts?.waitToken ? { waitToken: callOpts.waitToken } : {}),
    };
    const useUnscopedRpc =
      !callOpts?.callerOwnerId &&
      (callOpts?.origin === 'observer' || Boolean(callOpts?.waitToken));
    const rpcParams = useUnscopedRpc
      ? {
          ...baseParams,
          ...(this.options.expectedDriver ? { expectedDriver: this.options.expectedDriver } : {}),
        }
      : this.withSessionContext(baseParams, callOpts);
    return (await this.call(
      'sessions.wait',
      rpcParams,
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
    const baseParams: Record<string, unknown> = {
      sessionId,
      afterSeq,
      limit,
      ...(callOpts?.turnId !== undefined ? { turnId: callOpts.turnId } : {}),
      ...(callOpts?.outputOffset !== undefined ? { outputOffset: callOpts.outputOffset } : {}),
      ...(callOpts?.outputLimit !== undefined ? { outputLimit: callOpts.outputLimit } : {}),
      ...(callOpts?.requestId !== undefined ? { requestId: callOpts.requestId } : {}),
      ...(callOpts?.detailsOffset !== undefined
        ? { detailsOffset: callOpts.detailsOffset }
        : {}),
      ...(callOpts?.detailsLimit !== undefined ? { detailsLimit: callOpts.detailsLimit } : {}),
      ...(callOpts?.origin ? { origin: callOpts.origin } : {}),
      ...(callOpts?.waitToken ? { waitToken: callOpts.waitToken } : {}),
      ...(callOpts?.viewToken ? { viewToken: callOpts.viewToken } : {}),
    };
    const useTokenRpc =
      !callOpts?.callerOwnerId && Boolean(callOpts?.waitToken || callOpts?.viewToken);
    const rpcParams = useTokenRpc
      ? {
          ...baseParams,
          ...(this.options.expectedDriver ? { expectedDriver: this.options.expectedDriver } : {}),
        }
      : this.withSessionContext(baseParams, callOpts);
    return (await this.call(
      'sessions.peek',
      rpcParams,
      undefined,
      undefined,
      callOpts?.signal,
    )) as PeekSessionResult;
  }

  async readTranscript(
    sessionId: string,
    afterSeq?: number,
    callOpts?: DaemonCallOptions &
      import('../types.js').ReadTranscriptRequestOptions & {
        readonly viewToken?: string;
      },
  ): Promise<ReadTranscriptResult> {
    const baseParams: Record<string, unknown> = {
      sessionId,
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      ...(callOpts?.scope ? { scope: callOpts.scope } : {}),
      ...(callOpts?.focusTurnId ? { focusTurnId: callOpts.focusTurnId } : {}),
      ...(callOpts?.turnsLimit !== undefined ? { turnsLimit: callOpts.turnsLimit } : {}),
      ...(callOpts?.includeOutputForTurnId
        ? { includeOutputForTurnId: callOpts.includeOutputForTurnId }
        : {}),
      ...(callOpts?.knownTurnsVersion ? { knownTurnsVersion: callOpts.knownTurnsVersion } : {}),
      ...(callOpts?.viewToken ? { viewToken: callOpts.viewToken } : {}),
    };
    const rpcParams =
      callOpts?.viewToken && !callOpts.callerOwnerId
        ? {
            ...baseParams,
            ...(this.options.expectedDriver ? { expectedDriver: this.options.expectedDriver } : {}),
          }
        : this.withSessionContext(baseParams, callOpts);
    return (await this.call(
      'sessions.readTranscript',
      rpcParams,
      undefined,
      15_000,
      callOpts?.signal,
    )) as ReadTranscriptResult;
  }

  async resolvePromptRoots(
    sessionId: string,
    callOpts?: DaemonCallOptions,
  ): Promise<{
    readonly sessionId: string;
    readonly cwd: string;
    readonly additionalDirectories: readonly string[];
  }> {
    return (await this.call(
      'sessions.promptRoots',
      this.withSessionContext({ sessionId }, callOpts),
      undefined,
      10_000,
      callOpts?.signal,
    )) as {
      readonly sessionId: string;
      readonly cwd: string;
      readonly additionalDirectories: readonly string[];
    };
  }

  async focusTranscriptSession(
    driver: string,
    sessionId: string,
    callOpts?: DaemonCallOptions,
  ): Promise<{ readonly ok: boolean; readonly sessionId: string }> {
    return (await this.call(
      'sessions.focusTranscript',
      {
        driver,
        sessionId,
        ...(callOpts?.callerOwnerId ? { callerOwnerId: callOpts.callerOwnerId } : {}),
        ...(this.options.expectedDriver ? { expectedDriver: this.options.expectedDriver } : {}),
      },
      undefined,
      10_000,
      callOpts?.signal,
    )) as { readonly ok: boolean; readonly sessionId: string };
  }

  async getTranscriptViewerBootstrap(
    driver: string,
    options?: {
      readonly callerOwnerId?: string;
      readonly requestedSessionId?: string;
      readonly viewToken?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly sessionId?: string;
    readonly viewToken?: string;
    readonly recentSessions: readonly SessionSummary[];
  }> {
    return (await this.call(
      'sessions.viewerBootstrap',
      {
        driver,
        ...(options?.callerOwnerId ? { callerOwnerId: options.callerOwnerId } : {}),
        ...(options?.requestedSessionId ? { requestedSessionId: options.requestedSessionId } : {}),
        ...(options?.viewToken ? { viewToken: options.viewToken } : {}),
        ...(this.options.expectedDriver ? { expectedDriver: this.options.expectedDriver } : {}),
      },
      undefined,
      10_000,
      options?.signal,
    )) as {
      readonly sessionId?: string;
      readonly viewToken?: string;
      readonly recentSessions: readonly SessionSummary[];
    };
  }

  async acknowledgeWake(
    sessionId: string,
    callOpts?: DaemonCallOptions & {
      readonly turnId?: string;
      readonly lease?: boolean;
      readonly release?: boolean;
    },
  ): Promise<{ ok: boolean; claimed: boolean; turnId?: string }> {
    return (await this.call(
      'sessions.ackWake',
      this.withSessionContext(
        {
          sessionId,
          ...(callOpts?.turnId ? { turnId: callOpts.turnId } : {}),
          ...(callOpts?.lease ? { lease: true } : {}),
          ...(callOpts?.release ? { release: true } : {}),
        },
        callOpts,
      ),
      undefined,
      10_000,
      callOpts?.signal,
    )) as { ok: boolean; claimed: boolean; turnId?: string };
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

  async cancelSession(
    sessionId: string,
    scope: CancelScope = 'session',
    callOpts?: DaemonCallOptions,
  ): Promise<SessionSummary> {
    return (await this.call(
      'sessions.cancel',
      this.withSessionContext({ sessionId, scope }, callOpts),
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

  async getGlobalPanelState(
    driver: string,
    options?: {
      readonly pluginDataDir?: string;
      readonly targetId?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<GlobalPanelSnapshot> {
    const callerEnv = this.defaultCallerEnv(options?.callerEnv);
    return (await this.call(
      'panel.globalState',
      {
        driver,
        ...(options?.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
        ...(options?.targetId ? { targetId: options.targetId } : {}),
        callerEnv,
      },
      undefined,
      20_000,
      options?.signal,
    )) as GlobalPanelSnapshot;
  }

  async getConversationPanelState(
    driver: string,
    options: {
      readonly callerOwnerId: string;
      readonly cwd?: string;
      readonly pluginDataDir?: string;
      readonly targetId?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<ConversationPanelSnapshot> {
    const callerEnv = this.defaultCallerEnv(options.callerEnv);
    return (await this.call(
      'panel.conversationState',
      {
        driver,
        callerOwnerId: options.callerOwnerId,
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
        ...(options.targetId ? { targetId: options.targetId } : {}),
        callerEnv,
      },
      undefined,
      20_000,
      options.signal,
    )) as ConversationPanelSnapshot;
  }

  async setConversationDefaults(
    driver: string,
    patch: ConversationDefaultsPatch,
    options: {
      readonly callerOwnerId: string;
      readonly cwd?: string;
      readonly pluginDataDir?: string;
      readonly targetId?: string;
      readonly changingModel?: boolean;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<ConversationPanelSnapshot> {
    const callerEnv = this.defaultCallerEnv(options.callerEnv);
    return (await this.call(
      'panel.setConversationDefaults',
      {
        driver,
        callerOwnerId: options.callerOwnerId,
        patch,
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
        ...(options.targetId ? { targetId: options.targetId } : {}),
        ...(options.changingModel ? { changingModel: true } : {}),
        callerEnv,
      },
      undefined,
      25_000,
      options.signal,
    )) as ConversationPanelSnapshot;
  }

  async setGlobalPreferences(
    driver: string,
    expectedRevision: string,
    patch: GlobalPreferencesPatch,
    options?: {
      readonly pluginDataDir?: string;
      readonly targetId?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<GlobalPanelSnapshot> {
    const callerEnv = this.defaultCallerEnv(options?.callerEnv);
    return (await this.call(
      'panel.setGlobalPreferences',
      {
        driver,
        expectedRevision,
        patch,
        ...(options?.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
        ...(options?.targetId ? { targetId: options.targetId } : {}),
        callerEnv,
      },
      undefined,
      25_000,
      options?.signal,
    )) as GlobalPanelSnapshot;
  }

  async probeCatalog(
    driver: string,
    options?: {
      readonly targetId?: string;
      readonly cwd?: string;
      readonly pluginDataDir?: string;
      readonly force?: boolean;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<TargetModelCatalog> {
    const callerEnv = this.defaultCallerEnv(options?.callerEnv);
    return (await this.call(
      'panel.probeCatalog',
      {
        driver,
        ...(options?.targetId ? { targetId: options.targetId } : {}),
        ...(options?.cwd ? { cwd: options.cwd } : {}),
        ...(options?.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
        ...(options?.force !== undefined ? { force: options.force } : {}),
        callerEnv,
      },
      undefined,
      45_000,
      options?.signal,
    )) as TargetModelCatalog;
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

      this.pendingRpcs.set(id, { socket, method, timer, cleanupAbort, resolve, reject });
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
    let hasActivePending = false;
    for (const entry of this.pendingRpcs.values()) {
      if (entry.socket === this.activeSocket) {
        hasActivePending = true;
        break;
      }
    }
    if (hasActivePending) {
      this.activeSocket.ref();
    } else {
      this.activeSocket.unref();
    }
  }

  private attachMultiplexedSocket(socket: Socket): void {
    const failSocketPending = (err: Error): void => {
      if (this.activeSocket === socket) {
        this.activeSocket = undefined;
      }
      const matching: Array<[number, PendingRpc]> = [];
      for (const [reqId, entry] of this.pendingRpcs.entries()) {
        if (entry.socket === socket) {
          matching.push([reqId, entry]);
        }
      }
      if (matching.length === 0) return;
      for (const [reqId] of matching) {
        this.pendingRpcs.delete(reqId);
      }
      this.updateSocketRefState();
      for (const [, entry] of matching) {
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
          failSocketPending(new Error(msg.error.message));
          return;
        }

        const numId = typeof msg.id === 'number' ? msg.id : Number(msg.id);
        const entry = this.pendingRpcs.get(numId);
        if (!entry || entry.socket !== socket) return;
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
        failSocketPending(err);
      },
    );

    socket.on('data', (chunk: Buffer) => {
      framer.push(chunk);
    });
    socket.on('error', (err) => {
      framer.clear();
      failSocketPending(err);
    });
    socket.on('close', () => {
      framer.clear();
      failSocketPending(new Error('Daemon closed IPC socket before replying'));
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
    ensureDaemonStateDir(this.paths);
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

        if (heldLock === undefined) {
          heldLock = tryAcquireDaemonLock(this.paths.lockFile, connectTimeoutMs);
          if (heldLock !== undefined) {
            const recheck = await this.tryConnectOnce();
            if (recheck) return recheck;
            spawnedPid = this.spawnDetachedDaemon();
          }
        }

        if (spawnedPid !== undefined && !isLockHolderPidAlive(spawnedPid)) {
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
    let dirReady = false;
    try {
      dirReady = verifyPosixStateDirBeforeConnect(this.paths);
    } catch (err: unknown) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    if (!dirReady) {
      return Promise.resolve(undefined);
    }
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
    const startupConfigPath = resolveGlobalHarnessPluginConfigPath(process.env);
    args.push('--startup-config', startupConfigPath);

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

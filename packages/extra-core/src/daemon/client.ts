import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
} from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import {
  buildMinimalSystemEnv,
  captureSanitizedCallerEnv,
  NdjsonLineFramer,
} from '@hagency/harness-core';
import { resolveGlobalHarnessPluginConfigPath, type GlobalPreferencesPatch } from '../config.js';
import {
  DEFAULT_HOST_WAIT_MS,
  type CreateSideChatInput,
  type GetWorkbenchStateInput,
  type PeekSessionResult,
  type QueryWorkbenchSessionsInput,
  type RespondSessionInput,
  type RunSubagentInput,
  type SendSideChatInput,
  type SendSubagentInput,
  type UpdateSessionChoicesInput,
  type UpdateSessionMetadataPatch,
} from '../pool/session-pool.js';
import {
  AuthorizationError,
  type AuthorizationErrorCode,
  type CallerPrincipalPayload,
} from '../pure/principal.js';
import { WorkspaceFileError } from '../state/workspace-files.js';
import type {
  CancelScope,
  ContextSeedPreview,
  CreateWorkspaceEntryResult,
  DeleteWorkspaceEntryResult,
  ListHostDirectoryResult,
  ListSlashItemsResult,
  ListWorkspaceDirectoryResult,
  NativeSessionListPage,
  PinnedFileRecord,
  QueryWorkbenchSessionsResult,
  ReadTranscriptRequestOptions,
  ReadTranscriptResult,
  ReadWorkspaceFileMode,
  ReadWorkspaceFileResult,
  RegisteredWorkspaceRecord,
  RenameWorkspaceEntryResult,
  RevealWorkspaceEntryResult,
  SearchWorkspaceFilesResult,
  SearchWorkspaceTextInput,
  SearchWorkspaceTextResult,
  SessionRole,
  SessionSummary,
  TargetDescriptor,
  TargetModelCatalog,
  WaitSnapshot,
  WorkbenchEntrypoint,
  WorkbenchPanelSnapshot,
  WorkspaceFileErrorCode,
  WriteWorkspaceFileResult,
} from '../types.js';
import {
  acquireStoreWriterLock,
  isLockHolderPidAlive,
  releaseDaemonLock,
  tryAcquireDaemonLock,
  tryAcquireStoreWriterLockOnce,
  type AcquiredDaemonLock,
} from './lock.js';
import {
  DAEMON_BUILD_SEQUENCE,
  DAEMON_PROTOCOL_VERSION,
  ensureDaemonStateDir,
  getProcessRuntimeBuildId,
  MAX_IPC_LINE_BYTES,
  resolveDaemonPaths,
  shouldClientReplaceDaemon,
  verifyPosixStateDirBeforeConnect,
  type DaemonHelloResult,
  type DaemonPaths,
  type DaemonRpcResponse,
} from './protocol.js';
import { DaemonDrainingError } from './server.js';

export {
  acquireStoreWriterLock,
  DaemonDrainingError,
  releaseDaemonLock,
  tryAcquireDaemonLock,
  tryAcquireStoreWriterLockOnce,
  type AcquiredDaemonLock,
};

export interface DaemonClientOptions {
  readonly daemonEntryScript: string;
  readonly customStateDir?: string;
  readonly defaultPrincipal?: CallerPrincipalPayload;
  readonly connectTimeoutMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly autoStart?: boolean;
  readonly runtimeBuildId?: string;
  readonly buildSequence?: number;
}

export interface DaemonCallOptions {
  readonly principal?: CallerPrincipalPayload;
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

const AUTH_MESSAGE_RE = /^(AUTH_[A-Z_]+): ([\s\S]*)$/;

function decodeRpcError(error: {
  readonly code: number;
  readonly message: string;
  readonly data?: {
    readonly authErrorCode?: string;
    readonly daemonErrorCode?: string;
    readonly workspaceFileErrorCode?: string;
    readonly workspaceFileErrorDetails?: Readonly<Record<string, unknown>>;
  };
}): Error {
  if (error.data?.daemonErrorCode === 'DAEMON_DRAINING') {
    return new DaemonDrainingError(error.message);
  }
  const explicitCode = error.data?.authErrorCode as AuthorizationErrorCode | undefined;
  const matched = AUTH_MESSAGE_RE.exec(error.message);
  if (explicitCode) {
    const cleanBody = matched && matched[1] === explicitCode ? matched[2]! : error.message;
    return new AuthorizationError(explicitCode, cleanBody);
  }
  if (matched) {
    return new AuthorizationError(matched[1] as AuthorizationErrorCode, matched[2]!);
  }
  const fileCode = error.data?.workspaceFileErrorCode as WorkspaceFileErrorCode | undefined;
  if (fileCode) {
    const prefix = `${fileCode}: `;
    const cleanBody = error.message.startsWith(prefix)
      ? error.message.slice(prefix.length)
      : error.message;
    return new WorkspaceFileError(fileCode, cleanBody, error.data?.workspaceFileErrorDetails);
  }
  return new Error(error.message);
}

export class DaemonClient {
  private readonly paths: DaemonPaths;
  private readonly fallbackPrincipal: CallerPrincipalPayload;
  private expectedRuntimeBuildId: string | undefined;
  private readonly expectedBuildSequence: number;
  private nextId = 1;
  private activeSocket: Socket | undefined;
  private connectingPromise: Promise<Socket> | undefined;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private cachedProcessCallerEnv: Readonly<Record<string, string>> | undefined;
  private legacyPendingShutdownSocket: Socket | undefined;

  constructor(private readonly options: DaemonClientOptions) {
    this.paths = resolveDaemonPaths(options.customStateDir);
    this.expectedRuntimeBuildId = options.runtimeBuildId;
    this.expectedBuildSequence = options.buildSequence ?? DAEMON_BUILD_SEQUENCE;
    this.fallbackPrincipal = options.defaultPrincipal ?? {
      kind: 'mcp_model',
      ownerConversationId: `ipc-client-${randomUUID()}`,
      uiNegotiated: false,
    };
  }

  private getExpectedRuntimeBuildId(): string {
    this.expectedRuntimeBuildId ??= getProcessRuntimeBuildId();
    return this.expectedRuntimeBuildId;
  }

  private defaultCallerEnv(
    explicit?: Readonly<Record<string, string>>,
  ): Readonly<Record<string, string>> {
    if (explicit) return explicit;
    if (!this.cachedProcessCallerEnv) {
      this.cachedProcessCallerEnv = captureSanitizedCallerEnv(process.env);
    }
    return this.cachedProcessCallerEnv;
  }

  private withPrincipal(
    params: Record<string, unknown>,
    callOpts?: DaemonCallOptions,
  ): Record<string, unknown> {
    return {
      ...params,
      principal: callOpts?.principal ?? this.fallbackPrincipal,
    };
  }

  async hello(autoStart = false): Promise<DaemonHelloResult> {
    return (await this.call('daemon.hello', {}, autoStart, 5_000)) as DaemonHelloResult;
  }

  private buildLifecycleParams(targetBuildId = this.getExpectedRuntimeBuildId()): {
    readonly targetBuildId: string;
    readonly targetBuildSequence: number;
  } {
    return {
      targetBuildId,
      targetBuildSequence: this.expectedBuildSequence,
    };
  }

  async beginDrain(): Promise<{
    readonly draining: boolean;
    readonly activeSessions: number;
    readonly runtimeBuildId: string;
    readonly daemonInstanceId: string;
  }> {
    return (await this.call(
      'daemon.beginDrain',
      this.buildLifecycleParams(),
      false,
      5_000,
    )) as {
      readonly draining: boolean;
      readonly activeSessions: number;
      readonly runtimeBuildId: string;
      readonly daemonInstanceId: string;
    };
  }

  async listAgents(
    options?: DaemonCallOptions & {
      readonly cwd?: string;
      readonly pluginDataDir?: string;
    },
  ): Promise<TargetDescriptor[]> {
    const callerEnv = this.defaultCallerEnv(options?.callerEnv);
    return (await this.call(
      'agents.list',
      this.withPrincipal(
        {
          ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
          ...(options?.pluginDataDir !== undefined ? { pluginDataDir: options.pluginDataDir } : {}),
          callerEnv,
        },
        options,
      ),
      undefined,
      20_000,
      options?.signal,
    )) as TargetDescriptor[];
  }

  async listSessions(
    options?: DaemonCallOptions & {
      readonly role?: SessionRole;
      readonly includeClosed?: boolean;
    },
  ): Promise<SessionSummary[]> {
    return (await this.call(
      'sessions.list',
      this.withPrincipal(
        {
          ...(options?.role ? { role: options.role } : {}),
          ...(options?.includeClosed !== undefined
            ? { includeClosed: options.includeClosed }
            : {}),
        },
        options,
      ),
      undefined,
      15_000,
      options?.signal,
    )) as SessionSummary[];
  }

  async listSessionsPaginated(
    options?: DaemonCallOptions & {
      readonly role?: SessionRole;
      readonly includeClosed?: boolean;
      readonly includeArchived?: boolean;
      readonly offset?: number;
      readonly limit?: number;
    },
  ): Promise<{
    readonly sessions: readonly SessionSummary[];
    readonly hasMore: boolean;
    readonly nextOffset?: number;
  }> {
    return (await this.call(
      'sessions.listPaginated',
      this.withPrincipal(
        {
          ...(options?.role ? { role: options.role } : {}),
          ...(options?.includeClosed !== undefined
            ? { includeClosed: options.includeClosed }
            : {}),
          ...(options?.includeArchived !== undefined
            ? { includeArchived: options.includeArchived }
            : {}),
          ...(options?.offset !== undefined ? { offset: options.offset } : {}),
          ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        },
        options,
      ),
      undefined,
      15_000,
      options?.signal,
    )) as {
      readonly sessions: readonly SessionSummary[];
      readonly hasMore: boolean;
      readonly nextOffset?: number;
    };
  }

  async listNativeSessions(
    options?: DaemonCallOptions & {
      readonly agent?: string;
      readonly cwd?: string;
      readonly cursor?: string;
      readonly includeDeleted?: boolean;
      readonly pluginDataDir?: string;
    },
  ): Promise<NativeSessionListPage> {
    const callerEnv = this.defaultCallerEnv(options?.callerEnv);
    return (await this.call(
      'sessions.listNative',
      this.withPrincipal(
        {
          ...(options?.agent ? { agent: options.agent } : {}),
          ...(options?.cwd ? { cwd: options.cwd } : {}),
          ...(options?.cursor ? { cursor: options.cursor } : {}),
          ...(options?.includeDeleted !== undefined
            ? { includeDeleted: options.includeDeleted }
            : {}),
          ...(options?.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
          callerEnv,
        },
        options,
      ),
      undefined,
      25_000,
      options?.signal,
    )) as NativeSessionListPage;
  }

  async importNativeSession(
    input: {
      readonly role?: SessionRole;
      readonly agent: string;
      readonly nativeSessionId: string;
      readonly cwd: string;
      readonly name?: string;
      readonly label?: string;
      readonly title?: string;
      readonly includeDeleted?: boolean;
      readonly runtime?: import('../types.js').RuntimePreference;
      readonly permissionTier?: import('../types.js').PermissionTier;
      readonly pluginDataDir?: string;
    },
    callOpts?: DaemonCallOptions,
  ): Promise<SessionSummary> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'sessions.importNative',
      this.withPrincipal(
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

  async runSubagent(
    input: RunSubagentInput,
    callOpts?: DaemonCallOptions,
  ): Promise<WaitSnapshot> {
    const { waitSignal, ...rest } = input;
    return (await this.call(
      'sessions.runSubagent',
      this.withPrincipal(
        {
          ...rest,
          callerEnv: this.defaultCallerEnv(input.callerEnv ?? callOpts?.callerEnv),
        },
        callOpts,
      ),
      undefined,
      waitRpcTimeout(input.waitMs, 45_000),
      waitSignal ?? callOpts?.signal,
    )) as WaitSnapshot;
  }

  async sendSubagent(
    input: SendSubagentInput,
    callOpts?: DaemonCallOptions,
  ): Promise<WaitSnapshot> {
    const { waitSignal, ...rest } = input;
    return (await this.call(
      'sessions.sendSubagent',
      this.withPrincipal(
        {
          ...rest,
          callerEnv: this.defaultCallerEnv(input.callerEnv ?? callOpts?.callerEnv),
        },
        callOpts,
      ),
      undefined,
      waitRpcTimeout(input.waitMs, 45_000),
      waitSignal ?? callOpts?.signal,
    )) as WaitSnapshot;
  }

  async createSideChat(
    input: CreateSideChatInput,
    callOpts?: DaemonCallOptions,
  ): Promise<SessionSummary> {
    return (await this.call(
      'sessions.createSideChat',
      this.withPrincipal(
        {
          ...input,
          callerEnv: this.defaultCallerEnv(input.callerEnv ?? callOpts?.callerEnv),
        },
        callOpts,
      ),
      undefined,
      30_000,
      callOpts?.signal,
    )) as SessionSummary;
  }

  async sendSideChat(
    input: SendSideChatInput,
    callOpts?: DaemonCallOptions,
  ): Promise<WaitSnapshot> {
    const { waitSignal, ...rest } = input;
    return (await this.call(
      'sessions.sendSideChat',
      this.withPrincipal(
        {
          ...rest,
          callerEnv: this.defaultCallerEnv(input.callerEnv ?? callOpts?.callerEnv),
        },
        callOpts,
      ),
      undefined,
      waitRpcTimeout(input.waitMs, 45_000),
      waitSignal ?? callOpts?.signal,
    )) as WaitSnapshot;
  }

  async updateSessionChoices(
    input: UpdateSessionChoicesInput,
    callOpts?: DaemonCallOptions,
  ): Promise<SessionSummary> {
    return (await this.call(
      'sessions.updateChoices',
      this.withPrincipal(
        {
          ...input,
          callerEnv: this.defaultCallerEnv(input.callerEnv ?? callOpts?.callerEnv),
        },
        callOpts,
      ),
      undefined,
      25_000,
      callOpts?.signal,
    )) as SessionSummary;
  }

  async updateSessionMetadata(
    sessionId: string,
    patch: UpdateSessionMetadataPatch,
    callOpts?: DaemonCallOptions,
  ): Promise<SessionSummary> {
    return (await this.call(
      'sessions.updateMetadata',
      this.withPrincipal({ sessionId, patch }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as SessionSummary;
  }

  async steer(
    sessionId: string,
    message: string,
    callOpts?: DaemonCallOptions & {
      readonly expectedTurnId?: string;
      readonly includeTranscriptAfterSeq?: number;
    },
  ): Promise<{
    readonly accepted: boolean;
    readonly reason?: string;
    readonly pendingRequestIds?: readonly string[];
    readonly session: SessionSummary;
    readonly transcript?: ReadTranscriptResult;
  }> {
    return (await this.call(
      'sessions.steer',
      this.withPrincipal(
        {
          sessionId,
          message,
          ...(callOpts?.expectedTurnId ? { expectedTurnId: callOpts.expectedTurnId } : {}),
          ...(callOpts?.includeTranscriptAfterSeq !== undefined
            ? { includeTranscriptAfterSeq: callOpts.includeTranscriptAfterSeq }
            : {}),
        },
        callOpts,
      ),
      undefined,
      15_000,
      callOpts?.signal,
    )) as {
      readonly accepted: boolean;
      readonly reason?: string;
      readonly pendingRequestIds?: readonly string[];
      readonly session: SessionSummary;
      readonly transcript?: ReadTranscriptResult;
    };
  }

  async wait(
    sessionId: string,
    waitMs?: number,
    callOpts?: DaemonCallOptions & { readonly turnId?: string },
  ): Promise<WaitSnapshot> {
    return (await this.call(
      'sessions.wait',
      this.withPrincipal(
        {
          sessionId,
          ...(waitMs !== undefined ? { waitMs } : {}),
          ...(callOpts?.turnId ? { turnId: callOpts.turnId } : {}),
        },
        callOpts,
      ),
      undefined,
      waitRpcTimeout(waitMs),
      callOpts?.signal,
    )) as WaitSnapshot;
  }

  async respond(
    input: RespondSessionInput,
    callOpts?: DaemonCallOptions,
  ): Promise<WaitSnapshot> {
    const { waitSignal, ...rest } = input;
    return (await this.call(
      'sessions.respond',
      this.withPrincipal(rest as unknown as Record<string, unknown>, callOpts),
      undefined,
      waitRpcTimeout(input.waitMs),
      waitSignal ?? callOpts?.signal,
    )) as WaitSnapshot;
  }

  async peek(
    sessionId: string,
    callOpts?: PeekCallOptions,
  ): Promise<PeekSessionResult> {
    return (await this.call(
      'sessions.peek',
      this.withPrincipal(
        {
          sessionId,
          ...(callOpts?.turnId !== undefined ? { turnId: callOpts.turnId } : {}),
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
      20_000,
      callOpts?.signal,
    )) as PeekSessionResult;
  }

  async readTranscript(
    sessionId: string,
    afterSeq?: number,
    callOpts?: DaemonCallOptions & ReadTranscriptRequestOptions,
  ): Promise<ReadTranscriptResult> {
    return (await this.call(
      'sessions.readTranscript',
      this.withPrincipal(
        {
          sessionId,
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          ...(callOpts?.scope ? { scope: callOpts.scope } : {}),
          ...(callOpts?.focusTurnId ? { focusTurnId: callOpts.focusTurnId } : {}),
          ...(callOpts?.turnsLimit !== undefined ? { turnsLimit: callOpts.turnsLimit } : {}),
          ...(callOpts?.includeOutputForTurnId
            ? { includeOutputForTurnId: callOpts.includeOutputForTurnId }
            : {}),
          ...(callOpts?.knownBaseline ? { knownBaseline: callOpts.knownBaseline } : {}),
          ...(callOpts?.knownCommandsRevision !== undefined
            ? { knownCommandsRevision: callOpts.knownCommandsRevision }
            : {}),
          ...(callOpts?.waitMs !== undefined ? { waitMs: callOpts.waitMs } : {}),
        },
        callOpts,
      ),
      undefined,
      waitRpcTimeout(callOpts?.waitMs, 15_000),
      callOpts?.signal,
    )) as ReadTranscriptResult;
  }

  async readTurnOutput(
    sessionId: string,
    turnId: string,
    byteOffset = 0,
    maxBytes?: number,
    callOpts?: DaemonCallOptions,
  ): Promise<{
    readonly turnId: string;
    readonly slice: string;
    readonly offset: number;
    readonly byteOffset: number;
    readonly nextByteOffset: number;
    readonly totalBytes: number;
    readonly totalChars: number;
    readonly truncated: boolean;
  }> {
    return (await this.call(
      'sessions.readTurnOutput',
      this.withPrincipal(
        {
          sessionId,
          turnId,
          byteOffset,
          ...(maxBytes !== undefined ? { maxBytes } : {}),
        },
        callOpts,
      ),
      undefined,
      15_000,
      callOpts?.signal,
    )) as {
      readonly turnId: string;
      readonly slice: string;
      readonly offset: number;
      readonly byteOffset: number;
      readonly nextByteOffset: number;
      readonly totalBytes: number;
      readonly totalChars: number;
      readonly truncated: boolean;
    };
  }

  async resolvePromptRoots(
    sessionId: string,
    callOpts?: DaemonCallOptions & { readonly expectedRole?: SessionRole },
  ): Promise<{
    readonly sessionId: string;
    readonly cwd: string;
    readonly additionalDirectories: readonly string[];
  }> {
    return (await this.call(
      'sessions.promptRoots',
      this.withPrincipal(
        {
          sessionId,
          ...(callOpts?.expectedRole ? { expectedRole: callOpts.expectedRole } : {}),
        },
        callOpts,
      ),
      undefined,
      10_000,
      callOpts?.signal,
    )) as {
      readonly sessionId: string;
      readonly cwd: string;
      readonly additionalDirectories: readonly string[];
    };
  }

  async cancelSession(
    sessionId: string,
    scope: CancelScope = 'session',
    callOpts?: DaemonCallOptions & {
      readonly expectedTurnId?: string;
      readonly promoteKeepOpen?: boolean;
    },
  ): Promise<SessionSummary> {
    return (await this.call(
      'sessions.cancel',
      this.withPrincipal(
        {
          sessionId,
          scope,
          ...(callOpts?.expectedTurnId ? { expectedTurnId: callOpts.expectedTurnId } : {}),
          ...(callOpts?.promoteKeepOpen !== undefined
            ? { promoteKeepOpen: callOpts.promoteKeepOpen }
            : {}),
        },
        callOpts,
      ),
      undefined,
      15_000,
      callOpts?.signal,
    )) as SessionSummary;
  }

  async deleteSession(
    sessionId: string,
    callOpts?: DaemonCallOptions,
  ): Promise<{ readonly deleted: boolean; readonly sessionId: string; readonly stateRevision: number }> {
    return (await this.call(
      'sessions.delete',
      this.withPrincipal({ sessionId }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as { readonly deleted: boolean; readonly sessionId: string; readonly stateRevision: number };
  }

  async interruptByOwner(
    ownerConversationId: string,
    autoStart = false,
  ): Promise<{ readonly interruptedCount: number }> {
    return (await this.call(
      'sessions.interruptByOwner',
      {
        principal: {
          kind: 'owner_interrupt',
          ownerConversationId,
        } satisfies CallerPrincipalPayload,
      },
      autoStart,
      15_000,
    )) as { readonly interruptedCount: number };
  }

  async focusTranscriptSession(
    sessionId: string,
    callOpts?: DaemonCallOptions,
  ): Promise<{ readonly ok: boolean; readonly sessionId: string }> {
    return (await this.call(
      'sessions.focusTranscript',
      this.withPrincipal({ sessionId }, callOpts),
      undefined,
      10_000,
      callOpts?.signal,
    )) as { readonly ok: boolean; readonly sessionId: string };
  }

  async getFocusedSession(
    callOpts?: DaemonCallOptions,
  ): Promise<{ readonly sessionId?: string }> {
    return (await this.call(
      'sessions.getFocusedSession',
      this.withPrincipal({}, callOpts),
      undefined,
      10_000,
      callOpts?.signal,
    )) as { readonly sessionId?: string };
  }

  async acknowledgeWake(
    sessionId: string,
    mode: 'claim' | 'confirm',
    callOpts?: DaemonCallOptions & { readonly turnId?: string },
  ): Promise<{ readonly claimed?: boolean; readonly cleared?: boolean }> {
    return (await this.call(
      'sessions.ackWake',
      this.withPrincipal(
        {
          sessionId,
          mode,
          ...(callOpts?.turnId ? { turnId: callOpts.turnId } : {}),
        },
        callOpts,
      ),
      undefined,
      10_000,
      callOpts?.signal,
    )) as { readonly claimed?: boolean; readonly cleared?: boolean };
  }

  async dismissStaleWake(
    sessionId: string,
    callOpts?: DaemonCallOptions,
  ): Promise<{ readonly dismissed: boolean; readonly stateRevision: number }> {
    return (await this.call(
      'sessions.dismissStaleWake',
      this.withPrincipal({ sessionId }, callOpts),
      undefined,
      10_000,
      callOpts?.signal,
    )) as { readonly dismissed: boolean; readonly stateRevision: number };
  }

  async previewPeerSessionContext(
    sourceSessionId: string,
    callOpts?: DaemonCallOptions,
  ): Promise<ContextSeedPreview> {
    return (await this.call(
      'sessions.previewPeerContext',
      this.withPrincipal({ sourceSessionId }, callOpts),
      undefined,
      10_000,
      callOpts?.signal,
    )) as ContextSeedPreview;
  }

  async getWorkbenchState(
    input: GetWorkbenchStateInput = {},
    callOpts?: DaemonCallOptions,
  ): Promise<WorkbenchPanelSnapshot> {
    const callerEnv = this.defaultCallerEnv(input.callerEnv ?? callOpts?.callerEnv);
    return (await this.call(
      'panel.getWorkbenchState',
      this.withPrincipal(
        {
          ...input,
          callerEnv,
        },
        callOpts,
      ),
      undefined,
      20_000,
      callOpts?.signal,
    )) as WorkbenchPanelSnapshot;
  }

  async queryWorkbenchSessions(
    input: QueryWorkbenchSessionsInput = {},
    callOpts?: DaemonCallOptions,
  ): Promise<QueryWorkbenchSessionsResult> {
    return (await this.call(
      'panel.queryWorkbenchSessions',
      this.withPrincipal({ ...input }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as QueryWorkbenchSessionsResult;
  }

  async listDirectory(
    input: { readonly path?: string; readonly showHidden?: boolean } = {},
    callOpts?: DaemonCallOptions,
  ): Promise<ListHostDirectoryResult> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'fs.listDirectory',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as ListHostDirectoryResult;
  }

  async createDirectory(
    input: { readonly parentPath: string; readonly name: string },
    callOpts?: DaemonCallOptions,
  ): Promise<{ readonly path: string; readonly name: string }> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'fs.createDirectory',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as { readonly path: string; readonly name: string };
  }

  async searchWorkspaceFiles(
    input: {
      readonly sessionId?: string;
      readonly cwd?: string;
      readonly query?: string;
      readonly limit?: number;
      readonly includeHidden?: boolean;
      readonly respectGitignore?: boolean;
      readonly excludeRules?: readonly string[];
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
    },
    callOpts?: DaemonCallOptions,
  ): Promise<SearchWorkspaceFilesResult> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'workspaces.searchFiles',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      10_000,
      callOpts?.signal,
    )) as SearchWorkspaceFilesResult;
  }

  async searchWorkspaceText(
    input: SearchWorkspaceTextInput,
    callOpts?: DaemonCallOptions,
  ): Promise<SearchWorkspaceTextResult> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'workspaces.searchText',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      10_000,
      callOpts?.signal,
    )) as SearchWorkspaceTextResult;
  }

  async listWorkspaceDirectory(
    input: {
      readonly cwd: string;
      readonly relativePath?: string;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
    },
    callOpts?: DaemonCallOptions,
  ): Promise<ListWorkspaceDirectoryResult> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'workspaces.listDirectory',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as ListWorkspaceDirectoryResult;
  }

  async readWorkspaceFile(
    input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly mode?: ReadWorkspaceFileMode;
      readonly offset?: number;
      readonly maxBytes?: number;
      readonly expectedVersion?: string;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
    },
    callOpts?: DaemonCallOptions,
  ): Promise<ReadWorkspaceFileResult> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'workspaces.readFile',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as ReadWorkspaceFileResult;
  }

  async writeWorkspaceFile(
    input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly content: string;
      readonly expectedSha256?: string;
      readonly force?: boolean;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
    },
    callOpts?: DaemonCallOptions,
  ): Promise<WriteWorkspaceFileResult> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'workspaces.writeFile',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as WriteWorkspaceFileResult;
  }

  async createWorkspaceFile(
    input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly content?: string;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
    },
    callOpts?: DaemonCallOptions,
  ): Promise<CreateWorkspaceEntryResult> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'workspaces.createFile',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as CreateWorkspaceEntryResult;
  }

  async createWorkspaceDirectory(
    input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
    },
    callOpts?: DaemonCallOptions,
  ): Promise<CreateWorkspaceEntryResult> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'workspaces.createDirectory',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as CreateWorkspaceEntryResult;
  }

  async renameWorkspaceEntry(
    input: {
      readonly cwd: string;
      readonly oldRelativePath: string;
      readonly newRelativePath: string;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
    },
    callOpts?: DaemonCallOptions,
  ): Promise<RenameWorkspaceEntryResult> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'workspaces.renameEntry',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as RenameWorkspaceEntryResult;
  }

  async revealWorkspaceEntryInFileManager(
    input: {
      readonly cwd: string;
      readonly relativePath?: string;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
    },
    callOpts?: DaemonCallOptions,
  ): Promise<RevealWorkspaceEntryResult> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'workspaces.revealInFileManager',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as RevealWorkspaceEntryResult;
  }

  async deleteWorkspaceEntry(
    input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly permanent: boolean;
      readonly linkOnly?: boolean;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
    },
    callOpts?: DaemonCallOptions,
  ): Promise<DeleteWorkspaceEntryResult> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'workspaces.deleteEntry',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      30_000,
      callOpts?.signal,
    )) as DeleteWorkspaceEntryResult;
  }

  async updatePinnedFile(
    input: {
      readonly workspaceCwd: string;
      readonly relativePath: string;
      readonly pinned: boolean;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir: string;
    },
    callOpts?: DaemonCallOptions,
  ): Promise<{
    readonly pinned: boolean;
    readonly record?: PinnedFileRecord;
    readonly pinnedFiles: readonly PinnedFileRecord[];
    readonly stateRevision: number;
  }> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'workspaces.updatePinnedFile',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as {
      readonly pinned: boolean;
      readonly record?: PinnedFileRecord;
      readonly pinnedFiles: readonly PinnedFileRecord[];
      readonly stateRevision: number;
    };
  }

  async listSlashItems(
    input: {
      readonly sessionId?: string;
      readonly cwd?: string;
      readonly agentId?: string;
      readonly query?: string;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
    },
    callOpts?: DaemonCallOptions,
  ): Promise<ListSlashItemsResult> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'workspaces.listSlashItems',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      20_000,
      callOpts?.signal,
    )) as ListSlashItemsResult;
  }

  async registerWorkspace(
    input: { readonly path: string; readonly pluginDataDir: string },
    callOpts?: DaemonCallOptions,
  ): Promise<{ readonly workspace: RegisteredWorkspaceRecord; readonly stateRevision: number }> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'workspaces.register',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as { readonly workspace: RegisteredWorkspaceRecord; readonly stateRevision: number };
  }

  async hideWorkspace(
    input: { readonly path: string; readonly pluginDataDir: string },
    callOpts?: DaemonCallOptions,
  ): Promise<{ readonly workspace: RegisteredWorkspaceRecord; readonly stateRevision: number }> {
    const callerEnv = this.defaultCallerEnv(callOpts?.callerEnv);
    return (await this.call(
      'workspaces.hide',
      this.withPrincipal({ ...input, callerEnv }, callOpts),
      undefined,
      15_000,
      callOpts?.signal,
    )) as { readonly workspace: RegisteredWorkspaceRecord; readonly stateRevision: number };
  }

  async ackDelivery(
    sessionId: string,
    callOpts?: DaemonCallOptions & { readonly turnId?: string },
  ): Promise<{ readonly ok: boolean; readonly turnId?: string }> {
    return (await this.call(
      'sessions.ackDelivery',
      this.withPrincipal(
        {
          sessionId,
          ...(callOpts?.turnId ? { turnId: callOpts.turnId } : {}),
        },
        callOpts,
      ),
      undefined,
      10_000,
      callOpts?.signal,
    )) as { readonly ok: boolean; readonly turnId?: string };
  }

  async setGlobalPreferences(
    patch: GlobalPreferencesPatch,
    options?: DaemonCallOptions & {
      readonly entrypoint?: WorkbenchEntrypoint;
      readonly agentId?: string;
      readonly cwd?: string;
      readonly includeSubagents?: boolean;
      readonly mainContextPreview?: ContextSeedPreview;
      readonly pluginDataDir?: string;
    },
  ): Promise<WorkbenchPanelSnapshot> {
    const callerEnv = this.defaultCallerEnv(options?.callerEnv);
    return (await this.call(
      'panel.setGlobalPreferences',
      this.withPrincipal(
        {
          patch,
          ...(options?.entrypoint ? { entrypoint: options.entrypoint } : {}),
          ...(options?.agentId ? { agentId: options.agentId } : {}),
          ...(options?.cwd ? { cwd: options.cwd } : {}),
          ...(options?.includeSubagents !== undefined
            ? { includeSubagents: options.includeSubagents }
            : {}),
          ...(options?.mainContextPreview
            ? { mainContextPreview: options.mainContextPreview }
            : {}),
          ...(options?.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
          callerEnv,
        },
        options,
      ),
      undefined,
      25_000,
      options?.signal,
    )) as WorkbenchPanelSnapshot;
  }

  async probeCatalog(
    agentId: string,
    options?: DaemonCallOptions & {
      readonly cwd?: string;
      readonly pluginDataDir?: string;
      readonly force?: boolean;
    },
  ): Promise<TargetModelCatalog> {
    const callerEnv = this.defaultCallerEnv(options?.callerEnv);
    return (await this.call(
      'panel.probeCatalog',
      this.withPrincipal(
        {
          agentId,
          ...(options?.cwd ? { cwd: options.cwd } : {}),
          ...(options?.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
          ...(options?.force !== undefined ? { force: options.force } : {}),
          callerEnv,
        },
        options,
      ),
      undefined,
      45_000,
      options?.signal,
    )) as TargetModelCatalog;
  }

  private readLockHolderPid(lockFilePath: string): number | undefined {
    try {
      const raw = readFileSync(lockFilePath, 'utf8').trim();
      if (!raw) return undefined;
      const parsed = JSON.parse(raw) as { pid?: unknown };
      return typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0
        ? parsed.pid
        : undefined;
    } catch {
      return undefined;
    }
  }

  async shutdownDaemon(force = true): Promise<void> {
    const holderPid =
      this.readLockHolderPid(this.paths.storeWriterLockFile) ??
      this.readLockHolderPid(this.paths.lockFile);
    await this.call(
      'daemon.shutdown',
      { force, ...this.buildLifecycleParams() },
      false,
      10_000,
    ).catch(() => {});
    this.disconnect();

    const waitDeadline = Date.now() + 5_000;
    while (Date.now() < waitDeadline) {
      const lockGone = !existsSync(this.paths.storeWriterLockFile);
      const pidDead =
        holderPid === undefined ||
        holderPid === process.pid ||
        !isLockHolderPidAlive(holderPid);
      if (lockGone && pidDead) {
        break;
      }
      await sleep(25);
    }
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
    const bypassBuildHandover =
      !autoStart ||
      method === 'daemon.hello' ||
      method === 'daemon.shutdown' ||
      method === 'daemon.beginDrain';
    const deadline = Date.now() + timeoutMs;

    while (true) {
      const socket = await this.ensureConnectedSocket(autoStart, !bypassBuildHandover);
      try {
        const remaining = Math.max(1_000, deadline - Date.now());
        const res = await this.sendRpcOnSocket(socket, method, params, remaining, signal);
        if (!bypassBuildHandover && this.legacyPendingShutdownSocket === socket) {
          void this.pollLegacyDaemonIdleShutdown(socket);
        }
        return res;
      } catch (err: unknown) {
        if (
          !bypassBuildHandover &&
          err instanceof DaemonDrainingError &&
          !signal?.aborted &&
          Date.now() + 100 < deadline
        ) {
          this.disconnect();
          await this.waitForOldDrainingDaemonExit(Math.min(deadline - Date.now(), 15_000), signal);
          continue;
        }
        throw err;
      }
    }
  }

  private async pollLegacyDaemonIdleShutdown(socket: Socket): Promise<void> {
    if (socket.destroyed || !socket.writable) return;
    try {
      const h = (await this.sendRpcOnSocket(socket, 'daemon.hello', {}, 2_000)) as Partial<DaemonHelloResult>;
      if (typeof h?.activeSessions === 'number' && h.activeSessions === 0) {
        await this.sendRpcOnSocket(
          socket,
          'daemon.shutdown',
          { force: false, ...this.buildLifecycleParams() },
          2_000,
        ).catch(() => {});
        if (this.activeSocket === socket) {
          this.disconnect();
        }
      }
    } catch {
      // Socket already closed
    }
  }

  private async waitForOldDrainingDaemonExit(
    maxWaitMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const waitDeadline = Date.now() + Math.max(50, maxWaitMs);
    while (Date.now() < waitDeadline) {
      if (signal?.aborted) {
        throw new Error('Aborted while waiting for draining daemon to finish active sessions');
      }
      const probe = await this.tryConnectOnce();
      if (!probe) {
        return;
      }
      try {
        this.attachMultiplexedSocket(probe);
        const h = (await this.sendRpcOnSocket(
          probe,
          'daemon.hello',
          {},
          1_500,
          signal,
        )) as Partial<DaemonHelloResult>;
        const shouldReplace = shouldClientReplaceDaemon(
          h,
          this.getExpectedRuntimeBuildId(),
          this.expectedBuildSequence,
          DAEMON_PROTOCOL_VERSION,
        );
        if (!shouldReplace && !h.draining) {
          return;
        }
        if (typeof h.activeSessions === 'number' && h.activeSessions === 0) {
          await this.sendRpcOnSocket(
            probe,
            'daemon.shutdown',
            { force: false, ...this.buildLifecycleParams() },
            1_500,
          ).catch(() => {});
        } else if (shouldReplace && !h.draining) {
          await this.sendRpcOnSocket(
            probe,
            'daemon.beginDrain',
            this.buildLifecycleParams(),
            1_500,
          ).catch(() => {});
        }
      } catch {
        // Old daemon closed while probing
      } finally {
        if (this.activeSocket === probe) {
          this.disconnect();
        } else {
          probe.destroy();
        }
      }
      await sleep(50);
    }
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
          failSocketPending(decodeRpcError(msg.error));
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
          entry.reject(decodeRpcError(msg.error));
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

  private async ensureConnectedSocket(
    autoStart: boolean,
    negotiateRuntimeBuild = false,
  ): Promise<Socket> {
    if (this.activeSocket && !this.activeSocket.destroyed && this.activeSocket.writable) {
      return this.activeSocket;
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = (async () => {
      const sock = await this.connectOrSpawn(autoStart, negotiateRuntimeBuild);
      return sock;
    })();

    try {
      return await this.connectingPromise;
    } finally {
      this.connectingPromise = undefined;
    }
  }

  private async inspectExistingSocketBuild(
    sock: Socket,
    negotiateRuntimeBuild: boolean,
  ): Promise<'usable' | 'restarted'> {
    this.attachMultiplexedSocket(sock);
    if (!negotiateRuntimeBuild) {
      return 'usable';
    }
    let hello: Partial<DaemonHelloResult> | undefined;
    try {
      hello = (await this.sendRpcOnSocket(
        sock,
        'daemon.hello',
        {},
        2_500,
      )) as Partial<DaemonHelloResult>;
    } catch {
      this.disconnect();
      return 'restarted';
    }

    const expectedBuildId = this.getExpectedRuntimeBuildId();
    if (
      !shouldClientReplaceDaemon(
        hello,
        expectedBuildId,
        this.expectedBuildSequence,
        DAEMON_PROTOCOL_VERSION,
      )
    ) {
      return 'usable';
    }

    if ((hello?.activeSessions ?? 0) === 0) {
      const closedPromise = sock.destroyed
        ? Promise.resolve()
        : new Promise<void>((resolveClose) => {
            const timer = setTimeout(resolveClose, 3_000);
            sock.once('close', () => {
              clearTimeout(timer);
              resolveClose();
            });
          });
      await this.sendRpcOnSocket(
        sock,
        'daemon.shutdown',
        { force: false, ...this.buildLifecycleParams(expectedBuildId) },
        2_500,
      ).catch(() => {});
      await closedPromise;
      this.disconnect();
      const closeDeadline = Date.now() + 1_000;
      while (Date.now() < closeDeadline) {
        const check = await this.tryConnectOnce();
        if (!check) break;
        check.destroy();
        await sleep(40);
      }
      return 'restarted';
    }

    if (!hello?.draining) {
      try {
        await this.sendRpcOnSocket(
          sock,
          'daemon.beginDrain',
          this.buildLifecycleParams(expectedBuildId),
          2_500,
        );
      } catch {
        // Legacy pre-beginDrain daemon: mark socket so idle transitions trigger shutdown
        this.legacyPendingShutdownSocket = sock;
      }
    }
    return 'usable';
  }

  private async connectOrSpawn(
    autoStart: boolean,
    negotiateRuntimeBuild: boolean,
  ): Promise<Socket> {
    const firstTry = await this.tryConnectOnce();
    if (firstTry) {
      const status = await this.inspectExistingSocketBuild(
        firstTry,
        autoStart && negotiateRuntimeBuild,
      );
      if (status === 'usable' && this.activeSocket) {
        return this.activeSocket;
      }
    }

    if (!autoStart) {
      throw new Error('Extra-harness session daemon is not running');
    }

    const connectTimeoutMs = this.options.connectTimeoutMs ?? 15_000;
    ensureDaemonStateDir(this.paths);
    let spawnedPid: number | undefined;
    let heldLock = tryAcquireDaemonLock(this.paths.lockFile, connectTimeoutMs);
    try {
      if (heldLock !== undefined) {
        const recheck = await this.tryConnectOnce();
        if (recheck) {
          this.attachMultiplexedSocket(recheck);
          return recheck;
        }
        spawnedPid = this.spawnDetachedDaemon();
      }

      const deadline = Date.now() + connectTimeoutMs;
      let backoffMs = 40;
      while (Date.now() < deadline) {
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs + 20, 150);

        const sock = await this.tryConnectOnce();
        if (sock) {
          this.attachMultiplexedSocket(sock);
          return sock;
        }

        if (heldLock === undefined) {
          heldLock = tryAcquireDaemonLock(this.paths.lockFile, connectTimeoutMs);
          if (heldLock !== undefined) {
            const recheck = await this.tryConnectOnce();
            if (recheck) {
              this.attachMultiplexedSocket(recheck);
              return recheck;
            }
            spawnedPid = this.spawnDetachedDaemon();
          }
        }

        if (spawnedPid !== undefined && !isLockHolderPidAlive(spawnedPid)) {
          const logTail = this.readStartupLogTail();
          throw new Error(
            `Extra-harness session daemon exited during startup${logTail ? `: ${logTail}` : ''}`,
          );
        }
      }
    } finally {
      releaseDaemonLock(heldLock, this.paths.lockFile);
    }

    const logTail = this.readStartupLogTail();
    throw new Error(
      `Timed out waiting for extra-harness session daemon at ${this.paths.socketPath} (protocol v${DAEMON_PROTOCOL_VERSION})${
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
        cwd: tmpdir(),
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

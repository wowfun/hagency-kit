import { chmodSync, existsSync, rmSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import {
  DEFAULT_SUBAGENT_CONFIG,
  loadSubagentConfig,
  type GlobalPreferencesPatch,
} from '../config.js';
import {
  assertSessionAliasName,
  parseActionResolutionInput,
} from '../permissions/policy.js';
import {
  assertCancelScope,
  assertOnApprovalRequest,
  assertPermissionTier,
  assertTurnIntent,
} from '../pure/contracts.js';
import {
  assertEffortIdentifier,
  assertRuntimePreference,
  NdjsonLineFramer,
  sweepOrphanedProcesses,
} from '@hagency/harness-core';
import { assertNoForbiddenFixedTaskRpcKeys } from '../pool/schema-and-routing.js';
import {
  SessionPool,
  type CreateSideChatInput,
  type GetWorkbenchStateInput,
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
  getPrincipalOwnerId,
  mintCallerPrincipal,
  type AuthorizationErrorCode,
  type CallerPrincipalPayload,
  type McpAppLeaseScope,
  type OpaqueCallerPrincipal,
} from '../pure/principal.js';
import { MAX_EXCLUSION_RULES } from '../state/workspace-discovery.js';
import { WorkspaceFileError } from '../state/workspace-files.js';
import type {
  ContextSeedCommit,
  ContextSeedPreview,
  PromptAttachmentInput,
  ReadWorkspaceFileMode,
  SeededMainContextPayload,
  SessionRole,
  SubagentDriver,
  TranscriptBaseline,
  WorkbenchEntrypoint,
} from '../types.js';
import {
  acquireStoreWriterLock,
  releaseDaemonLock,
  type AcquiredDaemonLock,
} from './lock.js';
import {
  DAEMON_BUILD_SEQUENCE,
  DAEMON_PROTOCOL_VERSION,
  ensureDaemonStateDir,
  getProcessRuntimeBuildId,
  isOlderClientBuildSequence,
  MAX_IPC_LINE_BYTES,
  resolveDaemonPaths,
  sweepObsoleteDaemonVersionState,
  type DaemonHelloResult,
  type DaemonPaths,
  type DaemonRpcRequest,
  type DaemonRpcResponse,
} from './protocol.js';

const MAX_IN_FLIGHT_RPCS_PER_SOCKET = 64;

export class DaemonDrainingError extends Error {
  readonly code = 'DAEMON_DRAINING' as const;
  constructor(
    message = 'DAEMON_DRAINING: Extra-harness daemon is draining for runtime upgrade; retry against the replacement daemon.',
  ) {
    super(message);
    this.name = 'DaemonDrainingError';
  }
}

export interface DaemonServerOptions {
  readonly drivers: readonly SubagentDriver[];
  readonly customStateDir?: string;
  readonly reaperIntervalMs?: number;
  readonly startupConfigPath?: string;
  readonly runtimeBuildId?: string;
  readonly buildSequence?: number;
  readonly storeWriterLockTimeoutMs?: number;
  readonly onClosed?: () => void;
}

export interface RunningDaemonServer {
  readonly paths: DaemonPaths;
  readonly pool: SessionPool;
  readonly runtimeBuildId: string;
  readonly buildSequence: number;
  close(): Promise<void>;
}

function isLiveDaemonListening(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const probe = connect(socketPath);
    const timer = setTimeout(() => {
      probe.destroy();
      resolve(false);
    }, 500);
    probe.once('connect', () => {
      clearTimeout(timer);
      probe.end();
      resolve(true);
    });
    probe.once('error', () => {
      clearTimeout(timer);
      probe.destroy();
      resolve(false);
    });
  });
}

function parseTranscriptBaselineParam(raw: unknown): TranscriptBaseline | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.epochId === 'string' &&
    obj.epochId.length > 0 &&
    typeof obj.scopeKey === 'string' &&
    typeof obj.turnsRevision === 'number' &&
    Number.isFinite(obj.turnsRevision)
  ) {
    return {
      epochId: obj.epochId,
      scopeKey: obj.scopeKey,
      turnsRevision: obj.turnsRevision,
    };
  }
  return undefined;
}

function parseCallerEnvParam(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function parseSessionRoleParam(raw: unknown): SessionRole | undefined {
  return raw === 'subagent' || raw === 'side_chat' ? raw : undefined;
}

function parseAndMintPrincipal(raw: unknown): OpaqueCallerPrincipal {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AuthorizationError('AUTH_DENIED', 'Daemon RPC requires a valid principal payload.');
  }
  const obj = raw as Record<string, unknown>;
  switch (obj.kind) {
    case 'mcp_model':
      return mintCallerPrincipal({
        kind: 'mcp_model',
        ownerConversationId: typeof obj.ownerConversationId === 'string' ? obj.ownerConversationId : '',
        ...(typeof obj.workerConversationId === 'string' && obj.workerConversationId.trim().length > 0
          ? { workerConversationId: obj.workerConversationId }
          : {}),
        uiNegotiated: Boolean(obj.uiNegotiated),
      });
    case 'mcp_app': {
      const appScope: McpAppLeaseScope =
        obj.appScope === 'session_scoped' || obj.appScope === 'card_scoped'
          ? obj.appScope
          : 'workbench';
      const verifiedOwner =
        typeof obj.verifiedOwnerConversationId === 'string' &&
        obj.verifiedOwnerConversationId.trim().length > 0
          ? obj.verifiedOwnerConversationId.trim()
          : undefined;
      return mintCallerPrincipal({
        kind: 'mcp_app',
        appScope,
        ...(verifiedOwner ? { verifiedOwnerConversationId: verifiedOwner } : {}),
        ...(typeof obj.boundSessionId === 'string' && obj.boundSessionId.trim().length > 0
          ? { boundSessionId: obj.boundSessionId.trim() }
          : {}),
      });
    }
    case 'file_token_readonly':
      return mintCallerPrincipal({
        kind: 'file_token_readonly',
        boundSessionId: typeof obj.boundSessionId === 'string' ? obj.boundSessionId : '',
        viewToken: typeof obj.viewToken === 'string' ? obj.viewToken : '',
      });
    case 'waiter':
      return mintCallerPrincipal({
        kind: 'waiter',
        boundSessionId: typeof obj.boundSessionId === 'string' ? obj.boundSessionId : '',
        waitToken: typeof obj.waitToken === 'string' ? obj.waitToken : '',
      });
    case 'direct_cli':
      return mintCallerPrincipal({
        kind: 'direct_cli',
        cliWorkspaceScopeId:
          typeof obj.cliWorkspaceScopeId === 'string' ? obj.cliWorkspaceScopeId : '',
        allowUiPrivateAccess: Boolean(obj.allowUiPrivateAccess),
      });
    case 'owner_interrupt':
      return mintCallerPrincipal({
        kind: 'owner_interrupt',
        ownerConversationId: typeof obj.ownerConversationId === 'string' ? obj.ownerConversationId : '',
      });
    default:
      throw new AuthorizationError(
        'AUTH_DENIED',
        `Unsupported caller principal kind "${String(obj.kind ?? 'unknown')}".`,
      );
  }
}

function validateRunSubagentRpc(
  p: Record<string, unknown>,
  waitSignal: AbortSignal,
): RunSubagentInput {
  if (typeof p.prompt !== 'string' || p.prompt.trim().length === 0) {
    throw new Error('sessions.runSubagent requires a non-empty prompt string');
  }
  if (typeof p.cwd !== 'string' || p.cwd.trim().length === 0) {
    throw new Error('sessions.runSubagent requires a non-empty cwd string');
  }
  return {
    cwd: p.cwd,
    prompt: p.prompt,
    ...(typeof p.agent === 'string' && p.agent.trim().length > 0 ? { agent: p.agent.trim() } : {}),
    ...(Array.isArray(p.additionalDirectories)
      ? {
          additionalDirectories: p.additionalDirectories.filter(
            (x): x is string => typeof x === 'string',
          ),
        }
      : {}),
    ...(typeof p.resumeNativeSessionId === 'string' && p.resumeNativeSessionId.trim().length > 0
      ? { resumeNativeSessionId: p.resumeNativeSessionId.trim() }
      : {}),
    ...(p.runtime !== undefined
      ? { runtime: assertRuntimePreference(p.runtime, 'runtime') }
      : {}),
    ...(p.permissionTier !== undefined
      ? { permissionTier: assertPermissionTier(p.permissionTier, 'permissionTier') }
      : {}),
    ...(p.intent !== undefined ? { intent: assertTurnIntent(p.intent, 'intent') } : {}),
    ...(p.onApprovalRequest !== undefined
      ? { onApprovalRequest: assertOnApprovalRequest(p.onApprovalRequest, 'onApprovalRequest') }
      : {}),
    ...(typeof p.keepOpen === 'boolean' ? { keepOpen: p.keepOpen } : {}),
    ...(typeof p.model === 'string' && p.model.trim().length > 0 ? { model: p.model.trim() } : {}),
    ...(p.effort !== undefined && p.effort !== ''
      ? { effort: assertEffortIdentifier(p.effort, 'effort') }
      : {}),
    ...(p.name !== undefined && p.name !== ''
      ? { name: assertSessionAliasName(p.name, 'name') }
      : {}),
    ...(typeof p.label === 'string' && p.label.trim().length > 0 ? { label: p.label } : {}),
    ...(typeof p.clientRequestId === 'string' && p.clientRequestId.trim().length > 0
      ? { clientRequestId: p.clientRequestId.trim() }
      : {}),
    ...(parseCallerEnvParam(p.callerEnv) ? { callerEnv: parseCallerEnvParam(p.callerEnv) } : {}),
    ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
      ? { pluginDataDir: p.pluginDataDir }
      : {}),
    ...(typeof p.startupTimeoutMs === 'number' && Number.isFinite(p.startupTimeoutMs)
      ? { startupTimeoutMs: p.startupTimeoutMs }
      : {}),
    ...(typeof p.waitMs === 'number' && Number.isFinite(p.waitMs) ? { waitMs: p.waitMs } : {}),
    waitSignal,
  };
}

function validateSendSubagentRpc(
  p: Record<string, unknown>,
  waitSignal: AbortSignal,
): SendSubagentInput {
  if (typeof p.sessionId !== 'string' || p.sessionId.trim().length === 0) {
    throw new Error('sessions.sendSubagent requires sessionId');
  }
  if (typeof p.prompt !== 'string' || p.prompt.trim().length === 0) {
    throw new Error('sessions.sendSubagent requires a non-empty prompt');
  }
  return {
    sessionId: p.sessionId,
    prompt: p.prompt,
    ...(typeof p.agent === 'string' && p.agent.trim().length > 0 ? { agent: p.agent.trim() } : {}),
    ...(p.permissionTier !== undefined
      ? { permissionTier: assertPermissionTier(p.permissionTier, 'permissionTier') }
      : {}),
    ...(p.onApprovalRequest !== undefined
      ? { onApprovalRequest: assertOnApprovalRequest(p.onApprovalRequest, 'onApprovalRequest') }
      : {}),
    ...(typeof p.keepOpen === 'boolean' ? { keepOpen: p.keepOpen } : {}),
    ...(typeof p.model === 'string' && p.model.trim().length > 0 ? { model: p.model.trim() } : {}),
    ...(p.effort !== undefined && p.effort !== ''
      ? { effort: assertEffortIdentifier(p.effort, 'effort') }
      : {}),
    ...(typeof p.clientRequestId === 'string' && p.clientRequestId.trim().length > 0
      ? { clientRequestId: p.clientRequestId.trim() }
      : {}),
    ...(parseCallerEnvParam(p.callerEnv) ? { callerEnv: parseCallerEnvParam(p.callerEnv) } : {}),
    ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
      ? { pluginDataDir: p.pluginDataDir }
      : {}),
    ...(typeof p.includeTranscriptAfterSeq === 'number' &&
    Number.isFinite(p.includeTranscriptAfterSeq)
      ? { includeTranscriptAfterSeq: Math.max(0, Math.floor(p.includeTranscriptAfterSeq)) }
      : {}),
    ...(typeof p.waitMs === 'number' && Number.isFinite(p.waitMs) ? { waitMs: p.waitMs } : {}),
    waitSignal,
  };
}

function parseSeededMainContextParam(raw: unknown): SeededMainContextPayload | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.text !== 'string' || obj.text.trim().length === 0) return undefined;
  const messageCount =
    typeof obj.messageCount === 'number' && Number.isFinite(obj.messageCount)
      ? Math.max(1, Math.floor(obj.messageCount))
      : 1;
  const charCount =
    typeof obj.charCount === 'number' && Number.isFinite(obj.charCount)
      ? Math.max(1, Math.floor(obj.charCount))
      : obj.text.length;
  const capturedAt =
    typeof obj.capturedAt === 'number' && Number.isFinite(obj.capturedAt)
      ? Math.floor(obj.capturedAt)
      : Date.now();
  return {
    text: obj.text,
    messageCount,
    charCount,
    capturedAt,
  };
}

function parseAttachmentsParam(raw: unknown): PromptAttachmentInput[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: PromptAttachmentInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : 'attachment';
    const mimeType =
      typeof obj.mimeType === 'string' && obj.mimeType.trim()
        ? obj.mimeType.trim()
        : 'application/octet-stream';
    const byteLength =
      typeof obj.byteLength === 'number' && Number.isFinite(obj.byteLength)
        ? Math.max(0, Math.floor(obj.byteLength))
        : 0;
    const kind = obj.kind === 'image' || obj.kind === 'file' ? obj.kind : undefined;
    const dataBase64 =
      typeof obj.dataBase64 === 'string' && obj.dataBase64.length > 0 ? obj.dataBase64 : undefined;
    const stagedHostPath =
      typeof obj.stagedHostPath === 'string' && obj.stagedHostPath.length > 0
        ? obj.stagedHostPath
        : undefined;
    const sha256 = typeof obj.sha256 === 'string' && obj.sha256.length > 0 ? obj.sha256 : undefined;
    if (!dataBase64 && !stagedHostPath) continue;
    out.push({
      ...(kind ? { kind } : {}),
      name,
      mimeType,
      byteLength,
      ...(dataBase64 ? { dataBase64 } : {}),
      ...(stagedHostPath ? { stagedHostPath } : {}),
      ...(sha256 ? { sha256 } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function validateCreateSideChatRpc(p: Record<string, unknown>): CreateSideChatInput {
  if (typeof p.cwd !== 'string' || p.cwd.trim().length === 0) {
    throw new Error('sessions.createSideChat requires a non-empty cwd string');
  }
  const seededMainContext = parseSeededMainContextParam(p.seededMainContext);
  return {
    cwd: p.cwd,
    ...(Array.isArray(p.additionalDirectories)
      ? {
          additionalDirectories: p.additionalDirectories.filter(
            (x): x is string => typeof x === 'string',
          ),
        }
      : {}),
    ...(typeof p.agent === 'string' && p.agent.trim().length > 0 ? { agent: p.agent.trim() } : {}),
    ...(p.runtime !== undefined
      ? { runtime: assertRuntimePreference(p.runtime, 'runtime') }
      : {}),
    ...(p.permissionTier !== undefined
      ? { permissionTier: assertPermissionTier(p.permissionTier, 'permissionTier') }
      : {}),
    ...(typeof p.model === 'string' && p.model.trim().length > 0 ? { model: p.model.trim() } : {}),
    ...(p.effort !== undefined && p.effort !== ''
      ? { effort: assertEffortIdentifier(p.effort, 'effort') }
      : {}),
    ...(typeof p.title === 'string' && p.title.trim().length > 0 ? { title: p.title } : {}),
    ...(p.name !== undefined && p.name !== ''
      ? { name: assertSessionAliasName(p.name, 'name') }
      : {}),
    ...(seededMainContext ? { seededMainContext } : {}),
    ...(parseCallerEnvParam(p.callerEnv) ? { callerEnv: parseCallerEnvParam(p.callerEnv) } : {}),
    ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
      ? { pluginDataDir: p.pluginDataDir }
      : {}),
  };
}

function parseContextSeedCommitParam(raw: unknown): ContextSeedCommit | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.mode === 'none') {
    return { mode: 'none' };
  }
  if (
    obj.mode === 'main_chat' &&
    typeof obj.ownerConversationId === 'string' &&
    typeof obj.throughByteOffset === 'number' &&
    Number.isFinite(obj.throughByteOffset) &&
    typeof obj.digest === 'string'
  ) {
    return {
      mode: 'main_chat',
      ownerConversationId: obj.ownerConversationId,
      throughByteOffset: Math.max(0, Math.floor(obj.throughByteOffset)),
      digest: obj.digest,
    };
  }
  if (
    obj.mode === 'peer_session' &&
    typeof obj.sourceSessionId === 'string' &&
    typeof obj.throughSeq === 'number' &&
    Number.isFinite(obj.throughSeq) &&
    typeof obj.digest === 'string'
  ) {
    return {
      mode: 'peer_session',
      sourceSessionId: obj.sourceSessionId,
      throughSeq: Math.max(0, Math.floor(obj.throughSeq)),
      digest: obj.digest,
    };
  }
  return undefined;
}

function parseContextSeedPreviewParam(raw: unknown): ContextSeedPreview | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.source !== 'main_chat' && obj.source !== 'peer_session') return undefined;
  if (typeof obj.digest !== 'string' || typeof obj.messageCount !== 'number') return undefined;
  return {
    source: obj.source,
    ...(typeof obj.ownerConversationId === 'string'
      ? { ownerConversationId: obj.ownerConversationId }
      : {}),
    ...(typeof obj.sourceSessionId === 'string' ? { sourceSessionId: obj.sourceSessionId } : {}),
    ...(typeof obj.sourceLabel === 'string' ? { sourceLabel: obj.sourceLabel } : {}),
    ...(typeof obj.workspaceCwd === 'string' ? { workspaceCwd: obj.workspaceCwd } : {}),
    ...(typeof obj.throughByteOffset === 'number'
      ? { throughByteOffset: obj.throughByteOffset }
      : {}),
    ...(typeof obj.throughSeq === 'number' ? { throughSeq: obj.throughSeq } : {}),
    digest: obj.digest,
    messageCount: obj.messageCount,
    byteLength: typeof obj.byteLength === 'number' ? obj.byteLength : 0,
  };
}

function validateSendSideChatRpc(
  p: Record<string, unknown>,
  waitSignal: AbortSignal,
): SendSideChatInput {
  const attachments = parseAttachmentsParam(p.attachments);
  const prompt = typeof p.prompt === 'string' ? p.prompt : '';
  if (prompt.trim().length === 0 && !attachments?.length) {
    throw new Error('sessions.sendSideChat requires a non-empty prompt or attachments');
  }
  const contextSeed = parseContextSeedCommitParam(p.contextSeed);
  const rawVerifiedMain =
    p.verifiedMainContextSeed &&
    typeof p.verifiedMainContextSeed === 'object' &&
    !Array.isArray(p.verifiedMainContextSeed)
      ? (p.verifiedMainContextSeed as Record<string, unknown>)
      : undefined;
  const verifiedMainContextSeed =
    rawVerifiedMain && typeof rawVerifiedMain.text === 'string' && rawVerifiedMain.text.length > 0
      ? {
          text: rawVerifiedMain.text,
          messageCount:
            typeof rawVerifiedMain.messageCount === 'number' ? rawVerifiedMain.messageCount : 1,
          byteLength:
            typeof rawVerifiedMain.byteLength === 'number'
              ? rawVerifiedMain.byteLength
              : Buffer.byteLength(rawVerifiedMain.text, 'utf8'),
        }
      : undefined;

  return {
    ...(typeof p.sessionId === 'string' && p.sessionId.trim().length > 0
      ? { sessionId: p.sessionId.trim() }
      : {}),
    ...(typeof p.cwd === 'string' && p.cwd.trim().length > 0 ? { cwd: p.cwd.trim() } : {}),
    prompt,
    ...(attachments ? { attachments } : {}),
    ...(contextSeed ? { contextSeed } : {}),
    ...(verifiedMainContextSeed ? { verifiedMainContextSeed } : {}),
    ...(typeof p.agent === 'string' && p.agent.trim().length > 0 ? { agent: p.agent.trim() } : {}),
    ...(p.runtime !== undefined
      ? { runtime: assertRuntimePreference(p.runtime, 'runtime') }
      : {}),
    ...(p.permissionTier !== undefined
      ? { permissionTier: assertPermissionTier(p.permissionTier, 'permissionTier') }
      : {}),
    ...(typeof p.model === 'string' && p.model.trim().length > 0 ? { model: p.model.trim() } : {}),
    ...(p.effort !== undefined && p.effort !== ''
      ? { effort: assertEffortIdentifier(p.effort, 'effort') }
      : {}),
    ...(p.onApprovalRequest !== undefined
      ? { onApprovalRequest: assertOnApprovalRequest(p.onApprovalRequest, 'onApprovalRequest') }
      : {}),
    ...(typeof p.clientRequestId === 'string' && p.clientRequestId.trim().length > 0
      ? { clientRequestId: p.clientRequestId.trim() }
      : {}),
    ...(parseCallerEnvParam(p.callerEnv) ? { callerEnv: parseCallerEnvParam(p.callerEnv) } : {}),
    ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
      ? { pluginDataDir: p.pluginDataDir }
      : {}),
    ...(typeof p.includeTranscriptAfterSeq === 'number' &&
    Number.isFinite(p.includeTranscriptAfterSeq)
      ? { includeTranscriptAfterSeq: Math.max(0, Math.floor(p.includeTranscriptAfterSeq)) }
      : {}),
    ...(typeof p.waitMs === 'number' && Number.isFinite(p.waitMs) ? { waitMs: p.waitMs } : {}),
    waitSignal,
  };
}

function validateRespondRpc(
  p: Record<string, unknown>,
  waitSignal: AbortSignal,
): RespondSessionInput {
  if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
    throw new Error('sessions.respond requires sessionId');
  }
  const requestId =
    typeof p.requestId === 'string' && p.requestId.trim().length > 0
      ? p.requestId.trim()
      : undefined;
  const requestIds = Array.isArray(p.requestIds)
    ? p.requestIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : undefined;
  if (!requestId && (!requestIds || requestIds.length === 0)) {
    throw new Error('sessions.respond requires requestId or non-empty requestIds');
  }

  return {
    sessionId: p.sessionId,
    ...(requestId ? { requestId } : {}),
    ...(requestIds && requestIds.length > 0 ? { requestIds } : {}),
    resolution: parseActionResolutionInput(p.resolution, 'outcome'),
    ...(typeof p.includeTranscriptAfterSeq === 'number' &&
    Number.isFinite(p.includeTranscriptAfterSeq)
      ? { includeTranscriptAfterSeq: Math.max(0, Math.floor(p.includeTranscriptAfterSeq)) }
      : {}),
    ...(typeof p.waitMs === 'number' && Number.isFinite(p.waitMs) ? { waitMs: p.waitMs } : {}),
    waitSignal,
  };
}

export async function startDaemonServer(
  options: DaemonServerOptions,
): Promise<RunningDaemonServer> {
  const paths = ensureDaemonStateDir(resolveDaemonPaths(options.customStateDir));
  const runtimeBuildId = options.runtimeBuildId ?? getProcessRuntimeBuildId();
  const buildSequence = options.buildSequence ?? DAEMON_BUILD_SEQUENCE;

  if (await isLiveDaemonListening(paths.socketPath)) {
    throw new Error(`A live extra-harness daemon is already listening on ${paths.socketPath}`);
  }

  let storeWriterLock: AcquiredDaemonLock | undefined = await acquireStoreWriterLock(
    paths.storeWriterLockFile,
    {
      ...(options.storeWriterLockTimeoutMs !== undefined
        ? { waitTimeoutMs: options.storeWriterLockTimeoutMs }
        : {}),
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      runtimeBuildId,
    },
  );

  try {
    if (process.platform !== 'win32' && existsSync(paths.socketPath)) {
      try {
        rmSync(paths.socketPath, { force: true });
      } catch {}
    }
    sweepObsoleteDaemonVersionState(paths);
    sweepOrphanedProcesses(paths.ledgerDir);
  } catch (err) {
    releaseDaemonLock(storeWriterLock, paths.storeWriterLockFile);
    storeWriterLock = undefined;
    throw err;
  }

  let daemonConfig = DEFAULT_SUBAGENT_CONFIG;
  try {
    daemonConfig = loadSubagentConfig(
      options.startupConfigPath ? { globalConfigPath: options.startupConfigPath } : {},
    );
  } catch {
    // Keep safe defaults if global config will be surfaced per-run
  }

  const driverMap = new Map<string, SubagentDriver>();
  for (const d of options.drivers) {
    driverMap.set(d.driverId, d);
  }

  const activeSockets = new Set<Socket>();
  let totalInFlightRpcs = 0;
  let server!: Server;
  let closing = false;
  let draining = false;
  let closePromise: Promise<void> | undefined;

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closing = true;
    const serverClosed = new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });

    closePromise = (async () => {
      try {
        await pool.disposeAll();
        for (const sock of activeSockets) {
          sock.destroy();
        }
        await serverClosed;
        if (process.platform !== 'win32') {
          try {
            rmSync(paths.socketPath, { force: true });
          } catch {}
        }
      } finally {
        releaseDaemonLock(storeWriterLock, paths.storeWriterLockFile);
        storeWriterLock = undefined;
        options.onClosed?.();
      }
    })();
    return closePromise;
  };

  const maybeScheduleImmediateDrainExit = (): void => {
    if (!draining || closing) return;
    if (pool.activeSessionCount === 0 && totalInFlightRpcs === 0) {
      setImmediate(() => {
        if (draining && !closing && pool.activeSessionCount === 0 && totalInFlightRpcs === 0) {
          void close();
        }
      });
    }
  };

  const pool = new SessionPool({
    drivers: driverMap,
    daemonPaths: paths,
    reaperIntervalMs: options.reaperIntervalMs,
    daemonIdleTtlMs: daemonConfig.daemonIdleTtlMs,
    maxActiveSessions: daemonConfig.maxActiveSessions,
    onIdleEmpty: () => {
      if (totalInFlightRpcs === 0) {
        void close();
      }
    },
    onDrainEmpty: () => {
      maybeScheduleImmediateDrainExit();
    },
  });

  const assertNotDrainingNewSession = (): void => {
    if (draining) {
      throw new DaemonDrainingError();
    }
  };

  const dispatch = async (
    req: DaemonRpcRequest,
    waitSignal: AbortSignal,
    socketRpcControllers: Map<number | string, AbortController>,
  ): Promise<unknown> => {
    if (
      closing &&
      req.method !== 'rpc.cancel' &&
      req.method !== 'daemon.shutdown' &&
      req.method !== 'daemon.hello'
    ) {
      throw new Error('Extra-harness session daemon is shutting down');
    }

    const p =
      req.params && typeof req.params === 'object' && !Array.isArray(req.params) ? req.params : {};
    assertNoForbiddenFixedTaskRpcKeys(p, req.method);

    switch (req.method) {
      case 'daemon.hello': {
        const hello: DaemonHelloResult = {
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          buildSequence,
          pid: process.pid,
          activeSessions: pool.activeSessionCount,
          draining,
          runtimeBuildId,
          daemonInstanceId: pool.daemonInstanceId,
        };
        return hello;
      }

      case 'rpc.cancel': {
        const targetId = p.requestId;
        if (typeof targetId === 'number' || typeof targetId === 'string') {
          socketRpcControllers.get(targetId)?.abort();
        }
        return { cancelled: true };
      }

      case 'daemon.beginDrain': {
        if (isOlderClientBuildSequence(p.targetBuildSequence, buildSequence)) {
          return {
            draining,
            ignoredOlderClient: true,
            activeSessions: pool.activeSessionCount,
            runtimeBuildId,
            buildSequence,
            daemonInstanceId: pool.daemonInstanceId,
          };
        }
        draining = true;
        await pool.enterDrainMode();
        return {
          draining: true,
          activeSessions: pool.activeSessionCount,
          runtimeBuildId,
          buildSequence,
          daemonInstanceId: pool.daemonInstanceId,
        };
      }

      case 'daemon.shutdown':
        if (isOlderClientBuildSequence(p.targetBuildSequence, buildSequence)) {
          return {
            shuttingDown: false,
            ignoredOlderClient: true,
            buildSequence,
          };
        }
        if (pool.activeSessionCount > 0 && p.force !== true) {
          throw new Error(
            `Refusing unforced daemon.shutdown while ${pool.activeSessionCount} session(s) remain active.`,
          );
        }
        setImmediate(() => {
          void close();
        });
        return { shuttingDown: true };
    }

    // Mint OpaqueCallerPrincipal once at the transport RPC boundary for all domain operations.
    const principal = parseAndMintPrincipal(p.principal as CallerPrincipalPayload | undefined);

    switch (req.method) {
      case 'agents.list':
        return pool.listAgents(
          principal,
          typeof p.cwd === 'string' ? p.cwd : undefined,
          typeof p.pluginDataDir === 'string' ? p.pluginDataDir : undefined,
          parseCallerEnvParam(p.callerEnv),
        );

      case 'sessions.list':
        return pool.listSessions(principal, {
          ...(parseSessionRoleParam(p.role) ? { role: parseSessionRoleParam(p.role) } : {}),
          ...(typeof p.includeClosed === 'boolean' ? { includeClosed: p.includeClosed } : {}),
        });

      case 'sessions.listPaginated':
        return pool.listSessionsPaginated(principal, {
          ...(parseSessionRoleParam(p.role) ? { role: parseSessionRoleParam(p.role) } : {}),
          ...(typeof p.includeClosed === 'boolean' ? { includeClosed: p.includeClosed } : {}),
          ...(typeof p.includeArchived === 'boolean' ? { includeArchived: p.includeArchived } : {}),
          ...(typeof p.offset === 'number' && Number.isFinite(p.offset) ? { offset: p.offset } : {}),
          ...(typeof p.limit === 'number' && Number.isFinite(p.limit) ? { limit: p.limit } : {}),
        });

      case 'sessions.listNative':
        return pool.listNativeSessions(principal, {
          ...(typeof p.agent === 'string' && p.agent.trim().length > 0
            ? { agent: p.agent.trim() }
            : {}),
          ...(typeof p.cwd === 'string' && p.cwd.trim().length > 0 ? { cwd: p.cwd.trim() } : {}),
          ...(typeof p.cursor === 'string' && p.cursor.trim().length > 0
            ? { cursor: p.cursor.trim() }
            : {}),
          ...(typeof p.includeDeleted === 'boolean' ? { includeDeleted: p.includeDeleted } : {}),
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
          signal: waitSignal,
        });

      case 'sessions.importNative':
        assertNotDrainingNewSession();
        return pool.importNativeSession(principal, {
          ...(parseSessionRoleParam(p.role) ? { role: parseSessionRoleParam(p.role) } : {}),
          agent: String(p.agent ?? ''),
          nativeSessionId: String(p.nativeSessionId ?? ''),
          cwd: String(p.cwd ?? ''),
          ...(typeof p.name === 'string' && p.name.trim().length > 0 ? { name: p.name.trim() } : {}),
          ...(typeof p.label === 'string' && p.label.trim().length > 0
            ? { label: p.label.trim() }
            : {}),
          ...(typeof p.title === 'string' && p.title.trim().length > 0
            ? { title: p.title.trim() }
            : {}),
          ...(typeof p.includeDeleted === 'boolean' ? { includeDeleted: p.includeDeleted } : {}),
          ...(p.runtime !== undefined
            ? { runtime: assertRuntimePreference(p.runtime, 'runtime') }
            : {}),
          ...(p.permissionTier !== undefined
            ? { permissionTier: assertPermissionTier(p.permissionTier, 'permissionTier') }
            : {}),
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
          signal: waitSignal,
        });

      case 'sessions.runSubagent':
        assertNotDrainingNewSession();
        return pool.runSubagent(principal, validateRunSubagentRpc(p, waitSignal));

      case 'sessions.sendSubagent':
        return pool.sendSubagent(principal, validateSendSubagentRpc(p, waitSignal));

      case 'sessions.createSideChat':
        assertNotDrainingNewSession();
        return pool.createSideChatSession(principal, validateCreateSideChatRpc(p));

      case 'sessions.sendSideChat':
        if (typeof p.sessionId !== 'string' || p.sessionId.trim().length === 0) {
          assertNotDrainingNewSession();
        }
        return pool.sendSideChat(principal, validateSendSideChatRpc(p, waitSignal));

      case 'sessions.updateChoices': {
        const input: UpdateSessionChoicesInput = {
          sessionId: String(p.sessionId ?? ''),
          ...(typeof p.expectedRevision === 'number' && Number.isFinite(p.expectedRevision)
            ? { expectedRevision: Math.floor(p.expectedRevision) }
            : {}),
          ...(typeof p.agent === 'string' && p.agent.trim().length > 0
            ? { agent: p.agent.trim() }
            : {}),
          ...(p.runtime !== undefined
            ? { runtime: assertRuntimePreference(p.runtime, 'runtime') }
            : {}),
          ...(p.permissionTier !== undefined
            ? { permissionTier: assertPermissionTier(p.permissionTier, 'permissionTier') }
            : {}),
          ...(p.model === null || typeof p.model === 'string' ? { model: p.model } : {}),
          ...(p.effort === null || typeof p.effort === 'string' ? { effort: p.effort } : {}),
          ...(parseCallerEnvParam(p.callerEnv) ? { callerEnv: parseCallerEnvParam(p.callerEnv) } : {}),
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
        };
        return pool.updateSessionChoices(principal, input);
      }

      case 'sessions.updateMetadata': {
        const rawPatch =
          p.patch && typeof p.patch === 'object' && !Array.isArray(p.patch)
            ? (p.patch as Record<string, unknown>)
            : {};
        const patch: UpdateSessionMetadataPatch = {
          ...(rawPatch.title === null || typeof rawPatch.title === 'string'
            ? { title: rawPatch.title }
            : {}),
          ...(typeof rawPatch.pinned === 'boolean' ? { pinned: rawPatch.pinned } : {}),
          ...(typeof rawPatch.archived === 'boolean' ? { archived: rawPatch.archived } : {}),
          ...(typeof rawPatch.dismissMainContext === 'boolean'
            ? { dismissMainContext: rawPatch.dismissMainContext }
            : {}),
        };
        return pool.updateSessionMetadata(principal, String(p.sessionId ?? ''), patch);
      }

      case 'sessions.steer':
        return pool.steer(principal, String(p.sessionId ?? ''), String(p.message ?? ''), {
          ...(typeof p.expectedTurnId === 'string' && p.expectedTurnId.length > 0
            ? { expectedTurnId: p.expectedTurnId }
            : {}),
          ...(typeof p.includeTranscriptAfterSeq === 'number' &&
          Number.isFinite(p.includeTranscriptAfterSeq)
            ? { includeTranscriptAfterSeq: Math.max(0, Math.floor(p.includeTranscriptAfterSeq)) }
            : {}),
        });

      case 'sessions.wait':
        return pool.wait(principal, String(p.sessionId ?? ''), {
          ...(typeof p.turnId === 'string' && p.turnId.length > 0 ? { turnId: p.turnId } : {}),
          ...(typeof p.waitMs === 'number' && Number.isFinite(p.waitMs)
            ? { waitMs: p.waitMs }
            : {}),
          waitSignal,
        });

      case 'sessions.respond':
        return pool.respond(principal, validateRespondRpc(p, waitSignal));

      case 'sessions.peek':
        return pool.peek(principal, String(p.sessionId ?? ''), {
          ...(typeof p.turnId === 'string' && p.turnId.length > 0 ? { turnId: p.turnId } : {}),
          ...(typeof p.outputOffset === 'number' ? { outputOffset: p.outputOffset } : {}),
          ...(typeof p.outputLimit === 'number' ? { outputLimit: p.outputLimit } : {}),
          ...(typeof p.requestId === 'string' && p.requestId.length > 0
            ? { requestId: p.requestId }
            : {}),
          ...(typeof p.detailsOffset === 'number' ? { detailsOffset: p.detailsOffset } : {}),
          ...(typeof p.detailsLimit === 'number' ? { detailsLimit: p.detailsLimit } : {}),
        });

      case 'sessions.readTranscript': {
        const knownBaseline = parseTranscriptBaselineParam(p.knownBaseline);
        return pool.readTranscriptWithWait(
          principal,
          String(p.sessionId ?? ''),
          typeof p.afterSeq === 'number' ? p.afterSeq : 0,
          {
            ...(p.scope === 'card' || p.scope === 'full' ? { scope: p.scope } : {}),
            ...(typeof p.focusTurnId === 'string' && p.focusTurnId.length > 0
              ? { focusTurnId: p.focusTurnId }
              : {}),
            ...(typeof p.turnsLimit === 'number' && Number.isFinite(p.turnsLimit)
              ? { turnsLimit: p.turnsLimit }
              : {}),
            ...(typeof p.includeOutputForTurnId === 'string' && p.includeOutputForTurnId.length > 0
              ? { includeOutputForTurnId: p.includeOutputForTurnId }
              : {}),
            ...(knownBaseline ? { knownBaseline } : {}),
            ...(typeof p.knownCommandsRevision === 'number' &&
            Number.isFinite(p.knownCommandsRevision)
              ? { knownCommandsRevision: p.knownCommandsRevision }
              : {}),
            ...(typeof p.waitMs === 'number' && Number.isFinite(p.waitMs)
              ? { waitMs: p.waitMs }
              : {}),
            waitSignal,
          },
        );
      }

      case 'sessions.readTurnOutput':
        return pool.readTurnOutputBytes(
          principal,
          String(p.sessionId ?? ''),
          String(p.turnId ?? ''),
          typeof p.byteOffset === 'number' ? p.byteOffset : 0,
          typeof p.maxBytes === 'number' ? p.maxBytes : undefined,
        );

      case 'sessions.promptRoots':
        return pool.resolveAuthorizedPromptRoots(
          principal,
          String(p.sessionId ?? ''),
          parseSessionRoleParam(p.expectedRole),
        );

      case 'sessions.cancel':
        return pool.cancel(
          principal,
          String(p.sessionId ?? ''),
          p.scope !== undefined ? assertCancelScope(p.scope, 'scope') : 'session',
          {
            ...(typeof p.expectedTurnId === 'string' && p.expectedTurnId.length > 0
              ? { expectedTurnId: p.expectedTurnId }
              : {}),
            ...(typeof p.promoteKeepOpen === 'boolean'
              ? { promoteKeepOpen: p.promoteKeepOpen }
              : {}),
          },
        );

      case 'sessions.delete':
        return pool.deleteSession(principal, String(p.sessionId ?? ''));

      case 'sessions.interruptByOwner':
        return {
          interruptedCount: await pool.interruptByOwner(principal),
        };

      case 'sessions.focusTranscript': {
        if (principal.kind !== 'mcp_app' && principal.kind !== 'mcp_model') {
          throw new AuthorizationError(
            'AUTH_DENIED',
            'focusTranscript requires an mcp_app or mcp_model principal.',
          );
        }
        const sessionId = String(p.sessionId ?? '').trim();
        if (!sessionId) {
          throw new Error('sessions.focusTranscript requires sessionId.');
        }
        if (
          (principal.kind === 'mcp_app' &&
            (principal.appScope === 'card_scoped' || principal.appScope === 'session_scoped') &&
            principal.boundSessionId !== sessionId)
        ) {
          throw new AuthorizationError(
            'AUTH_OWNER_MISMATCH',
            'Scoped view can only focus its own bound sessionId.',
          );
        }
        pool.setFocusedSession(getPrincipalOwnerId(principal) ?? 'ui-global', sessionId);
        return { ok: true, sessionId };
      }

      case 'sessions.getFocusedSession': {
        if (principal.kind !== 'mcp_app' && principal.kind !== 'mcp_model') {
          throw new AuthorizationError(
            'AUTH_DENIED',
            'getFocusedSession requires an mcp_app or mcp_model principal.',
          );
        }
        return {
          sessionId: pool.getFocusedSessionId(getPrincipalOwnerId(principal) ?? 'ui-global'),
        };
      }

      case 'sessions.ackWake':
        return pool.ackDetachedWake(
          principal,
          String(p.sessionId ?? ''),
          p.mode === 'confirm' ? 'confirm' : 'claim',
          typeof p.turnId === 'string' && p.turnId.length > 0 ? p.turnId : undefined,
        );

      case 'sessions.dismissStaleWake':
        return pool.dismissStaleWake(principal, String(p.sessionId ?? ''));

      case 'sessions.previewPeerContext':
        return pool.previewPeerSessionContext(principal, String(p.sourceSessionId ?? ''));

      case 'sessions.ackDelivery':
        return pool.ackDelivery(
          principal,
          String(p.sessionId ?? ''),
          typeof p.turnId === 'string' && p.turnId.length > 0 ? p.turnId : undefined,
        );

      case 'panel.setGlobalPreferences': {
        if (!p.patch || typeof p.patch !== 'object' || Array.isArray(p.patch)) {
          throw new Error('panel.setGlobalPreferences requires a patch object.');
        }
        const entrypoint: WorkbenchEntrypoint | undefined =
          p.entrypoint === 'global' || p.entrypoint === 'aux_pane' ? p.entrypoint : undefined;
        const mainContextPreview = parseContextSeedPreviewParam(p.mainContextPreview);
        return pool.setGlobalPreferences(principal, p.patch as GlobalPreferencesPatch, {
          ...(entrypoint ? { entrypoint } : {}),
          ...(typeof p.agentId === 'string' && p.agentId.length > 0 ? { agentId: p.agentId } : {}),
          ...(typeof p.cwd === 'string' && p.cwd.length > 0 ? { cwd: p.cwd } : {}),
          ...(typeof p.includeSubagents === 'boolean'
            ? { includeSubagents: p.includeSubagents }
            : {}),
          ...(mainContextPreview ? { mainContextPreview } : {}),
          ...(typeof p.pluginDataDir === 'string' ? { pluginDataDir: p.pluginDataDir } : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
        });
      }

      case 'panel.getWorkbenchState': {
        const entrypoint: WorkbenchEntrypoint | undefined =
          p.entrypoint === 'global' || p.entrypoint === 'aux_pane' ? p.entrypoint : undefined;
        const mainContextPreview = parseContextSeedPreviewParam(p.mainContextPreview);
        const wbInput: GetWorkbenchStateInput = {
          ...(entrypoint ? { entrypoint } : {}),
          ...(typeof p.defaultWorkspaceCwd === 'string' && p.defaultWorkspaceCwd.length > 0
            ? { defaultWorkspaceCwd: p.defaultWorkspaceCwd }
            : {}),
          ...(typeof p.conversationWorkspaceCwd === 'string' &&
          p.conversationWorkspaceCwd.length > 0
            ? { conversationWorkspaceCwd: p.conversationWorkspaceCwd }
            : {}),
          ...(typeof p.agentId === 'string' && p.agentId.length > 0 ? { agentId: p.agentId } : {}),
          ...(typeof p.includeSubagents === 'boolean'
            ? { includeSubagents: p.includeSubagents }
            : {}),
          ...(typeof p.focusSessionId === 'string' && p.focusSessionId.length > 0
            ? { focusSessionId: p.focusSessionId }
            : {}),
          ...(mainContextPreview ? { mainContextPreview } : {}),
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
        };
        return pool.getWorkbenchState(principal, wbInput);
      }

      case 'panel.queryWorkbenchSessions': {
        const qInput: QueryWorkbenchSessionsInput = {
          ...(typeof p.cwd === 'string' && p.cwd.length > 0 ? { cwd: p.cwd } : {}),
          ...(typeof p.cursor === 'string' && p.cursor.length > 0 ? { cursor: p.cursor } : {}),
          ...(typeof p.limit === 'number' && Number.isFinite(p.limit) ? { limit: p.limit } : {}),
          ...(typeof p.includeSubagents === 'boolean'
            ? { includeSubagents: p.includeSubagents }
            : {}),
          ...(typeof p.includeArchived === 'boolean'
            ? { includeArchived: p.includeArchived }
            : {}),
          ...(typeof p.searchQuery === 'string' ? { searchQuery: p.searchQuery } : {}),
          ...(typeof p.focusSessionId === 'string' && p.focusSessionId.length > 0
            ? { focusSessionId: p.focusSessionId }
            : {}),
          ...(typeof p.defaultWorkspaceCwd === 'string' && p.defaultWorkspaceCwd.length > 0
            ? { defaultWorkspaceCwd: p.defaultWorkspaceCwd }
            : {}),
          ...(typeof p.conversationWorkspaceCwd === 'string' &&
          p.conversationWorkspaceCwd.length > 0
            ? { conversationWorkspaceCwd: p.conversationWorkspaceCwd }
            : {}),
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
        };
        return pool.queryWorkbenchSessions(principal, qInput);
      }

      case 'fs.listDirectory':
        return pool.listDirectory(principal, {
          ...(typeof p.path === 'string' && p.path.length > 0 ? { path: p.path } : {}),
          ...(typeof p.showHidden === 'boolean' ? { showHidden: p.showHidden } : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
        });

      case 'fs.createDirectory':
        return pool.createDirectory(principal, {
          parentPath: String(p.parentPath ?? ''),
          name: String(p.name ?? ''),
          callerEnv: parseCallerEnvParam(p.callerEnv),
        });

      case 'workspaces.register':
        if (typeof p.pluginDataDir !== 'string' || p.pluginDataDir.length === 0) {
          throw new Error('workspaces.register requires pluginDataDir.');
        }
        return pool.registerWorkspace(principal, {
          path: String(p.path ?? ''),
          pluginDataDir: p.pluginDataDir,
          callerEnv: parseCallerEnvParam(p.callerEnv),
        });

      case 'workspaces.hide':
        if (typeof p.pluginDataDir !== 'string' || p.pluginDataDir.length === 0) {
          throw new Error('workspaces.hide requires pluginDataDir.');
        }
        return pool.hideWorkspace(principal, {
          path: String(p.path ?? ''),
          pluginDataDir: p.pluginDataDir,
          callerEnv: parseCallerEnvParam(p.callerEnv),
        });

      case 'workspaces.searchText':
      case 'workspaces.searchFiles': {
        const searchOptions = {
          ...(typeof p.includeHidden === 'boolean' ? { includeHidden: p.includeHidden } : {}),
          ...(typeof p.respectGitignore === 'boolean'
            ? { respectGitignore: p.respectGitignore }
            : {}),
          ...(Array.isArray(p.excludeRules)
            ? {
                excludeRules: p.excludeRules
                  .filter((x): x is string => typeof x === 'string')
                  .slice(0, MAX_EXCLUSION_RULES),
              }
            : {}),
          ...(typeof p.defaultWorkspaceCwd === 'string' && p.defaultWorkspaceCwd.length > 0
            ? { defaultWorkspaceCwd: p.defaultWorkspaceCwd }
            : {}),
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
        };
        if (req.method === 'workspaces.searchText') {
          if (
            typeof p.cwd !== 'string' ||
            !p.cwd.trim() ||
            typeof p.relativePath !== 'string' ||
            typeof p.query !== 'string'
          ) {
            throw new Error('workspaces.searchText requires cwd, relativePath and query.');
          }
          return pool.searchWorkspaceText(principal, {
            ...searchOptions,
            cwd: p.cwd,
            relativePath: p.relativePath,
            query: p.query,
            signal: waitSignal,
          });
        }
        return pool.searchWorkspaceFiles(principal, {
          ...searchOptions,
          ...(typeof p.sessionId === 'string' && p.sessionId.length > 0
            ? { sessionId: p.sessionId }
            : {}),
          ...(typeof p.cwd === 'string' && p.cwd.length > 0 ? { cwd: p.cwd } : {}),
          ...(typeof p.query === 'string' ? { query: p.query } : {}),
          ...(typeof p.limit === 'number' && Number.isFinite(p.limit) ? { limit: p.limit } : {}),
        });
      }

      case 'workspaces.listDirectory':
        if (typeof p.cwd !== 'string' || p.cwd.trim().length === 0) {
          throw new Error('workspaces.listDirectory requires cwd.');
        }
        return pool.listWorkspaceDirectory(principal, {
          cwd: p.cwd,
          ...(typeof p.relativePath === 'string' ? { relativePath: p.relativePath } : {}),
          ...(typeof p.defaultWorkspaceCwd === 'string' && p.defaultWorkspaceCwd.length > 0
            ? { defaultWorkspaceCwd: p.defaultWorkspaceCwd }
            : {}),
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
        });

      case 'workspaces.readFile':
        if (
          typeof p.cwd !== 'string' ||
          p.cwd.trim().length === 0 ||
          typeof p.relativePath !== 'string' ||
          p.relativePath.trim().length === 0
        ) {
          throw new Error('workspaces.readFile requires cwd and relativePath.');
        }
        return pool.readWorkspaceFile(principal, {
          cwd: p.cwd,
          relativePath: p.relativePath,
          ...(p.mode === 'text' || p.mode === 'bytes'
            ? { mode: p.mode as ReadWorkspaceFileMode }
            : {}),
          ...(typeof p.offset === 'number' && Number.isFinite(p.offset)
            ? { offset: p.offset }
            : {}),
          ...(typeof p.maxBytes === 'number' && Number.isFinite(p.maxBytes)
            ? { maxBytes: p.maxBytes }
            : {}),
          ...(typeof p.expectedVersion === 'string' && p.expectedVersion.length > 0
            ? { expectedVersion: p.expectedVersion }
            : {}),
          ...(typeof p.defaultWorkspaceCwd === 'string' && p.defaultWorkspaceCwd.length > 0
            ? { defaultWorkspaceCwd: p.defaultWorkspaceCwd }
            : {}),
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
        });

      case 'workspaces.writeFile':
        if (
          typeof p.cwd !== 'string' ||
          p.cwd.trim().length === 0 ||
          typeof p.relativePath !== 'string' ||
          p.relativePath.trim().length === 0 ||
          typeof p.content !== 'string'
        ) {
          throw new Error('workspaces.writeFile requires cwd, relativePath, and content.');
        }
        return pool.writeWorkspaceFile(principal, {
          cwd: p.cwd,
          relativePath: p.relativePath,
          content: p.content,
          ...(typeof p.expectedSha256 === 'string' && p.expectedSha256.length > 0
            ? { expectedSha256: p.expectedSha256 }
            : {}),
          ...(typeof p.force === 'boolean' ? { force: p.force } : {}),
          ...(typeof p.defaultWorkspaceCwd === 'string' && p.defaultWorkspaceCwd.length > 0
            ? { defaultWorkspaceCwd: p.defaultWorkspaceCwd }
            : {}),
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
          signal: waitSignal,
        });

      case 'workspaces.createFile':
        if (
          typeof p.cwd !== 'string' ||
          p.cwd.trim().length === 0 ||
          typeof p.relativePath !== 'string' ||
          p.relativePath.trim().length === 0
        ) {
          throw new Error('workspaces.createFile requires cwd and relativePath.');
        }
        return pool.createWorkspaceFile(principal, {
          cwd: p.cwd,
          relativePath: p.relativePath,
          ...(typeof p.content === 'string' ? { content: p.content } : {}),
          ...(typeof p.defaultWorkspaceCwd === 'string' && p.defaultWorkspaceCwd.length > 0
            ? { defaultWorkspaceCwd: p.defaultWorkspaceCwd }
            : {}),
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
          signal: waitSignal,
        });

      case 'workspaces.createDirectory':
        if (
          typeof p.cwd !== 'string' ||
          p.cwd.trim().length === 0 ||
          typeof p.relativePath !== 'string' ||
          p.relativePath.trim().length === 0
        ) {
          throw new Error('workspaces.createDirectory requires cwd and relativePath.');
        }
        return pool.createWorkspaceDirectory(principal, {
          cwd: p.cwd,
          relativePath: p.relativePath,
          ...(typeof p.defaultWorkspaceCwd === 'string' && p.defaultWorkspaceCwd.length > 0
            ? { defaultWorkspaceCwd: p.defaultWorkspaceCwd }
            : {}),
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
          signal: waitSignal,
        });

      case 'workspaces.renameEntry':
        if (
          typeof p.cwd !== 'string' ||
          p.cwd.trim().length === 0 ||
          typeof p.oldRelativePath !== 'string' ||
          p.oldRelativePath.trim().length === 0 ||
          typeof p.newRelativePath !== 'string' ||
          p.newRelativePath.trim().length === 0
        ) {
          throw new Error(
            'workspaces.renameEntry requires cwd, oldRelativePath, and newRelativePath.',
          );
        }
        return pool.renameWorkspaceEntry(principal, {
          cwd: p.cwd,
          oldRelativePath: p.oldRelativePath,
          newRelativePath: p.newRelativePath,
          ...(typeof p.defaultWorkspaceCwd === 'string' && p.defaultWorkspaceCwd.length > 0
            ? { defaultWorkspaceCwd: p.defaultWorkspaceCwd }
            : {}),
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
          signal: waitSignal,
        });

      case 'workspaces.revealInFileManager':
        if (typeof p.cwd !== 'string' || p.cwd.trim().length === 0) {
          throw new Error('workspaces.revealInFileManager requires cwd.');
        }
        return pool.revealWorkspaceEntryInFileManager(principal, {
          cwd: p.cwd,
          ...(typeof p.relativePath === 'string' ? { relativePath: p.relativePath } : {}),
          ...(typeof p.defaultWorkspaceCwd === 'string' && p.defaultWorkspaceCwd.length > 0
            ? { defaultWorkspaceCwd: p.defaultWorkspaceCwd }
            : {}),
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
        });

      case 'workspaces.deleteEntry':
        if (
          typeof p.cwd !== 'string' ||
          p.cwd.trim().length === 0 ||
          typeof p.relativePath !== 'string' ||
          p.relativePath.trim().length === 0 ||
          typeof p.permanent !== 'boolean' ||
          (p.linkOnly !== undefined && typeof p.linkOnly !== 'boolean')
        ) {
          throw new Error('workspaces.deleteEntry requires cwd, relativePath, and boolean permanent.');
        }
        return pool.deleteWorkspaceEntry(principal, {
          cwd: p.cwd,
          relativePath: p.relativePath,
          permanent: p.permanent,
          linkOnly: p.linkOnly === true,
          ...(typeof p.defaultWorkspaceCwd === 'string' && p.defaultWorkspaceCwd.length > 0
            ? { defaultWorkspaceCwd: p.defaultWorkspaceCwd }
            : {}),
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
          signal: waitSignal,
        });

      case 'workspaces.updatePinnedFile':
        if (
          typeof p.workspaceCwd !== 'string' ||
          p.workspaceCwd.trim().length === 0 ||
          typeof p.relativePath !== 'string' ||
          p.relativePath.trim().length === 0 ||
          typeof p.pinned !== 'boolean' ||
          typeof p.pluginDataDir !== 'string' ||
          p.pluginDataDir.trim().length === 0
        ) {
          throw new Error(
            'workspaces.updatePinnedFile requires workspaceCwd, relativePath, pinned, and pluginDataDir.',
          );
        }
        return pool.updatePinnedFile(principal, {
          workspaceCwd: p.workspaceCwd,
          relativePath: p.relativePath,
          pinned: p.pinned,
          ...(typeof p.defaultWorkspaceCwd === 'string' && p.defaultWorkspaceCwd.length > 0
            ? { defaultWorkspaceCwd: p.defaultWorkspaceCwd }
            : {}),
          pluginDataDir: p.pluginDataDir,
          callerEnv: parseCallerEnvParam(p.callerEnv),
          signal: waitSignal,
        });

      case 'workspaces.listSlashItems':
        return pool.listSlashItems(principal, {
          ...(typeof p.sessionId === 'string' && p.sessionId.length > 0
            ? { sessionId: p.sessionId }
            : {}),
          ...(typeof p.cwd === 'string' && p.cwd.length > 0 ? { cwd: p.cwd } : {}),
          ...(typeof p.agentId === 'string' && p.agentId.length > 0 ? { agentId: p.agentId } : {}),
          ...(typeof p.query === 'string' ? { query: p.query } : {}),
          ...(typeof p.defaultWorkspaceCwd === 'string' && p.defaultWorkspaceCwd.length > 0
            ? { defaultWorkspaceCwd: p.defaultWorkspaceCwd }
            : {}),
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
        });

      case 'panel.probeCatalog':
        if (typeof p.agentId !== 'string' || p.agentId.trim().length === 0) {
          throw new Error('panel.probeCatalog requires agentId.');
        }
        return pool.probeCatalog(principal, {
          agentId: p.agentId.trim(),
          ...(typeof p.cwd === 'string' && p.cwd.length > 0 ? { cwd: p.cwd } : {}),
          ...(typeof p.pluginDataDir === 'string' ? { pluginDataDir: p.pluginDataDir } : {}),
          ...(typeof p.force === 'boolean' ? { force: p.force } : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
        });

      default:
        throw new Error(`Unsupported daemon RPC method: ${req.method}`);
    }
  };

  server = createServer((socket) => {
    if (closing) {
      socket.destroy();
      return;
    }
    activeSockets.add(socket);
    const socketRpcControllers = new Map<number | string, AbortController>();
    let socketPausedForDrain = false;

    const sendWithBackpressure = (res: DaemonRpcResponse, closeAfter = false): Promise<void> => {
      if (socket.destroyed || !socket.writable) return Promise.resolve();
      let line: string;
      try {
        line = `${JSON.stringify(res)}\n`;
        const byteLen = Buffer.byteLength(line, 'utf8');
        if (byteLen > MAX_IPC_LINE_BYTES) {
          line = `${JSON.stringify({
            jsonrpc: '2.0',
            id: res.id ?? null,
            error: {
              code: -32603,
              message: `Daemon RPC response (${byteLen} bytes) exceeded MAX_IPC_LINE_BYTES (${MAX_IPC_LINE_BYTES} bytes).`,
            },
          })}\n`;
        }
      } catch (err: unknown) {
        line = `${JSON.stringify({
          jsonrpc: '2.0',
          id: res.id ?? null,
          error: {
            code: -32603,
            message: `Failed to serialize daemon response: ${
              err instanceof Error ? err.message : String(err)
            }`,
          },
        })}\n`;
      }
      if (closeAfter) {
        socket.end(line);
        return Promise.resolve();
      }

      return new Promise<void>((resolveWrite) => {
        let settled = false;
        const done = (): void => {
          if (settled) return;
          settled = true;
          socket.off('drain', onDrain);
          socket.off('close', done);
          socket.off('error', done);
          resolveWrite();
        };
        const onDrain = (): void => {
          if (!socket.destroyed && socketPausedForDrain) {
            socketPausedForDrain = false;
            socket.resume();
          }
          done();
        };

        const flushed = socket.write(line, (err) => {
          if (err || flushed) {
            done();
          }
        });
        if (flushed) {
          done();
        } else {
          if (!socketPausedForDrain && !socket.destroyed) {
            socketPausedForDrain = true;
            socket.pause();
          }
          socket.once('drain', onDrain);
          socket.once('close', done);
          socket.once('error', done);
        }
      });
    };

    const framer = new NdjsonLineFramer(
      MAX_IPC_LINE_BYTES,
      (rawLine) => {
        const trimmed = rawLine.trim();
        if (!trimmed) return;
        let parsedUnknown: unknown;
        try {
          parsedUnknown = JSON.parse(trimmed);
        } catch {
          void sendWithBackpressure(
            {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: 'Invalid JSON on daemon IPC' },
            },
            true,
          );
          return;
        }

        if (
          parsedUnknown === null ||
          typeof parsedUnknown !== 'object' ||
          Array.isArray(parsedUnknown)
        ) {
          void sendWithBackpressure({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Request: expected JSON-RPC object' },
          });
          return;
        }

        const rawObj = parsedUnknown as Record<string, unknown>;
        const reqId =
          typeof rawObj.id === 'number' || typeof rawObj.id === 'string' ? rawObj.id : null;
        if (reqId === null || typeof rawObj.method !== 'string' || rawObj.method.length === 0) {
          void sendWithBackpressure({
            jsonrpc: '2.0',
            id: reqId,
            error: {
              code: -32600,
              message:
                'Invalid Request: jsonrpc id (string|number) and non-empty method are required',
            },
          });
          return;
        }

        if (
          rawObj.method !== 'rpc.cancel' &&
          socketRpcControllers.size >= MAX_IN_FLIGHT_RPCS_PER_SOCKET
        ) {
          void sendWithBackpressure({
            jsonrpc: '2.0',
            id: reqId,
            error: {
              code: -32005,
              message: `Too many concurrent RPCs on connection (limit ${MAX_IN_FLIGHT_RPCS_PER_SOCKET})`,
            },
          });
          return;
        }

        const rpcAbort = new AbortController();
        socketRpcControllers.set(reqId, rpcAbort);
        totalInFlightRpcs += 1;

        const validatedReq: DaemonRpcRequest = {
          jsonrpc: '2.0',
          id: reqId,
          method: rawObj.method,
          ...(rawObj.params && typeof rawObj.params === 'object' && !Array.isArray(rawObj.params)
            ? { params: rawObj.params as Record<string, unknown> }
            : {}),
        };

        void dispatch(validatedReq, rpcAbort.signal, socketRpcControllers)
          .then(
            (result) => sendWithBackpressure({ jsonrpc: '2.0', id: reqId, result }),
            (err: unknown) => {
              const authCode: AuthorizationErrorCode | undefined =
                err instanceof AuthorizationError ? err.code : undefined;
              const daemonCode = err instanceof DaemonDrainingError ? err.code : undefined;
              const fileCode = err instanceof WorkspaceFileError ? err.code : undefined;
              const fileDetails = err instanceof WorkspaceFileError ? err.details : undefined;
              return sendWithBackpressure({
                jsonrpc: '2.0',
                id: reqId,
                error: {
                  code: authCode ? -32001 : fileCode ? -32002 : daemonCode ? -32003 : -32000,
                  message: err instanceof Error ? err.message : String(err),
                  ...(authCode
                    ? { data: { authErrorCode: authCode } }
                    : daemonCode
                      ? { data: { daemonErrorCode: daemonCode } }
                      : fileCode
                        ? {
                            data: {
                              workspaceFileErrorCode: fileCode,
                              ...(fileDetails ? { workspaceFileErrorDetails: fileDetails } : {}),
                            },
                          }
                        : {}),
                },
              });
            },
          )
          .finally(() => {
            socketRpcControllers.delete(reqId);
            totalInFlightRpcs = Math.max(0, totalInFlightRpcs - 1);
            maybeScheduleImmediateDrainExit();
          });
      },
      () => {
        void sendWithBackpressure(
          {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32600,
              message: `IPC request exceeded maximum frame size (${MAX_IPC_LINE_BYTES} bytes)`,
            },
          },
          true,
        );
      },
    );

    const cleanupSocket = (): void => {
      framer.clear();
      activeSockets.delete(socket);
      for (const ctrl of socketRpcControllers.values()) {
        ctrl.abort();
      }
      socketRpcControllers.clear();
    };

    socket.on('data', (chunk: Buffer) => {
      framer.push(chunk);
    });
    socket.on('close', cleanupSocket);
    socket.on('error', cleanupSocket);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(paths.socketPath, () => {
      server.off('error', reject);
      if (process.platform !== 'win32') {
        try {
          chmodSync(paths.socketPath, 0o600);
        } catch {}
      }
      resolve();
    });
  });

  return {
    paths,
    pool,
    runtimeBuildId,
    buildSequence,
    close,
  };
}

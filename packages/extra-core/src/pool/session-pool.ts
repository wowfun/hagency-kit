import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import {
  resolveAgentAndEffectiveChoices,
  selectCompatibleEffortForModel,
} from '../catalog/choice-resolver.js';
import {
  DEFAULT_SUBAGENT_CONFIG,
  loadHarnessPluginConfig,
  type GlobalPreferencesPatch,
} from '../config.js';
import {
  DAEMON_STORE_SCHEMA_VERSION,
  ensureDaemonStateDir,
  MAX_IPC_LINE_BYTES,
  resolveDaemonPaths,
  type DaemonPaths,
} from '../daemon/protocol.js';
import {
  assertSessionAliasName,
  evaluatePermissionPolicy,
} from '../permissions/policy.js';
import {
  assertOnApprovalRequest,
  assertPermissionTier,
  assertTurnIntent,
} from '../pure/contracts.js';
import {
  resolveCanonicalWslWorkspaceCase,
} from '../state/runtime-env-cache.js';
import {
  assertEffortIdentifier,
  assertRuntimePreference,
  canonicalizeAllowedRoots,
  captureCallerConfigEnv,
  captureSanitizedCallerEnv,
  detectHostEnvironment,
  isHarnessExecutionError,
  slicePreservingSurrogates,
  translatePathForTargetAsync,
  truncateUtf8Safe,
  type HostEnvironment,
} from '@hagency/harness-core';
import {
  assertResolvedCallerScope,
  buildInteractiveAccessProfile,
  resolveCallerScope,
  resolveCallerScopedConfigPath,
} from '../scope/resolve-caller-scope.js';
import {
  isChooserGuardRequest,
  isExactUuid,
  parseSessionIdFromStubOrUri,
} from '../pure/contracts.js';
import {
  buildPortableContextHandoff,
  computeMaxDestinationWireBytes,
  PromptExceedsDestinationLimitError,
  stripPortableHandoffEnvelope,
  type HandoffHistoricalTurn,
} from '../pure/portable-handoff.js';
import {
  assertCallerPrincipal,
  AuthorizationError,
  authorizeGlobalOperation,
  authorizeSessionOperation,
  buildPrincipalIdempotencyScopeKey,
  canPrincipalExecuteSessionOp,
  canPrincipalViewSessionInList,
  computeSessionAllowedActions,
  getPrincipalOwnerId,
  hashCapabilityToken,
  isWorkerModelPrincipal,
  resolveEffectiveSideChatAccess,
  type OpaqueCallerPrincipal,
  type SessionAuthorizationTarget,
  type SessionOperation,
} from '../pure/principal.js';
import {
  canonicalizeExistingDirectory,
  createHostDirectory,
  expandTildePath,
  listHostDirectory,
  normalizeWorkspaceIdentityKey,
  WorkspaceRegistryStore,
} from '../state/host-directories.js';
import { PinnedFilesStore } from '../state/pinned-files.js';
import {
  classifyAgentSkillDispatch,
  extractSlashSkillTokens,
  formatInvokedSkillBlock,
  MAX_INVOKED_SKILLS_PER_TURN,
  rewriteSkillTokensSigil,
  SKILL_BODY_MAX_BYTES,
} from '../pure/slash-skills.js';
import {
  isFilesystemRootPath,
  isRealpathWithinRoot,
  WorkspaceDiscoveryCache,
  type DiscoveredSkillRecord,
} from '../state/workspace-discovery.js';
import { searchWorkspaceText as searchWorkspaceTextFs } from '../state/workspace-text-search.js';
import {
  createWorkspaceDirectory as createWorkspaceDirectoryFs,
  createWorkspaceFile as createWorkspaceFileFs,
  deleteWorkspaceEntry as deleteWorkspaceEntryFs,
  listWorkspaceDirectory as listWorkspaceDirectoryFs,
  normalizeWorkspaceRelativePath,
  readWorkspaceFile as readWorkspaceFileFs,
  renameWorkspaceEntry as renameWorkspaceEntryFs,
  revealWorkspaceEntryInFileManager as revealWorkspaceEntryInFileManagerFs,
  toPosixRelPath,
  WorkspaceFileError,
  writeWorkspaceFile as writeWorkspaceFileFs,
} from '../state/workspace-files.js';
import {
  NativePrivacyTombstoneStore,
  type NativePrivacyTombstone,
} from '../state/native-privacy-tombstones.js';
import { CatalogCacheStore } from '../state/panel-stores.js';
import {
  coalesceToolSnapshotEvents,
  MAX_RETAINED_TURN_OUTPUT_BYTES,
  RetainedTranscriptStore,
  sliceTurnRecordUtf8ByByteOffset,
  sliceUtf8ByByteOffset,
  toInlineTranscriptTurnRecord,
  type PersistedLogicalSessionHeader,
  type PersistedTurnRecord,
} from '../state/retained-transcripts.js';
import type {
  CancelScope,
  ContextSeedCommit,
  ContextSeedPreview,
  CreateWorkspaceEntryResult,
  DeleteWorkspaceEntryResult,
  DriverOpenSpec,
  DriverSessionHandle,
  DriverSessionSink,
  DriverTurnAttachment,
  DriverTurnSkill,
  HydratedNativeTurn,
  ListHostDirectoryResult,
  ListSlashItemsResult,
  ListWorkspaceDirectoryResult,
  MessageSegmentPhase,
  MessageSegmentRole,
  NativeSessionBinding,
  NativeSessionListPage,
  NativeSessionSummary,
  ObservedAgentSkill,
  OnApprovalRequest,
  PendingActionRequest,
  PendingActionResolution,
  PermissionTier,
  PinnedFileRecord,
  PromptAttachmentInput,
  QueryWorkbenchSessionsResult,
  ReadTranscriptRequestOptions,
  ReadTranscriptResult,
  ReadWorkspaceFileMode,
  ReadWorkspaceFileResult,
  RegisteredWorkspaceRecord,
  RenameWorkspaceEntryResult,
  ResolvedInteractionRecord,
  ResolvedRuntime,
  RevealWorkspaceEntryResult,
  RuntimePreference,
  SearchWorkspaceFilesResult,
  SearchWorkspaceTextInput,
  SeededMainContextPayload,
  SessionAttachmentSummary,
  SessionCommandDescriptor,
  SessionEvent,
  SessionEventPayload,
  SessionLaunchContext,
  SessionPinnedChoices,
  SessionRole,
  SessionState,
  SessionSummary,
  SideChatAccess,
  StopReason,
  SubagentDriver,
  TargetDescriptor,
  TargetModelCatalog,
  TranscriptBaseline,
  TranscriptTurnRecord,
  TranscriptTurnSegment,
  TurnIntent,
  TurnOrigin,
  WaitSnapshot,
  WorkbenchEntrypoint,
  WorkbenchPanelSnapshot,
  WorkbenchWorkspaceGroup,
  WriteWorkspaceFileResult,
} from '../types.js';
import {
  PanelStateService,
  selectDefaultAgentFromList,
} from './panel-state-service.js';
import {
  buildBoundedWaitSnapshot,
  extractElicitationSchemaFields,
  extractElicitationSchemaLines,
  formatBoundedActionDetails,
  makeCompactPreview,
  MAX_INLINE_OUTPUT_BYTES,
  MAX_INLINE_OUTPUT_CHARS,
  MAX_SNAPSHOT_IPC_BYTES,
  unlinkSubagentRoutingStub,
  writeSubagentRoutingStub,
} from './schema-and-routing.js';

export {
  extractElicitationSchemaFields,
  extractElicitationSchemaLines,
  isChooserGuardRequest,
  MAX_INLINE_OUTPUT_BYTES,
  MAX_INLINE_OUTPUT_CHARS,
  MAX_SNAPSHOT_IPC_BYTES,
};

export const DEFAULT_HOST_WAIT_MS = 90_000;
export const DEFAULT_UI_FIRST_WAIT_MS = 2_500;
export const MAX_HOST_WAIT_MS = 150_000;
export const EPHEMERAL_IDLE_LINGER_MS = 3 * 60_000;

const MAX_EVENT_RING_SIZE = 1_024;
const MAX_LIVE_TURN_RECORDS = 64;
const MAX_RESOLVED_INTERACTIONS = 32;
const RESOLVED_INTERACTION_TTL_MS = 15 * 60_000;
const IDEMPOTENCY_CACHE_MAX = 128;
const IDEMPOTENCY_TTL_MS = 5 * 60_000;
const WAKE_CLAIM_LEASE_MS = 15_000;
const STALE_DETACHED_WAKE_MS = 24 * 60 * 60_000;
const FOCUS_HINT_TTL_MS = 120_000;
const INLINE_TRANSCRIPT_OUTPUT_BYTES = 32 * 1024;
const MAX_TRANSCRIPT_PAGE_IPC_BYTES = 4 * 1024 * 1024;
const MAX_SINGLE_TRANSCRIPT_EVENT_SNAPSHOT_BYTES = 256 * 1024;
const MAX_ACTIVE_TURN_SEGMENTS = 64;
const MAX_ACTIVE_THOUGHT_SEGMENTS = 32;
const UNCOLLECTED_EPHEMERAL_RAM_GRACE_MS = 10 * 60_000;
const MAX_TRANSCRIPT_READ_WAITERS_PER_SESSION = 8;
const MAX_TRANSCRIPT_READ_WAITERS_GLOBAL = 32;
const MAX_TRANSCRIPT_READ_WAIT_MS = 2_500;
const TRANSCRIPT_READ_DELTA_BATCH_MS = 24;
const MAX_PEER_SEED_MESSAGE_BYTES = 2_400;
const MAX_PEER_SEED_TOTAL_BYTES = 20_000;
const MAX_ATTACHMENTS_PER_TURN = 12;
const MAX_SINGLE_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_SINGLE_FILE_ATTACHMENT_BYTES = 32 * 1024 * 1024;
const MAX_TURN_ATTACHMENTS_BYTES = 24 * 1024 * 1024;

function sanitizeAttachmentFileName(rawName: string): string {
  const leaf = (rawName.split(/[/\\]/).pop() ?? 'attachment').trim();
  const cleaned = leaf
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 80);
  return cleaned || 'attachment';
}

interface StagedSessionAttachment {
  readonly kind: 'image' | 'file';
  readonly name: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly hostPath: string;
  readonly dataBase64?: string;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface PendingActionEntry {
  readonly request: PendingActionRequest;
  readonly deferred: Deferred<PendingActionResolution>;
  readonly providerRequestKey?: string;
  readonly rawDetailsJson?: string;
}

interface ActiveTurnSegmentEntry {
  readonly segmentId: string;
  readonly firstSeq: number;
  lastUpdateSeq: number;
  role: MessageSegmentRole;
  text: string;
  phase?: MessageSegmentPhase;
  afterTool: boolean;
  final: boolean;
}

function isPersistedTurnSettled(turn: PersistedTurnRecord): boolean {
  return !turn.inProgress && (turn.completedAt !== undefined || turn.stopReason !== undefined);
}

function hasLaunchIdentityChanged(
  prev: SessionPinnedChoices,
  next: SessionPinnedChoices,
): boolean {
  return (
    prev.agentId !== next.agentId ||
    prev.driver !== next.driver ||
    prev.targetId !== next.targetId ||
    prev.runtime !== next.runtime
  );
}

function isRuntimePreferenceCompatibleWithResolved(
  requested: RuntimePreference,
  resolved: ResolvedRuntime | undefined,
  hostRuntime: ResolvedRuntime,
): boolean {
  if (!resolved) return true;
  if (requested === 'windows') return resolved === 'windows';
  if (requested === 'wsl') return resolved === 'wsl' || resolved === 'linux';
  if (requested === 'native') return resolved === hostRuntime;
  // requested === 'auto': on WSL/Linux/macOS, 'auto' prefers hostRuntime over Windows
  return hostRuntime === 'windows' ? resolved === 'windows' : resolved !== 'windows';
}

interface BuiltTurnOutputSegments {
  readonly outputText: string;
  readonly outputTotalChars: number;
  readonly outputByteLength: number;
  readonly outputTruncated: boolean;
  readonly segments: readonly TranscriptTurnSegment[];
  readonly closingSegmentId?: string;
  readonly synthesizedClosingSegment?: {
    readonly segmentId: string;
    readonly text: string;
  };
}

function buildTurnOutputFromActiveSegments(
  segmentsMap: ReadonlyMap<string, ActiveTurnSegmentEntry>,
  lastWorkSeq: number,
  fallbackFinalText?: string,
  options?: {
    readonly authoritativeFinalAnswer?: string;
    readonly omittedProgressCount?: number;
    readonly turnStreamTruncated?: boolean;
  },
): BuiltTurnOutputSegments {
  const rawAssistantEntries = [...segmentsMap.values()].filter(
    (s) => s.role === 'assistant' && s.text.length > 0,
  );
  const authFinal = options?.authoritativeFinalAnswer;
  const omittedCount = options?.omittedProgressCount ?? 0;

  if (rawAssistantEntries.length === 0) {
    const rawFallback = authFinal ?? fallbackFinalText ?? '';
    const prefix =
      omittedCount > 0
        ? `[…${omittedCount} earlier progress segment(s) omitted…]\n\n`
        : '';
    const full = prefix && rawFallback ? `${prefix}${rawFallback}` : rawFallback || prefix.trim();
    const bounded = truncateUtf8Safe(full, MAX_RETAINED_TURN_OUTPUT_BYTES);
    return {
      outputText: bounded.slice,
      outputTotalChars: full.length,
      outputByteLength: bounded.byteLength,
      outputTruncated: Boolean(bounded.truncated || options?.turnStreamTruncated),
      segments: [],
      ...(authFinal && authFinal.length > 0
        ? {
            closingSegmentId: 'final-answer',
            synthesizedClosingSegment: { segmentId: 'final-answer', text: authFinal },
          }
        : {}),
    };
  }

  const assistantEntries: ActiveTurnSegmentEntry[] = rawAssistantEntries.map((e) => ({ ...e }));
  let synthesizedClosingSegment:
    | { readonly segmentId: string; readonly text: string }
    | undefined;

  if (authFinal && authFinal.length > 0) {
    const rawJoined = assistantEntries.map((e) => e.text).join('\n\n');
    const tailEntry = assistantEntries[assistantEntries.length - 1]!;
    const tailIsPostWork =
      tailEntry.lastUpdateSeq > lastWorkSeq && tailEntry.phase !== 'commentary';

    if (authFinal !== tailEntry.text && authFinal !== rawJoined) {
      if (authFinal.length > rawJoined.length && authFinal.startsWith(rawJoined)) {
        const extra = authFinal.slice(rawJoined.length);
        tailEntry.text += extra;
        synthesizedClosingSegment = { segmentId: tailEntry.segmentId, text: tailEntry.text };
      } else if (tailIsPostWork) {
        if (authFinal.length > tailEntry.text.length && authFinal.startsWith(tailEntry.text)) {
          tailEntry.text = authFinal;
        } else {
          tailEntry.text = authFinal;
        }
        tailEntry.phase = 'final_answer';
        tailEntry.final = true;
        synthesizedClosingSegment = { segmentId: tailEntry.segmentId, text: authFinal };
      } else {
        const synthSeq = Math.max(lastWorkSeq + 1, tailEntry.lastUpdateSeq + 1);
        const synthId = 'final-answer';
        assistantEntries.push({
          segmentId: synthId,
          firstSeq: synthSeq,
          lastUpdateSeq: synthSeq,
          role: 'assistant',
          text: authFinal,
          phase: 'final_answer',
          afterTool: lastWorkSeq > 0,
          final: true,
        });
        synthesizedClosingSegment = { segmentId: synthId, text: authFinal };
      }
    }
  }

  if (omittedCount > 0) {
    const first = assistantEntries[0]!;
    assistantEntries.unshift({
      segmentId: 'omitted-progress',
      firstSeq: Math.max(1, first.firstSeq - 1),
      lastUpdateSeq: Math.max(1, first.firstSeq - 1),
      role: 'assistant',
      text: `[…${omittedCount} earlier progress segment(s) omitted…]`,
      phase: 'commentary',
      afterTool: false,
      final: true,
    });
  }

  const lastIdx = assistantEntries.length - 1;
  const lastEntry = assistantEntries[lastIdx]!;
  const lastIsClosing =
    lastEntry.lastUpdateSeq > lastWorkSeq ||
    (lastEntry.phase === 'final_answer' && lastEntry.lastUpdateSeq >= lastWorkSeq);

  const pieces: string[] = [];
  const descriptors: TranscriptTurnSegment[] = [];
  let charCursor = 0;
  let byteCursor = 0;
  let totalRawChars = 0;
  let truncated = Boolean(options?.turnStreamTruncated);

  for (let i = 0; i < assistantEntries.length; i += 1) {
    const entry = assistantEntries[i]!;
    const sep = i > 0 ? '\n\n' : '';
    totalRawChars += sep.length + entry.text.length;
    if (byteCursor >= MAX_RETAINED_TURN_OUTPUT_BYTES) {
      truncated = true;
      continue;
    }

    const remainingCap = MAX_RETAINED_TURN_OUTPUT_BYTES - byteCursor - sep.length;
    if (remainingCap <= 0) {
      truncated = true;
      continue;
    }
    if (sep) {
      pieces.push(sep);
      charCursor += sep.length;
      byteCursor += sep.length;
    }
    const boundedSeg = truncateUtf8Safe(entry.text, remainingCap);
    pieces.push(boundedSeg.slice);
    const isClosing = i === lastIdx && lastIsClosing;
    descriptors.push({
      segmentId: entry.segmentId,
      firstSeq: entry.firstSeq,
      charOffset: charCursor,
      charLength: boundedSeg.slice.length,
      byteOffset: byteCursor,
      byteLength: boundedSeg.byteLength,
      afterTool: entry.afterTool,
      isClosing,
    });
    charCursor += boundedSeg.slice.length;
    byteCursor += boundedSeg.byteLength;
    if (boundedSeg.truncated) {
      truncated = true;
    }
  }

  return {
    outputText: pieces.join(''),
    outputTotalChars: totalRawChars,
    outputByteLength: byteCursor,
    outputTruncated: truncated,
    segments: descriptors,
    ...(lastIsClosing ? { closingSegmentId: lastEntry.segmentId } : {}),
    ...(synthesizedClosingSegment ? { synthesizedClosingSegment } : {}),
  };
}

function canPrincipalProjectSessionCommands(
  principal: OpaqueCallerPrincipal,
  target: SessionAuthorizationTarget,
): boolean {
  if (principal.kind === 'file_token_readonly') return false;
  if (principal.kind === 'mcp_app' && principal.appScope === 'card_scoped') return false;
  if (principal.kind === 'mcp_app' && principal.appScope === 'session_scoped') {
    const sendOp: SessionOperation =
      target.role === 'subagent' ? 'ui_followup_send' : 'side_send';
    return canPrincipalExecuteSessionOp(principal, target, sendOp);
  }
  const sendOp: SessionOperation =
    target.role === 'subagent'
      ? principal.kind === 'mcp_model'
        ? 'subagent_send'
        : 'ui_followup_send'
      : 'side_send';
  return (
    canPrincipalExecuteSessionOp(principal, target, sendOp) ||
    canPrincipalExecuteSessionOp(principal, target, 'steer')
  );
}

function getActiveTurnBuiltOutput(session: LiveLogicalSession): BuiltTurnOutputSegments {
  if (!session.activeTurnOutputCache) {
    session.activeTurnOutputCache = buildTurnOutputFromActiveSegments(
      session.activeTurnSegments,
      session.activeTurnLastWorkSeq,
      undefined,
      {
        omittedProgressCount: session.activeTurnOmittedProgressCount,
        turnStreamTruncated: session.activeTurnStreamTruncated,
      },
    );
  }
  return session.activeTurnOutputCache;
}

interface LiveLogicalSession {
  readonly sessionId: string;
  readonly createdAt: number;
  readonly ownerConversationId: string;
  readonly role: SessionRole;
  readonly sideChatAccess?: SideChatAccess;
  readonly name?: string;
  readonly label?: string;
  launchContext: SessionLaunchContext;
  readonly authorizedWorkerIds: Set<string>;
  readonly reviewLocked: boolean;
  readonly viewToken: string;
  readonly waitToken: string;
  waitTokenHash: string;

  seededMainContext?: SeededMainContextPayload;
  mainContextDismissed?: boolean;
  attachmentStagingDir?: string;

  pinnedChoices: SessionPinnedChoices;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  revision: number;

  activeGeneration: number;
  nativeBindings: NativeSessionBinding[];
  nativeSessionId: string;
  resolvedRuntime?: ResolvedRuntime;
  handle?: DriverSessionHandle;
  needsHandoffOnNextTurn: boolean;
  startupAbort?: AbortController;
  transitionChain: Promise<void>;
  transitionDepth: number;
  transitionGen: number;
  deleted?: boolean;

  keepOpen: boolean;
  retainTranscripts: boolean;
  idleTtlMs: number;
  rememberedScopes: Set<string>;
  pluginDataDir?: string;
  callerEnv: Readonly<Record<string, string>>;
  configEnv: Readonly<Record<string, string>>;
  explicitCallerEnvProvided: boolean;
  transcriptFileUri?: string;

  state: SessionState;
  turnCount: number;
  activeTurnId?: string;
  activeTurnApprovalPolicy: OnApprovalRequest;
  activeTurnAbort?: AbortController;
  activeTurnAutoDeniedCount: number;
  activeTurnOutputCache?: BuiltTurnOutputSegments;
  activeTurnSawTool: boolean;
  activeTurnLastWorkSeq: number;
  activeTurnAssistantBytes: number;
  activeTurnOmittedProgressCount: number;
  activeTurnStreamTruncated: boolean;
  activeTurnSegments: Map<string, ActiveTurnSegmentEntry>;
  activeTurnThoughtFirstSeq: Map<string, number>;
  activeTurnUnpersistedEvents: SessionEvent[];
  pendingThought?: {
    readonly seq: number;
    readonly timestamp: number;
    readonly turnId?: string;
    readonly segmentId: string;
    phase?: MessageSegmentPhase;
    chunks: string[];
    charLen: number;
  };
  liveCommands: readonly SessionCommandDescriptor[];
  liveSkills: readonly ObservedAgentSkill[];
  commandsRevision: number;
  lastTurnId?: string;
  lastTurnSettledAt?: number;
  lastSettledSubmission?: {
    readonly scopeKey?: string;
    readonly submissionId: string;
    readonly payloadDigest: string;
    readonly turnId: string;
  };
  pendingDelivery?: {
    readonly turnId: string;
    readonly expiresAt: number;
    readonly waitTokenHash: string;
    readonly detachedWake?: boolean;
  };
  activeOwnerWaiterCount: number;
  hadOwnerWaiterAtSettle?: boolean;
  lastCollectedTurnId?: string;
  lastMcpDeliveredTurnId?: string;
  detachedWakeTurnId?: string;
  detachedWakeSetAt?: number;
  wakeClaimExpiresAt?: number;
  lastOutputPreview?: string;
  lastStopReason?: StopReason;
  lastDiagnostic?: string;
  deliveryUncertain?: boolean;

  nextSeq: number;
  evictedBeforeSeq: number;
  turnsRevision: number;
  readonly epochId: string;
  events: SessionEvent[];
  liveEventsBytes: number;
  fullSnapshotEventsCache?: {
    readonly nextSeq: number;
    readonly evictedBeforeSeq: number;
    readonly pendingThoughtSeq: number;
    readonly pendingThoughtChunkCount: number;
    readonly events: readonly SessionEvent[];
  };
  turns: Map<string, PersistedTurnRecord>;
  pendingRequests: Map<string, PendingActionEntry>;
  resolvedInteractions: ResolvedInteractionRecord[];
  stateChangeWaiters: Set<() => void>;
  transcriptReadWaiters: Set<() => void>;
  readDeltaBatchTimer?: NodeJS.Timeout;
  closePromise?: Promise<void>;
  updatedAt: number;
}

export interface RunSubagentInput {
  readonly cwd: string;
  readonly prompt: string;
  readonly agent?: string;
  readonly additionalDirectories?: readonly string[];
  readonly resumeNativeSessionId?: string;
  readonly runtime?: RuntimePreference;
  readonly permissionTier?: PermissionTier;
  readonly intent?: TurnIntent;
  readonly onApprovalRequest?: OnApprovalRequest;
  readonly keepOpen?: boolean;
  readonly model?: string;
  readonly effort?: string;
  readonly name?: string;
  readonly label?: string;
  readonly clientRequestId?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly pluginDataDir?: string;
  readonly startupTimeoutMs?: number;
  readonly waitMs?: number;
  readonly waitSignal?: AbortSignal;
}

export interface SendSubagentInput {
  readonly sessionId: string;
  readonly prompt: string;
  readonly agent?: string;
  readonly permissionTier?: PermissionTier;
  readonly onApprovalRequest?: OnApprovalRequest;
  readonly keepOpen?: boolean;
  readonly model?: string;
  readonly effort?: string;
  readonly clientRequestId?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly pluginDataDir?: string;
  readonly includeTranscriptAfterSeq?: number;
  readonly waitMs?: number;
  readonly waitSignal?: AbortSignal;
}

export interface CreateSideChatInput {
  readonly cwd: string;
  readonly additionalDirectories?: readonly string[];
  readonly agent?: string;
  readonly runtime?: RuntimePreference;
  readonly permissionTier?: PermissionTier;
  readonly model?: string;
  readonly effort?: string;
  readonly title?: string;
  readonly name?: string;
  readonly seededMainContext?: SeededMainContextPayload;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly pluginDataDir?: string;
  readonly loadedConfig?: ReturnType<typeof loadHarnessPluginConfig>;
}

export interface SendSideChatInput {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly prompt: string;
  readonly attachments?: readonly PromptAttachmentInput[];
  readonly contextSeed?: ContextSeedCommit;
  readonly verifiedMainContextSeed?: {
    readonly text: string;
    readonly messageCount: number;
    readonly byteLength: number;
  };
  readonly agent?: string;
  readonly runtime?: RuntimePreference;
  readonly permissionTier?: PermissionTier;
  readonly model?: string;
  readonly effort?: string;
  readonly onApprovalRequest?: OnApprovalRequest;
  readonly clientRequestId?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly pluginDataDir?: string;
  readonly includeTranscriptAfterSeq?: number;
  readonly waitMs?: number;
  readonly waitSignal?: AbortSignal;
}

export interface UpdateSessionChoicesInput {
  readonly sessionId: string;
  readonly expectedRevision?: number;
  readonly agent?: string;
  readonly runtime?: RuntimePreference;
  readonly permissionTier?: PermissionTier;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly pluginDataDir?: string;
}

export interface UpdateSessionMetadataPatch {
  readonly title?: string | null;
  readonly pinned?: boolean;
  readonly archived?: boolean;
  readonly dismissMainContext?: boolean;
}

export interface RespondSessionInput {
  readonly sessionId: string;
  readonly requestId?: string;
  readonly requestIds?: readonly string[];
  readonly resolution: PendingActionResolution;
  readonly includeTranscriptAfterSeq?: number;
  readonly waitMs?: number;
  readonly waitSignal?: AbortSignal;
}

export interface ListNativeSessionsInput {
  readonly agent?: string;
  readonly cwd?: string;
  readonly cursor?: string;
  readonly includeDeleted?: boolean;
  readonly pluginDataDir?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface ImportNativeSessionInput {
  readonly role?: SessionRole;
  readonly agent: string;
  readonly nativeSessionId: string;
  readonly cwd: string;
  readonly name?: string;
  readonly label?: string;
  readonly title?: string;
  readonly includeDeleted?: boolean;
  readonly runtime?: RuntimePreference;
  readonly permissionTier?: PermissionTier;
  readonly pluginDataDir?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface QueryWorkbenchSessionsInput {
  readonly cwd?: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly includeSubagents?: boolean;
  readonly includeArchived?: boolean;
  readonly searchQuery?: string;
  readonly focusSessionId?: string;
  readonly defaultWorkspaceCwd?: string;
  readonly conversationWorkspaceCwd?: string;
  readonly pluginDataDir?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
}

export interface GetWorkbenchStateInput {
  readonly entrypoint?: WorkbenchEntrypoint;
  readonly defaultWorkspaceCwd?: string;
  readonly conversationWorkspaceCwd?: string;
  readonly agentId?: string;
  readonly includeSubagents?: boolean;
  readonly focusSessionId?: string;
  readonly mainContextPreview?: ContextSeedPreview;
  readonly pluginDataDir?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly knownAgents?: readonly TargetDescriptor[];
}

export interface PeekSessionResult {
  readonly session: SessionSummary;
  readonly turnId?: string;
  readonly cursor: number;
  readonly outputSlice?: string;
  readonly outputOffset?: number;
  readonly outputTotalChars?: number;
  readonly outputHasMore?: boolean;
  readonly detailsSlice?: string;
  readonly detailsOffset?: number;
  readonly detailsTotalChars?: number;
  readonly detailsHasMore?: boolean;
}

export interface SessionPoolOptions {
  readonly drivers: ReadonlyMap<string, SubagentDriver>;
  readonly stateDir?: string;
  readonly persistDir?: string;
  readonly daemonPaths?: DaemonPaths;
  readonly globalConfigPath?: string;
  readonly onIdleEmpty?: () => void;
  readonly onDrainEmpty?: () => void;
  readonly reaperIntervalMs?: number;
  readonly sessionIdleTtlMs?: number;
  readonly ephemeralIdleLingerMs?: number;
  readonly daemonIdleTtlMs?: number;
  readonly maxActiveSessions?: number;
  readonly disableExternalDiscoveryCli?: boolean;
}

function validateCanonicalDirectory(dirPath: string, fieldName: string): string {
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error(`Invalid ${fieldName}: directory path must be non-empty.`);
  }
  const resolved = resolve(trimmed);
  if (!existsSync(resolved)) {
    throw new Error(`Directory for ${fieldName} does not exist: "${resolved}"`);
  }
  const [canonical] = canonicalizeAllowedRoots(resolved, []);
  return canonical ?? resolved;
}

function normalizeLaunchContext(
  cwd: string,
  additionalDirectories?: readonly string[],
): SessionLaunchContext {
  const canonicalCwd = resolveCanonicalWslWorkspaceCase(validateCanonicalDirectory(cwd, 'cwd'));
  const extras = (additionalDirectories ?? [])
    .filter((d) => typeof d === 'string' && d.trim().length > 0)
    .map((d, idx) =>
      resolveCanonicalWslWorkspaceCase(
        validateCanonicalDirectory(d, `additionalDirectories[${idx}]`),
      ),
    )
    .filter((dir) => dir !== canonicalCwd);
  return {
    cwd: canonicalCwd,
    additionalDirectories: [...new Set(extras)],
  };
}

function hashIdempotencyPayload(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

function stripInjectedContextPrefixes(rawPrompt: string): string {
  const withoutHandoff = stripPortableHandoffEnvelope(rawPrompt);
  return withoutHandoff
    .replace(/^<main_conversation_context>[\s\S]*?<\/main_conversation_context>\s*/i, '')
    .replace(/^<peer_session_context>[\s\S]*?<\/peer_session_context>\s*/i, '')
    .trim();
}

function buildFormattedPeerContextAtSeq(
  turns: readonly PersistedTurnRecord[],
  throughSeq: number,
): {
  readonly text: string;
  readonly digest: string;
  readonly messageCount: number;
  readonly byteLength: number;
} {
  const eligible = turns
    .filter(
      (t) =>
        isPersistedTurnSettled(t) &&
        (t.completedSeq ?? t.startedSeq ?? t.turnNumber) <= throughSeq,
    )
    .sort((a, b) => a.turnNumber - b.turnNumber);

  const collectedReversed: Array<{ readonly role: 'User' | 'Assistant'; readonly text: string }> =
    [];
  let totalBytes = 0;

  for (let i = eligible.length - 1; i >= 0; i -= 1) {
    const turn = eligible[i]!;
    const cleanReply = turn.outputText.trim();
    if (cleanReply) {
      const boundedReply = truncateUtf8Safe(cleanReply, MAX_PEER_SEED_MESSAGE_BYTES);
      const replyEntry = boundedReply.truncated ? `${boundedReply.slice}…` : boundedReply.slice;
      const entryBytes = Buffer.byteLength(replyEntry, 'utf8') + 16;
      if (collectedReversed.length > 0 && totalBytes + entryBytes > MAX_PEER_SEED_TOTAL_BYTES) {
        break;
      }
      collectedReversed.push({ role: 'Assistant', text: replyEntry });
      totalBytes += entryBytes;
    }

    const cleanPrompt = stripInjectedContextPrefixes(turn.promptText);
    if (cleanPrompt) {
      const boundedPrompt = truncateUtf8Safe(cleanPrompt, MAX_PEER_SEED_MESSAGE_BYTES);
      const promptEntry = boundedPrompt.truncated
        ? `${boundedPrompt.slice}…`
        : boundedPrompt.slice;
      const entryBytes = Buffer.byteLength(promptEntry, 'utf8') + 12;
      if (collectedReversed.length > 0 && totalBytes + entryBytes > MAX_PEER_SEED_TOTAL_BYTES) {
        break;
      }
      collectedReversed.push({ role: 'User', text: promptEntry });
      totalBytes += entryBytes;
    }

    if (collectedReversed.length >= 24) break;
  }

  if (collectedReversed.length === 0) {
    return {
      text: '',
      digest: createHash('sha256').update('', 'utf8').digest('hex'),
      messageCount: 0,
      byteLength: 0,
    };
  }

  const chronological = collectedReversed.reverse();
  const formatted = chronological.map((m) => `[${m.role}]:\n${m.text}`).join('\n\n');
  return {
    text: formatted,
    digest: createHash('sha256').update(formatted, 'utf8').digest('hex'),
    messageCount: chronological.length,
    byteLength: Buffer.byteLength(formatted, 'utf8'),
  };
}

interface WorkbenchKeysetCursor {
  readonly p: 0 | 1;
  readonly u: number;
  readonly id: string;
}

function encodeWorkbenchKeysetCursor(s: SessionSummary): string {
  const payload: WorkbenchKeysetCursor = {
    p: s.pinned ? 1 : 0,
    u: s.updatedAt,
    id: s.sessionId,
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeWorkbenchKeysetCursor(raw: string | undefined): WorkbenchKeysetCursor | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(raw.trim(), 'base64url').toString('utf8')) as Partial<WorkbenchKeysetCursor>;
    if (
      (parsed.p === 0 || parsed.p === 1) &&
      typeof parsed.u === 'number' &&
      Number.isFinite(parsed.u) &&
      typeof parsed.id === 'string' &&
      parsed.id.length > 0
    ) {
      return { p: parsed.p, u: parsed.u, id: parsed.id };
    }
  } catch {}
  return undefined;
}

interface ReservedNativeOpening {
  readonly sessionId: string;
  readonly name?: string;
  readonly role: SessionRole;
  readonly sideChatAccess?: SideChatAccess;
  readonly ownerConversationId: string;
  readonly authorizedWorkerIds: readonly string[];
}

interface BoundNativeLookupEntry {
  readonly sessionId: string;
  readonly name?: string;
  readonly role: SessionRole;
  readonly sideChatAccess?: SideChatAccess;
  readonly ownerConversationId: string;
  readonly authorizedWorkerIds: readonly string[];
  readonly tombstoned: boolean;
  readonly historyHydrated: boolean;
}

export class SessionPool {
  readonly daemonInstanceId = randomUUID();
  private readonly drivers: ReadonlyMap<string, SubagentDriver>;
  private readonly paths: DaemonPaths;
  private readonly hostEnv: HostEnvironment = detectHostEnvironment();
  private readonly retainedStore: RetainedTranscriptStore;
  private readonly tombstoneStore: NativePrivacyTombstoneStore;
  private readonly workspaceRegistry = new WorkspaceRegistryStore();
  private readonly pinnedFilesStore = new PinnedFilesStore();
  private readonly workspaceFileWriteLocks = new Map<string, Promise<void>>();
  private readonly discoveryCache: WorkspaceDiscoveryCache;
  private readonly catalogCacheStore = new CatalogCacheStore();
  readonly panelService: PanelStateService;

  private readonly liveSessions = new Map<string, LiveLogicalSession>();
  private readonly reservedNativeOpenings = new Map<string, ReservedNativeOpening>();
  private readonly inFlightSubmissions = new Map<
    string,
    {
      readonly payloadDigest: string;
      readonly promise: Promise<WaitSnapshot>;
    }
  >();
  private readonly recentEphemeralSettlements = new Map<
    string,
    {
      readonly expiresAt: number;
      readonly payloadDigest: string;
      readonly sessionId: string;
      readonly turnId: string;
      readonly retainTranscripts: boolean;
    }
  >();
  private readonly focusedSessionByOwner = new Map<
    string,
    { readonly sessionId: string; readonly expiresAt: number }
  >();

  private stateRevision = 1;
  private draining = false;
  private totalTranscriptReadWaiters = 0;
  private readonly maxActiveSessions: number;
  private readonly defaultSessionIdleTtlMs: number;
  private readonly ephemeralIdleLingerMs: number;
  private readonly daemonIdleTtlMs: number;
  private lastActivityAt = Date.now();
  private reaperTimer?: NodeJS.Timeout;
  private reapInFlight = false;
  private closed = false;
  private disposePromise?: Promise<void>;

  constructor(private readonly options: SessionPoolOptions) {
    this.drivers = options.drivers;
    const basePaths = ensureDaemonStateDir(
      options.daemonPaths ?? resolveDaemonPaths(options.stateDir),
    );
    if (options.persistDir) {
      const absPersist = resolve(options.persistDir);
      mkdirSync(absPersist, { recursive: true, mode: 0o700 });
      this.paths = {
        ...basePaths,
        persistDir: absPersist,
        transcriptsDir: join(absPersist, `transcripts-s${DAEMON_STORE_SCHEMA_VERSION}`),
      };
    } else {
      this.paths = basePaths;
    }
    this.tombstoneStore = new NativePrivacyTombstoneStore(this.paths.persistDir);
    this.discoveryCache = new WorkspaceDiscoveryCache({
      ...(options.disableExternalDiscoveryCli ? { disableExternalCli: true } : {}),
    });
    this.retainedStore = new RetainedTranscriptStore(this.paths.transcriptsDir, {
      isProtectedSession: (id) => this.liveSessions.has(id),
      withEvictionBatch: (fn) => this.tombstoneStore.withBatch(fn),
      onBeforeEvictHeader: (header) => {
        this.recordPrivacyTombstonesForSession(header, 'evicted_retained');
      },
      onRemoveSessionFiles: (id) => {
        this.removeSessionAttachmentDir(id);
      },
    });
    // Crash reconciliation: only touch session/attachment directories that still exist on disk
    for (const deletedId of this.tombstoneStore.listDeletedSessionIds()) {
      if (existsSync(join(this.paths.transcriptsDir, deletedId))) {
        this.retainedStore.deleteSession(deletedId);
      }
      if (existsSync(join(this.paths.stateDir, 'attachments', deletedId))) {
        this.removeSessionAttachmentDir(deletedId);
      }
    }
    const attachmentsRoot = join(this.paths.stateDir, 'attachments');
    if (existsSync(attachmentsRoot)) {
      try {
        for (const entry of readdirSync(attachmentsRoot, { withFileTypes: true })) {
          if (entry.isDirectory() && !this.retainedStore.getHeader(entry.name)) {
            this.removeSessionAttachmentDir(entry.name);
          }
        }
      } catch {}
    }
    this.maxActiveSessions = Math.max(
      1,
      options.maxActiveSessions ?? DEFAULT_SUBAGENT_CONFIG.maxActiveSessions,
    );
    this.defaultSessionIdleTtlMs =
      options.sessionIdleTtlMs ?? DEFAULT_SUBAGENT_CONFIG.sessionIdleTtlMs;
    this.ephemeralIdleLingerMs = options.ephemeralIdleLingerMs ?? EPHEMERAL_IDLE_LINGER_MS;
    this.daemonIdleTtlMs = options.daemonIdleTtlMs ?? DEFAULT_SUBAGENT_CONFIG.daemonIdleTtlMs;

    this.panelService = new PanelStateService({
      drivers: this.drivers,
      globalConfigPath: options.globalConfigPath,
      catalogCacheStore: this.catalogCacheStore,
      requireDriver: (id) => this.requireDriver(id),
      assertProbeCapacity: () => {
        if (this.activeHandleCount() + this.panelService.activeProbeCount >= this.maxActiveSessions + 4) {
          throw new Error('Daemon probe capacity busy; retry shortly.');
        }
      },
    });

    const intervalMs = options.reaperIntervalMs ?? 15_000;
    this.reaperTimer = setInterval(() => {
      void this.reapIdleSessions();
    }, intervalMs);
    this.reaperTimer.unref?.();
  }

  private requireDriver(driverId: string): SubagentDriver {
    const drv = this.drivers.get(driverId);
    if (!drv) {
      throw new Error(`Driver "${driverId}" is not registered in SessionPool.`);
    }
    return drv;
  }

  get activeSessionCount(): number {
    return this.activeHandleCount();
  }

  get isDraining(): boolean {
    return this.draining;
  }

  private checkDrainEmpty(): void {
    if (!this.draining || this.closed) return;
    if (
      this.activeHandleCount() === 0 &&
      this.panelService.activeProbeCount === 0 &&
      ![...this.liveSessions.values()].some(
        (s) =>
          s.state === 'starting' ||
          s.state === 'running' ||
          s.state === 'requires_action' ||
          s.activeTurnId !== undefined ||
          s.startupAbort !== undefined ||
          s.pendingRequests.size > 0,
      )
    ) {
      this.options.onDrainEmpty?.();
    }
  }

  async enterDrainMode(): Promise<void> {
    this.draining = true;
    const idleSessionsWithHandles = [...this.liveSessions.values()].filter(
      (s) =>
        Boolean(s.handle) &&
        s.state === 'idle' &&
        !s.activeTurnId &&
        !s.startupAbort &&
        s.pendingRequests.size === 0,
    );
    if (idleSessionsWithHandles.length > 0) {
      await Promise.all(
        idleSessionsWithHandles.map((s) => this.retireDriverHandleOnly(s, 'daemon_drain_idle')),
      );
    }
    this.checkDrainEmpty();
  }

  get currentStateRevision(): number {
    return this.stateRevision;
  }

  private bumpStateRevision(): number {
    this.stateRevision += 1;
    return this.stateRevision;
  }

  private assertNotClosed(): void {
    if (this.closed) {
      throw new Error('SessionPool is shutting down and rejecting new operations.');
    }
  }

  private activeHandleCount(excludeSessionId?: string): number {
    let count = 0;
    for (const s of this.liveSessions.values()) {
      if (excludeSessionId && s.sessionId === excludeSessionId) continue;
      if (s.handle || s.state === 'starting' || s.startupAbort !== undefined) {
        count += 1;
      }
    }
    return count;
  }

  private makeSessionEpochId(sessionId: string): string {
    return `ep-${this.daemonInstanceId.slice(0, 8)}-${sessionId.slice(0, 8)}`;
  }

  private runSessionTransition<T>(
    session: LiveLogicalSession,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (session.transitionDepth === 0) {
      session.transitionDepth = 1;
      let resultPromise: Promise<T>;
      try {
        resultPromise = fn();
      } catch (syncErr) {
        session.transitionDepth = 0;
        return Promise.reject(syncErr);
      }
      session.transitionChain = resultPromise.then(
        () => {},
        () => {},
      );
      return resultPromise.finally(() => {
        session.transitionDepth = Math.max(0, session.transitionDepth - 1);
      });
    }
    session.transitionDepth += 1;
    const prev = session.transitionChain;
    let release!: () => void;
    session.transitionChain = new Promise<void>((res) => {
      release = res;
    });
    return prev.then(fn).finally(() => {
      session.transitionDepth = Math.max(0, session.transitionDepth - 1);
      release();
    });
  }

  private recordPrivacyTombstonesForSession(
    session: LiveLogicalSession | PersistedLogicalSessionHeader,
    kind: NativePrivacyTombstone['kind'],
    onlyBindings?: readonly NativeSessionBinding[],
  ): void {
    const effectiveSideAccess = resolveEffectiveSideChatAccess(
      session.role,
      session.sideChatAccess,
    );
    const bindings = onlyBindings ?? session.nativeBindings;
    const directNativeId = onlyBindings ? undefined : session.nativeSessionId;
    if (!directNativeId && !bindings.some((b) => Boolean(b.nativeSessionId))) {
      return;
    }
    this.tombstoneStore.recordSessionTombstones({
      sessionId: session.sessionId,
      role: session.role,
      ...(effectiveSideAccess ? { sideChatAccess: effectiveSideAccess } : {}),
      ...(session.role === 'subagent' ? { delegationOwnerId: session.ownerConversationId } : {}),
      ...(session.role === 'side_chat' && effectiveSideAccess === 'local_cli'
        ? { cliWorkspaceScopeId: session.ownerConversationId }
        : {}),
      driver: session.pinnedChoices.driver,
      targetId: session.pinnedChoices.targetId,
      ...(directNativeId ? { nativeSessionId: directNativeId } : {}),
      nativeBindings: bindings,
      kind,
    });
  }

  private reserveNativeOpening(
    driverId: string,
    targetId: string,
    nativeSessionId: string,
    meta: ReservedNativeOpening,
  ): () => void {
    const key = `${driverId}\0${targetId}\0${nativeSessionId}`;
    this.reservedNativeOpenings.set(key, meta);
    return () => {
      if (this.reservedNativeOpenings.get(key) === meta) {
        this.reservedNativeOpenings.delete(key);
      }
    };
  }

  private async reclaimIdleHandleToColdState(
    session: LiveLogicalSession,
    reason: string,
  ): Promise<void> {
    await this.retireDriverHandleOnly(session, reason);
    if (session.state === 'idle') {
      session.state = 'closed';
      this.flushSessionCheckpoint(session);
      this.bumpStateRevision();
    }
  }

  private async ensureHandleCapacity(forRole: SessionRole, forSessionId?: string): Promise<void> {
    if (this.activeHandleCount(forSessionId) < this.maxActiveSessions) return;

    const now = Date.now();
    // 1. Reclaim delivered ephemeral subagent idle handles first (never requires_action!)
    const ephemeralCandidates = [...this.liveSessions.values()]
      .filter(
        (s) =>
          s.sessionId !== forSessionId &&
          s.role === 'subagent' &&
          s.state === 'idle' &&
          s.pendingRequests.size === 0 &&
          s.handle &&
          !s.keepOpen &&
          (!s.lastTurnId || s.lastMcpDeliveredTurnId === s.lastTurnId || s.lastCollectedTurnId === s.lastTurnId),
      )
      .sort((a, b) => a.updatedAt - b.updatedAt);

    if (ephemeralCandidates.length > 0) {
      await this.reclaimIdleHandleToColdState(ephemeralCandidates[0]!, 'capacity_reclaim');
      if (this.activeHandleCount(forSessionId) < this.maxActiveSessions) return;
    }

    // 2. Fair warm-slot reclamation: cap idle warm `side_chat` handles under contention
    const idleSideChats = [...this.liveSessions.values()]
      .filter(
        (s) =>
          s.sessionId !== forSessionId &&
          s.role === 'side_chat' &&
          s.state === 'idle' &&
          s.pendingRequests.size === 0 &&
          s.handle,
      )
      .sort((a, b) => a.updatedAt - b.updatedAt);
    const maxWarmSideChatsUnderContention =
      forRole === 'subagent' ? Math.max(0, Math.floor(this.maxActiveSessions / 2)) : 0;

    if (idleSideChats.length > maxWarmSideChatsUnderContention && idleSideChats[0]) {
      await this.reclaimIdleHandleToColdState(idleSideChats[0], 'fair_warm_slot_reclaim');
      if (this.activeHandleCount(forSessionId) < this.maxActiveSessions) return;
    }

    // 3. Reclaim any expired idle handle
    for (const s of [...this.liveSessions.values()].sort((a, b) => a.updatedAt - b.updatedAt)) {
      if (s.sessionId === forSessionId) continue;
      const ttl = s.keepOpen ? s.idleTtlMs : Math.min(s.idleTtlMs, this.ephemeralIdleLingerMs);
      if (s.state === 'idle' && s.pendingRequests.size === 0 && s.handle && now - s.updatedAt >= ttl) {
        await this.reclaimIdleHandleToColdState(s, 'idle_ttl');
        if (this.activeHandleCount(forSessionId) < this.maxActiveSessions) return;
      }
    }

    if (this.activeHandleCount(forSessionId) >= this.maxActiveSessions) {
      throw new Error(
        `SessionPool capacity reached (${this.maxActiveSessions} active sessions). Close finished sessions or increase maxActiveSessions.`,
      );
    }
  }

  private toAuthTarget(session: LiveLogicalSession | PersistedLogicalSessionHeader): SessionAuthorizationTarget {
    if ('waitToken' in session) {
      return {
        sessionId: session.sessionId,
        ownerConversationId: session.ownerConversationId,
        ...(session.role === 'subagent' ? { delegationOwnerId: session.ownerConversationId } : {}),
        role: session.role,
        ...(session.sideChatAccess ? { sideChatAccess: session.sideChatAccess } : {}),
        authorizedWorkerIds: session.authorizedWorkerIds,
        viewToken: session.viewToken,
        waitToken: session.waitToken,
        ...(session.waitTokenHash ? { waitTokenHash: session.waitTokenHash } : {}),
      };
    }
    const header = session as PersistedLogicalSessionHeader;
    const effectiveSideAccess = resolveEffectiveSideChatAccess(
      header.role,
      header.sideChatAccess,
    );
    return {
      sessionId: header.sessionId,
      ownerConversationId: header.ownerConversationId,
      ...(header.role === 'subagent' ? { delegationOwnerId: header.ownerConversationId } : {}),
      role: header.role,
      ...(effectiveSideAccess ? { sideChatAccess: effectiveSideAccess } : {}),
      authorizedWorkerIds: header.authorizedWorkerIds,
      ...(header.viewToken ? { viewToken: header.viewToken } : {}),
      ...(header.pendingDelivery?.waitTokenHash
        ? { waitTokenHash: header.pendingDelivery.waitTokenHash }
        : {}),
    };
  }

  private resolveSessionIdOrAlias(
    rawIdOrAlias: string,
    ownerConversationId: string | undefined,
    expectedRole?: SessionRole,
  ): string {
    const parsedFromUri = parseSessionIdFromStubOrUri(rawIdOrAlias);
    const candidate = (parsedFromUri ?? rawIdOrAlias).trim();
    if (this.liveSessions.has(candidate) || isExactUuid(candidate)) {
      return candidate;
    }
    if (ownerConversationId) {
      const rolesToSearch: readonly SessionRole[] = expectedRole
        ? [expectedRole]
        : ['subagent', 'side_chat'];
      for (const role of rolesToSearch) {
        for (const live of this.liveSessions.values()) {
          if (
            live.ownerConversationId === ownerConversationId &&
            live.role === role &&
            live.name === candidate
          ) {
            return live.sessionId;
          }
        }
        const retained = this.retainedStore.findByAlias(ownerConversationId, role, candidate);
        if (retained) return retained.sessionId;
      }
    }
    return candidate;
  }

  private assertAliasAvailable(
    ownerConversationId: string,
    role: SessionRole,
    aliasName: string,
    excludeSessionId?: string,
  ): void {
    for (const live of this.liveSessions.values()) {
      if (
        live.sessionId !== excludeSessionId &&
        live.ownerConversationId === ownerConversationId &&
        live.role === role &&
        live.name === aliasName &&
        live.state !== 'closed'
      ) {
        throw new Error(
          `Session alias "${aliasName}" is already in use for role "${role}" in this conversation (sessionId=${live.sessionId}).`,
        );
      }
    }
  }

  private buildBoundNativeIndex(
    driverId: string,
    targetId: string,
  ): Map<string, BoundNativeLookupEntry> {
    const index = new Map<string, BoundNativeLookupEntry>();
    const prefix = `${driverId}\0${targetId}\0`;
    for (const [key, res] of this.reservedNativeOpenings.entries()) {
      if (key.startsWith(prefix)) {
        const nativeId = key.slice(prefix.length);
        index.set(nativeId, {
          sessionId: res.sessionId,
          ...(res.name ? { name: res.name } : {}),
          role: res.role,
          ...(res.sideChatAccess ? { sideChatAccess: res.sideChatAccess } : {}),
          ownerConversationId: res.ownerConversationId,
          authorizedWorkerIds: res.authorizedWorkerIds,
          tombstoned: false,
          historyHydrated: false,
        });
      }
    }
    for (const live of this.liveSessions.values()) {
      if (live.deleted) continue;
      for (const b of live.nativeBindings) {
        if (b.driver === driverId && b.targetId === targetId && b.nativeSessionId) {
          index.set(b.nativeSessionId, {
            sessionId: live.sessionId,
            ...(live.name ? { name: live.name } : {}),
            role: live.role,
            ...(live.sideChatAccess ? { sideChatAccess: live.sideChatAccess } : {}),
            ownerConversationId: live.ownerConversationId,
            authorizedWorkerIds: [...live.authorizedWorkerIds],
            tombstoned: b.tombstone === 'delivery_uncertain' || Boolean(live.deliveryUncertain),
            historyHydrated: live.turnCount > 0,
          });
        }
      }
      if (
        live.pinnedChoices.driver === driverId &&
        live.pinnedChoices.targetId === targetId &&
        live.nativeSessionId &&
        !index.has(live.nativeSessionId)
      ) {
        index.set(live.nativeSessionId, {
          sessionId: live.sessionId,
          ...(live.name ? { name: live.name } : {}),
          role: live.role,
          ...(live.sideChatAccess ? { sideChatAccess: live.sideChatAccess } : {}),
          ownerConversationId: live.ownerConversationId,
          authorizedWorkerIds: [...live.authorizedWorkerIds],
          tombstoned: Boolean(live.deliveryUncertain),
          historyHydrated: live.turnCount > 0,
        });
      }
    }
    for (const header of this.retainedStore.listHeaders()) {
      const effectiveSideAccess = resolveEffectiveSideChatAccess(
        header.role,
        header.sideChatAccess,
      );
      for (const b of header.nativeBindings) {
        if (
          b.driver === driverId &&
          b.targetId === targetId &&
          b.nativeSessionId &&
          !index.has(b.nativeSessionId)
        ) {
          index.set(b.nativeSessionId, {
            sessionId: header.sessionId,
            ...(header.name ? { name: header.name } : {}),
            role: header.role,
            ...(effectiveSideAccess ? { sideChatAccess: effectiveSideAccess } : {}),
            ownerConversationId: header.ownerConversationId,
            authorizedWorkerIds: header.authorizedWorkerIds,
            tombstoned: b.tombstone === 'delivery_uncertain' || Boolean(header.deliveryUncertain),
            historyHydrated: header.turnCount > 0,
          });
        }
      }
      if (
        header.pinnedChoices.driver === driverId &&
        header.pinnedChoices.targetId === targetId &&
        header.nativeSessionId &&
        !index.has(header.nativeSessionId)
      ) {
        index.set(header.nativeSessionId, {
          sessionId: header.sessionId,
          ...(header.name ? { name: header.name } : {}),
          role: header.role,
          ...(effectiveSideAccess ? { sideChatAccess: effectiveSideAccess } : {}),
          ownerConversationId: header.ownerConversationId,
          authorizedWorkerIds: header.authorizedWorkerIds,
          tombstoned: Boolean(header.deliveryUncertain),
          historyHydrated: header.turnCount > 0,
        });
      }
    }
    return index;
  }

  findAnyBoundNativeSession(
    driverId: string,
    targetId: string,
    nativeSessionId: string,
  ): BoundNativeLookupEntry | undefined {
    if (!nativeSessionId) return undefined;
    const reserved = this.reservedNativeOpenings.get(`${driverId}\0${targetId}\0${nativeSessionId}`);
    if (reserved) {
      return {
        sessionId: reserved.sessionId,
        ...(reserved.name ? { name: reserved.name } : {}),
        role: reserved.role,
        ...(reserved.sideChatAccess ? { sideChatAccess: reserved.sideChatAccess } : {}),
        ownerConversationId: reserved.ownerConversationId,
        authorizedWorkerIds: reserved.authorizedWorkerIds,
        tombstoned: false,
        historyHydrated: false,
      };
    }
    for (const live of this.liveSessions.values()) {
      if (live.deleted) continue;
      const matchedBinding = live.nativeBindings.find(
        (b) => b.driver === driverId && b.targetId === targetId && b.nativeSessionId === nativeSessionId,
      );
      const matchesDirect =
        live.pinnedChoices.driver === driverId &&
        live.pinnedChoices.targetId === targetId &&
        live.nativeSessionId === nativeSessionId;
      if (matchedBinding || matchesDirect) {
        return {
          sessionId: live.sessionId,
          ...(live.name ? { name: live.name } : {}),
          role: live.role,
          ...(live.sideChatAccess ? { sideChatAccess: live.sideChatAccess } : {}),
          ownerConversationId: live.ownerConversationId,
          authorizedWorkerIds: [...live.authorizedWorkerIds],
          tombstoned:
            matchedBinding?.tombstone === 'delivery_uncertain' || Boolean(live.deliveryUncertain),
          historyHydrated: live.turnCount > 0,
        };
      }
    }
    for (const header of this.retainedStore.listHeaders()) {
      const matchedBinding = header.nativeBindings.find(
        (b) => b.driver === driverId && b.targetId === targetId && b.nativeSessionId === nativeSessionId,
      );
      const matchesDirect =
        header.pinnedChoices.driver === driverId &&
        header.pinnedChoices.targetId === targetId &&
        header.nativeSessionId === nativeSessionId;
      if (matchedBinding || matchesDirect) {
        const effectiveSideAccess = resolveEffectiveSideChatAccess(
          header.role,
          header.sideChatAccess,
        );
        return {
          sessionId: header.sessionId,
          ...(header.name ? { name: header.name } : {}),
          role: header.role,
          ...(effectiveSideAccess ? { sideChatAccess: effectiveSideAccess } : {}),
          ownerConversationId: header.ownerConversationId,
          authorizedWorkerIds: header.authorizedWorkerIds,
          tombstoned:
            matchedBinding?.tombstone === 'delivery_uncertain' || Boolean(header.deliveryUncertain),
          historyHydrated: header.turnCount > 0,
        };
      }
    }
    return undefined;
  }

  private notifyTranscriptReadersImmediate(session: LiveLogicalSession): void {
    if (session.readDeltaBatchTimer) {
      clearTimeout(session.readDeltaBatchTimer);
      session.readDeltaBatchTimer = undefined;
    }
    if (session.transcriptReadWaiters.size === 0) return;
    for (const wake of [...session.transcriptReadWaiters]) {
      wake();
    }
  }

  private scheduleTranscriptReadersBatchWake(session: LiveLogicalSession): void {
    if (session.transcriptReadWaiters.size === 0 || session.readDeltaBatchTimer) return;
    session.readDeltaBatchTimer = setTimeout(() => {
      session.readDeltaBatchTimer = undefined;
      for (const wake of [...session.transcriptReadWaiters]) {
        wake();
      }
    }, TRANSCRIPT_READ_DELTA_BATCH_MS);
    session.readDeltaBatchTimer.unref?.();
  }

  getTranscriptReadWaiterCounts(sessionId?: string): {
    readonly total: number;
    readonly session: number;
  } {
    const live = sessionId ? this.liveSessions.get(sessionId) : undefined;
    return {
      total: this.totalTranscriptReadWaiters,
      session: live?.transcriptReadWaiters.size ?? 0,
    };
  }

  private notifyWaiters(session: LiveLogicalSession): void {
    for (const wake of [...session.stateChangeWaiters]) {
      wake();
    }
    this.notifyTranscriptReadersImmediate(session);
  }

  private flushPendingThoughtEvent(session: LiveLogicalSession): void {
    const pt = session.pendingThought;
    if (!pt) return;
    session.pendingThought = undefined;
    if (!session.retainTranscripts) return;
    const text = pt.chunks.length === 1 ? pt.chunks[0]! : pt.chunks.join('');
    if (text.length === 0) return;
    session.activeTurnUnpersistedEvents.push({
      seq: pt.seq,
      timestamp: pt.timestamp,
      ...(pt.turnId ? { turnId: pt.turnId } : {}),
      payload: {
        type: 'message_segment',
        segmentId: pt.segmentId,
        role: 'thought',
        mode: 'replace',
        text,
        ...(pt.phase ? { phase: pt.phase } : {}),
        final: true,
      },
    });
  }

  private estimateLiveEventBytes(ev: SessionEvent): number {
    const p = ev.payload;
    switch (p.type) {
      case 'message_segment':
        return 192 + p.text.length * 2;
      case 'tool_call':
        return (
          256 +
          (p.title?.length ?? 0) * 2 +
          (p.inputText?.length ?? 0) * 2 +
          (p.outputSnapshot?.length ?? 0) * 2 +
          (p.outputDelta?.length ?? 0) * 2
        );
      case 'status_note':
        return 160 + p.text.length * 2;
      default:
        return 256;
    }
  }

  private mergeInProgressToolCallInDurableList(
    list: SessionEvent[],
    turnId: string | undefined,
    incoming: Extract<SessionEventPayload, { readonly type: 'tool_call' }>,
  ): Extract<SessionEventPayload, { readonly type: 'tool_call' }> {
    if (
      incoming.status !== 'in_progress' ||
      !incoming.toolCallId ||
      incoming.toolCallId === 'unknown'
    ) {
      return incoming;
    }
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const prevEv = list[i]!;
      if (prevEv.turnId !== turnId) {
        if (turnId !== undefined) break;
        continue;
      }
      if (
        prevEv.payload.type === 'tool_call' &&
        prevEv.payload.toolCallId === incoming.toolCallId &&
        prevEv.payload.status === 'in_progress'
      ) {
        const prev = prevEv.payload;
        const merged: Extract<SessionEventPayload, { readonly type: 'tool_call' }> = {
          ...prev,
          ...incoming,
          title: incoming.title || prev.title,
          ...(incoming.locations?.length
            ? { locations: incoming.locations }
            : prev.locations
              ? { locations: prev.locations }
              : {}),
          ...(incoming.inputText !== undefined
            ? { inputText: incoming.inputText }
            : prev.inputText !== undefined
              ? { inputText: prev.inputText }
              : {}),
          ...(incoming.presentation !== undefined
            ? { presentation: incoming.presentation }
            : prev.presentation !== undefined
              ? { presentation: prev.presentation }
              : {}),
          ...(incoming.outputSnapshot !== undefined
            ? { outputSnapshot: incoming.outputSnapshot }
            : prev.outputSnapshot !== undefined
              ? { outputSnapshot: prev.outputSnapshot }
              : {}),
        };
        list.splice(i, 1);
        return merged;
      }
    }
    return incoming;
  }

  private pushEvent(
    session: LiveLogicalSession,
    rawPayload: SessionEventPayload,
    turnId = session.activeTurnId,
  ): SessionEvent {
    const event: SessionEvent = {
      seq: session.nextSeq++,
      timestamp: Date.now(),
      ...(turnId ? { turnId } : {}),
      payload: rawPayload,
    };
    const evBytes = this.estimateLiveEventBytes(event);
    session.events.push(event);
    session.liveEventsBytes += evBytes;
    const maxLiveRingBytes = 2 * 1024 * 1024;
    if (
      session.events.length > MAX_EVENT_RING_SIZE ||
      (session.liveEventsBytes > maxLiveRingBytes && session.events.length > 1)
    ) {
      let dropCount =
        session.events.length > MAX_EVENT_RING_SIZE ? Math.floor(MAX_EVENT_RING_SIZE / 4) : 0;
      let droppedBytes = 0;
      for (let i = 0; i < dropCount; i += 1) {
        droppedBytes += this.estimateLiveEventBytes(session.events[i]!);
      }
      while (
        dropCount < session.events.length - 1 &&
        session.liveEventsBytes - droppedBytes > maxLiveRingBytes
      ) {
        droppedBytes += this.estimateLiveEventBytes(session.events[dropCount]!);
        dropCount += 1;
      }
      if (dropCount > 0) {
        const firstKeptSeq = session.events[dropCount]?.seq ?? event.seq;
        session.evictedBeforeSeq = Math.max(session.evictedBeforeSeq, firstKeptSeq);
        const gapEvent: SessionEvent = {
          seq: firstKeptSeq - 1,
          timestamp: event.timestamp,
          payload: {
            type: 'gap',
            omittedEvents: dropCount,
            beforeSeq: firstKeptSeq,
          },
        };
        const gapBytes = this.estimateLiveEventBytes(gapEvent);
        session.events.splice(0, dropCount, gapEvent);
        session.liveEventsBytes = Math.max(0, session.liveEventsBytes - droppedBytes + gapBytes);
      }
    }
    let payload = rawPayload;
    if (session.retainTranscripts && payload.type === 'tool_call') {
      payload = this.mergeInProgressToolCallInDurableList(
        session.activeTurnUnpersistedEvents,
        turnId,
        payload,
      );
    }
    if (session.retainTranscripts) {
      if (payload.type === 'message_segment' && payload.role === 'thought') {
        const pt = session.pendingThought;
        if (pt && pt.turnId === event.turnId && pt.segmentId === payload.segmentId) {
          if (payload.phase) pt.phase = payload.phase;
          if (payload.mode === 'replace') {
            const piece = slicePreservingSurrogates(payload.text, 0, 32_768);
            pt.chunks = [piece];
            pt.charLen = piece.length;
          } else {
            const rem = 32_768 - pt.charLen;
            if (rem > 0) {
              const piece =
                payload.text.length <= rem
                  ? payload.text
                  : slicePreservingSurrogates(payload.text, 0, rem);
              pt.chunks.push(piece);
              pt.charLen += piece.length;
            }
          }
        } else {
          this.flushPendingThoughtEvent(session);
          const existingThoughtSeq = session.activeTurnThoughtFirstSeq.get(payload.segmentId);
          const piece =
            payload.text.length <= 32_768
              ? payload.text
              : slicePreservingSurrogates(payload.text, 0, 32_768);
          session.pendingThought = {
            seq: existingThoughtSeq ?? event.seq,
            timestamp: event.timestamp,
            ...(event.turnId ? { turnId: event.turnId } : {}),
            segmentId: payload.segmentId,
            ...(payload.phase ? { phase: payload.phase } : {}),
            chunks: [piece],
            charLen: piece.length,
          };
        }
      } else if (!(payload.type === 'message_segment' && payload.role === 'assistant')) {
        this.flushPendingThoughtEvent(session);
        session.activeTurnUnpersistedEvents.push(event);
      }
    }
    session.updatedAt = event.timestamp;
    this.lastActivityAt = event.timestamp;
    this.bumpStateRevision();
    if (
      payload.type === 'message_segment' ||
      (payload.type === 'tool_call' && payload.status === 'in_progress')
    ) {
      this.scheduleTranscriptReadersBatchWake(session);
    } else {
      this.notifyTranscriptReadersImmediate(session);
    }
    return event;
  }

  private buildPersistedHeader(
    session: LiveLogicalSession,
    terminalState: 'closed' | 'failed' = session.state === 'failed' ? 'failed' : 'closed',
  ): PersistedLogicalSessionHeader {
    return {
      schemaVersion: DAEMON_STORE_SCHEMA_VERSION,
      sessionId: session.sessionId,
      ownerConversationId: session.ownerConversationId,
      authorizedWorkerIds: [...session.authorizedWorkerIds],
      role: session.role,
      ...(session.sideChatAccess ? { sideChatAccess: session.sideChatAccess } : {}),
      ...(session.name ? { name: session.name } : {}),
      ...(session.label ? { label: session.label } : {}),
      ...(session.title ? { title: session.title } : {}),
      ...(session.pinned ? { pinned: true } : {}),
      ...(session.archived ? { archived: true } : {}),
      revision: session.revision,
      launchContext: session.launchContext,
      reviewLocked: session.reviewLocked,
      pinnedChoices: session.pinnedChoices,
      ...(session.resolvedRuntime ? { resolvedRuntime: session.resolvedRuntime } : {}),
      activeGeneration: session.activeGeneration,
      nativeBindings: [...session.nativeBindings],
      nativeSessionId: session.nativeSessionId,
      ...(session.transcriptFileUri ? { transcriptFileUri: session.transcriptFileUri } : {}),
      ...(session.role === 'subagent' ? { viewToken: session.viewToken } : {}),
      state: terminalState,
      ...(session.activeTurnId ? { inProgress: true } : {}),
      turnCount: session.turnCount,
      latestSeq: session.nextSeq - 1,
      ...(session.lastTurnId ? { lastTurnId: session.lastTurnId } : {}),
      ...(session.lastSettledSubmission
        ? { lastSettledSubmission: session.lastSettledSubmission }
        : {}),
      ...(session.pendingDelivery ? { pendingDelivery: session.pendingDelivery } : {}),
      ...(session.lastOutputPreview ? { lastOutputPreview: session.lastOutputPreview } : {}),
      ...(session.lastStopReason ? { lastStopReason: session.lastStopReason } : {}),
      ...(session.lastDiagnostic ? { lastDiagnostic: session.lastDiagnostic } : {}),
      ...(session.deliveryUncertain ? { deliveryUncertain: true } : {}),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  }

  private flushSessionCheckpoint(
    session: LiveLogicalSession,
    turnsToFlush?: PersistedTurnRecord | readonly PersistedTurnRecord[],
  ): void {
    this.flushPendingThoughtEvent(session);
    if (!session.retainTranscripts) {
      session.activeTurnUnpersistedEvents = [];
      return;
    }
    // Zero-turn unbound drafts/sessions never write `session.json` or `log.jsonl` to disk!
    if (session.turnCount === 0 && !session.nativeSessionId) {
      return;
    }
    const entries: Array<
      | { readonly kind: 'turn'; readonly turn: PersistedTurnRecord }
      | { readonly kind: 'events'; readonly events: readonly SessionEvent[] }
    > = [];
    if (turnsToFlush) {
      const list = Array.isArray(turnsToFlush)
        ? turnsToFlush
        : [turnsToFlush as PersistedTurnRecord];
      for (const turn of list) {
        entries.push({ kind: 'turn', turn });
      }
    }
    const hadUnpersistedEvents = session.activeTurnUnpersistedEvents.length > 0;
    if (hadUnpersistedEvents) {
      entries.push({ kind: 'events', events: [...session.activeTurnUnpersistedEvents] });
    }
    // Append durable log.jsonl entries BEFORE replacing session.json, and clear pending array ONLY on success!
    if (entries.length > 0) {
      this.retainedStore.appendLogEntries(session.sessionId, entries);
      if (hadUnpersistedEvents) {
        session.activeTurnUnpersistedEvents = [];
      }
    }
    this.retainedStore.writeSessionHeader(this.buildPersistedHeader(session));
  }

  private toSummary(
    session: LiveLogicalSession,
    forPrincipal?: OpaqueCallerPrincipal,
  ): SessionSummary {
    const drv = this.drivers.get(session.pinnedChoices.driver);
    const latestBinding = session.nativeBindings.at(-1);
    const canColdReopen =
      session.role === 'side_chat' ||
      Boolean(
        drv?.supportsColdResume &&
          session.nativeSessionId &&
          !latestBinding?.tombstone &&
          (session.state === 'closed' || session.turnCount >= 1),
      );
    const canSendNow =
      ((session.state === 'idle' || session.state === 'failed') &&
        Boolean(session.handle?.capabilities.resume)) ||
      ((session.state === 'closed' || session.state === 'failed') && canColdReopen);

    const staleWake = Boolean(
      session.role === 'subagent' &&
        session.detachedWakeTurnId &&
        session.lastMcpDeliveredTurnId !== session.detachedWakeTurnId &&
        session.detachedWakeSetAt !== undefined &&
        Date.now() - session.detachedWakeSetAt >= STALE_DETACHED_WAKE_MS,
    );

    const baseSummary: SessionSummary = {
      sessionId: session.sessionId,
      role: session.role,
      ...(session.sideChatAccess ? { sideChatAccess: session.sideChatAccess } : {}),
      ...(session.name ? { name: session.name } : {}),
      ...(session.title ? { title: session.title } : {}),
      ...(session.label ? { label: session.label } : {}),
      ...(session.pinned ? { pinned: true } : {}),
      ...(session.archived ? { archived: true } : {}),
      revision: session.revision,
      stateRevision: this.stateRevision,
      epochId: session.epochId,
      agentId: session.pinnedChoices.agentId,
      driver: session.pinnedChoices.driver,
      targetId: session.pinnedChoices.targetId,
      nativeSessionId: session.nativeSessionId,
      activeGeneration: session.activeGeneration,
      nativeBindings: [...session.nativeBindings],
      ...(session.resolvedRuntime ? { resolvedRuntime: session.resolvedRuntime } : {}),
      cwd: session.launchContext.cwd,
      ...(session.launchContext.additionalDirectories.length > 0
        ? { additionalDirectories: session.launchContext.additionalDirectories }
        : {}),
      reviewLocked: session.reviewLocked,
      permissionTier: session.reviewLocked
        ? 'read-only'
        : session.pinnedChoices.requestedPermissionTier,
      ...(session.pinnedChoices.model ? { model: session.pinnedChoices.model } : {}),
      ...(session.pinnedChoices.effort ? { effort: session.pinnedChoices.effort } : {}),
      ownerConversationId: session.ownerConversationId,
      ...(session.role === 'subagent'
        ? { delegationOwnerId: session.ownerConversationId }
        : { originConversationId: session.ownerConversationId }),
      ...(session.activeTurnId ? { activeTurnId: session.activeTurnId } : {}),
      ...(session.lastTurnId ? { lastTurnId: session.lastTurnId } : {}),
      ...(session.transcriptFileUri ? { transcriptFileUri: session.transcriptFileUri } : {}),
      state: session.state,
      canSend: canSendNow,
      capabilities: {
        steer: session.state === 'running' && Boolean(session.handle?.capabilities.steer),
        resume: canSendNow,
      },
      turnCount: session.turnCount,
      latestSeq: session.nextSeq - 1,
      pendingRequestCount: session.pendingRequests.size,
      ...(session.turnCount === 0 && !session.mainContextDismissed && session.seededMainContext
        ? {
            seededMainContext: {
              messageCount: session.seededMainContext.messageCount,
              charCount: session.seededMainContext.charCount,
              capturedAt: session.seededMainContext.capturedAt,
            },
          }
        : {}),
      ...(session.lastOutputPreview ? { lastOutputPreview: session.lastOutputPreview } : {}),
      ...(session.lastStopReason ? { lastStopReason: session.lastStopReason } : {}),
      ...(session.lastDiagnostic ? { lastDiagnostic: session.lastDiagnostic } : {}),
      ...(session.deliveryUncertain ? { deliveryUncertain: true } : {}),
      ...(staleWake ? { staleWake: true } : {}),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };

    if (!forPrincipal) return baseSummary;
    return {
      ...baseSummary,
      allowedActions: computeSessionAllowedActions(
        forPrincipal,
        this.toAuthTarget(session),
        baseSummary,
      ),
    };
  }

  private normalizeRecoveredColdTurn(turn: PersistedTurnRecord): PersistedTurnRecord {
    if (isPersistedTurnSettled(turn)) return turn;
    return {
      ...turn,
      inProgress: undefined,
      stopReason: 'error',
      deliveryUncertain: true,
      diagnostic: turn.diagnostic ?? 'Turn interrupted by daemon restart before completion.',
    };
  }

  private toRetainedSummary(
    header: PersistedLogicalSessionHeader,
    forPrincipal?: OpaqueCallerPrincipal,
  ): SessionSummary {
    const drv = this.drivers.get(header.pinnedChoices.driver);
    const staleWake = Boolean(
      header.role === 'subagent' &&
        header.pendingDelivery?.detachedWake &&
        header.pendingDelivery.expiresAt <= Date.now(),
    );
    const baseSummary: SessionSummary = {
      ...this.retainedStore.toSessionSummary(header, Boolean(drv?.supportsColdResume)),
      ...(header.inProgress
        ? {
            state: 'failed' as const,
            lastStopReason: 'error' as const,
            deliveryUncertain: true,
            lastDiagnostic:
              header.lastDiagnostic ?? 'Turn interrupted by daemon restart before completion.',
          }
        : {}),
      ...(staleWake ? { staleWake: true } : {}),
      stateRevision: this.stateRevision,
      epochId: this.makeSessionEpochId(header.sessionId),
    };
    if (!forPrincipal) return baseSummary;
    return {
      ...baseSummary,
      allowedActions: computeSessionAllowedActions(
        forPrincipal,
        this.toAuthTarget(header),
        baseSummary,
      ),
    };
  }

  private hydrateRetainedIntoLiveSession(
    header: PersistedLogicalSessionHeader,
    callerEnv?: Readonly<Record<string, string>>,
    pluginDataDir?: string,
  ): LiveLogicalSession {
    // Re-canonicalize and re-validate persisted launchContext before cold reopen
    const verifiedLaunch = normalizeLaunchContext(
      header.launchContext.cwd,
      header.launchContext.additionalDirectories,
    );
    const turnsMap = new Map<string, PersistedTurnRecord>();
    let sawInterruptedTurn = Boolean(header.inProgress);
    let latestRecoveredTurnId = header.lastTurnId;
    for (const rawTurn of this.retainedStore.readTurns(header.sessionId)) {
      if (!isPersistedTurnSettled(rawTurn)) {
        sawInterruptedTurn = true;
      }
      const normalized = this.normalizeRecoveredColdTurn(rawTurn);
      turnsMap.set(normalized.turnId, normalized);
      latestRecoveredTurnId = normalized.turnId;
    }
    const storedEvents = [...this.retainedStore.readEvents(header.sessionId)];
    const maxSeq = storedEvents.reduce((m, e) => Math.max(m, e.seq), header.latestSeq);

    const sanitizedEnv = captureSanitizedCallerEnv(callerEnv ?? process.env);
    const existingAttachmentDir = join(this.paths.stateDir, 'attachments', header.sessionId);
    const waitToken = randomBytes(24).toString('base64url');
    const pendingDelivery = header.pendingDelivery;
    const resolvedWaitTokenHash = pendingDelivery?.waitTokenHash ?? hashCapabilityToken(waitToken);
    const unackedTurnId = pendingDelivery?.turnId;
    const isLastTurnAlreadyDelivered =
      Boolean(latestRecoveredTurnId) && unackedTurnId !== latestRecoveredTurnId;

    const live: LiveLogicalSession = {
      sessionId: header.sessionId,
      createdAt: header.createdAt,
      ownerConversationId: header.ownerConversationId,
      role: header.role,
      ...(header.role === 'side_chat'
        ? { sideChatAccess: header.sideChatAccess === 'ui_private' ? 'ui_private' : 'local_cli' }
        : {}),
      ...(header.name ? { name: header.name } : {}),
      ...(header.label ? { label: header.label } : {}),
      launchContext: verifiedLaunch,
      ...(existsSync(existingAttachmentDir) ? { attachmentStagingDir: existingAttachmentDir } : {}),
      authorizedWorkerIds: new Set(header.authorizedWorkerIds),
      reviewLocked: header.reviewLocked,
      viewToken: header.viewToken ?? randomBytes(24).toString('base64url'),
      waitToken,
      waitTokenHash: resolvedWaitTokenHash,
      pinnedChoices: header.pinnedChoices,
      ...(header.title ? { title: header.title } : {}),
      ...(header.pinned ? { pinned: true } : {}),
      ...(header.archived ? { archived: true } : {}),
      revision: header.revision,
      activeGeneration: header.activeGeneration,
      nativeBindings: [...header.nativeBindings],
      nativeSessionId: header.nativeSessionId,
      ...(header.resolvedRuntime ? { resolvedRuntime: header.resolvedRuntime } : {}),
      needsHandoffOnNextTurn: false,
      transitionChain: Promise.resolve(),
      transitionDepth: 0,
      transitionGen: 0,
      keepOpen: true,
      retainTranscripts: true,
      idleTtlMs: this.defaultSessionIdleTtlMs,
      rememberedScopes: new Set(),
      ...(pluginDataDir ? { pluginDataDir } : {}),
      callerEnv: sanitizedEnv,
      configEnv: captureCallerConfigEnv(sanitizedEnv),
      explicitCallerEnvProvided: Boolean(callerEnv),
      ...(header.transcriptFileUri ? { transcriptFileUri: header.transcriptFileUri } : {}),
      state: sawInterruptedTurn ? 'failed' : header.state,
      turnCount: header.turnCount,
      activeTurnApprovalPolicy: 'ask',
      activeTurnAutoDeniedCount: 0,
      activeTurnSawTool: false,
      activeTurnLastWorkSeq: 0,
      activeTurnAssistantBytes: 0,
      activeTurnOmittedProgressCount: 0,
      activeTurnStreamTruncated: false,
      activeTurnSegments: new Map(),
      activeTurnThoughtFirstSeq: new Map(),
      activeTurnUnpersistedEvents: [],
      liveCommands: [],
      liveSkills: [],
      commandsRevision: 0,
      ...(latestRecoveredTurnId ? { lastTurnId: latestRecoveredTurnId } : {}),
      ...(isLastTurnAlreadyDelivered && latestRecoveredTurnId
        ? {
            lastCollectedTurnId: latestRecoveredTurnId,
            lastMcpDeliveredTurnId: latestRecoveredTurnId,
          }
        : {}),
      ...(pendingDelivery
        ? {
            pendingDelivery: {
              turnId: pendingDelivery.turnId,
              expiresAt: pendingDelivery.expiresAt,
              waitTokenHash: resolvedWaitTokenHash,
              ...(pendingDelivery.detachedWake ? { detachedWake: true } : {}),
            },
            ...(pendingDelivery.detachedWake
              ? {
                  detachedWakeTurnId: pendingDelivery.turnId,
                  detachedWakeSetAt: Math.max(
                    header.createdAt,
                    pendingDelivery.expiresAt - STALE_DETACHED_WAKE_MS,
                  ),
                }
              : {}),
          }
        : {}),
      activeOwnerWaiterCount: 0,
      ...(header.lastSettledSubmission
        ? { lastSettledSubmission: header.lastSettledSubmission }
        : {}),
      ...(header.lastOutputPreview ? { lastOutputPreview: header.lastOutputPreview } : {}),
      lastStopReason: sawInterruptedTurn ? 'error' : header.lastStopReason,
      lastDiagnostic: sawInterruptedTurn
        ? (header.lastDiagnostic ?? 'Turn interrupted by daemon restart before completion.')
        : header.lastDiagnostic,
      ...((header.deliveryUncertain || sawInterruptedTurn) ? { deliveryUncertain: true } : {}),
      nextSeq: maxSeq + 1,
      evictedBeforeSeq: 0,
      turnsRevision: 1,
      epochId: this.makeSessionEpochId(header.sessionId),
      events: storedEvents,
      liveEventsBytes: storedEvents.reduce((sum, ev) => sum + this.estimateLiveEventBytes(ev), 0),
      turns: turnsMap,
      pendingRequests: new Map(),
      resolvedInteractions: [],
      stateChangeWaiters: new Set(),
      transcriptReadWaiters: new Set(),
      updatedAt: header.updatedAt,
    };
    this.liveSessions.set(live.sessionId, live);
    return live;
  }

  private collectHistoricalTurnsForHandoff(session: LiveLogicalSession): HandoffHistoricalTurn[] {
    const out: HandoffHistoricalTurn[] = [];
    const ordered = [...session.turns.values()].sort((a, b) => a.turnNumber - b.turnNumber);
    for (const memTurn of ordered) {
      if (isPersistedTurnSettled(memTurn)) {
        out.push({
          turnNumber: memTurn.turnNumber,
          agentId: memTurn.agentId,
          promptText: memTurn.promptText,
          outputText: memTurn.outputText,
          available: true,
        });
      }
    }
    return out;
  }

  private makeGenerationFencedSink(
    session: LiveLogicalSession,
    generation: number,
  ): DriverSessionSink {
    const canonicalRoots = canonicalizeAllowedRoots(
      session.launchContext.cwd,
      session.launchContext.additionalDirectories,
    );

    return {
      emit: (payload) => {
        if (this.closed || session.activeGeneration !== generation) return;
        const ev = this.pushEvent(session, payload);
        if (payload.type === 'tool_call') {
          session.activeTurnSawTool = true;
          session.activeTurnLastWorkSeq = ev.seq;
          session.activeTurnOutputCache = undefined;
          return;
        }
        if (payload.type === 'message_segment') {
          if (payload.role === 'thought') {
            const priorAssistant = session.activeTurnSegments.get(payload.segmentId);
            if (priorAssistant) {
              session.activeTurnSegments.delete(payload.segmentId);
              session.activeTurnAssistantBytes = Math.max(
                0,
                session.activeTurnAssistantBytes - Buffer.byteLength(priorAssistant.text, 'utf8'),
              );
              session.activeTurnOutputCache = undefined;
            }
            session.activeTurnLastWorkSeq = ev.seq;
            if (!session.activeTurnThoughtFirstSeq.has(payload.segmentId)) {
              if (session.activeTurnThoughtFirstSeq.size >= MAX_ACTIVE_THOUGHT_SEGMENTS) {
                const oldestKey = session.activeTurnThoughtFirstSeq.keys().next().value;
                if (oldestKey !== undefined) session.activeTurnThoughtFirstSeq.delete(oldestKey);
              }
              session.activeTurnThoughtFirstSeq.set(payload.segmentId, ev.seq);
            }
            return;
          }

          const existing = session.activeTurnSegments.get(payload.segmentId);
          if (existing) {
            const oldBytes = Buffer.byteLength(existing.text, 'utf8');
            existing.lastUpdateSeq = ev.seq;
            if (payload.phase !== undefined) existing.phase = payload.phase;
            if (payload.final) existing.final = true;
            const otherBytes = Math.max(0, session.activeTurnAssistantBytes - oldBytes);
            const allowedForThis = Math.max(0, MAX_RETAINED_TURN_OUTPUT_BYTES - otherBytes);
            if (payload.mode === 'replace') {
              const bounded = truncateUtf8Safe(payload.text, allowedForThis);
              existing.text = bounded.slice;
              session.activeTurnAssistantBytes = otherBytes + bounded.byteLength;
              if (bounded.truncated) session.activeTurnStreamTruncated = true;
            } else {
              const rem = Math.max(0, allowedForThis - oldBytes);
              if (rem > 0) {
                const bounded = truncateUtf8Safe(payload.text, rem);
                existing.text += bounded.slice;
                session.activeTurnAssistantBytes = otherBytes + oldBytes + bounded.byteLength;
                if (bounded.truncated) session.activeTurnStreamTruncated = true;
              } else if (payload.text.length > 0) {
                session.activeTurnStreamTruncated = true;
              }
            }
          } else {
            if (session.activeTurnSegments.size >= MAX_ACTIVE_TURN_SEGMENTS) {
              const oldestEntry = session.activeTurnSegments.entries().next().value;
              if (oldestEntry) {
                const [oldestKey, oldestVal] = oldestEntry;
                session.activeTurnSegments.delete(oldestKey);
                session.activeTurnAssistantBytes = Math.max(
                  0,
                  session.activeTurnAssistantBytes - Buffer.byteLength(oldestVal.text, 'utf8'),
                );
                session.activeTurnOmittedProgressCount += 1;
              }
            }
            const remainingTurnCap = Math.max(
              0,
              MAX_RETAINED_TURN_OUTPUT_BYTES - session.activeTurnAssistantBytes,
            );
            const bounded = truncateUtf8Safe(payload.text, remainingTurnCap);
            if (bounded.truncated) session.activeTurnStreamTruncated = true;
            session.activeTurnAssistantBytes += bounded.byteLength;
            session.activeTurnSegments.set(payload.segmentId, {
              segmentId: payload.segmentId,
              firstSeq: ev.seq,
              lastUpdateSeq: ev.seq,
              role: 'assistant',
              text: bounded.slice,
              ...(payload.phase ? { phase: payload.phase } : {}),
              afterTool: session.activeTurnSawTool,
              final: Boolean(payload.final),
            });
          }
          session.activeTurnOutputCache = undefined;
        }
      },
      onCommandsObserved: (commands) => {
        if (this.closed || session.activeGeneration !== generation) return;
        session.liveCommands = commands;
        session.commandsRevision += 1;
        this.bumpStateRevision();
        this.notifyTranscriptReadersImmediate(session);
      },
      onSkillsObserved: (skills) => {
        if (this.closed || session.activeGeneration !== generation) return;
        const normalized: ObservedAgentSkill[] = [];
        const seen = new Set<string>();
        for (const sk of skills) {
          if (normalized.length >= 256) break;
          const name = typeof sk.name === 'string' ? sk.name.trim().slice(0, 128) : '';
          if (!name) continue;
          const key = name.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          const description =
            typeof sk.description === 'string' && sk.description.trim()
              ? sk.description.trim().slice(0, 256)
              : undefined;
          const path =
            typeof sk.path === 'string' && sk.path.trim()
              ? sk.path.trim().slice(0, 1024)
              : undefined;
          const scope =
            sk.scope === 'workspace' || sk.scope === 'user' || sk.scope === 'agent'
              ? sk.scope
              : undefined;
          const invokeSigil =
            sk.invokeSigil === '$' || sk.invokeSigil === '/' ? sk.invokeSigil : undefined;
          normalized.push({
            name,
            ...(description ? { description } : {}),
            ...(path ? { path } : {}),
            ...(scope ? { scope } : {}),
            ...(invokeSigil ? { invokeSigil } : {}),
          });
        }
        const prev = session.liveSkills;
        const unchanged =
          prev.length === normalized.length &&
          prev.every((p, idx) => {
            const n = normalized[idx]!;
            return (
              p.name === n.name &&
              p.description === n.description &&
              p.path === n.path &&
              p.scope === n.scope &&
              p.invokeSigil === n.invokeSigil
            );
          });
        if (unchanged) return;
        session.liveSkills = normalized;
        session.commandsRevision += 1;
        this.bumpStateRevision();
        this.notifyTranscriptReadersImmediate(session);
      },
      evaluateAccess: ({ operation, paths, allowEmptyPaths, scopeKey }) => {
        if (session.activeGeneration !== generation) return 'escalate';
        const currentEffectiveTier = session.reviewLocked
          ? 'read-only'
          : session.pinnedChoices.requestedPermissionTier;
        if (
          scopeKey &&
          session.activeTurnApprovalPolicy === 'ask' &&
          currentEffectiveTier !== 'read-only' &&
          session.rememberedScopes.has(scopeKey)
        ) {
          return 'allow';
        }
        const allowStagedAttachmentsRead =
          operation === 'read' &&
          Boolean(session.attachmentStagingDir && existsSync(session.attachmentStagingDir));
        const effectiveAdditionalDirs = allowStagedAttachmentsRead
          ? [...session.launchContext.additionalDirectories, session.attachmentStagingDir!]
          : session.launchContext.additionalDirectories;
        const decision = evaluatePermissionPolicy({
          tier: currentEffectiveTier,
          operation,
          paths,
          allowEmptyPaths,
          cwd: session.launchContext.cwd,
          additionalDirectories: effectiveAdditionalDirs,
          ...(allowStagedAttachmentsRead ? {} : { canonicalRoots }),
        });
        return decision === 'allow' ? 'allow' : 'escalate';
      },
      requestAction: async (rawReq) => {
        if (this.closed || session.activeGeneration !== generation) {
          return { outcome: 'cancelled' };
        }
        if (session.activeTurnApprovalPolicy === 'deny') {
          session.activeTurnAutoDeniedCount += 1;
          this.pushEvent(session, {
            type: 'status_note',
            tone: 'warn',
            text: `[auto-denied ${rawReq.kind}] ${rawReq.title}`,
          });
          if (rawReq.kind === 'elicitation') return { outcome: 'cancelled' };
          if (rawReq.kind === 'user_input') return { outcome: 'answers', answers: {} };
          const rejectOnce = rawReq.options?.find((o) => o.kind === 'reject_once');
          if (rejectOnce) return { outcome: 'selected', optionId: rejectOnce.optionId };
          return { outcome: 'denied' };
        }

        const chooserGuard = isChooserGuardRequest(rawReq);
        const currentEffectiveTier = session.reviewLocked
          ? 'read-only'
          : session.pinnedChoices.requestedPermissionTier;
        if (
          !chooserGuard &&
          rawReq.kind === 'permission' &&
          rawReq.scopeKey &&
          !session.reviewLocked &&
          currentEffectiveTier !== 'read-only' &&
          session.rememberedScopes.has(rawReq.scopeKey)
        ) {
          const allowOnce = rawReq.options?.find((o) => o.kind === 'allow_once');
          return allowOnce
            ? { outcome: 'selected', optionId: allowOnce.optionId }
            : { outcome: 'approved' };
        }

        const requestId = `req-${randomUUID().slice(0, 12)}`;
        const detailsSource: Record<string, unknown> | undefined =
          rawReq.details ??
          (rawReq.options || rawReq.questions
            ? {
                title: rawReq.title,
                ...(rawReq.options ? { options: rawReq.options } : {}),
                ...(rawReq.questions ? { questions: rawReq.questions } : {}),
              }
            : undefined);
        const boundedDetails = formatBoundedActionDetails(detailsSource);
        const request: PendingActionRequest = {
          requestId,
          sessionId: session.sessionId,
          ...(session.activeTurnId ? { turnId: session.activeTurnId } : {}),
          kind: rawReq.kind,
          title: rawReq.title,
          ...(rawReq.toolKind ? { toolKind: rawReq.toolKind } : {}),
          ...(rawReq.operation ? { operation: rawReq.operation } : {}),
          ...(rawReq.scopeKey ? { scopeKey: rawReq.scopeKey } : {}),
          ...(chooserGuard ? { requiresExplicitSelection: true } : {}),
          ...(rawReq.locations ? { locations: rawReq.locations } : {}),
          ...(boundedDetails.schemaSummary ? { schemaSummary: boundedDetails.schemaSummary } : {}),
          ...(boundedDetails.schemaFields ? { schemaFields: boundedDetails.schemaFields } : {}),
          ...(boundedDetails.detailsPreview ? { detailsPreview: boundedDetails.detailsPreview } : {}),
          ...(boundedDetails.detailsTruncated ? { detailsTruncated: true } : {}),
          ...(boundedDetails.detailsTotalChars !== undefined
            ? { detailsTotalChars: boundedDetails.detailsTotalChars }
            : {}),
          ...(rawReq.questions ? { questions: rawReq.questions } : {}),
          ...(rawReq.options ? { options: rawReq.options } : {}),
          createdAt: Date.now(),
        };

        const deferred = createDeferred<PendingActionResolution>();
        session.pendingRequests.set(requestId, {
          request,
          deferred,
          ...(rawReq.providerRequestKey ? { providerRequestKey: rawReq.providerRequestKey } : {}),
          ...(boundedDetails.rawDetailsJson
            ? { rawDetailsJson: boundedDetails.rawDetailsJson }
            : {}),
        });
        session.state = 'requires_action';
        this.pushEvent(session, {
          type: 'action_required',
          requestId,
          kind: request.kind,
          title: request.title,
        });
        this.flushSessionCheckpoint(
          session,
          session.activeTurnId ? session.turns.get(session.activeTurnId) : undefined,
        );
        this.notifyWaiters(session);

        return deferred.promise;
      },
      revokeActionByProviderKey: (providerKey, reason = 'resolved by harness') => {
        if (session.activeGeneration !== generation) return false;
        for (const [reqId, entry] of session.pendingRequests.entries()) {
          if (entry.providerRequestKey === providerKey) {
            session.pendingRequests.delete(reqId);
            entry.deferred.resolve({ outcome: 'cancelled' });
            this.recordResolvedInteraction(session, {
              requestId: reqId,
              ...(entry.request.turnId ? { turnId: entry.request.turnId } : {}),
              outcome: 'cancelled',
              settledAt: Date.now(),
            });
            this.pushEvent(session, {
              type: 'action_revoked',
              requestId: reqId,
              reason,
            });
            if (session.pendingRequests.size === 0 && session.activeTurnId) {
              session.state = 'running';
            }
            this.notifyWaiters(session);
            return true;
          }
        }
        return false;
      },
      onClosed: (diagnostic) => {
        if (this.closed || session.activeGeneration !== generation) return;
        session.handle = undefined;
        if (!session.activeTurnId && session.state === 'idle') {
          this.notifyWaiters(session);
        } else if (diagnostic) {
          session.lastDiagnostic = diagnostic;
        }
      },
    };
  }

  private recordResolvedInteraction(
    session: LiveLogicalSession,
    record: ResolvedInteractionRecord,
  ): void {
    const cutoff = record.settledAt - RESOLVED_INTERACTION_TTL_MS;
    session.resolvedInteractions = session.resolvedInteractions.filter(
      (item) => item.settledAt >= cutoff && item.requestId !== record.requestId,
    );
    session.resolvedInteractions.push(record);
    if (session.resolvedInteractions.length > MAX_RESOLVED_INTERACTIONS) {
      session.resolvedInteractions.splice(
        0,
        session.resolvedInteractions.length - MAX_RESOLVED_INTERACTIONS,
      );
    }
  }

  private applyHydratedHistoryWithinBindingRange(
    session: LiveLogicalSession,
    binding: NativeSessionBinding,
    hydratedTurns: readonly HydratedNativeTurn[],
    totalTurnCount?: number,
  ): PersistedTurnRecord[] {
    if (binding.provenance !== 'native' || hydratedTurns.length === 0) return [];
    const hydratedRecords: PersistedTurnRecord[] = [];
    const skippedPrefix =
      totalTurnCount !== undefined && totalTurnCount > hydratedTurns.length
        ? totalTurnCount - hydratedTurns.length
        : 0;
    const baseTurn = binding.turnRange.firstTurn + skippedPrefix;
    for (let idx = 0; idx < hydratedTurns.length; idx += 1) {
      const turnNum = baseTurn + idx;
      if (binding.turnRange.lastTurn !== undefined && turnNum > binding.turnRange.lastTurn) {
        break;
      }
      const turnId = `turn-${turnNum}`;
      const ht = hydratedTurns[idx]!;
      const cleanPrompt = stripPortableHandoffEnvelope(ht.promptText);
      const outBytes = Buffer.byteLength(ht.outputText, 'utf8');
      const preview = makeCompactPreview(ht.outputText);
      const existing = session.turns.get(turnId);
      const hasMeasuredExisting =
        existing?.timingProvenance === 'measured' &&
        existing.startedAt !== undefined &&
        existing.completedAt !== undefined &&
        existing.completedAt >= existing.startedAt;
      const record: PersistedTurnRecord = {
        turnId,
        turnNumber: turnNum,
        origin: existing?.origin ?? (session.role === 'side_chat' ? 'user_side' : 'parent'),
        agentId: binding.agentId,
        promptText: cleanPrompt || existing?.promptText || '',
        permissionTier: session.reviewLocked
          ? 'read-only'
          : session.pinnedChoices.requestedPermissionTier,
        ...(session.pinnedChoices.model ? { model: session.pinnedChoices.model } : {}),
        ...(session.pinnedChoices.effort ? { effort: session.pinnedChoices.effort } : {}),
        ...(hasMeasuredExisting
          ? {
              startedAt: existing!.startedAt,
              completedAt: existing!.completedAt,
              timingProvenance: 'measured' as const,
            }
          : { timingProvenance: 'unmeasured' as const }),
        stopReason: ht.stopReason ?? 'completed',
        ...(ht.diagnostic ? { diagnostic: ht.diagnostic } : {}),
        ...(preview ? { outputPreview: preview } : {}),
        segmentsComplete: false,
        outputText: ht.outputText,
        outputTotalChars: ht.outputText.length,
        outputByteLength: outBytes,
        outputTruncated: false,
      };
      session.turns.set(turnId, record);
      hydratedRecords.push(record);
      session.turnsRevision += 1;
      if (turnNum > session.turnCount) {
        session.turnCount = turnNum;
      }
      session.lastTurnId = turnId;
      if (preview) session.lastOutputPreview = preview;
      session.lastStopReason = record.stopReason;

      if (!existing) {
        this.pushEvent(
          session,
          {
            type: 'turn_started',
            turnId,
            origin: record.origin,
            promptPreview: makeCompactPreview(record.promptText),
          },
          turnId,
        );
        for (const evPayload of ht.events) {
          if (
            !(evPayload.type === 'message_segment' && evPayload.role === 'assistant') &&
            evPayload.type !== 'turn_completed'
          ) {
            if (
              evPayload.type === 'tool_call' &&
              evPayload.status !== 'completed' &&
              evPayload.status !== 'failed'
            ) {
              this.pushEvent(session, { ...evPayload, status: 'completed' }, turnId);
            } else {
              this.pushEvent(session, evPayload, turnId);
            }
          }
        }
        this.pushEvent(
          session,
          {
            type: 'turn_completed',
            turnId,
            stopReason: record.stopReason ?? 'completed',
            ...(preview ? { outputPreview: preview } : {}),
            ...(record.diagnostic ? { diagnostic: record.diagnostic } : {}),
          },
          turnId,
        );
      }
    }
    this.pruneInMemoryTurns(session);
    return hydratedRecords;
  }

  private async openNextDriverGeneration(params: {
    readonly session: LiveLogicalSession;
    readonly provenance: 'native' | 'fresh_handoff';
    readonly resumeNativeSessionId?: string;
    readonly hydrateHistory?: boolean;
    readonly startupTimeoutMs?: number;
    readonly loadedConfig?: ReturnType<typeof loadHarnessPluginConfig>;
    readonly signal?: AbortSignal;
  }): Promise<DriverSessionHandle> {
    const {
      session,
      provenance,
      resumeNativeSessionId,
      hydrateHistory,
      startupTimeoutMs,
      loadedConfig,
      signal,
    } = params;
    this.assertNotClosed();
    if (session.deleted || session.state === 'closing' || session.closePromise) {
      throw new Error(`Session "${session.sessionId}" is closing or deleted and cannot open a driver.`);
    }
    // Re-validate launchContext before spawning any driver process
    normalizeLaunchContext(
      session.launchContext.cwd,
      session.launchContext.additionalDirectories,
    );

    await this.ensureHandleCapacity(session.role, session.sessionId);

    const nextGen = session.activeGeneration + 1;
    session.activeGeneration = nextGen;
    if (session.liveCommands.length > 0) {
      session.liveCommands = [];
      session.commandsRevision += 1;
    }

    const prevTail = session.nativeBindings.at(-1);
    const coalescedWithTail = Boolean(
      provenance === 'native' &&
        resumeNativeSessionId &&
        prevTail &&
        !prevTail.tombstone &&
        prevTail.provenance === 'native' &&
        prevTail.driver === session.pinnedChoices.driver &&
        prevTail.targetId === session.pinnedChoices.targetId &&
        prevTail.agentId === session.pinnedChoices.agentId &&
        prevTail.nativeSessionId === resumeNativeSessionId,
    );
    const priorTailSnapshot = coalescedWithTail ? prevTail : undefined;

    const binding: NativeSessionBinding = {
      generation: nextGen,
      provenance,
      agentId: session.pinnedChoices.agentId,
      driver: session.pinnedChoices.driver,
      targetId: session.pinnedChoices.targetId,
      ...(resumeNativeSessionId ? { nativeSessionId: resumeNativeSessionId } : {}),
      turnRange: {
        firstTurn:
          provenance === 'native' && resumeNativeSessionId && session.turnCount === 0
            ? 1
            : coalescedWithTail
              ? (prevTail!.turnRange.firstTurn ?? session.turnCount + 1)
              : session.turnCount + 1,
        ...(coalescedWithTail && prevTail?.turnRange.lastTurn !== undefined
          ? { lastTurn: prevTail.turnRange.lastTurn }
          : {}),
      },
    };
    if (coalescedWithTail) {
      session.nativeBindings[session.nativeBindings.length - 1] = binding;
    } else {
      session.nativeBindings.push(binding);
    }
    session.revision += 1;

    const driver = this.requireDriver(session.pinnedChoices.driver);
    const effectiveTier = session.reviewLocked
      ? 'read-only'
      : session.pinnedChoices.requestedPermissionTier;
    const sink = this.makeGenerationFencedSink(session, nextGen);
    const startupAbort = new AbortController();
    session.startupAbort = startupAbort;
    const onCallerAbort = () => startupAbort.abort();
    signal?.addEventListener('abort', onCallerAbort, { once: true });

    let hydratedFromDriver: readonly HydratedNativeTurn[] | undefined;
    let hydratedTotalTurns: number | undefined;
    let openedHandle: DriverSessionHandle | undefined;
    try {
      const scope = resolveCallerScope(undefined, {
        cwd: session.launchContext.cwd,
        ...(session.pluginDataDir ? { pluginDataDir: session.pluginDataDir } : {}),
        callerEnv: session.callerEnv,
        configEnv: session.configEnv,
        explicitCallerEnvProvided: session.explicitCallerEnvProvided,
        ...(this.options.globalConfigPath
          ? { globalConfigPath: this.options.globalConfigPath }
          : {}),
        ...(loadedConfig ? { preloadedConfig: loadedConfig } : {}),
        strictConfigErrors: true,
      });
      assertResolvedCallerScope(scope);

      const spec: DriverOpenSpec = {
        sessionId: session.sessionId,
        cwd: session.launchContext.cwd,
        additionalDirectories: session.launchContext.additionalDirectories,
        accessProfile: scope.buildAccessProfile(effectiveTier, session.pinnedChoices.agentId),
        runtimePreference: session.pinnedChoices.runtime,
        target: session.pinnedChoices.targetId,
        ...(provenance === 'native' && resumeNativeSessionId
          ? { resumeNativeSessionId, hydrateHistory: Boolean(hydrateHistory) }
          : {}),
        ...(session.pinnedChoices.model ? { model: session.pinnedChoices.model } : {}),
        ...(session.pinnedChoices.effort ? { effort: session.pinnedChoices.effort } : {}),
        callerEnv: scope.callerEnv,
        ...(startupTimeoutMs ? { startupTimeoutMs } : {}),
        driverConfig: scope.driverConfig,
        ledgerDir: this.paths.ledgerDir,
        onCatalogObserved: (cat) => {
          if (session.activeGeneration === nextGen) {
            this.panelService.recordObservedCatalog(
              session.pinnedChoices.agentId,
              cat,
              undefined,
              {
                cwd: session.launchContext.cwd,
                pluginDataDir: session.pluginDataDir,
                callerEnv: session.callerEnv,
                scope,
              },
            );
          }
        },
        onHistoryHydrated: (turns, totalCount) => {
          if (provenance === 'native' && session.activeGeneration === nextGen) {
            hydratedFromDriver = turns;
            hydratedTotalTurns = totalCount;
          }
        },
      };

      session.state = 'starting';
      const handle = await driver.openSession(spec, sink, startupAbort.signal);
      openedHandle = handle;

      if (session.activeGeneration !== nextGen || session.deleted || session.closePromise) {
        openedHandle = undefined;
        await handle.close().catch(() => {});
        throw new Error('Generation superseded during driver startup.');
      }

      session.handle = handle;
      session.nativeSessionId = handle.nativeSessionId;
      session.resolvedRuntime = handle.resolvedRuntime;
      if (handle.currentModel && !session.pinnedChoices.model) {
        session.pinnedChoices = { ...session.pinnedChoices, model: handle.currentModel };
      }
      if (handle.currentEffort && !session.pinnedChoices.effort) {
        session.pinnedChoices = { ...session.pinnedChoices, effort: handle.currentEffort };
      }

      const bindingIdx = session.nativeBindings.findIndex((b) => b.generation === nextGen);
      const updatedBinding: NativeSessionBinding = {
        ...binding,
        nativeSessionId: handle.nativeSessionId,
        resolvedRuntime: handle.resolvedRuntime,
      };
      if (bindingIdx >= 0) {
        session.nativeBindings[bindingIdx] = updatedBinding;
      }

      // Record durable native ownership immediately when transcript bodies are disabled!
      if (!session.retainTranscripts && handle.nativeSessionId) {
        this.recordPrivacyTombstonesForSession(session, 'retention_disabled', [updatedBinding]);
      }

      let hydratedRecords: PersistedTurnRecord[] | undefined;
      if (hydratedFromDriver && hydratedFromDriver.length > 0) {
        hydratedRecords = this.applyHydratedHistoryWithinBindingRange(
          session,
          updatedBinding,
          hydratedFromDriver,
          hydratedTotalTurns,
        );
        const idxAfter = session.nativeBindings.findIndex((b) => b.generation === nextGen);
        if (idxAfter >= 0 && session.turnCount >= updatedBinding.turnRange.firstTurn) {
          session.nativeBindings[idxAfter] = {
            ...updatedBinding,
            turnRange: {
              firstTurn: updatedBinding.turnRange.firstTurn,
              lastTurn: session.turnCount,
            },
          };
        }
      }

      session.needsHandoffOnNextTurn = provenance === 'fresh_handoff' && session.turnCount > 0;
      session.state = 'idle';
      // Persist `log.jsonl` + `session.json` immediately on first binding before exposing handle!
      this.flushSessionCheckpoint(
        session,
        hydratedRecords && hydratedRecords.length > 0 ? hydratedRecords : undefined,
      );
      this.bumpStateRevision();
      return handle;
    } catch (err) {
      session.activeGeneration += 1;
      if (openedHandle) {
        if (session.handle === openedHandle) {
          session.handle = undefined;
        }
        if (!session.retainTranscripts && openedHandle.nativeSessionId) {
          try {
            this.recordPrivacyTombstonesForSession(session, 'retention_disabled', [
              {
                ...binding,
                nativeSessionId: openedHandle.nativeSessionId,
                resolvedRuntime: openedHandle.resolvedRuntime,
              },
            ]);
          } catch {}
        }
        await openedHandle.close().catch(() => {});
      }
      const idx = session.nativeBindings.findIndex((b) => b.generation === nextGen);
      if (idx >= 0) {
        if (priorTailSnapshot) {
          session.nativeBindings[idx] = priorTailSnapshot;
        } else if (!session.nativeBindings[idx]?.nativeSessionId) {
          session.nativeBindings.splice(idx, 1);
        }
      }
      if (session.turnCount === 0) {
        session.state = 'failed';
      } else {
        session.state = 'closed';
      }
      session.lastDiagnostic = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      signal?.removeEventListener('abort', onCallerAbort);
      if (session.startupAbort === startupAbort) {
        session.startupAbort = undefined;
      }
    }
  }

  private async retireDriverHandleOnly(
    session: LiveLogicalSession,
    _reason: string,
  ): Promise<void> {
    const handle = session.handle;
    session.handle = undefined;
    session.activeGeneration += 1;
    if (session.liveCommands.length > 0) {
      session.liveCommands = [];
      session.commandsRevision += 1;
    }
    if (handle) {
      await handle.close().catch(() => {});
    }
  }

  private markBindingDeliveryUncertain(session: LiveLogicalSession, generation: number): void {
    const idx = session.nativeBindings.findIndex((b) => b.generation === generation);
    let affectedBinding: NativeSessionBinding | undefined;
    if (idx >= 0) {
      affectedBinding = {
        ...session.nativeBindings[idx]!,
        tombstone: 'delivery_uncertain',
      };
      session.nativeBindings[idx] = affectedBinding;
    } else if (session.nativeSessionId) {
      affectedBinding = {
        generation,
        provenance: 'native',
        agentId: session.pinnedChoices.agentId,
        driver: session.pinnedChoices.driver,
        targetId: session.pinnedChoices.targetId,
        nativeSessionId: session.nativeSessionId,
        turnRange: { firstTurn: Math.max(1, session.turnCount) },
        tombstone: 'delivery_uncertain',
      };
    }
    session.deliveryUncertain = true;
    session.revision += 1;
    if (affectedBinding?.nativeSessionId) {
      this.recordPrivacyTombstonesForSession(session, 'delivery_uncertain', [affectedBinding]);
    }
  }

  private async prepareHandleAndPromptForTurn(params: {
    readonly session: LiveLogicalSession;
    readonly userPrompt: string;
    readonly nextPinnedChoices: SessionPinnedChoices;
    readonly explicitEffortProvided?: boolean;
    readonly resumeNativeSessionIdOnFirstOpen?: string;
    readonly startupTimeoutMs?: number;
    readonly loadedConfig?: ReturnType<typeof loadHarnessPluginConfig>;
    readonly extraWireReserveBytes?: number;
  }): Promise<{
    readonly handle: DriverSessionHandle;
    readonly wirePrompt: string;
    readonly generation: number;
    readonly maxWireBytes: number;
  }> {
    const {
      session,
      userPrompt,
      nextPinnedChoices,
      resumeNativeSessionIdOnFirstOpen,
      startupTimeoutMs,
      loadedConfig,
      extraWireReserveBytes = 0,
    } = params;

    const targetDriver = this.requireDriver(nextPinnedChoices.driver);
    const catalog = this.panelService.lookupCachedCatalog(nextPinnedChoices.agentId, undefined, {
      cwd: session.launchContext.cwd,
      pluginDataDir: session.pluginDataDir,
      callerEnv: session.callerEnv,
    });
    const modelWindowTokens = nextPinnedChoices.model
      ? catalog.models.find((m) => m.id === nextPinnedChoices.model)?.contextWindowTokens
      : undefined;
    const maxWireBytes = computeMaxDestinationWireBytes({
      maxIpcLineBytes: MAX_IPC_LINE_BYTES,
      driverMaxPromptBytes: targetDriver.maxPromptBytes,
      modelContextWindowTokens: modelWindowTokens,
    });
    const effectiveMaxPromptWireBytes = Math.max(1, maxWireBytes - Math.max(0, extraWireReserveBytes));

    const agentChanged = nextPinnedChoices.agentId !== session.pinnedChoices.agentId;
    const launchChanged = hasLaunchIdentityChanged(session.pinnedChoices, nextPinnedChoices);
    const runtimeChanged = nextPinnedChoices.runtime !== session.pinnedChoices.runtime;
    const latestBinding = session.nativeBindings.at(-1);
    const runtimeCompatibleWithBinding =
      !runtimeChanged ||
      isRuntimePreferenceCompatibleWithResolved(
        nextPinnedChoices.runtime,
        latestBinding?.resolvedRuntime ?? session.resolvedRuntime,
        this.hostEnv.hostRuntime,
      );
    const canNativeColdResume =
      !agentChanged &&
      runtimeCompatibleWithBinding &&
      !session.needsHandoffOnNextTurn &&
      Boolean(
        targetDriver.supportsColdResume &&
          latestBinding?.nativeSessionId &&
          !latestBinding.tombstone &&
          latestBinding.agentId === nextPinnedChoices.agentId,
      );

    const willRequireFreshHandoff =
      session.turnCount > 0 &&
      (agentChanged ||
        (launchChanged && !canNativeColdResume) ||
        session.needsHandoffOnNextTurn ||
        (!session.handle && !canNativeColdResume));

    // Destination Limit Check BEFORE retiring any existing warm handle!
    let preparedHandoffPrompt: string | undefined;
    if (willRequireFreshHandoff) {
      const built = buildPortableContextHandoff({
        turns: this.collectHistoricalTurnsForHandoff(session),
        totalLogicalTurns: session.turnCount,
        activeUserPrompt: userPrompt,
        maxWireBytes: effectiveMaxPromptWireBytes,
        retainTranscripts: session.retainTranscripts,
      });
      preparedHandoffPrompt = built.wirePrompt;
    } else {
      const rawBytes = Buffer.byteLength(userPrompt, 'utf8');
      if (rawBytes > effectiveMaxPromptWireBytes) {
        throw new PromptExceedsDestinationLimitError(rawBytes, effectiveMaxPromptWireBytes);
      }
    }

    // Check if existing warm handle can stay or must be retired
    const nextEffectiveTier = session.reviewLocked
      ? 'read-only'
      : nextPinnedChoices.requestedPermissionTier;

    if (session.handle && launchChanged) {
      await this.retireDriverHandleOnly(
        session,
        agentChanged ? 'cross_agent_switch' : 'launch_runtime_switch',
      );
      if (session.turnCount > 0 && !canNativeColdResume) {
        session.needsHandoffOnNextTurn = true;
      }
    } else if (session.handle && nextEffectiveTier !== session.handle.effectiveAccessProfileId) {
      let mustRetireForTier = false;
      if (session.handle.validateAccessProfileChange) {
        try {
          session.handle.validateAccessProfileChange(
            buildInteractiveAccessProfile(nextEffectiveTier, nextPinnedChoices.agentId),
          );
        } catch (tierErr) {
          if (session.role === 'side_chat') {
            mustRetireForTier = true;
          } else {
            throw tierErr;
          }
        }
      }
      if (mustRetireForTier) {
        await this.retireDriverHandleOnly(session, 'tier_isolation_reopen');
      }
    }

    const choicesChanged =
      launchChanged ||
      session.pinnedChoices.model !== nextPinnedChoices.model ||
      session.pinnedChoices.effort !== nextPinnedChoices.effort ||
      session.pinnedChoices.requestedPermissionTier !== nextPinnedChoices.requestedPermissionTier;
    session.pinnedChoices = nextPinnedChoices;
    if (choicesChanged) {
      session.revision += 1;
    }

    if (session.handle) {
      let wirePrompt = userPrompt;
      if (session.needsHandoffOnNextTurn && session.turnCount > 0) {
        wirePrompt =
          preparedHandoffPrompt ??
          buildPortableContextHandoff({
            turns: this.collectHistoricalTurnsForHandoff(session),
            totalLogicalTurns: session.turnCount,
            activeUserPrompt: userPrompt,
            maxWireBytes: effectiveMaxPromptWireBytes,
            retainTranscripts: session.retainTranscripts,
          }).wirePrompt;
        session.needsHandoffOnNextTurn = false;
      }
      return {
        handle: session.handle,
        wirePrompt,
        generation: session.activeGeneration,
        maxWireBytes,
      };
    }

    // Cold open or cross-agent / cross-runtime fresh open
    if (session.turnCount === 0 && resumeNativeSessionIdOnFirstOpen) {
      const handle = await this.openNextDriverGeneration({
        session,
        provenance: 'native',
        resumeNativeSessionId: resumeNativeSessionIdOnFirstOpen,
        hydrateHistory: true,
        startupTimeoutMs,
        loadedConfig,
      });
      return { handle, wirePrompt: userPrompt, generation: session.activeGeneration, maxWireBytes };
    }

    if (canNativeColdResume && latestBinding?.nativeSessionId) {
      const missingLocalTurns =
        session.turnCount > 0 &&
        session.turns.size < Math.min(session.turnCount, MAX_LIVE_TURN_RECORDS);
      const handle = await this.openNextDriverGeneration({
        session,
        provenance: 'native',
        resumeNativeSessionId: latestBinding.nativeSessionId,
        hydrateHistory: missingLocalTurns,
        startupTimeoutMs,
        loadedConfig,
      });
      return { handle, wirePrompt: userPrompt, generation: session.activeGeneration, maxWireBytes };
    }

    const provenance = session.turnCount > 0 ? 'fresh_handoff' : 'native';
    const handle = await this.openNextDriverGeneration({
      session,
      provenance,
      startupTimeoutMs,
      loadedConfig,
    });
    session.needsHandoffOnNextTurn = false;
    const wirePrompt =
      provenance === 'fresh_handoff'
        ? (preparedHandoffPrompt ??
          buildPortableContextHandoff({
            turns: this.collectHistoricalTurnsForHandoff(session),
            totalLogicalTurns: session.turnCount,
            activeUserPrompt: userPrompt,
            maxWireBytes: effectiveMaxPromptWireBytes,
            retainTranscripts: session.retainTranscripts,
          }).wirePrompt)
        : userPrompt;
    return { handle, wirePrompt, generation: session.activeGeneration, maxWireBytes };
  }

  private prepareNormalizedAttachments(
    attachments: readonly PromptAttachmentInput[],
  ): Array<{
    readonly kind: 'image' | 'file';
    readonly name: string;
    readonly safeName: string;
    readonly mimeType: string;
    readonly byteLength: number;
    readonly sha256: string;
    readonly buffer: Buffer;
    readonly dataBase64: string;
  }> {
    if (attachments.length > MAX_ATTACHMENTS_PER_TURN) {
      throw new Error(
        `Too many attachments (${attachments.length}; max ${MAX_ATTACHMENTS_PER_TURN} per turn).`,
      );
    }
    let totalBytes = 0;
    const out: Array<{
      readonly kind: 'image' | 'file';
      readonly name: string;
      readonly safeName: string;
      readonly mimeType: string;
      readonly byteLength: number;
      readonly sha256: string;
      readonly buffer: Buffer;
      readonly dataBase64: string;
    }> = [];

    for (const att of attachments) {
      const safeName = sanitizeAttachmentFileName(att.name || 'attachment');
      const mimeType = (att.mimeType || 'application/octet-stream').trim().toLowerCase();
      const kind: 'image' | 'file' =
        att.kind === 'file'
          ? 'file'
          : att.kind === 'image'
            ? 'image'
            : /^image\/(?:png|jpeg|webp|gif)$/i.test(mimeType)
              ? 'image'
              : 'file';
      const maxSingle =
        kind === 'image' ? MAX_SINGLE_IMAGE_ATTACHMENT_BYTES : MAX_SINGLE_FILE_ATTACHMENT_BYTES;

      if (typeof att.dataBase64 !== 'string' || att.dataBase64.length === 0) {
        throw new Error(`Attachment "${att.name}" is missing dataBase64 payload.`);
      }
      const cleanBase64 = att.dataBase64.replace(/\s+/g, '');
      const buf = Buffer.from(cleanBase64, 'base64');
      if (buf.byteLength <= 0 || buf.byteLength > maxSingle) {
        throw new Error(
          `Attachment "${att.name}" size (${buf.byteLength} B) exceeds limit (${maxSingle} B).`,
        );
      }
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_TURN_ATTACHMENTS_BYTES) {
        throw new Error(
          `Combined attachments exceed ${Math.round(MAX_TURN_ATTACHMENTS_BYTES / (1024 * 1024))} MiB per-turn limit.`,
        );
      }
      const sha256 = createHash('sha256').update(buf).digest('hex');
      if (att.sha256 && /^[a-f0-9]{64}$/i.test(att.sha256) && att.sha256.toLowerCase() !== sha256) {
        throw new Error(`Attachment "${att.name}" SHA-256 mismatch against decoded payload.`);
      }
      out.push({
        kind,
        name: att.name || safeName,
        safeName,
        mimeType,
        byteLength: buf.byteLength,
        sha256,
        buffer: buf,
        dataBase64: cleanBase64,
      });
    }
    return out;
  }

  private stagePreparedAttachmentsForSession(
    sessionId: string,
    prepared: ReadonlyArray<ReturnType<SessionPool['prepareNormalizedAttachments']>[number]>,
  ): {
    readonly staged: StagedSessionAttachment[];
    readonly newlyWrittenPaths: string[];
  } {
    const sessionDir = join(this.paths.stateDir, 'attachments', sessionId);
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const staged: StagedSessionAttachment[] = [];
    const newlyWrittenPaths: string[] = [];

    for (const att of prepared) {
      const destPath = join(sessionDir, `${att.sha256.slice(0, 16)}-${att.safeName}`);
      if (!existsSync(destPath)) {
        writeFileSync(destPath, att.buffer, {
          mode: process.platform === 'win32' ? 0o600 : 0o444,
        });
        newlyWrittenPaths.push(destPath);
        if (process.platform !== 'win32') {
          try {
            chmodSync(destPath, 0o444);
          } catch {}
        }
      }
      staged.push({
        kind: att.kind,
        name: att.name,
        mimeType: att.mimeType,
        byteLength: att.byteLength,
        sha256: att.sha256,
        hostPath: destPath,
        ...(att.kind === 'image' ? { dataBase64: att.dataBase64 } : {}),
      });
    }
    return { staged, newlyWrittenPaths };
  }

  private removeSessionAttachmentDir(sessionId: string): void {
    try {
      rmSync(join(this.paths.stateDir, 'attachments', sessionId), {
        recursive: true,
        force: true,
      });
    } catch {}
  }

  private async prepareTurnSlashSkills(params: {
    readonly rawPrompt: string;
    readonly cwd: string;
    readonly agentId: string;
    readonly liveCommands: readonly SessionCommandDescriptor[];
    readonly liveSkills?: readonly ObservedAgentSkill[];
    readonly includeUserSkills: boolean;
    readonly callerEnv?: Readonly<Record<string, string>>;
  }): Promise<{
    readonly rewrittenPrompt: string;
    readonly codexNativeSkills: readonly DiscoveredSkillRecord[];
    readonly inlineSkills: readonly {
      readonly skill: DiscoveredSkillRecord;
      readonly body?: string;
      readonly bodyTruncatedOnRead?: boolean;
    }[];
  }> {
    const tokens = extractSlashSkillTokens(params.rawPrompt);
    if (tokens.length === 0) {
      return { rewrittenPrompt: params.rawPrompt, codexNativeSkills: [], inlineSkills: [] };
    }

    const liveCommandNames = new Set(params.liveCommands.map((c) => c.name.trim().toLowerCase()));
    const candidateLowerNames = new Set<string>();
    for (const tok of tokens) {
      const lower = tok.name.toLowerCase();
      if (!lower || liveCommandNames.has(lower)) continue;
      candidateLowerNames.add(lower);
    }
    if (candidateLowerNames.size === 0) {
      return { rewrittenPrompt: params.rawPrompt, codexNativeSkills: [], inlineSkills: [] };
    }

    let canonicalWorkspaceRoot: string | undefined;
    if (params.cwd && !isFilesystemRootPath(params.cwd)) {
      try {
        const canonical = canonicalizeExistingDirectory(params.cwd, params.callerEnv);
        if (!isFilesystemRootPath(canonical)) {
          canonicalWorkspaceRoot = canonical;
        }
      } catch {
        canonicalWorkspaceRoot = undefined;
      }
    }

    const discovered = await this.discoveryCache
      .listSkillRecords({
        ...(canonicalWorkspaceRoot ? { canonicalWorkspaceRoot } : {}),
        includeUserSkills: params.includeUserSkills,
        allowExternalWorkspaceSkillSymlinks: params.includeUserSkills,
        agentId: params.agentId,
        callerEnv: params.callerEnv,
      })
      .catch(() => ({ skills: [] as readonly DiscoveredSkillRecord[], truncated: false }));

    const byLowerName = new Map<string, DiscoveredSkillRecord>();
    const pathlessLiveSigilByLowerName = new Map<string, '$' | '/'>();
    for (const sk of discovered.skills) {
      const key = sk.name.toLowerCase();
      if (!byLowerName.has(key)) byLowerName.set(key, sk);
    }
    for (const liveSk of params.liveSkills ?? []) {
      const skScope = liveSk.scope ?? 'agent';
      if (!params.includeUserSkills && skScope === 'user') continue;
      const key = liveSk.name.toLowerCase();
      if (byLowerName.has(key)) continue;
      if (liveSk.path) {
        byLowerName.set(key, {
          name: liveSk.name,
          ...(liveSk.description ? { description: liveSk.description } : {}),
          scope: skScope,
          skillFilePath: liveSk.path,
          skillDirPath: dirname(liveSk.path),
          sourceSubpath: `agent:${params.agentId.trim().toLowerCase()}`,
        });
      } else if (!pathlessLiveSigilByLowerName.has(key)) {
        pathlessLiveSigilByLowerName.set(key, liveSk.invokeSigil ?? '/');
      }
    }

    if (byLowerName.size === 0 && pathlessLiveSigilByLowerName.size === 0) {
      return { rewrittenPrompt: params.rawPrompt, codexNativeSkills: [], inlineSkills: [] };
    }

    const matchedSkills: DiscoveredSkillRecord[] = [];
    const codexRewriteLowerNames = new Set<string>();
    const dshRewriteLowerNames = new Set<string>();
    const seenMatched = new Set<string>();
    for (const tok of tokens) {
      const lower = tok.name.toLowerCase();
      if (liveCommandNames.has(lower) || seenMatched.has(lower)) continue;
      const skill = byLowerName.get(lower);
      if (skill) {
        seenMatched.add(lower);
        matchedSkills.push(skill);
        if (seenMatched.size >= MAX_INVOKED_SKILLS_PER_TURN) break;
        continue;
      }
      const nativeSigil = pathlessLiveSigilByLowerName.get(lower);
      if (nativeSigil) {
        seenMatched.add(lower);
        if (nativeSigil === '$') {
          codexRewriteLowerNames.add(lower);
        } else {
          dshRewriteLowerNames.add(lower);
        }
        if (seenMatched.size >= MAX_INVOKED_SKILLS_PER_TURN) break;
      }
    }

    if (
      matchedSkills.length === 0 &&
      codexRewriteLowerNames.size === 0 &&
      dshRewriteLowerNames.size === 0
    ) {
      return { rewrittenPrompt: params.rawPrompt, codexNativeSkills: [], inlineSkills: [] };
    }

    const codexNativeSkills: DiscoveredSkillRecord[] = [];
    const inlineSkills: Array<{
      readonly skill: DiscoveredSkillRecord;
      readonly body?: string;
      readonly bodyTruncatedOnRead?: boolean;
    }> = [];

    for (const skill of matchedSkills) {
      const mode = classifyAgentSkillDispatch(params.agentId, skill);
      if (mode === 'codex_native') {
        codexNativeSkills.push(skill);
        codexRewriteLowerNames.add(skill.name.toLowerCase());
      } else if (mode === 'dsh_native') {
        // DeepSeek Harness natively intercepts `/<name>` for `.dsh/skills` and `.agents/skills`;
        // rewrite `$<name>` -> `/<name>` so both sigils work seamlessly on DSH.
        dshRewriteLowerNames.add(skill.name.toLowerCase());
      } else {
        const loaded = await this.discoveryCache
          .readSkillBodyForInvocation({
            skill,
            ...(canonicalWorkspaceRoot ? { canonicalWorkspaceRoot } : {}),
            allowExternalWorkspaceSkillSymlinks: params.includeUserSkills,
            maxBytes: SKILL_BODY_MAX_BYTES,
          })
          .catch(() => null);
        inlineSkills.push({
          skill,
          ...(loaded ? { body: loaded.body, bodyTruncatedOnRead: loaded.truncated } : {}),
        });
      }
    }

    let rewrittenPrompt = params.rawPrompt;
    if (codexRewriteLowerNames.size > 0) {
      rewrittenPrompt = rewriteSkillTokensSigil(
        rewrittenPrompt,
        tokens,
        codexRewriteLowerNames,
        '$',
      );
    }
    if (dshRewriteLowerNames.size > 0) {
      rewrittenPrompt = rewriteSkillTokensSigil(
        rewrittenPrompt,
        tokens,
        dshRewriteLowerNames,
        '/',
      );
    }

    return { rewrittenPrompt, codexNativeSkills, inlineSkills };
  }

  private async finalizeTurnSlashSkills(params: {
    readonly prepared: Awaited<ReturnType<SessionPool['prepareTurnSlashSkills']>>;
    readonly baseWirePrompt: string;
    readonly maxWireBytes: number;
    readonly resolvedRuntime: ResolvedRuntime;
  }): Promise<{
    readonly wirePrompt: string;
    readonly driverSkills?: readonly DriverTurnSkill[];
  }> {
    const { prepared, baseWirePrompt, maxWireBytes, resolvedRuntime } = params;

    let driverSkills: DriverTurnSkill[] | undefined;
    if (prepared.codexNativeSkills.length > 0) {
      driverSkills = [];
      for (const sk of prepared.codexNativeSkills) {
        const targetPath = await translatePathForTargetAsync(
          sk.skillFilePath,
          resolvedRuntime,
          this.hostEnv,
        );
        driverSkills.push({ name: sk.name, path: targetPath });
      }
    }

    let wirePrompt = baseWirePrompt;
    if (prepared.inlineSkills.length > 0) {
      const blocks: string[] = [];
      let remainingBytes = Math.max(0, maxWireBytes - Buffer.byteLength(wirePrompt, 'utf8'));
      const count = prepared.inlineSkills.length;
      for (let i = 0; i < count; i += 1) {
        const entry = prepared.inlineSkills[i]!;
        const separatorBytes = 2;
        if (remainingBytes <= separatorBytes + 64) break;
        const perSkillBudget = Math.floor((remainingBytes - separatorBytes) / (count - i));
        const [targetBaseDir, targetFilePath] = await Promise.all([
          translatePathForTargetAsync(entry.skill.skillDirPath, resolvedRuntime, this.hostEnv),
          translatePathForTargetAsync(entry.skill.skillFilePath, resolvedRuntime, this.hostEnv),
        ]);
        const block = formatInvokedSkillBlock({
          name: entry.skill.name,
          baseDir: targetBaseDir,
          skillFilePath: targetFilePath,
          ...(entry.body !== undefined ? { body: entry.body } : {}),
          ...(entry.bodyTruncatedOnRead ? { bodyTruncatedOnRead: true } : {}),
          maxBytes: perSkillBudget,
        });
        if (!block) continue;
        const usedBytes = Buffer.byteLength(block, 'utf8') + separatorBytes;
        if (usedBytes > remainingBytes) continue;
        blocks.push(block);
        remainingBytes -= usedBytes;
      }
      if (blocks.length > 0) {
        wirePrompt = `${wirePrompt}\n\n${blocks.join('\n\n')}`;
      }
    }

    return {
      wirePrompt,
      ...(driverSkills && driverSkills.length > 0 ? { driverSkills } : {}),
    };
  }

  private dispatchTurnExecution(params: {
    readonly session: LiveLogicalSession;
    readonly handle: DriverSessionHandle;
    readonly generation: number;
    readonly turnId: string;
    readonly turnNumber: number;
    readonly origin: TurnOrigin;
    readonly userPrompt: string;
    readonly wirePrompt: string;
    readonly attachments?: readonly SessionAttachmentSummary[];
    readonly driverAttachments?: readonly DriverTurnAttachment[];
    readonly driverSkills?: readonly DriverTurnSkill[];
    readonly effectiveTier: PermissionTier;
    readonly onApprovalRequest: OnApprovalRequest;
    readonly omitEffortInTurnOptions?: boolean;
    readonly submissionRecord?: {
      readonly scopeKey: string;
      readonly submissionId: string;
      readonly payloadDigest: string;
    };
  }): void {
    const {
      session,
      handle,
      generation,
      turnId,
      turnNumber,
      origin,
      userPrompt,
      wirePrompt,
      attachments,
      driverAttachments,
      driverSkills,
      effectiveTier,
      onApprovalRequest,
      omitEffortInTurnOptions,
      submissionRecord,
    } = params;

    const startedAt = Date.now();
    const turnAbort = new AbortController();
    const prevTurnCount = session.turnCount;
    const prevState = session.state;
    const prevEventsLen = session.events.length;
    const prevUnpersistedLen = session.activeTurnUnpersistedEvents.length;
    const prevNextSeq = session.nextSeq;

    session.turnCount = turnNumber;
    session.activeTurnId = turnId;
    session.activeTurnApprovalPolicy = onApprovalRequest;
    session.activeTurnAbort = turnAbort;
    session.activeTurnAutoDeniedCount = 0;
    session.activeTurnOutputCache = undefined;
    session.activeTurnSawTool = false;
    session.activeTurnLastWorkSeq = 0;
    session.activeTurnAssistantBytes = 0;
    session.activeTurnOmittedProgressCount = 0;
    session.activeTurnStreamTruncated = false;
    session.activeTurnSegments.clear();
    session.activeTurnThoughtFirstSeq.clear();
    session.deliveryUncertain = undefined;
    session.state = 'running';

    const previewSource =
      userPrompt.trim() ||
      (attachments?.[0] ? `[Attached ${attachments[0].kind}: ${attachments[0].name}]` : '');
    const startedEv = this.pushEvent(
      session,
      {
        type: 'turn_started',
        turnId,
        origin,
        promptPreview: makeCompactPreview(previewSource),
        startedAt,
      },
      turnId,
    );

    const initialRecord: PersistedTurnRecord = {
      turnId,
      turnNumber,
      origin,
      inProgress: true,
      agentId: session.pinnedChoices.agentId,
      promptText: userPrompt,
      ...(attachments?.length ? { attachments } : {}),
      permissionTier: effectiveTier,
      ...(session.pinnedChoices.model ? { model: session.pinnedChoices.model } : {}),
      ...(session.pinnedChoices.effort ? { effort: session.pinnedChoices.effort } : {}),
      startedAt,
      timingProvenance: 'measured',
      startedSeq: startedEv.seq,
      segments: [],
      segmentsComplete: true,
      outputText: '',
      outputTotalChars: 0,
      outputByteLength: 0,
      outputTruncated: false,
    };

    try {
      session.turns.set(turnId, initialRecord);
      session.turnsRevision += 1;
      this.pruneInMemoryTurns(session);
      this.flushSessionCheckpoint(session, initialRecord);
    } catch (checkpointErr) {
      session.turns.delete(turnId);
      session.turnsRevision += 1;
      session.turnCount = prevTurnCount;
      session.activeTurnId = undefined;
      session.activeTurnAbort = undefined;
      session.events.length = prevEventsLen;
      session.liveEventsBytes = session.events.reduce(
        (sum, ev) => sum + this.estimateLiveEventBytes(ev),
        0,
      );
      session.activeTurnUnpersistedEvents.length = prevUnpersistedLen;
      session.nextSeq = prevNextSeq;
      session.state = prevState;
      throw checkpointErr;
    }

    this.bumpStateRevision();
    this.notifyWaiters(session);

    void handle
      .startTurn(
        wirePrompt,
        buildInteractiveAccessProfile(effectiveTier, session.pinnedChoices.agentId),
        turnAbort.signal,
        {
          ...(session.pinnedChoices.model ? { model: session.pinnedChoices.model } : {}),
          ...(!omitEffortInTurnOptions && session.pinnedChoices.effort
            ? { effort: session.pinnedChoices.effort }
            : {}),
          ...(driverAttachments?.length ? { attachments: driverAttachments } : {}),
          ...(driverSkills?.length ? { skills: driverSkills } : {}),
        },
      )
      .then(async (result) => {
        if (session.activeTurnId !== turnId) return;
        if (result.handleClosed && session.handle === handle) {
          session.handle = undefined;
        }
        if (!result.handleClosed && session.handle === handle) {
          if (omitEffortInTurnOptions || (!session.pinnedChoices.effort && handle.currentEffort)) {
            session.pinnedChoices = {
              ...session.pinnedChoices,
              ...(handle.currentEffort ? { effort: handle.currentEffort } : { effort: undefined }),
            };
          }
        }
        const rawText = result.finalText || getActiveTurnBuiltOutput(session).outputText;
        const preview = makeCompactPreview(rawText);
        const completedAt = Date.now();
        const isAmbiguousCrash =
          result.stopReason === 'error' &&
          Boolean(result.handleClosed || session.handle !== handle) &&
          !turnAbort.signal.aborted;

        if (isAmbiguousCrash) {
          this.markBindingDeliveryUncertain(session, generation);
          await this.retireDriverHandleOnly(session, 'ambiguous_post_write_disconnect');
        } else {
          const bIdx = session.nativeBindings.findIndex((b) => b.generation === generation);
          if (bIdx >= 0) {
            const cur = session.nativeBindings[bIdx]!;
            session.nativeBindings[bIdx] = {
              ...cur,
              turnRange: {
                firstTurn: cur.turnRange.firstTurn,
                lastTurn: turnNumber,
              },
            };
          }
        }

        this.settleActiveTurn(session, {
          turnId,
          turnNumber,
          origin,
          userPrompt,
          effectiveTier,
          startedAt,
          completedAt,
          outputText: rawText,
          ...(result.finalText ? { authoritativeFinalAnswer: result.finalText } : {}),
          outputPreview: preview,
          stopReason: result.stopReason,
          diagnostic: result.diagnostic,
          deliveryUncertain: isAmbiguousCrash || undefined,
          handleClosed: Boolean(result.handleClosed || isAmbiguousCrash),
          submissionRecord,
        });
      })
      .catch(async (err: unknown) => {
        if (session.activeTurnId !== turnId) return;
        const wasCancelled = turnAbort.signal.aborted;
        const errMeta = err as { promptDispatched?: boolean; handleClosed?: boolean } | null;
        const promptMayHaveDispatched = isHarnessExecutionError(err)
          ? err.dispatchState === 'dispatched_uncertain'
          : errMeta?.promptDispatched !== false;
        const handleAlreadyClosed = isHarnessExecutionError(err)
          ? err.handleState === 'closed'
          : Boolean(errMeta?.handleClosed);
        const diag = err instanceof Error ? err.message : String(err);
        const rawText = getActiveTurnBuiltOutput(session).outputText;
        const preview = makeCompactPreview(rawText);
        const isAmbiguousDisconnect = promptMayHaveDispatched && !wasCancelled;
        const shouldCloseHandle =
          wasCancelled ||
          isAmbiguousDisconnect ||
          handleAlreadyClosed ||
          session.handle !== handle;

        if (isAmbiguousDisconnect) {
          this.markBindingDeliveryUncertain(session, generation);
        }
        if (shouldCloseHandle) {
          await this.retireDriverHandleOnly(
            session,
            wasCancelled ? 'turn_cancelled_exception' : 'ambiguous_turn_exception',
          );
        }

        this.settleActiveTurn(session, {
          turnId,
          turnNumber,
          origin,
          userPrompt,
          effectiveTier,
          startedAt,
          completedAt: Date.now(),
          outputText: rawText,
          outputPreview: preview,
          stopReason: wasCancelled ? 'cancelled' : 'error',
          diagnostic: diag,
          deliveryUncertain: isAmbiguousDisconnect || undefined,
          handleClosed: shouldCloseHandle,
          submissionRecord,
        });
      });
  }

  private settleActiveTurn(
    session: LiveLogicalSession,
    settled: {
      readonly turnId: string;
      readonly turnNumber: number;
      readonly origin: TurnOrigin;
      readonly userPrompt: string;
      readonly effectiveTier: PermissionTier;
      readonly startedAt: number;
      readonly completedAt: number;
      readonly outputText: string;
      readonly authoritativeFinalAnswer?: string;
      readonly outputPreview?: string;
      readonly stopReason: StopReason;
      readonly diagnostic?: string;
      readonly deliveryUncertain?: boolean;
      readonly handleClosed: boolean;
      readonly submissionRecord?: {
        readonly scopeKey: string;
        readonly submissionId: string;
        readonly payloadDigest: string;
      };
    },
  ): void {
    // Cancel any leftover pending requests for this turn
    for (const [reqId, pending] of session.pendingRequests.entries()) {
      session.pendingRequests.delete(reqId);
      pending.deferred.resolve({ outcome: 'cancelled' });
      this.pushEvent(
        session,
        { type: 'action_revoked', requestId: reqId, reason: 'turn settled' },
        settled.turnId,
      );
    }

    const builtSegments = buildTurnOutputFromActiveSegments(
      session.activeTurnSegments,
      session.activeTurnLastWorkSeq,
      settled.outputText,
      {
        authoritativeFinalAnswer: settled.authoritativeFinalAnswer,
        omittedProgressCount: session.activeTurnOmittedProgressCount,
        turnStreamTruncated: session.activeTurnStreamTruncated,
      },
    );
    if (builtSegments.synthesizedClosingSegment) {
      this.pushEvent(
        session,
        {
          type: 'message_segment',
          segmentId: builtSegments.synthesizedClosingSegment.segmentId,
          role: 'assistant',
          mode: 'replace',
          text: builtSegments.synthesizedClosingSegment.text,
          phase: 'final_answer',
          final: true,
        },
        settled.turnId,
      );
    }
    const effectivePreview =
      makeCompactPreview(builtSegments.outputText) ?? settled.outputPreview;

    const completedEv = this.pushEvent(
      session,
      {
        type: 'turn_completed',
        turnId: settled.turnId,
        stopReason: settled.stopReason,
        startedAt: settled.startedAt,
        completedAt: settled.completedAt,
        ...(settled.deliveryUncertain ? { deliveryUncertain: true } : {}),
        ...(builtSegments.closingSegmentId
          ? { closingSegmentId: builtSegments.closingSegmentId }
          : {}),
        ...(effectivePreview ? { outputPreview: effectivePreview } : {}),
        ...(settled.diagnostic ? { diagnostic: settled.diagnostic } : {}),
      },
      settled.turnId,
    );

    const existingTurn = session.turns.get(settled.turnId);
    const finalRecord: PersistedTurnRecord = {
      turnId: settled.turnId,
      turnNumber: settled.turnNumber,
      origin: settled.origin,
      agentId: session.pinnedChoices.agentId,
      promptText: settled.userPrompt,
      ...(existingTurn?.attachments?.length ? { attachments: existingTurn.attachments } : {}),
      permissionTier: settled.effectiveTier,
      ...(session.pinnedChoices.model ? { model: session.pinnedChoices.model } : {}),
      ...(session.pinnedChoices.effort ? { effort: session.pinnedChoices.effort } : {}),
      startedAt: settled.startedAt,
      ...(existingTurn?.startedSeq !== undefined ? { startedSeq: existingTurn.startedSeq } : {}),
      completedAt: settled.completedAt,
      timingProvenance:
        settled.completedAt >= settled.startedAt ? 'measured' : 'unmeasured',
      completedSeq: completedEv.seq,
      stopReason: settled.stopReason,
      ...(settled.diagnostic ? { diagnostic: settled.diagnostic } : {}),
      ...(session.activeTurnAutoDeniedCount > 0
        ? { autoDeniedCount: session.activeTurnAutoDeniedCount }
        : {}),
      ...(settled.deliveryUncertain ? { deliveryUncertain: true } : {}),
      ...(builtSegments.closingSegmentId
        ? { closingSegmentId: builtSegments.closingSegmentId }
        : {}),
      segments: builtSegments.segments,
      segmentsComplete: true,
      ...(effectivePreview ? { outputPreview: effectivePreview } : {}),
      outputText: builtSegments.outputText,
      outputTotalChars: builtSegments.outputTotalChars,
      outputByteLength: builtSegments.outputByteLength,
      outputTruncated: builtSegments.outputTruncated,
    };

    session.turns.set(settled.turnId, finalRecord);
    session.turnsRevision += 1;
    this.pruneInMemoryTurns(session);

    session.activeTurnId = undefined;
    session.activeTurnAbort = undefined;
    session.activeTurnOutputCache = undefined;
    session.activeTurnSawTool = false;
    session.activeTurnLastWorkSeq = 0;
    session.activeTurnAssistantBytes = 0;
    session.activeTurnOmittedProgressCount = 0;
    session.activeTurnStreamTruncated = false;
    session.activeTurnSegments.clear();
    session.activeTurnThoughtFirstSeq.clear();
    session.lastTurnId = settled.turnId;
    session.lastTurnSettledAt = settled.completedAt;
    if (settled.submissionRecord) {
      session.lastSettledSubmission = {
        scopeKey: settled.submissionRecord.scopeKey,
        submissionId: settled.submissionRecord.submissionId,
        payloadDigest: settled.submissionRecord.payloadDigest,
        turnId: settled.turnId,
      };
      const epKey = `${settled.submissionRecord.scopeKey}\0${settled.submissionRecord.submissionId}`;
      if (this.recentEphemeralSettlements.size >= 256) {
        const now = settled.completedAt;
        for (const [k, v] of this.recentEphemeralSettlements.entries()) {
          if (v.expiresAt <= now) this.recentEphemeralSettlements.delete(k);
        }
        if (this.recentEphemeralSettlements.size >= 256) {
          const oldest = this.recentEphemeralSettlements.keys().next().value;
          if (oldest !== undefined) this.recentEphemeralSettlements.delete(oldest);
        }
      }
      this.recentEphemeralSettlements.set(epKey, {
        expiresAt: settled.completedAt + IDEMPOTENCY_TTL_MS,
        payloadDigest: settled.submissionRecord.payloadDigest,
        sessionId: session.sessionId,
        turnId: settled.turnId,
        retainTranscripts: session.retainTranscripts,
      });
    }
    session.lastOutputPreview = effectivePreview;
    session.lastStopReason = settled.stopReason;
    session.lastDiagnostic = settled.diagnostic;

    if (settled.stopReason === 'error') {
      session.state = 'failed';
    } else if (settled.handleClosed || !session.handle) {
      session.state = 'closed';
    } else {
      session.state = 'idle';
    }

    if (session.role === 'subagent' && settled.stopReason !== 'cancelled') {
      session.hadOwnerWaiterAtSettle = session.activeOwnerWaiterCount > 0;
      session.detachedWakeTurnId = settled.turnId;
      session.detachedWakeSetAt = settled.completedAt;
      session.pendingDelivery = {
        turnId: settled.turnId,
        expiresAt: settled.completedAt + STALE_DETACHED_WAKE_MS,
        waitTokenHash: session.waitTokenHash,
        detachedWake: true,
      };
    }

    this.flushSessionCheckpoint(session, finalRecord);
    this.bumpStateRevision();
    this.notifyWaiters(session);

    if (this.draining) {
      if (
        session.handle &&
        session.state === 'idle' &&
        !session.activeTurnId &&
        session.pendingRequests.size === 0
      ) {
        void this.retireDriverHandleOnly(session, 'daemon_drain_turn_settled').finally(() => {
          this.checkDrainEmpty();
        });
      } else {
        this.checkDrainEmpty();
      }
    }
  }

  private pruneInMemoryTurns(session: LiveLogicalSession): void {
    if (session.turns.size <= MAX_LIVE_TURN_RECORDS) return;
    const ordered = [...session.turns.values()].sort((a, b) => a.turnNumber - b.turnNumber);
    let pruned = false;
    while (ordered.length > MAX_LIVE_TURN_RECORDS) {
      const victim = ordered.shift()!;
      session.turns.delete(victim.turnId);
      pruned = true;
    }
    if (pruned) session.turnsRevision += 1;
  }

  private acknowledgeTurnDeliveredToOwner(
    session: LiveLogicalSession,
    turnId: string,
  ): void {
    let changed = false;
    if (session.lastMcpDeliveredTurnId !== turnId) {
      session.lastMcpDeliveredTurnId = turnId;
      changed = true;
    }
    session.lastCollectedTurnId = turnId;
    if (session.detachedWakeTurnId === turnId) {
      session.detachedWakeTurnId = undefined;
      session.detachedWakeSetAt = undefined;
      session.wakeClaimExpiresAt = undefined;
      changed = true;
    }
    if (session.pendingDelivery?.turnId === turnId) {
      session.pendingDelivery = undefined;
      changed = true;
    }
    if (changed) {
      this.flushSessionCheckpoint(session);
      this.bumpStateRevision();
    }
  }

  private async waitForSessionConvergence(
    session: LiveLogicalSession,
    targetTurnId: string | undefined,
    waitMs: number,
    signal: AbortSignal | undefined,
    includeWaitToken: boolean,
    markCollectedOnFullInline: boolean,
    options?: {
      readonly ackOwnerDeliveryOnFullInline?: boolean;
      readonly trackAsOwnerWaiter?: boolean;
    },
  ): Promise<WaitSnapshot> {
    const boundedWaitMs = Math.max(0, Math.min(MAX_HOST_WAIT_MS, Math.floor(waitMs)));
    const deadline = Date.now() + boundedWaitMs;
    const ackOwner = options?.ackOwnerDeliveryOnFullInline ?? markCollectedOnFullInline;
    const trackOwner = options?.trackAsOwnerWaiter ?? markCollectedOnFullInline;

    if (trackOwner) {
      session.activeOwnerWaiterCount += 1;
    }

    try {
      while (true) {
        let turnRecord: PersistedTurnRecord | undefined;
        if (targetTurnId) {
          turnRecord =
            session.turns.get(targetTurnId) ??
            (session.retainTranscripts
              ? this.retainedStore.getTurn(session.sessionId, targetTurnId)
              : undefined);
          if (turnRecord && session.activeTurnId !== targetTurnId && !isPersistedTurnSettled(turnRecord)) {
            turnRecord = this.normalizeRecoveredColdTurn(turnRecord);
            session.turns.set(turnRecord.turnId, turnRecord);
          }
          if (!turnRecord && session.activeTurnId !== targetTurnId) {
            throw new Error(
              `TURN_NOT_FOUND: Turn "${targetTurnId}" was not found on session "${session.sessionId}".`,
            );
          }
        } else {
          turnRecord = session.activeTurnId
            ? session.turns.get(session.activeTurnId)
            : session.lastTurnId
              ? (session.turns.get(session.lastTurnId) ??
                (session.retainTranscripts
                  ? this.retainedStore.getTurn(session.sessionId, session.lastTurnId)
                  : undefined))
              : undefined;
          if (
            turnRecord &&
            session.activeTurnId !== turnRecord.turnId &&
            !isPersistedTurnSettled(turnRecord)
          ) {
            turnRecord = this.normalizeRecoveredColdTurn(turnRecord);
            session.turns.set(turnRecord.turnId, turnRecord);
          }
        }

        const isTargetTurnSettled =
          Boolean(turnRecord && isPersistedTurnSettled(turnRecord)) &&
          session.activeTurnId !== turnRecord?.turnId;

        if (isTargetTurnSettled && turnRecord) {
          const snap = buildBoundedWaitSnapshot({
            status: 'settled',
            session: this.toSummary(session),
            turnId: turnRecord.turnId,
            cursor: session.nextSeq - 1,
            output: turnRecord.outputText,
            outputTotalChars: turnRecord.outputTotalChars,
            outputTruncated: turnRecord.outputTruncated,
            stopReason: turnRecord.stopReason,
            diagnostic: turnRecord.diagnostic,
            autoDeniedCount: turnRecord.autoDeniedCount,
            deliveryUncertain: turnRecord.deliveryUncertain,
          });
          if (!signal?.aborted && !snap.outputTruncated) {
            if (markCollectedOnFullInline) {
              session.lastCollectedTurnId = turnRecord.turnId;
            }
            if (ackOwner) {
              this.acknowledgeTurnDeliveredToOwner(session, turnRecord.turnId);
            }
          }
          return snap;
        }

        if (session.state === 'requires_action' && session.pendingRequests.size > 0) {
          return buildBoundedWaitSnapshot({
            status: 'requires_action',
            session: this.toSummary(session),
            turnId: session.activeTurnId,
            cursor: session.nextSeq - 1,
            pendingRequests: [...session.pendingRequests.values()].map((e) => e.request),
          });
        }

        if (
          session.state === 'idle' ||
          session.state === 'closed' ||
          session.state === 'failed'
        ) {
          const fallbackStopReason: StopReason =
            turnRecord?.stopReason ??
            session.lastStopReason ??
            (session.state === 'failed' ? 'error' : 'completed');
          const snap = buildBoundedWaitSnapshot({
            status: 'settled',
            session: this.toSummary(session),
            turnId: turnRecord?.turnId ?? session.lastTurnId,
            cursor: session.nextSeq - 1,
            output: turnRecord?.outputText,
            outputTotalChars: turnRecord?.outputTotalChars,
            outputTruncated: turnRecord?.outputTruncated,
            stopReason: fallbackStopReason,
            diagnostic: turnRecord?.diagnostic ?? session.lastDiagnostic,
            autoDeniedCount: turnRecord?.autoDeniedCount,
            deliveryUncertain: turnRecord?.deliveryUncertain ?? session.deliveryUncertain,
          });
          const resolvedTurnId = turnRecord?.turnId ?? session.lastTurnId;
          if (resolvedTurnId && !signal?.aborted && !snap.outputTruncated) {
            if (markCollectedOnFullInline) {
              session.lastCollectedTurnId = resolvedTurnId;
            }
            if (ackOwner) {
              this.acknowledgeTurnDeliveredToOwner(session, resolvedTurnId);
            }
          }
          return snap;
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0 || signal?.aborted) {
          return buildBoundedWaitSnapshot({
            status: 'running',
            session: this.toSummary(session),
            turnId: session.activeTurnId,
            cursor: session.nextSeq - 1,
            ...(includeWaitToken && session.role === 'subagent'
              ? { waitToken: session.waitToken }
              : {}),
          });
        }

        await new Promise<void>((resolveWait) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            session.stateChangeWaiters.delete(finish);
            signal?.removeEventListener('abort', finish);
            resolveWait();
          };
          const timer = setTimeout(finish, remaining);
          session.stateChangeWaiters.add(finish);
          signal?.addEventListener('abort', finish, { once: true });
        });
      }
    } finally {
      if (trackOwner) {
        session.activeOwnerWaiterCount = Math.max(0, session.activeOwnerWaiterCount - 1);
      }
    }
  }

  private buildSettledSubmissionSnapshot(
    principal: OpaqueCallerPrincipal,
    sessionOrHeader: LiveLogicalSession | PersistedLogicalSessionHeader,
    turnRecord: PersistedTurnRecord,
  ): WaitSnapshot {
    const normalized = 'waitToken' in sessionOrHeader ? turnRecord : this.normalizeRecoveredColdTurn(turnRecord);
    const summary =
      'waitToken' in sessionOrHeader
        ? this.toSummary(sessionOrHeader, principal)
        : this.toRetainedSummary(sessionOrHeader, principal);
    const cursor =
      'waitToken' in sessionOrHeader ? sessionOrHeader.nextSeq - 1 : sessionOrHeader.latestSeq;
    return buildBoundedWaitSnapshot({
      status: 'settled',
      session: summary,
      turnId: normalized.turnId,
      cursor,
      output: normalized.outputText,
      outputTotalChars: normalized.outputTotalChars,
      outputTruncated: normalized.outputTruncated,
      stopReason: normalized.stopReason,
      diagnostic: normalized.diagnostic,
      autoDeniedCount: normalized.autoDeniedCount,
      deliveryUncertain: normalized.deliveryUncertain,
    });
  }

  private runWithAuthenticatedIdempotency(params: {
    readonly principal: OpaqueCallerPrincipal;
    readonly operation: string;
    readonly targetKey: string;
    readonly clientRequestId: string | undefined;
    readonly payloadDigest: string | (() => string);
    readonly existingSession?: LiveLogicalSession;
    readonly compute: (submissionRecord?: {
      readonly scopeKey: string;
      readonly submissionId: string;
      readonly payloadDigest: string;
    }) => Promise<WaitSnapshot>;
  }): Promise<WaitSnapshot> {
    const trimmed = params.clientRequestId?.trim();
    if (!trimmed) return params.compute(undefined);

    const resolvedDigest =
      typeof params.payloadDigest === 'function' ? params.payloadDigest() : params.payloadDigest;
    const scopeKey = buildPrincipalIdempotencyScopeKey(params.principal);
    const cacheKey = `${scopeKey}\0${params.operation}\0${params.targetKey}\0${trimmed}`;

    const inFlight = this.inFlightSubmissions.get(cacheKey);
    if (inFlight) {
      if (inFlight.payloadDigest !== resolvedDigest) {
        return Promise.reject(
          new Error(
            `CONFLICT_IDEMPOTENCY_PAYLOAD_MISMATCH: Idempotency key "${trimmed}" reused with a different request payload.`,
          ),
        );
      }
      return inFlight.promise;
    }

    const matchesSettled = (sub: LiveLogicalSession['lastSettledSubmission']): boolean =>
      Boolean(
        sub &&
          sub.submissionId === trimmed &&
          (sub.scopeKey === undefined || sub.scopeKey === scopeKey),
      );

    // 1. Check explicit existingSession or any live session matching `(scopeKey, submissionId)`
    const liveCandidates = params.existingSession
      ? [params.existingSession]
      : [...this.liveSessions.values()];
    for (const cand of liveCandidates) {
      if (!matchesSettled(cand.lastSettledSubmission)) continue;
      const lastSettled = cand.lastSettledSubmission!;
      if (lastSettled.payloadDigest !== resolvedDigest) {
        return Promise.reject(
          new Error(
            `CONFLICT_IDEMPOTENCY_PAYLOAD_MISMATCH: Idempotency key "${trimmed}" was already settled with a different request payload.`,
          ),
        );
      }
      const turnRecord =
        cand.turns.get(lastSettled.turnId) ??
        (cand.retainTranscripts
          ? this.retainedStore.getTurn(cand.sessionId, lastSettled.turnId)
          : undefined);
      if (turnRecord && isPersistedTurnSettled(turnRecord)) {
        return Promise.resolve(
          this.buildSettledSubmissionSnapshot(params.principal, cand, turnRecord),
        );
      }
    }

    // 2. Check durable retained headers (recovers first-turn retries across daemon restarts!)
    if (!params.existingSession) {
      const retainedHeader = this.retainedStore.findBySettledSubmission(scopeKey, trimmed);
      if (retainedHeader?.lastSettledSubmission) {
        if (retainedHeader.lastSettledSubmission.payloadDigest !== resolvedDigest) {
          return Promise.reject(
            new Error(
              `CONFLICT_IDEMPOTENCY_PAYLOAD_MISMATCH: Idempotency key "${trimmed}" was already settled with a different request payload.`,
            ),
          );
        }
        const turnRecord = this.retainedStore.getTurn(
          retainedHeader.sessionId,
          retainedHeader.lastSettledSubmission.turnId,
        );
        if (turnRecord) {
          return Promise.resolve(
            this.buildSettledSubmissionSnapshot(params.principal, retainedHeader, turnRecord),
          );
        }
      }
    }

    // 3. Check recent retention-disabled settlement ring within retry window
    const epKey = `${scopeKey}\0${trimmed}`;
    const epHit = this.recentEphemeralSettlements.get(epKey);
    if (epHit) {
      if (epHit.expiresAt > Date.now()) {
        if (epHit.payloadDigest !== resolvedDigest) {
          return Promise.reject(
            new Error(
              `CONFLICT_IDEMPOTENCY_PAYLOAD_MISMATCH: Idempotency key "${trimmed}" was already settled with a different request payload.`,
            ),
          );
        }
        if (!epHit.retainTranscripts) {
          return Promise.reject(
            new Error(
              `DELIVERY_UNCERTAIN_EPHEMERAL_RETRY: Submission "${trimmed}" already executed on retention-disabled session "${epHit.sessionId}" (${epHit.turnId}), and its transient result was already evicted.`,
            ),
          );
        }
      } else {
        this.recentEphemeralSettlements.delete(epKey);
      }
    }

    const promise = params.compute({
      scopeKey,
      submissionId: trimmed,
      payloadDigest: resolvedDigest,
    });
    const tracked = promise.finally(() => {
      if (this.inFlightSubmissions.get(cacheKey)?.promise === tracked) {
        this.inFlightSubmissions.delete(cacheKey);
      }
    });
    this.inFlightSubmissions.set(cacheKey, {
      payloadDigest: resolvedDigest,
      promise: tracked,
    });
    return tracked;
  }

  private assertNativeSessionResumeAllowed(
    principal: OpaqueCallerPrincipal,
    driverId: string,
    targetId: string,
    nativeSessionId: string,
    requestedRole: SessionRole,
    allowDeletedReimport = false,
  ): void {
    const bound = this.findAnyBoundNativeSession(driverId, targetId, nativeSessionId);
    const tombstone = this.tombstoneStore.get(driverId, targetId, nativeSessionId);
    const saturated = this.tombstoneStore.isTargetSaturated(driverId, targetId);

    if (bound?.tombstoned || tombstone?.kind === 'delivery_uncertain') {
      if (principal.kind === 'mcp_model') {
        throw new AuthorizationError(
          'AUTH_DENIED',
          `Native session "${nativeSessionId}" is marked delivery_uncertain or unauthorized.`,
        );
      }
      throw new Error(
        `Native session "${nativeSessionId}" is marked delivery_uncertain and cannot be resumed or imported.`,
      );
    }

    if (principal.kind === 'mcp_model') {
      if (tombstone?.role === 'side_chat' || bound?.role === 'side_chat') {
        throw new AuthorizationError(
          'AUTH_DENIED',
          `Native session "${nativeSessionId}" is not accessible to model principals.`,
        );
      }
      if (bound) {
        if (
          bound.ownerConversationId !== principal.ownerConversationId ||
          (isWorkerModelPrincipal(principal) &&
            !bound.authorizedWorkerIds.includes(principal.workerConversationId))
        ) {
          throw new AuthorizationError(
            'AUTH_OWNER_MISMATCH',
            `Native session "${nativeSessionId}" is bound to another conversation.`,
          );
        }
        throw new Error(
          `Native session "${nativeSessionId}" is already bound to session "${bound.sessionId}"; call send(sessionId="${bound.sessionId}") instead.`,
        );
      }
      if (tombstone && tombstone.role === 'subagent') {
        if (
          tombstone.delegationOwnerId !== principal.ownerConversationId ||
          isWorkerModelPrincipal(principal)
        ) {
          throw new AuthorizationError(
            'AUTH_OWNER_MISMATCH',
            `Native session "${nativeSessionId}" belongs to another conversation.`,
          );
        }
      } else if (saturated) {
        throw new AuthorizationError(
          'AUTH_POLICY_VIOLATION',
          `Native target "${targetId}" privacy tombstone index is saturated; unbound native session resume is blocked for model principals.`,
        );
      }
      return;
    }

    if (bound) {
      if (requestedRole === 'side_chat' && bound.role === 'subagent') {
        throw new AuthorizationError(
          'AUTH_OWNER_MISMATCH',
          `Native session "${nativeSessionId}" is already bound to a delegated subagent.`,
        );
      }
      if (
        principal.kind === 'mcp_app' &&
        bound.role === 'side_chat' &&
        bound.sideChatAccess !== 'ui_private'
      ) {
        throw new AuthorizationError(
          'AUTH_OWNER_MISMATCH',
          `Native session "${nativeSessionId}" belongs to a local CLI session.`,
        );
      }
      if (
        principal.kind === 'direct_cli' &&
        bound.role === 'side_chat' &&
        ((bound.sideChatAccess === 'ui_private' && !principal.allowUiPrivateAccess) ||
          (bound.sideChatAccess !== 'ui_private' &&
            bound.ownerConversationId !== principal.cliWorkspaceScopeId))
      ) {
        throw new AuthorizationError(
          'AUTH_OWNER_MISMATCH',
          `Native session "${nativeSessionId}" belongs to another scope.`,
        );
      }
      throw new Error(
        `Native session "${nativeSessionId}" is already bound to session "${bound.sessionId}".`,
      );
    }

    if (tombstone) {
      if (tombstone.role === 'subagent') {
        throw new AuthorizationError(
          'AUTH_OWNER_MISMATCH',
          `Native session "${nativeSessionId}" was created by a delegated subagent.`,
        );
      }
      if (principal.kind === 'mcp_app' && tombstone.sideChatAccess !== 'ui_private') {
        throw new AuthorizationError(
          'AUTH_OWNER_MISMATCH',
          `Native session "${nativeSessionId}" belongs to a local CLI session.`,
        );
      }
      if (
        principal.kind === 'direct_cli' &&
        ((tombstone.sideChatAccess === 'ui_private' && !principal.allowUiPrivateAccess) ||
          (tombstone.sideChatAccess !== 'ui_private' &&
            tombstone.cliWorkspaceScopeId &&
            tombstone.cliWorkspaceScopeId !== principal.cliWorkspaceScopeId))
      ) {
        throw new AuthorizationError(
          'AUTH_OWNER_MISMATCH',
          `Native session "${nativeSessionId}" belongs to another scope.`,
        );
      }
      if (tombstone.kind === 'deleted_by_user' && !allowDeletedReimport) {
        throw new Error(
          `Native session "${nativeSessionId}" was previously deleted; enable "Include deleted native records" to re-import it.`,
        );
      }
    }
  }

  // =========================================================================
  // Public Pool API (Every Entry Point Enforces `OpaqueCallerPrincipal`)
  // =========================================================================

  async listAgents(
    principal: OpaqueCallerPrincipal,
    cwd?: string,
    pluginDataDir?: string,
    callerEnv?: Readonly<Record<string, string>>,
  ): Promise<readonly TargetDescriptor[]> {
    if (principal.kind === 'mcp_app' || principal.kind === 'file_token_readonly') {
      authorizeGlobalOperation(
        principal,
        principal.kind === 'file_token_readonly'
          ? 'app_probe_catalog'
          : 'app_get_workbench_state',
      );
    } else {
      authorizeGlobalOperation(principal, 'inspect_agents');
    }
    return this.panelService.listUnifiedAgents(cwd, pluginDataDir, callerEnv);
  }

  listSessionsPaginated(
    principal: OpaqueCallerPrincipal,
    options: {
      readonly role?: SessionRole;
      readonly includeClosed?: boolean;
      readonly includeArchived?: boolean;
      readonly offset?: number;
      readonly limit?: number;
    } = {},
  ): {
    readonly sessions: readonly SessionSummary[];
    readonly hasMore: boolean;
    readonly nextOffset?: number;
  } {
    const requestedRole: SessionRole =
      options.role ?? (principal.kind === 'direct_cli' ? 'side_chat' : 'subagent');
    authorizeGlobalOperation(
      principal,
      requestedRole === 'side_chat' ? 'list_side_chats' : 'list_subagents',
    );

    const includeClosed = options.includeClosed ?? true;
    const includeArchived = options.includeArchived ?? false;
    const seenIds = new Set<string>();
    const candidates: Array<
      | { readonly kind: 'live'; readonly pinned: boolean; readonly updatedAt: number; readonly live: LiveLogicalSession }
      | { readonly kind: 'retained'; readonly pinned: boolean; readonly updatedAt: number; readonly header: PersistedLogicalSessionHeader }
    > = [];

    for (const live of this.liveSessions.values()) {
      if (!includeClosed && (live.state === 'closed' || live.state === 'failed')) continue;
      if (!includeArchived && live.archived) continue;
      if (canPrincipalViewSessionInList(principal, this.toAuthTarget(live), requestedRole)) {
        seenIds.add(live.sessionId);
        candidates.push({
          kind: 'live',
          pinned: Boolean(live.pinned),
          updatedAt: live.updatedAt,
          live,
        });
      }
    }

    if (includeClosed) {
      for (const header of this.retainedStore.listHeaders()) {
        if (seenIds.has(header.sessionId)) continue;
        if (!includeArchived && header.archived) continue;
        if (canPrincipalViewSessionInList(principal, this.toAuthTarget(header), requestedRole)) {
          candidates.push({
            kind: 'retained',
            pinned: Boolean(header.pinned),
            updatedAt: header.updatedAt,
            header,
          });
        }
      }
    }

    candidates.sort(
      (a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt,
    );

    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 100)));
    const pageCandidates = candidates.slice(offset, offset + limit);
    const slice = pageCandidates.map((c) =>
      c.kind === 'live'
        ? this.toSummary(c.live, principal)
        : this.toRetainedSummary(c.header, principal),
    );
    const hasMore = offset + slice.length < candidates.length;
    return {
      sessions: slice,
      hasMore,
      ...(hasMore ? { nextOffset: offset + slice.length } : {}),
    };
  }

  listSessions(
    principal: OpaqueCallerPrincipal,
    options: { readonly role?: SessionRole; readonly includeClosed?: boolean } = {},
  ): readonly SessionSummary[] {
    return this.listSessionsPaginated(principal, {
      ...options,
      includeArchived: true,
    }).sessions;
  }

  async runSubagent(
    principal: OpaqueCallerPrincipal,
    input: RunSubagentInput,
  ): Promise<WaitSnapshot> {
    authorizeGlobalOperation(principal, 'create_subagent');
    this.assertNotClosed();
    if (principal.kind !== 'mcp_model') {
      throw new AuthorizationError('AUTH_DENIED', 'runSubagent requires mcp_model principal.');
    }

    const runDigest = () =>
      hashIdempotencyPayload({
        cwd: input.cwd,
        prompt: input.prompt,
        agent: input.agent ?? null,
        additionalDirectories: input.additionalDirectories ?? null,
        resumeNativeSessionId: input.resumeNativeSessionId ?? null,
        runtime: input.runtime ?? null,
        permissionTier: input.permissionTier ?? null,
        intent: input.intent ?? null,
        onApprovalRequest: input.onApprovalRequest ?? null,
        keepOpen: input.keepOpen ?? null,
        model: input.model ?? null,
        effort: input.effort ?? null,
        name: input.name ?? null,
      });

    return this.runWithAuthenticatedIdempotency({
      principal,
      operation: 'runSubagent',
      targetKey: `new:${input.cwd}`,
      clientRequestId: input.clientRequestId,
      payloadDigest: runDigest,
      compute: async (submissionRecord) => {
        const launchContext = normalizeLaunchContext(input.cwd, input.additionalDirectories);
        const aliasName = input.name ? assertSessionAliasName(input.name, 'name') : undefined;
        if (aliasName) {
          this.assertAliasAvailable(principal.ownerConversationId, 'subagent', aliasName);
        }

        const sanitizedEnv = captureSanitizedCallerEnv(input.callerEnv ?? process.env);
        const configEnv = captureCallerConfigEnv(sanitizedEnv);
        const configPath = resolveCallerScopedConfigPath(
          configEnv,
          this.options.globalConfigPath,
          Boolean(input.callerEnv),
        );
        const loadedCfg = loadHarnessPluginConfig({
          cwd: launchContext.cwd,
          pluginDataDir: input.pluginDataDir,
          globalConfigPath: configPath,
          env: configEnv,
        });

        const knownAgentHint =
          input.agent?.trim() ||
          loadedCfg.merged.subagent?.defaultAgent ||
          loadedCfg.merged.subagent?.acpDefaultTarget ||
          loadedCfg.merged.defaultAgent ||
          loadedCfg.merged.acp.defaultTarget;
        const agents = knownAgentHint
          ? undefined
          : await this.panelService.listUnifiedAgents(
              launchContext.cwd,
              input.pluginDataDir,
              sanitizedEnv,
            );
        const fallbackAgent = knownAgentHint
          ? knownAgentHint
          : selectDefaultAgentFromList(undefined, agents ?? []);
        const intent = input.intent ? assertTurnIntent(input.intent) : 'task';
        const reviewLocked = intent === 'review';

        const effective = resolveAgentAndEffectiveChoices({
          loadedConfig: loadedCfg,
          role: 'subagent',
          explicit: {
            ...(input.agent ? { agent: input.agent } : {}),
            ...(input.runtime ? { runtime: input.runtime } : {}),
            ...(input.permissionTier ? { permissionTier: input.permissionTier } : {}),
            ...(input.model ? { model: input.model } : {}),
            ...(input.effort ? { effort: input.effort } : {}),
            intent,
            reviewLocked,
          },
          catalog: this.panelService.lookupCachedCatalog(
            input.agent?.trim() || fallbackAgent,
            agents,
          ),
          defaultAgentFallback: fallbackAgent,
        });

        const sessionId = randomUUID();
        const viewToken = randomBytes(24).toString('base64url');
        const waitToken = randomBytes(24).toString('base64url');
        const waitTokenHash = hashCapabilityToken(waitToken);
        const now = Date.now();
        const workerIds = new Set<string>();
        if (isWorkerModelPrincipal(principal)) {
          workerIds.add(principal.workerConversationId);
        }

        let releaseNativeReservation: (() => void) | undefined;
        if (input.resumeNativeSessionId) {
          if (effective.driverId !== 'acp') {
            throw new Error('resumeNativeSessionId is supported on ACP extra agents only.');
          }
          this.assertNativeSessionResumeAllowed(
            principal,
            effective.driverId,
            effective.targetId,
            input.resumeNativeSessionId,
            'subagent',
          );
          releaseNativeReservation = this.reserveNativeOpening(
            effective.driverId,
            effective.targetId,
            input.resumeNativeSessionId,
            {
              sessionId,
              ...(aliasName ? { name: aliasName } : {}),
              role: 'subagent',
              ownerConversationId: principal.ownerConversationId,
              authorizedWorkerIds: [...workerIds],
            },
          );
        }

        const pinnedChoices: SessionPinnedChoices = {
          agentId: effective.agentId,
          driver: effective.driverId,
          targetId: effective.targetId,
          runtime: effective.runtime,
          ...(effective.model ? { model: effective.model } : {}),
          ...(effective.effort ? { effort: effective.effort } : {}),
          requestedPermissionTier: reviewLocked
            ? 'read-only'
            : (effective.requestedTier ?? effective.effectiveTier),
        };

        const transcriptFileUri = loadedCfg.merged.retainTranscripts
          ? writeSubagentRoutingStub({
              role: 'subagent',
              sessionId,
              agentId: effective.agentId,
              viewToken,
              pluginDataDir: input.pluginDataDir,
              stateDir: this.paths.stateDir,
            })
          : undefined;

        const session: LiveLogicalSession = {
          sessionId,
          createdAt: now,
          ownerConversationId: principal.ownerConversationId,
          role: 'subagent',
          ...(aliasName ? { name: aliasName } : {}),
          ...(input.label ? { label: input.label.trim().slice(0, 128) } : {}),
          ...(input.label ? { title: input.label.trim().slice(0, 256) } : {}),
          launchContext,
          authorizedWorkerIds: workerIds,
          reviewLocked,
          viewToken,
          waitToken,
          waitTokenHash,
          pinnedChoices,
          revision: 1,
          activeGeneration: 0,
          nativeBindings: [],
          nativeSessionId: '',
          needsHandoffOnNextTurn: false,
          transitionChain: Promise.resolve(),
          transitionDepth: 0,
          transitionGen: 0,
          keepOpen: Boolean(input.keepOpen),
          retainTranscripts: loadedCfg.merged.retainTranscripts,
          idleTtlMs: loadedCfg.merged.sessionIdleTtlMs,
          rememberedScopes: new Set(),
          ...(input.pluginDataDir ? { pluginDataDir: input.pluginDataDir } : {}),
          callerEnv: sanitizedEnv,
          configEnv,
          explicitCallerEnvProvided: Boolean(input.callerEnv),
          ...(transcriptFileUri ? { transcriptFileUri } : {}),
          state: 'starting',
          turnCount: 0,
          activeTurnApprovalPolicy: input.onApprovalRequest
            ? assertOnApprovalRequest(input.onApprovalRequest)
            : 'ask',
          activeTurnAutoDeniedCount: 0,
          activeTurnSawTool: false,
          activeTurnLastWorkSeq: 0,
          activeTurnAssistantBytes: 0,
          activeTurnOmittedProgressCount: 0,
          activeTurnStreamTruncated: false,
          activeTurnSegments: new Map(),
          activeTurnThoughtFirstSeq: new Map(),
          activeTurnUnpersistedEvents: [],
          liveCommands: [],
          liveSkills: [],
          commandsRevision: 0,
          activeOwnerWaiterCount: 0,
          nextSeq: 1,
          evictedBeforeSeq: 0,
          turnsRevision: 1,
          epochId: this.makeSessionEpochId(sessionId),
          events: [],
          liveEventsBytes: 0,
          turns: new Map(),
          pendingRequests: new Map(),
          resolvedInteractions: [],
          stateChangeWaiters: new Set(),
          transcriptReadWaiters: new Set(),
          updatedAt: now,
        };

        this.liveSessions.set(sessionId, session);

        try {
          let handle: DriverSessionHandle;
          let wirePrompt: string;
          let generation: number;
          try {
            const prepared = await this.prepareHandleAndPromptForTurn({
              session,
              userPrompt: input.prompt,
              nextPinnedChoices: pinnedChoices,
              resumeNativeSessionIdOnFirstOpen: input.resumeNativeSessionId,
              startupTimeoutMs: input.startupTimeoutMs,
              loadedConfig: loadedCfg,
            });
            handle = prepared.handle;
            wirePrompt = prepared.wirePrompt;
            generation = prepared.generation;
          } finally {
            releaseNativeReservation?.();
            releaseNativeReservation = undefined;
          }

          const turnNumber = session.turnCount + 1;
          const turnId = `turn-${turnNumber}`;
          const origin: TurnOrigin = isWorkerModelPrincipal(principal) ? 'worker' : 'parent';
          this.dispatchTurnExecution({
            session,
            handle,
            generation,
            turnId,
            turnNumber,
            origin,
            userPrompt: input.prompt,
            wirePrompt,
            effectiveTier: reviewLocked ? 'read-only' : effective.effectiveTier,
            onApprovalRequest: session.activeTurnApprovalPolicy,
            submissionRecord,
          });

          const defaultWait = principal.uiNegotiated
            ? DEFAULT_UI_FIRST_WAIT_MS
            : DEFAULT_HOST_WAIT_MS;
          return await this.waitForSessionConvergence(
            session,
            turnId,
            input.waitMs ?? defaultWait,
            input.waitSignal,
            true,
            true,
          );
        } catch (err) {
          releaseNativeReservation?.();
          await this.retireDriverHandleOnly(session, 'failed_subagent_startup');
          this.liveSessions.delete(sessionId);
          unlinkSubagentRoutingStub(transcriptFileUri);
          this.bumpStateRevision();
          throw err;
        }
      },
    });
  }

  async sendSubagent(
    principal: OpaqueCallerPrincipal,
    input: SendSubagentInput,
  ): Promise<WaitSnapshot> {
    if (principal.kind !== 'mcp_model' && principal.kind !== 'mcp_app') {
      throw new AuthorizationError(
        'AUTH_DENIED',
        'sendSubagent requires mcp_model or owning mcp_app principal.',
      );
    }

    // Authorize session access BEFORE checking idempotency cache!
    const session = this.getOrHydrateAuthorizedSession(
      principal,
      input.sessionId,
      'subagent',
      principal.kind === 'mcp_app' ? 'ui_followup_send' : 'subagent_send',
      input.callerEnv,
      input.pluginDataDir,
    );

    const sendDigest = () =>
      hashIdempotencyPayload({
        sessionId: session.sessionId,
        prompt: input.prompt,
        agent: input.agent ?? null,
        permissionTier: input.permissionTier ?? null,
        onApprovalRequest: input.onApprovalRequest ?? null,
        keepOpen: input.keepOpen ?? null,
        model: input.model ?? null,
        effort: input.effort ?? null,
      });

    const snap = await this.runWithAuthenticatedIdempotency({
      principal,
      operation: 'sendSubagent',
      targetKey: session.sessionId,
      clientRequestId: input.clientRequestId,
      payloadDigest: sendDigest,
      existingSession: session,
      compute: async (submissionRecord) => {
        const turnId = await this.runSessionTransition(session, async () => {
          if (session.deleted) {
            throw new Error(`Session "${session.sessionId}" has been deleted.`);
          }
          if (session.state === 'closing' || session.closePromise) {
            throw new Error(`Session "${session.sessionId}" is currently closing.`);
          }
          if (session.state === 'running' || session.state === 'starting') {
            throw new Error(
              `Session "${session.sessionId}" is currently running (${session.activeTurnId ?? 'starting'}); call steer, wait, or cancel.`,
            );
          }
          if (session.state === 'requires_action') {
            const ids = [...session.pendingRequests.keys()].join(', ');
            throw new Error(
              `Session "${session.sessionId}" is paused on requires_action (${ids}); call respond or cancel.`,
            );
          }

          const startGen = ++session.transitionGen;
          const priorState = session.state;
          session.state = 'starting';
          this.bumpStateRevision();

          try {
            const sanitizedEnv = captureSanitizedCallerEnv(input.callerEnv ?? session.callerEnv);
            const configEnv = captureCallerConfigEnv(sanitizedEnv);
            session.callerEnv = sanitizedEnv;
            session.configEnv = configEnv;
            if (input.callerEnv) session.explicitCallerEnvProvided = true;
            if (input.pluginDataDir) session.pluginDataDir = input.pluginDataDir;

            const loadedCfg = loadHarnessPluginConfig({
              cwd: session.launchContext.cwd,
              pluginDataDir: session.pluginDataDir,
              globalConfigPath: resolveCallerScopedConfigPath(
                configEnv,
                this.options.globalConfigPath,
                session.explicitCallerEnvProvided,
              ),
              env: configEnv,
            });
            session.retainTranscripts = loadedCfg.merged.retainTranscripts;
            if (!session.retainTranscripts) {
              this.recordPrivacyTombstonesForSession(session, 'retention_disabled');
            }
            session.idleTtlMs = loadedCfg.merged.sessionIdleTtlMs;
            if (input.keepOpen !== undefined) {
              session.keepOpen = input.keepOpen;
            } else if (principal.kind === 'mcp_model') {
              session.keepOpen = true;
            }

            // `mcp_app` follow-ups on `subagent` keep choices strictly locked to `session.pinnedChoices`!
            const requestedAgentInput =
              principal.kind === 'mcp_model' ? input.agent?.trim() : undefined;
            const nextAgentId = requestedAgentInput || session.pinnedChoices.agentId;
            const agentSwitched = nextAgentId !== session.pinnedChoices.agentId;
            const knownAgents = await this.panelService.listUnifiedAgents(
              session.launchContext.cwd,
              session.pluginDataDir,
              sanitizedEnv,
              loadedCfg.merged,
            );
            const catalog = this.panelService.lookupCachedCatalog(nextAgentId, knownAgents, {
              cwd: session.launchContext.cwd,
              pluginDataDir: session.pluginDataDir,
              callerEnv: sanitizedEnv,
            });

            let nextPinnedChoices: SessionPinnedChoices;
            let effectiveTier: PermissionTier;
            const prevModel = session.pinnedChoices.model;
            const explicitEffortProvided =
              principal.kind === 'mcp_model' &&
              Boolean(input.effort && input.effort.trim().length > 0);

            if (principal.kind === 'mcp_model' && agentSwitched) {
              const explicitModel =
                input.model && input.model.trim().length > 0 ? input.model.trim() : undefined;
              const explicitEffort = explicitEffortProvided
                ? assertEffortIdentifier(input.effort, 'effort')
                : undefined;
              const explicitTier =
                input.permissionTier !== undefined && !session.reviewLocked
                  ? assertPermissionTier(input.permissionTier, 'permissionTier')
                  : undefined;

              const resolvedForNextAgent = resolveAgentAndEffectiveChoices({
                loadedConfig: loadedCfg,
                role: 'subagent',
                explicit: {
                  agent: nextAgentId,
                  permissionTier: session.reviewLocked
                    ? 'read-only'
                    : (explicitTier ?? session.pinnedChoices.requestedPermissionTier),
                  ...(explicitModel ? { model: explicitModel } : {}),
                  ...(explicitEffort ? { effort: explicitEffort } : {}),
                  reviewLocked: session.reviewLocked,
                },
                catalog,
              });

              const nextModel = resolvedForNextAgent.model;
              const compatEffort = selectCompatibleEffortForModel(
                catalog,
                nextModel,
                resolvedForNextAgent.effort,
              );
              const nextEffort = compatEffort.reset
                ? compatEffort.effort
                : resolvedForNextAgent.effort;
              const nextRequestedTier = session.reviewLocked
                ? 'read-only'
                : (resolvedForNextAgent.requestedTier ?? resolvedForNextAgent.effectiveTier);
              effectiveTier = nextRequestedTier;

              nextPinnedChoices = {
                agentId: resolvedForNextAgent.agentId,
                driver: resolvedForNextAgent.driverId,
                targetId: resolvedForNextAgent.targetId,
                runtime: resolvedForNextAgent.runtime,
                ...(nextModel ? { model: nextModel } : {}),
                ...(nextEffort ? { effort: nextEffort } : {}),
                requestedPermissionTier: nextRequestedTier,
              };
            } else {
              let nextModel = session.pinnedChoices.model;
              let nextEffort = session.pinnedChoices.effort;
              let nextRequestedTier = session.pinnedChoices.requestedPermissionTier;

              if (principal.kind === 'mcp_model') {
                if (input.model && input.model.trim().length > 0) {
                  const candidateModel = input.model.trim();
                  const modelChanged = candidateModel !== nextModel;
                  nextModel = candidateModel;
                  if (modelChanged && !explicitEffortProvided) {
                    const modelDesc = catalog.models.find((m) => m.id === nextModel);
                    if (modelDesc && modelDesc.efforts.length > 0) {
                      nextEffort = modelDesc.efforts.some((e) => e.id === nextEffort)
                        ? nextEffort
                        : modelDesc.defaultEffort;
                    } else {
                      nextEffort = undefined;
                    }
                  }
                }
                if (explicitEffortProvided) {
                  nextEffort = assertEffortIdentifier(input.effort, 'effort');
                }
                if (input.permissionTier !== undefined && !session.reviewLocked) {
                  nextRequestedTier = assertPermissionTier(input.permissionTier, 'permissionTier');
                }
              }

              if (session.reviewLocked) {
                nextRequestedTier = 'read-only';
              }
              effectiveTier = nextRequestedTier;
              nextPinnedChoices = {
                ...session.pinnedChoices,
                ...(nextModel ? { model: nextModel } : { model: undefined }),
                ...(nextEffort ? { effort: nextEffort } : { effort: undefined }),
                requestedPermissionTier: nextRequestedTier,
              };
            }

            const modelChangedSameAgent = !agentSwitched && nextPinnedChoices.model !== prevModel;
            const allowInteractiveSlashSkills = principal.kind !== 'mcp_model';
            const preparedSlash = allowInteractiveSlashSkills
              ? await this.prepareTurnSlashSkills({
                  rawPrompt: input.prompt,
                  cwd: session.launchContext.cwd,
                  agentId: nextPinnedChoices.agentId,
                  liveCommands: agentSwitched ? [] : session.liveCommands,
                  liveSkills: agentSwitched ? [] : session.liveSkills,
                  includeUserSkills:
                    principal.kind !== 'mcp_app' || principal.appScope === 'workbench',
                  callerEnv: session.callerEnv,
                })
              : undefined;
            const { handle, wirePrompt, generation, maxWireBytes } =
              await this.prepareHandleAndPromptForTurn({
                session,
                userPrompt: preparedSlash ? preparedSlash.rewrittenPrompt : input.prompt,
                nextPinnedChoices,
                explicitEffortProvided,
                loadedConfig: loadedCfg,
              });
            if (session.deleted || session.transitionGen !== startGen) {
              await this.retireDriverHandleOnly(session, 'superseded_transition');
              throw new Error(`Session "${session.sessionId}" transition was superseded or deleted.`);
            }
            const finalizedSlash = preparedSlash
              ? await this.finalizeTurnSlashSkills({
                  prepared: preparedSlash,
                  baseWirePrompt: wirePrompt,
                  maxWireBytes,
                  resolvedRuntime: handle.resolvedRuntime,
                })
              : { wirePrompt };
            if (agentSwitched && session.retainTranscripts) {
              session.transcriptFileUri = writeSubagentRoutingStub({
                role: 'subagent',
                sessionId: session.sessionId,
                agentId: nextPinnedChoices.agentId,
                viewToken: session.viewToken,
                pluginDataDir: session.pluginDataDir,
                stateDir: this.paths.stateDir,
              });
            }

            const turnNumber = session.turnCount + 1;
            const nextTurnId = `turn-${turnNumber}`;
            const origin: TurnOrigin =
              principal.kind === 'mcp_app'
                ? 'user_resume'
                : isWorkerModelPrincipal(principal)
                  ? 'worker'
                  : 'parent';
            const approvalPolicy: OnApprovalRequest =
              principal.kind === 'mcp_model' && input.onApprovalRequest
                ? assertOnApprovalRequest(input.onApprovalRequest)
                : 'ask';

            this.dispatchTurnExecution({
              session,
              handle,
              generation,
              turnId: nextTurnId,
              turnNumber,
              origin,
              userPrompt: input.prompt,
              wirePrompt: finalizedSlash.wirePrompt,
              ...(finalizedSlash.driverSkills ? { driverSkills: finalizedSlash.driverSkills } : {}),
              effectiveTier,
              onApprovalRequest: approvalPolicy,
              omitEffortInTurnOptions: modelChangedSameAgent && !explicitEffortProvided,
              submissionRecord,
            });
            return nextTurnId;
          } catch (err) {
            if (session.state === 'starting') {
              session.state = session.handle ? 'idle' : priorState;
              this.bumpStateRevision();
            }
            throw err;
          }
        });

        const defaultWait =
          principal.kind === 'mcp_app'
            ? 0
            : principal.uiNegotiated
              ? DEFAULT_UI_FIRST_WAIT_MS
              : DEFAULT_HOST_WAIT_MS;
        return await this.waitForSessionConvergence(
          session,
          turnId,
          input.waitMs ?? defaultWait,
          input.waitSignal,
          principal.kind === 'mcp_model',
          principal.kind === 'mcp_model',
        );
      },
    });
    if (input.includeTranscriptAfterSeq !== undefined) {
      const scope =
        principal.kind === 'mcp_app' && principal.appScope === 'card_scoped' ? 'card' : 'full';
      return {
        ...snap,
        transcript: this.readTranscript(
          principal,
          snap.session.sessionId,
          input.includeTranscriptAfterSeq,
          { scope },
        ),
      };
    }
    return snap;
  }

  async createSideChatSession(
    principal: OpaqueCallerPrincipal,
    input: CreateSideChatInput,
  ): Promise<SessionSummary> {
    authorizeGlobalOperation(principal, 'create_side_chat');
    let ownerConversationId: string;
    let sideChatAccess: SideChatAccess;
    if (principal.kind === 'mcp_app') {
      ownerConversationId = principal.verifiedOwnerConversationId ?? 'ui-global';
      sideChatAccess = 'ui_private';
    } else if (principal.kind === 'direct_cli') {
      ownerConversationId = principal.cliWorkspaceScopeId;
      sideChatAccess = principal.allowUiPrivateAccess ? 'ui_private' : 'local_cli';
    } else {
      throw new AuthorizationError('AUTH_DENIED', 'Principal cannot create side_chat sessions.');
    }

    const launchContext = normalizeLaunchContext(input.cwd, input.additionalDirectories);
    const aliasName = input.name ? assertSessionAliasName(input.name, 'name') : undefined;
    if (aliasName) {
      this.assertAliasAvailable(ownerConversationId, 'side_chat', aliasName);
    }

    const sanitizedEnv = captureSanitizedCallerEnv(input.callerEnv ?? process.env);
    const configEnv = captureCallerConfigEnv(sanitizedEnv);
    const loadedCfg =
      input.loadedConfig ??
      loadHarnessPluginConfig({
        cwd: launchContext.cwd,
        pluginDataDir: input.pluginDataDir,
        globalConfigPath: resolveCallerScopedConfigPath(
          configEnv,
          this.options.globalConfigPath,
          Boolean(input.callerEnv),
        ),
        env: configEnv,
      });
    const knownAgentHint =
      input.agent?.trim() ||
      loadedCfg.merged.defaultAgent ||
      loadedCfg.merged.acp.defaultTarget;
    const agents = knownAgentHint
      ? undefined
      : await this.panelService.listUnifiedAgents(
          launchContext.cwd,
          input.pluginDataDir,
          sanitizedEnv,
        );
    const fallbackAgent = knownAgentHint
      ? knownAgentHint
      : selectDefaultAgentFromList(undefined, agents ?? []);
    const effective = resolveAgentAndEffectiveChoices({
      loadedConfig: loadedCfg,
      role: 'side_chat',
      explicit: {
        ...(input.agent ? { agent: input.agent } : {}),
        ...(input.runtime ? { runtime: input.runtime } : {}),
        ...(input.permissionTier ? { permissionTier: input.permissionTier } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
      },
      catalog: this.panelService.lookupCachedCatalog(
        input.agent?.trim() || fallbackAgent,
        agents,
      ),
      defaultAgentFallback: fallbackAgent,
    });

    const sessionId = randomUUID();
    const waitToken = randomBytes(24).toString('base64url');
    const now = Date.now();
    const session: LiveLogicalSession = {
      sessionId,
      createdAt: now,
      ownerConversationId,
      role: 'side_chat',
      sideChatAccess,
      ...(aliasName ? { name: aliasName } : {}),
      ...(input.title ? { title: input.title.trim().slice(0, 256) } : {}),
      ...(input.seededMainContext ? { seededMainContext: input.seededMainContext } : {}),
      launchContext,
      authorizedWorkerIds: new Set(),
      reviewLocked: false,
      viewToken: randomBytes(24).toString('base64url'),
      waitToken,
      waitTokenHash: hashCapabilityToken(waitToken),
      pinnedChoices: {
        agentId: effective.agentId,
        driver: effective.driverId,
        targetId: effective.targetId,
        runtime: effective.runtime,
        ...(effective.model ? { model: effective.model } : {}),
        ...(effective.effort ? { effort: effective.effort } : {}),
        requestedPermissionTier: effective.requestedTier ?? effective.effectiveTier,
      },
      revision: 1,
      activeGeneration: 0,
      nativeBindings: [],
      nativeSessionId: '',
      needsHandoffOnNextTurn: false,
      transitionChain: Promise.resolve(),
      transitionDepth: 0,
      transitionGen: 0,
      keepOpen: true,
      retainTranscripts: loadedCfg.merged.retainTranscripts,
      idleTtlMs: loadedCfg.merged.sessionIdleTtlMs,
      rememberedScopes: new Set(),
      ...(input.pluginDataDir ? { pluginDataDir: input.pluginDataDir } : {}),
      callerEnv: sanitizedEnv,
      configEnv,
      explicitCallerEnvProvided: Boolean(input.callerEnv),
      state: 'idle',
      turnCount: 0,
      activeTurnApprovalPolicy: 'ask',
      activeTurnAutoDeniedCount: 0,
      activeTurnSawTool: false,
      activeTurnLastWorkSeq: 0,
      activeTurnAssistantBytes: 0,
      activeTurnOmittedProgressCount: 0,
      activeTurnStreamTruncated: false,
      activeTurnSegments: new Map(),
      activeTurnThoughtFirstSeq: new Map(),
      activeTurnUnpersistedEvents: [],
      liveCommands: [],
      liveSkills: [],
      commandsRevision: 0,
      activeOwnerWaiterCount: 0,
      nextSeq: 1,
      evictedBeforeSeq: 0,
      turnsRevision: 1,
      epochId: this.makeSessionEpochId(sessionId),
      events: [],
      liveEventsBytes: 0,
      turns: new Map(),
      pendingRequests: new Map(),
      resolvedInteractions: [],
      stateChangeWaiters: new Set(),
      transcriptReadWaiters: new Set(),
      updatedAt: now,
    };
    this.liveSessions.set(sessionId, session);
    // Note: 0-turn unbound sessions remain strictly in memory (`flushSessionCheckpoint` skips disk writes)
    this.flushSessionCheckpoint(session);
    this.setFocusedSession(ownerConversationId, sessionId);
    this.bumpStateRevision();
    return this.toSummary(session, principal);
  }

  previewPeerSessionContext(
    principal: OpaqueCallerPrincipal,
    rawSourceSessionId: string,
  ): ContextSeedPreview {
    const ownerId = getPrincipalOwnerId(principal);
    const sourceSessionId = this.resolveSessionIdOrAlias(rawSourceSessionId, ownerId);
    const live = this.liveSessions.get(sourceSessionId);
    if (live) {
      authorizeSessionOperation(principal, this.toAuthTarget(live), 'read_transcript');
      const throughSeq = live.nextSeq - 1;
      const computed = buildFormattedPeerContextAtSeq([...live.turns.values()], throughSeq);
      return {
        source: 'peer_session',
        sourceSessionId: live.sessionId,
        sourceLabel: live.title ?? live.label ?? live.name ?? live.pinnedChoices.agentId,
        workspaceCwd: live.launchContext.cwd,
        throughSeq,
        digest: computed.digest,
        messageCount: computed.messageCount,
        byteLength: computed.byteLength,
      };
    }

    const header = this.retainedStore.getHeader(sourceSessionId);
    if (!header) {
      throw new Error(`Source session "${rawSourceSessionId}" not found.`);
    }
    authorizeSessionOperation(principal, this.toAuthTarget(header), 'read_transcript');
    const throughSeq = header.latestSeq;
    const turns = this.retainedStore.readTurns(sourceSessionId);
    const computed = buildFormattedPeerContextAtSeq(turns, throughSeq);
    return {
      source: 'peer_session',
      sourceSessionId: header.sessionId,
      sourceLabel: header.title ?? header.label ?? header.name ?? header.pinnedChoices.agentId,
      workspaceCwd: header.launchContext.cwd,
      throughSeq,
      digest: computed.digest,
      messageCount: computed.messageCount,
      byteLength: computed.byteLength,
    };
  }

  private resolveVerifiedPeerSessionContext(
    principal: OpaqueCallerPrincipal,
    commit: Extract<ContextSeedCommit, { readonly mode: 'peer_session' }>,
  ): { readonly text: string; readonly messageCount: number; readonly byteLength: number } {
    const ownerId = getPrincipalOwnerId(principal);
    const sourceSessionId = this.resolveSessionIdOrAlias(commit.sourceSessionId, ownerId);
    let turns: readonly PersistedTurnRecord[];
    const live = this.liveSessions.get(sourceSessionId);
    if (live) {
      authorizeSessionOperation(principal, this.toAuthTarget(live), 'read_transcript');
      turns = [...live.turns.values()];
    } else {
      const header = this.retainedStore.getHeader(sourceSessionId);
      if (!header) {
        throw new Error(
          `STALE_CONTEXT_SEED: Source session "${commit.sourceSessionId}" is no longer available; dismiss or refresh context.`,
        );
      }
      authorizeSessionOperation(principal, this.toAuthTarget(header), 'read_transcript');
      turns = this.retainedStore.readTurns(sourceSessionId);
    }

    const computed = buildFormattedPeerContextAtSeq(turns, commit.throughSeq);
    if (computed.messageCount === 0 || computed.digest !== commit.digest) {
      throw new Error(
        'STALE_CONTEXT_SEED: Peer session context digest mismatch; refresh or dismiss the context pill before sending.',
      );
    }
    return {
      text: computed.text,
      messageCount: computed.messageCount,
      byteLength: computed.byteLength,
    };
  }

  async sendSideChat(
    principal: OpaqueCallerPrincipal,
    input: SendSideChatInput,
  ): Promise<WaitSnapshot> {
    if (isWorkerModelPrincipal(principal)) {
      throw new AuthorizationError(
        'AUTH_WORKER_FORBIDDEN',
        'Worker principal cannot send side_chat messages.',
      );
    }
    if (principal.kind !== 'mcp_app' && principal.kind !== 'direct_cli') {
      throw new AuthorizationError('AUTH_DENIED', 'Principal cannot send side_chat messages.');
    }
    if (!input.sessionId) {
      authorizeGlobalOperation(principal, 'create_side_chat');
    }
    const hasAttachments = Boolean(input.attachments && input.attachments.length > 0);
    if (typeof input.prompt !== 'string' || (!hasAttachments && input.prompt.trim().length === 0)) {
      throw new Error('sendSideChat requires a non-empty prompt or at least one attachment.');
    }

    const preparedAttachments = hasAttachments
      ? this.prepareNormalizedAttachments(input.attachments!)
      : [];

    const existingSession = input.sessionId
      ? this.getOrHydrateAuthorizedSession(
          principal,
          input.sessionId,
          'side_chat',
          'side_send',
          input.callerEnv,
          input.pluginDataDir,
        )
      : undefined;

    const sideDigest = () =>
      hashIdempotencyPayload({
        sessionId: existingSession?.sessionId ?? null,
        cwd: existingSession ? existingSession.launchContext.cwd : (input.cwd ?? null),
        prompt: input.prompt,
        agent: input.agent ?? null,
        runtime: input.runtime ?? null,
        permissionTier: input.permissionTier ?? null,
        onApprovalRequest: input.onApprovalRequest ?? null,
        model: input.model ?? null,
        effort: input.effort ?? null,
        contextSeed: input.contextSeed ?? null,
        attachments: preparedAttachments.map((a) => ({
          kind: a.kind,
          name: a.name,
          mimeType: a.mimeType,
          byteLength: a.byteLength,
          sha256: a.sha256,
        })),
      });

    const snap = await this.runWithAuthenticatedIdempotency({
      principal,
      operation: 'sendSideChat',
      targetKey: existingSession?.sessionId ?? `draft:${input.cwd ?? ''}`,
      clientRequestId: input.clientRequestId,
      payloadDigest: sideDigest,
      existingSession,
      compute: async (submissionRecord) => {
        const firstAttName = preparedAttachments[0]?.name;
        const fallbackTitleSource =
          input.prompt.trim() || (firstAttName ? `Attachment: ${firstAttName}` : 'Side Chat');

        const startTurnOnSession = async (
          session: LiveLogicalSession,
          createdEphemeralForTurn1: boolean,
          preloadedCfg: ReturnType<typeof loadHarnessPluginConfig> | undefined,
          preverifiedPeerSeed:
            | { readonly text: string; readonly messageCount: number; readonly byteLength: number }
            | undefined,
        ): Promise<string> => {
          if (session.deleted) {
            throw new Error(`Side chat "${session.sessionId}" has been deleted.`);
          }
          if (session.state === 'closing' || session.closePromise) {
            throw new Error(`Side chat "${session.sessionId}" is currently closing.`);
          }
          if (!createdEphemeralForTurn1) {
            if (session.state === 'running' || session.state === 'starting') {
              throw new Error(
                `Side chat "${session.sessionId}" is currently running (${session.activeTurnId ?? 'starting'}); steer or stop first.`,
              );
            }
            if (session.state === 'requires_action') {
              throw new Error(
                `Side chat "${session.sessionId}" is awaiting user response; resolve pending interaction first.`,
              );
            }
          }

          const startGen = ++session.transitionGen;
          const priorState = createdEphemeralForTurn1 ? 'idle' : session.state;
          session.state = 'starting';
          this.bumpStateRevision();

          let newlyWrittenAttachmentPaths: string[] = [];
          try {
            if (!session.title) {
              session.title = makeCompactPreview(fallbackTitleSource, 64);
              session.revision += 1;
            }

            let verifiedPeerSeed = preverifiedPeerSeed;
            if (
              !verifiedPeerSeed &&
              session.turnCount === 0 &&
              input.contextSeed?.mode === 'peer_session'
            ) {
              verifiedPeerSeed = this.resolveVerifiedPeerSessionContext(
                principal,
                input.contextSeed,
              );
            }

            const sanitizedEnv = captureSanitizedCallerEnv(input.callerEnv ?? session.callerEnv);
            const configEnv = captureCallerConfigEnv(sanitizedEnv);
            session.callerEnv = sanitizedEnv;
            session.configEnv = configEnv;
            if (input.callerEnv) session.explicitCallerEnvProvided = true;
            if (input.pluginDataDir) session.pluginDataDir = input.pluginDataDir;

            const loadedCfg =
              preloadedCfg ??
              loadHarnessPluginConfig({
                cwd: session.launchContext.cwd,
                pluginDataDir: session.pluginDataDir,
                globalConfigPath: resolveCallerScopedConfigPath(
                  configEnv,
                  this.options.globalConfigPath,
                  session.explicitCallerEnvProvided,
                ),
                env: configEnv,
              });
            session.retainTranscripts = loadedCfg.merged.retainTranscripts;
            if (!session.retainTranscripts) {
              this.recordPrivacyTombstonesForSession(session, 'retention_disabled');
            }
            session.idleTtlMs = loadedCfg.merged.sessionIdleTtlMs;

            const nextAgentId = input.agent?.trim() || session.pinnedChoices.agentId;
            const agentSwitched = nextAgentId !== session.pinnedChoices.agentId;
            const knownAgents = await this.panelService.listUnifiedAgents(
              session.launchContext.cwd,
              session.pluginDataDir,
              sanitizedEnv,
              loadedCfg.merged,
            );
            const catalog = this.panelService.lookupCachedCatalog(nextAgentId, knownAgents, {
              cwd: session.launchContext.cwd,
              pluginDataDir: session.pluginDataDir,
              callerEnv: sanitizedEnv,
            });

            const resolvedForNextAgent = resolveAgentAndEffectiveChoices({
              loadedConfig: loadedCfg,
              role: 'side_chat',
              explicit: {
                agent: nextAgentId,
                runtime:
                  input.runtime ?? (agentSwitched ? undefined : session.pinnedChoices.runtime),
                permissionTier:
                  input.permissionTier ?? session.pinnedChoices.requestedPermissionTier,
                model: input.model ?? (agentSwitched ? undefined : session.pinnedChoices.model),
                effort: input.effort ?? (agentSwitched ? undefined : session.pinnedChoices.effort),
              },
              catalog,
            });

            const compatEffort = selectCompatibleEffortForModel(
              catalog,
              resolvedForNextAgent.model,
              resolvedForNextAgent.effort,
            );
            const finalEffort = compatEffort.reset
              ? compatEffort.effort
              : resolvedForNextAgent.effort;

            const nextPinnedChoices: SessionPinnedChoices = {
              agentId: resolvedForNextAgent.agentId,
              driver: resolvedForNextAgent.driverId,
              targetId: resolvedForNextAgent.targetId,
              runtime: resolvedForNextAgent.runtime,
              ...(resolvedForNextAgent.model ? { model: resolvedForNextAgent.model } : {}),
              ...(finalEffort ? { effort: finalEffort } : {}),
              requestedPermissionTier:
                resolvedForNextAgent.requestedTier ?? resolvedForNextAgent.effectiveTier,
            };

            let seededPrefix = '';
            let consumedLegacySeed = false;
            if (session.turnCount === 0 && input.contextSeed?.mode !== 'none') {
              if (input.verifiedMainContextSeed?.text) {
                seededPrefix = [
                  '<main_conversation_context>',
                  "The following is the recent message history from the user's main conversation (injected automatically like /btw for background context; answer the user's request below):",
                  input.verifiedMainContextSeed.text,
                  '</main_conversation_context>',
                  '',
                ].join('\n');
              } else if (verifiedPeerSeed?.text) {
                seededPrefix = [
                  '<peer_session_context>',
                  "The following is the recent message history from the user's companion chat pane (injected for background context; answer the user's request below):",
                  verifiedPeerSeed.text,
                  '</peer_session_context>',
                  '',
                ].join('\n');
              } else if (!session.mainContextDismissed && session.seededMainContext?.text) {
                consumedLegacySeed = true;
                seededPrefix = [
                  '<main_conversation_context>',
                  "The following is the recent message history from the user's main conversation (injected automatically like /btw for background context; answer the user's request below):",
                  session.seededMainContext.text,
                  '</main_conversation_context>',
                  '',
                ].join('\n');
              }
            }

            const baseUserText =
              input.prompt.trim().length > 0
                ? input.prompt
                : 'Please inspect the attached file(s).';
            const preparedSlash = await this.prepareTurnSlashSkills({
              rawPrompt: baseUserText,
              cwd: session.launchContext.cwd,
              agentId: nextPinnedChoices.agentId,
              liveCommands: agentSwitched ? [] : session.liveCommands,
              liveSkills: agentSwitched ? [] : session.liveSkills,
              includeUserSkills:
                principal.kind !== 'mcp_app' || principal.appScope === 'workbench',
              callerEnv: session.callerEnv,
            });
            const promptWithSeed = seededPrefix
              ? `${seededPrefix}${preparedSlash.rewrittenPrompt}`
              : preparedSlash.rewrittenPrompt;

            const estimatedManifestReserve =
              preparedAttachments.length > 0 ? 4 + preparedAttachments.length * 360 : 0;

            const prevModel = session.pinnedChoices.model;
            const explicitEffortProvided = Boolean(input.effort && input.effort.trim().length > 0);
            const modelChangedSameAgent =
              !agentSwitched && nextPinnedChoices.model !== prevModel;

            const stagedResult =
              preparedAttachments.length > 0
                ? this.stagePreparedAttachmentsForSession(session.sessionId, preparedAttachments)
                : { staged: [], newlyWrittenPaths: [] };
            newlyWrittenAttachmentPaths = stagedResult.newlyWrittenPaths;
            if (stagedResult.staged.length > 0) {
              session.attachmentStagingDir = join(
                this.paths.stateDir,
                'attachments',
                session.sessionId,
              );
            }

            const {
              handle,
              wirePrompt: baseWirePrompt,
              generation,
              maxWireBytes,
            } = await this.prepareHandleAndPromptForTurn({
              session,
              userPrompt: promptWithSeed,
              nextPinnedChoices,
              explicitEffortProvided,
              loadedConfig: loadedCfg,
              extraWireReserveBytes: estimatedManifestReserve,
            });
            if (session.deleted || session.transitionGen !== startGen) {
              await this.retireDriverHandleOnly(session, 'superseded_side_transition');
              throw new Error(`Side chat "${session.sessionId}" transition was superseded or deleted.`);
            }

            let finalWirePrompt = baseWirePrompt;
            let attachmentSummaries: SessionAttachmentSummary[] | undefined;
            let driverAttachments: DriverTurnAttachment[] | undefined;
            if (stagedResult.staged.length > 0) {
              attachmentSummaries = [];
              driverAttachments = [];
              const manifestLines: string[] = [];
              for (const att of stagedResult.staged) {
                const targetPath = await translatePathForTargetAsync(
                  att.hostPath,
                  handle.resolvedRuntime,
                  this.hostEnv,
                );
                attachmentSummaries.push({
                  kind: att.kind,
                  name: att.name,
                  mimeType: att.mimeType,
                  byteLength: att.byteLength,
                });
                driverAttachments.push({
                  kind: att.kind,
                  name: att.name,
                  mimeType: att.mimeType,
                  byteLength: att.byteLength,
                  targetPath,
                  ...(att.dataBase64 ? { dataBase64: att.dataBase64 } : {}),
                });
                manifestLines.push(
                  `[Attached ${att.kind}: ${att.name} (${att.byteLength} B, sha256:${att.sha256.slice(0, 16)}) -> ${targetPath}]`,
                );
              }
              finalWirePrompt = `${baseWirePrompt}\n\n${manifestLines.join('\n')}`;
              const finalBytes = Buffer.byteLength(finalWirePrompt, 'utf8');
              if (finalBytes > maxWireBytes) {
                throw new PromptExceedsDestinationLimitError(finalBytes, maxWireBytes);
              }
            }

            const finalizedSlash = await this.finalizeTurnSlashSkills({
              prepared: preparedSlash,
              baseWirePrompt: finalWirePrompt,
              maxWireBytes,
              resolvedRuntime: handle.resolvedRuntime,
            });
            finalWirePrompt = finalizedSlash.wirePrompt;

            if (consumedLegacySeed) {
              session.seededMainContext = undefined;
              session.revision += 1;
            }

            const turnNumber = session.turnCount + 1;
            const nextTurnId = `turn-${turnNumber}`;
            this.dispatchTurnExecution({
              session,
              handle,
              generation,
              turnId: nextTurnId,
              turnNumber,
              origin: 'user_side',
              userPrompt: input.prompt,
              wirePrompt: finalWirePrompt,
              ...(attachmentSummaries ? { attachments: attachmentSummaries } : {}),
              ...(driverAttachments ? { driverAttachments } : {}),
              ...(finalizedSlash.driverSkills ? { driverSkills: finalizedSlash.driverSkills } : {}),
              effectiveTier: resolvedForNextAgent.effectiveTier,
              onApprovalRequest: input.onApprovalRequest
                ? assertOnApprovalRequest(input.onApprovalRequest)
                : 'ask',
              omitEffortInTurnOptions: modelChangedSameAgent && !explicitEffortProvided,
              submissionRecord,
            });
            return nextTurnId;
          } catch (err) {
            for (const p of newlyWrittenAttachmentPaths) {
              try {
                rmSync(p, { force: true });
              } catch {}
            }
            if (createdEphemeralForTurn1 && session.turnCount === 0) {
              await this.retireDriverHandleOnly(session, 'failed_side_chat_turn1');
              this.liveSessions.delete(session.sessionId);
              this.removeSessionAttachmentDir(session.sessionId);
            } else if (session.state === 'starting') {
              session.state = session.handle
                ? 'idle'
                : priorState === 'starting'
                  ? 'closed'
                  : priorState;
            }
            this.bumpStateRevision();
            throw err;
          }
        };

        let targetSession: LiveLogicalSession;
        let turnId: string;
        if (existingSession) {
          if (existingSession.deleted) {
            throw new Error(`Side chat "${existingSession.sessionId}" has been deleted.`);
          }
          if (existingSession.state === 'closing' || existingSession.closePromise) {
            throw new Error(`Side chat "${existingSession.sessionId}" is currently closing.`);
          }
          if (existingSession.state === 'running' || existingSession.state === 'starting') {
            throw new Error(
              `Side chat "${existingSession.sessionId}" is currently running (${existingSession.activeTurnId ?? 'starting'}); steer or stop first.`,
            );
          }
          if (existingSession.state === 'requires_action') {
            throw new Error(
              `Side chat "${existingSession.sessionId}" is awaiting user response; resolve pending interaction first.`,
            );
          }
          targetSession = existingSession;
          turnId = await this.runSessionTransition(existingSession, () =>
            startTurnOnSession(existingSession, false, undefined, undefined),
          );
        } else {
          const preverifiedPeerSeed =
            input.contextSeed?.mode === 'peer_session'
              ? this.resolveVerifiedPeerSessionContext(principal, input.contextSeed)
              : undefined;
          const initialCwd = normalizeLaunchContext(input.cwd ?? process.cwd()).cwd;
          const initialSanitizedEnv = captureSanitizedCallerEnv(input.callerEnv ?? process.env);
          const initialConfigEnv = captureCallerConfigEnv(initialSanitizedEnv);
          const preloadedCfg = loadHarnessPluginConfig({
            cwd: initialCwd,
            pluginDataDir: input.pluginDataDir,
            globalConfigPath: resolveCallerScopedConfigPath(
              initialConfigEnv,
              this.options.globalConfigPath,
              Boolean(input.callerEnv),
            ),
            env: initialConfigEnv,
          });
          const created = await this.createSideChatSession(principal, {
            cwd: initialCwd,
            agent: input.agent,
            runtime: input.runtime,
            permissionTier: input.permissionTier,
            model: input.model,
            effort: input.effort,
            title: makeCompactPreview(fallbackTitleSource, 64),
            callerEnv: input.callerEnv,
            pluginDataDir: input.pluginDataDir,
            loadedConfig: preloadedCfg,
          });
          targetSession = this.liveSessions.get(created.sessionId)!;
          turnId = await this.runSessionTransition(targetSession, () =>
            startTurnOnSession(targetSession, true, preloadedCfg, preverifiedPeerSeed),
          );
        }

        const defaultWait =
          principal.kind === 'mcp_app' ? 0 : DEFAULT_HOST_WAIT_MS;
        return await this.waitForSessionConvergence(
          targetSession,
          turnId,
          input.waitMs ?? defaultWait,
          input.waitSignal,
          false,
          true,
        );
      },
    });
    if (input.includeTranscriptAfterSeq !== undefined) {
      return {
        ...snap,
        transcript: this.readTranscript(
          principal,
          snap.session.sessionId,
          input.includeTranscriptAfterSeq,
          { scope: 'full' },
        ),
      };
    }
    return snap;
  }

  async updateSessionChoices(
    principal: OpaqueCallerPrincipal,
    input: UpdateSessionChoicesInput,
  ): Promise<SessionSummary> {
    const session = this.getOrHydrateAuthorizedSession(
      principal,
      input.sessionId,
      undefined,
      'update_choices',
      input.callerEnv,
      input.pluginDataDir,
    );
    return this.runSessionTransition(session, async () => {
      if (session.deleted) {
        throw new Error(`Session "${session.sessionId}" has been deleted.`);
      }
      if (session.state === 'closing' || session.closePromise) {
        throw new Error(`Session "${session.sessionId}" is currently closing.`);
      }
      if (session.reviewLocked) {
        throw new AuthorizationError(
          'AUTH_POLICY_VIOLATION',
          'Review-locked sessions are permanently restricted to read-only.',
        );
      }
      if (input.expectedRevision !== undefined && session.revision !== input.expectedRevision) {
        throw new Error(
          `CONFLICT_STALE_REVISION: Expected session revision ${input.expectedRevision}, current is ${session.revision}.`,
        );
      }
      if (
        session.state === 'running' ||
        session.state === 'starting' ||
        session.state === 'requires_action'
      ) {
        throw new Error('Cannot change agent, mode, or model while a turn is active.');
      }

      const editGen = ++session.transitionGen;
      const sanitizedEnv = captureSanitizedCallerEnv(input.callerEnv ?? session.callerEnv);
      const configEnv = captureCallerConfigEnv(sanitizedEnv);
      const configPath = resolveCallerScopedConfigPath(
        configEnv,
        this.options.globalConfigPath,
        Boolean(input.callerEnv) || session.explicitCallerEnvProvided,
      );
      const loadedCfg = loadHarnessPluginConfig({
        cwd: session.launchContext.cwd,
        pluginDataDir: input.pluginDataDir ?? session.pluginDataDir,
        globalConfigPath: configPath,
        env: configEnv,
      });

      const nextAgentId = input.agent?.trim() || session.pinnedChoices.agentId;
      const agentChanged = nextAgentId !== session.pinnedChoices.agentId;
      const knownAgents = await this.panelService.listUnifiedAgents(
        session.launchContext.cwd,
        input.pluginDataDir ?? session.pluginDataDir,
        sanitizedEnv,
        loadedCfg.merged,
      );
      const catalog = this.panelService.lookupCachedCatalog(nextAgentId, knownAgents, {
        cwd: session.launchContext.cwd,
        pluginDataDir: input.pluginDataDir ?? session.pluginDataDir,
        callerEnv: sanitizedEnv,
      });

      const defaultsForAgent = agentChanged
        ? resolveAgentAndEffectiveChoices({
            loadedConfig: loadedCfg,
            role: session.role,
            explicit: {
              agent: nextAgentId,
              ...(input.runtime ? { runtime: input.runtime } : {}),
              ...(input.permissionTier ? { permissionTier: input.permissionTier } : {}),
            },
            catalog,
          })
        : undefined;

      let nextModel =
        input.model === null
          ? undefined
          : input.model !== undefined
            ? input.model.trim() || undefined
            : agentChanged
              ? defaultsForAgent?.model
              : session.pinnedChoices.model;
      let nextEffort =
        input.effort === null
          ? undefined
          : input.effort !== undefined
            ? input.effort.trim()
              ? assertEffortIdentifier(input.effort, 'effort')
              : undefined
            : agentChanged
              ? defaultsForAgent?.effort
              : session.pinnedChoices.effort;

      if (agentChanged || (input.model !== undefined && input.effort === undefined)) {
        const compat = selectCompatibleEffortForModel(catalog, nextModel, nextEffort);
        if (compat.reset) nextEffort = compat.effort;
      }

      const nextRuntime = input.runtime
        ? assertRuntimePreference(input.runtime)
        : agentChanged
          ? (defaultsForAgent?.runtime ?? session.pinnedChoices.runtime)
          : session.pinnedChoices.runtime;
      const nextTier = input.permissionTier
        ? assertPermissionTier(input.permissionTier)
        : session.pinnedChoices.requestedPermissionTier;

      const nextPinnedChoices: SessionPinnedChoices = {
        agentId: nextAgentId,
        driver: nextAgentId === 'codex' ? 'codex' : 'acp',
        targetId: nextAgentId,
        runtime: nextRuntime,
        ...(nextModel ? { model: nextModel } : {}),
        ...(nextEffort ? { effort: nextEffort } : {}),
        requestedPermissionTier: nextTier,
      };
      const launchChanged = hasLaunchIdentityChanged(session.pinnedChoices, nextPinnedChoices);

      if (launchChanged && session.handle) {
        await this.retireDriverHandleOnly(
          session,
          agentChanged ? 'choice_switch_agent' : 'choice_switch_runtime',
        );
      } else if (session.handle) {
        if (
          nextTier !== session.handle.effectiveAccessProfileId &&
          session.handle.validateAccessProfileChange
        ) {
          try {
            session.handle.validateAccessProfileChange(
              buildInteractiveAccessProfile(nextTier, nextPinnedChoices.agentId),
            );
          } catch {
            await this.retireDriverHandleOnly(session, 'choice_switch_tier_reopen');
          }
        }
        if (session.handle?.applySessionDefaults) {
          await session.handle.applySessionDefaults({
            accessProfile: buildInteractiveAccessProfile(nextTier, nextPinnedChoices.agentId),
            model: nextModel ?? null,
            effort: nextEffort ?? null,
          });
        }
      }

      if (session.deleted || session.transitionGen !== editGen) {
        throw new Error(`Session "${session.sessionId}" choice update was superseded or deleted.`);
      }

      if (launchChanged && session.turnCount > 0) {
        const latestBinding = session.nativeBindings.at(-1);
        const targetDriver = this.drivers.get(nextPinnedChoices.driver);
        const canResumeAcrossRuntime =
          !agentChanged &&
          Boolean(targetDriver?.supportsColdResume && latestBinding?.nativeSessionId && !latestBinding.tombstone) &&
          isRuntimePreferenceCompatibleWithResolved(
            nextRuntime,
            latestBinding?.resolvedRuntime ?? session.resolvedRuntime,
            this.hostEnv.hostRuntime,
          );
        if (!canResumeAcrossRuntime) {
          session.needsHandoffOnNextTurn = true;
        }
      }

      session.pinnedChoices = nextPinnedChoices;
      session.revision += 1;
      session.updatedAt = Date.now();
      this.flushSessionCheckpoint(session);
      this.bumpStateRevision();
      return this.toSummary(session, principal);
    });
  }

  updateSessionMetadata(
    principal: OpaqueCallerPrincipal,
    rawSessionId: string,
    patch: UpdateSessionMetadataPatch,
  ): SessionSummary {
    const session = this.getOrHydrateAuthorizedSession(
      principal,
      rawSessionId,
      undefined,
      'update_metadata',
    );
    let changed = false;
    if (patch.title !== undefined) {
      const trimmed = typeof patch.title === 'string' ? patch.title.trim().slice(0, 256) : '';
      const nextTitle = trimmed || undefined;
      if (session.title !== nextTitle) {
        session.title = nextTitle;
        changed = true;
      }
    }
    if (patch.pinned !== undefined && Boolean(session.pinned) !== patch.pinned) {
      session.pinned = patch.pinned || undefined;
      changed = true;
    }
    if (patch.archived !== undefined && Boolean(session.archived) !== patch.archived) {
      session.archived = patch.archived || undefined;
      changed = true;
    }
    if (patch.dismissMainContext === true && !session.mainContextDismissed) {
      session.mainContextDismissed = true;
      session.seededMainContext = undefined;
      changed = true;
    }
    if (changed) {
      session.revision += 1;
      session.updatedAt = Date.now();
      this.flushSessionCheckpoint(session);
      this.bumpStateRevision();
    }
    return this.toSummary(session, principal);
  }

  async steer(
    principal: OpaqueCallerPrincipal,
    rawSessionId: string,
    message: string,
    options?: { readonly expectedTurnId?: string; readonly includeTranscriptAfterSeq?: number },
  ): Promise<{
    readonly accepted: boolean;
    readonly reason?: string;
    readonly pendingRequestIds?: readonly string[];
    readonly session: SessionSummary;
    readonly transcript?: ReadTranscriptResult;
  }> {
    const session = this.getAuthorizedLiveSession(principal, rawSessionId, 'steer');
    if (
      options?.expectedTurnId &&
      session.activeTurnId !== options.expectedTurnId
    ) {
      return {
        accepted: false,
        reason: `Turn fence mismatch: expected "${options.expectedTurnId}", active turn is "${session.activeTurnId ?? 'none'}".`,
        session: this.toSummary(session),
      };
    }
    if (session.state === 'requires_action') {
      return {
        accepted: false,
        reason: 'Session is paused on pending approval/input requests.',
        pendingRequestIds: [...session.pendingRequests.keys()],
        session: this.toSummary(session),
      };
    }
    if (session.state !== 'running' || !session.handle?.steerTurn) {
      return {
        accepted: false,
        reason:
          session.state !== 'running'
            ? `Session is "${session.state}", not running.`
            : 'Active extra agent driver does not support mid-turn steering.',
        session: this.toSummary(session),
      };
    }

    const res = await session.handle.steerTurn(message);
    if (res.accepted && session.activeTurnId) {
      this.pushEvent(session, {
        type: 'steer_injected',
        turnId: session.activeTurnId,
        origin: principal.kind === 'mcp_model' ? 'parent' : 'ui',
        messagePreview: makeCompactPreview(message, 160) ?? '',
      });
    }
    return {
      accepted: res.accepted,
      ...(res.reason ? { reason: res.reason } : {}),
      session: this.toSummary(session),
      ...(res.accepted && options?.includeTranscriptAfterSeq !== undefined
        ? {
            transcript: this.readTranscript(
              principal,
              session.sessionId,
              options.includeTranscriptAfterSeq,
              { scope: 'full' },
            ),
          }
        : {}),
    };
  }

  async wait(
    principal: OpaqueCallerPrincipal,
    rawSessionId: string,
    options?: {
      readonly turnId?: string;
      readonly waitMs?: number;
      readonly waitSignal?: AbortSignal;
    },
  ): Promise<WaitSnapshot> {
    const session = this.getOrHydrateAuthorizedSession(
      principal,
      rawSessionId,
      undefined,
      'wait',
    );
    const markCollected =
      principal.kind === 'mcp_model' ||
      principal.kind === 'waiter' ||
      principal.kind === 'direct_cli';
    return this.waitForSessionConvergence(
      session,
      options?.turnId,
      options?.waitMs ?? DEFAULT_HOST_WAIT_MS,
      options?.waitSignal,
      principal.kind === 'mcp_model' || principal.kind === 'waiter',
      markCollected,
      {
        ackOwnerDeliveryOnFullInline: principal.kind === 'mcp_model',
        trackAsOwnerWaiter: principal.kind === 'mcp_model' || principal.kind === 'waiter',
      },
    );
  }

  async respond(
    principal: OpaqueCallerPrincipal,
    input: RespondSessionInput,
  ): Promise<WaitSnapshot> {
    const session = this.getAuthorizedLiveSession(principal, input.sessionId, 'respond');
    const ids = input.requestIds?.length
      ? input.requestIds
      : input.requestId
        ? [input.requestId]
        : [];
    if (ids.length === 0) {
      throw new Error('respond requires requestId or non-empty requestIds.');
    }

    const resolution = input.resolution;
    // Phase 1: Non-destructive pre-validation across all target request IDs
    const validatedEntries: Array<{ readonly id: string; readonly pending: PendingActionEntry }> =
      [];
    for (const id of ids) {
      const pending = session.pendingRequests.get(id);
      if (!pending) {
        const already = session.resolvedInteractions.find((r) => r.requestId === id);
        if (already && ids.length === 1) {
          const snap = await this.waitForSessionConvergence(
            session,
            undefined,
            0,
            input.waitSignal,
            principal.kind === 'mcp_model',
            principal.kind === 'mcp_model',
          );
          return { ...snap, alreadyResolved: true };
        }
        throw new Error(`Pending request "${id}" not found on session "${session.sessionId}".`);
      }

      const chooser = isChooserGuardRequest(pending.request);
      if (chooser && (ids.length > 1 || resolution.outcome === 'approved')) {
        throw new Error(
          `Request "${id}" requires explicit option selection (pass decision="selected" with a single requestId and explicit optionId).`,
        );
      }
      if (
        resolution.outcome === 'approved' &&
        pending.request.options &&
        pending.request.options.length > 0 &&
        !pending.request.options.some((o) => o.kind === 'allow_once')
      ) {
        throw new Error(
          `Request "${id}" offers no one-shot allow option; pass decision="selected" with an explicit optionId.`,
        );
      }
      if (resolution.outcome === 'selected') {
        const pickedOptionId = resolution.optionId;
        const validOpt = pending.request.options?.find((o) => o.optionId === pickedOptionId);
        if (pending.request.options?.length && !validOpt) {
          throw new Error(`Unknown optionId "${pickedOptionId}" on request "${id}".`);
        }
      }
      validatedEntries.push({ id, pending });
    }

    // Phase 2: Commit resolutions
    let anyPendingResolved = false;
    for (const { id, pending } of validatedEntries) {
      const chooser = isChooserGuardRequest(pending.request);
      if (
        !chooser &&
        resolution.outcome === 'approved' &&
        resolution.rememberForSession &&
        pending.request.scopeKey &&
        !session.reviewLocked
      ) {
        session.rememberedScopes.add(pending.request.scopeKey);
      }

      const selectedOpt =
        resolution.outcome === 'selected'
          ? pending.request.options?.find((o) => o.optionId === resolution.optionId)
          : undefined;

      session.pendingRequests.delete(id);
      this.recordResolvedInteraction(session, {
        requestId: id,
        ...(pending.request.turnId ? { turnId: pending.request.turnId } : {}),
        outcome: resolution.outcome,
        ...(selectedOpt
          ? { selectedOptionId: selectedOpt.optionId, selectedOptionLabel: selectedOpt.label }
          : {}),
        settledAt: Date.now(),
      });
      this.pushEvent(session, {
        type: 'action_resolved',
        requestId: id,
        outcome: resolution.outcome,
      });
      pending.deferred.resolve(resolution);
      anyPendingResolved = true;
    }

    const targetTurnId = session.activeTurnId ?? validatedEntries[0]?.pending.request.turnId;
    if (anyPendingResolved && session.pendingRequests.size === 0 && session.activeTurnId) {
      session.state = 'running';
    }
    this.flushSessionCheckpoint(session);
    this.notifyWaiters(session);

    const waitBudget =
      input.waitMs ?? (principal.kind === 'mcp_app' ? 0 : DEFAULT_HOST_WAIT_MS);
    const snap = await this.waitForSessionConvergence(
      session,
      targetTurnId,
      waitBudget,
      input.waitSignal,
      principal.kind === 'mcp_model',
      principal.kind === 'mcp_model',
    );
    if (input.includeTranscriptAfterSeq !== undefined) {
      const scope =
        principal.kind === 'mcp_app' && principal.appScope === 'card_scoped' ? 'card' : 'full';
      return {
        ...snap,
        transcript: this.readTranscript(
          principal,
          session.sessionId,
          input.includeTranscriptAfterSeq,
          { scope },
        ),
      };
    }
    return snap;
  }

  peek(
    principal: OpaqueCallerPrincipal,
    rawSessionId: string,
    options: {
      readonly turnId?: string;
      readonly outputOffset?: number;
      readonly outputLimit?: number;
      readonly requestId?: string;
      readonly detailsOffset?: number;
      readonly detailsLimit?: number;
    } = {},
  ): PeekSessionResult {
    const ownerId = getPrincipalOwnerId(principal);
    const sessionId = this.resolveSessionIdOrAlias(rawSessionId, ownerId);
    const live = this.liveSessions.get(sessionId);
    if (live) {
      authorizeSessionOperation(principal, this.toAuthTarget(live), 'inspect');
      let outputFields: Partial<PeekSessionResult> = {};
      if (options.outputOffset !== undefined || options.outputLimit !== undefined || options.turnId) {
        const targetId = options.turnId ?? live.lastTurnId ?? live.activeTurnId;
        const turn = targetId ? live.turns.get(targetId) : undefined;
        if (turn) {
          const text = isPersistedTurnSettled(turn)
            ? turn.outputText
            : getActiveTurnBuiltOutput(live).outputText;
          const off = Math.max(0, Math.floor(options.outputOffset ?? 0));
          const lim = Math.max(1, Math.min(512_000, Math.floor(options.outputLimit ?? 200_000)));
          const slice = slicePreservingSurrogates(text, off, lim);
          const hasMore = off + slice.length < text.length;
          if (!hasMore && isPersistedTurnSettled(turn)) {
            if (live.role === 'subagent' && principal.kind === 'mcp_model') {
              this.acknowledgeTurnDeliveredToOwner(live, turn.turnId);
            } else if (
              (live.role === 'subagent' && principal.kind === 'waiter') ||
              (live.role === 'side_chat' &&
                (principal.kind === 'mcp_app' || principal.kind === 'direct_cli'))
            ) {
              live.lastCollectedTurnId = turn.turnId;
            }
          }
          outputFields = {
            turnId: turn.turnId,
            outputSlice: slice,
            outputOffset: off,
            outputTotalChars: text.length,
            outputHasMore: hasMore,
          };
        }
      }

      let detailsFields: Partial<PeekSessionResult> = {};
      if (options.requestId) {
        const entry = live.pendingRequests.get(options.requestId);
        if (entry?.rawDetailsJson) {
          const off = Math.max(0, Math.floor(options.detailsOffset ?? 0));
          const lim = Math.max(1, Math.min(256_000, Math.floor(options.detailsLimit ?? 16_384)));
          const slice = slicePreservingSurrogates(entry.rawDetailsJson, off, lim);
          detailsFields = {
            detailsSlice: slice,
            detailsOffset: off,
            detailsTotalChars: entry.rawDetailsJson.length,
            detailsHasMore: off + slice.length < entry.rawDetailsJson.length,
          };
        }
      }

      return {
        session: this.toSummary(live),
        cursor: live.nextSeq - 1,
        ...outputFields,
        ...detailsFields,
      };
    }

    const header = this.retainedStore.getHeader(sessionId);
    if (!header) {
      throw new Error(`Session "${rawSessionId}" not found.`);
    }
    authorizeSessionOperation(principal, this.toAuthTarget(header), 'inspect');
    const outSlice = this.retainedStore.readTurnOutputSlice(
      sessionId,
      options.turnId,
      options.outputOffset ?? 0,
      options.outputLimit ?? 200_000,
    );
    return {
      session: this.toRetainedSummary(header),
      cursor: header.latestSeq,
      ...(outSlice
        ? {
            turnId: outSlice.turnId,
            outputSlice: outSlice.slice,
            outputOffset: outSlice.offset,
            outputTotalChars: outSlice.totalChars,
            outputHasMore: outSlice.hasMore,
          }
        : {}),
    };
  }

  private validateReadTranscriptAccess(
    principal: OpaqueCallerPrincipal,
    sessionId: string,
    options: ReadTranscriptRequestOptions,
  ): 'card' | 'full' | undefined {
    if (
      (principal.kind === 'file_token_readonly' ||
        (principal.kind === 'mcp_app' &&
          (principal.appScope === 'session_scoped' || principal.appScope === 'card_scoped'))) &&
      principal.boundSessionId !== sessionId
    ) {
      throw new AuthorizationError(
        'AUTH_OWNER_MISMATCH',
        `Scoped view is locked to session "${principal.boundSessionId}".`,
      );
    }
    if (
      principal.kind === 'mcp_app' &&
      principal.appScope === 'card_scoped' &&
      options.scope !== undefined &&
      options.scope !== 'card'
    ) {
      throw new AuthorizationError(
        'AUTH_ROLE_MISMATCH',
        'Inline card view can only read transcript with scope="card".',
      );
    }
    return principal.kind === 'mcp_app' && principal.appScope === 'card_scoped'
      ? 'card'
      : options.scope;
  }

  async readTranscriptWithWait(
    principal: OpaqueCallerPrincipal,
    rawSessionId: string,
    afterSeq = 0,
    options: ReadTranscriptRequestOptions & { readonly waitSignal?: AbortSignal } = {},
  ): Promise<ReadTranscriptResult> {
    const waitMs =
      options.waitMs !== undefined && Number.isFinite(options.waitMs)
        ? Math.max(0, Math.min(MAX_TRANSCRIPT_READ_WAIT_MS, Math.floor(options.waitMs)))
        : 0;
    if (waitMs <= 0 || this.closed || options.waitSignal?.aborted) {
      return this.readTranscript(principal, rawSessionId, afterSeq, options);
    }

    const ownerId = getPrincipalOwnerId(principal);
    const sessionId = this.resolveSessionIdOrAlias(rawSessionId, ownerId);
    const effectiveScope = this.validateReadTranscriptAccess(principal, sessionId, options);
    const prevalidated = { sessionId, effectiveScope } as const;
    const live = this.liveSessions.get(sessionId);
    if (!live) {
      return this.readTranscriptInternal(principal, afterSeq, options, prevalidated);
    }
    const authTarget = this.toAuthTarget(live);
    authorizeSessionOperation(principal, authTarget, 'read_transcript');
    const preAuth = { sessionId, effectiveScope, authorizedLive: live, authTarget } as const;

    const canProjectCmds = canPrincipalProjectSessionCommands(principal, authTarget);
    const shouldReturnImmediately = (): boolean => {
      if (this.closed || this.liveSessions.get(sessionId) !== live) return true;
      if (afterSeq <= 0) return true;
      if (live.nextSeq - 1 !== afterSeq) return true;
      if (
        canProjectCmds &&
        options.knownCommandsRevision !== undefined &&
        options.knownCommandsRevision !== live.commandsRevision
      ) {
        return true;
      }
      const st = live.state;
      return st !== 'starting' && st !== 'running' && st !== 'requires_action' && st !== 'closing';
    };

    if (shouldReturnImmediately()) {
      return this.readTranscriptInternal(principal, afterSeq, options, preAuth);
    }

    if (
      live.transcriptReadWaiters.size >= MAX_TRANSCRIPT_READ_WAITERS_PER_SESSION ||
      this.totalTranscriptReadWaiters >= MAX_TRANSCRIPT_READ_WAITERS_GLOBAL
    ) {
      return {
        ...this.readTranscriptInternal(principal, afterSeq, options, preAuth),
        waited: false,
      };
    }

    await new Promise<void>((resolveWait, rejectWait) => {
      let cleanedUp = false;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = (): void => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (live.transcriptReadWaiters.delete(onWake)) {
          this.totalTranscriptReadWaiters = Math.max(0, this.totalTranscriptReadWaiters - 1);
        }
        options.waitSignal?.removeEventListener('abort', onAbort);
      };
      const onWake = (): void => {
        cleanup();
        resolveWait();
      };
      const onAbort = (): void => {
        cleanup();
        rejectWait(new Error('Transcript read wait cancelled by caller.'));
      };

      live.transcriptReadWaiters.add(onWake);
      this.totalTranscriptReadWaiters += 1;
      options.waitSignal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(onWake, waitMs);
      timer.unref?.();

      if (options.waitSignal?.aborted) {
        onAbort();
        return;
      }
      if (shouldReturnImmediately()) {
        onWake();
      }
    });

    return {
      ...this.readTranscriptInternal(principal, afterSeq, options, preAuth),
      waited: true,
    };
  }

  readTranscript(
    principal: OpaqueCallerPrincipal,
    rawSessionId: string,
    afterSeq = 0,
    options: ReadTranscriptRequestOptions = {},
  ): ReadTranscriptResult {
    const ownerId = getPrincipalOwnerId(principal);
    const sessionId = this.resolveSessionIdOrAlias(rawSessionId, ownerId);
    const effectiveScope = this.validateReadTranscriptAccess(principal, sessionId, options);
    return this.readTranscriptInternal(principal, afterSeq, options, {
      sessionId,
      effectiveScope,
    });
  }

  private collectFullSnapshotLiveEvents(live: LiveLogicalSession): SessionEvent[] {
    if (live.evictedBeforeSeq <= 0 || !live.retainTranscripts) {
      return [...live.events];
    }
    const pendingThoughtSeq = live.pendingThought?.seq ?? 0;
    const pendingThoughtChunkCount = live.pendingThought?.chunks.length ?? 0;
    const cached = live.fullSnapshotEventsCache;
    if (
      cached &&
      cached.nextSeq === live.nextSeq &&
      cached.evictedBeforeSeq === live.evictedBeforeSeq &&
      cached.pendingThoughtSeq === pendingThoughtSeq &&
      cached.pendingThoughtChunkCount === pendingThoughtChunkCount
    ) {
      return [...cached.events];
    }
    // When high-frequency assistant streaming deltas have overflowed the live event ring
    // (`MAX_EVENT_RING_SIZE`), reconstruct full-snapshot structural events from the
    // durable non-delta event log + active turn unpersisted events so early turns,
    // thoughts, and tool calls remain intact on `afterSeq <= 0` full loads.
    // Assistant `message_segment` text is already authoritatively delivered in `page.turns`.
    const bySeq = new Map<number, SessionEvent>();
    for (const ev of this.retainedStore.readEvents(live.sessionId, 0)) {
      bySeq.set(ev.seq, ev);
    }
    for (const ev of live.activeTurnUnpersistedEvents) {
      bySeq.set(ev.seq, ev);
    }
    const pt = live.pendingThought;
    if (pt && pt.chunks.length > 0) {
      const text = pt.chunks.length === 1 ? pt.chunks[0]! : pt.chunks.join('');
      if (text.length > 0) {
        bySeq.set(pt.seq, {
          seq: pt.seq,
          timestamp: pt.timestamp,
          ...(pt.turnId ? { turnId: pt.turnId } : {}),
          payload: {
            type: 'message_segment',
            segmentId: pt.segmentId,
            role: 'thought',
            mode: 'replace',
            text,
            ...(pt.phase ? { phase: pt.phase } : {}),
            final: false,
          },
        });
      }
    }
    for (const ev of live.events) {
      if (
        ev.payload.type === 'gap' ||
        (ev.payload.type === 'message_segment' && ev.payload.role === 'assistant')
      ) {
        continue;
      }
      if (!bySeq.has(ev.seq)) {
        bySeq.set(ev.seq, ev);
      }
    }
    if (bySeq.size === 0) {
      return [...live.events];
    }
    const ordered = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    const coalesced = coalesceToolSnapshotEvents(ordered);
    live.fullSnapshotEventsCache = {
      nextSeq: live.nextSeq,
      evictedBeforeSeq: live.evictedBeforeSeq,
      pendingThoughtSeq,
      pendingThoughtChunkCount,
      events: coalesced,
    };
    return [...coalesced];
  }

  private boundTranscriptEventsPage(
    rawEvents: readonly SessionEvent[],
    latestSeq: number,
    reserveBytes: number,
  ): {
    readonly events: SessionEvent[];
    readonly cursor: number;
    readonly nextCursor?: number;
  } {
    if (rawEvents.length === 0) {
      return { events: [], cursor: latestSeq };
    }
    const maxPageBytes = Math.max(65_536, MAX_TRANSCRIPT_PAGE_IPC_BYTES - Math.max(0, reserveBytes));
    const page: SessionEvent[] = [];
    let usedBytes = 0;

    for (let i = 0; i < rawEvents.length; i += 1) {
      let ev = rawEvents[i]!;
      let payloadBytes = 128;
      const p = ev.payload;
      switch (p.type) {
        case 'message_segment':
          payloadBytes += Buffer.byteLength(p.text, 'utf8');
          break;
        case 'tool_call': {
          if (
            p.outputSnapshot !== undefined &&
            p.outputSnapshot.length * 3 > MAX_SINGLE_TRANSCRIPT_EVENT_SNAPSHOT_BYTES
          ) {
            const bounded = truncateUtf8Safe(
              p.outputSnapshot,
              MAX_SINGLE_TRANSCRIPT_EVENT_SNAPSHOT_BYTES,
            );
            if (bounded.truncated) {
              ev = {
                ...ev,
                payload: {
                  ...p,
                  outputSnapshot: `${bounded.slice}\n…[truncated]`,
                },
              };
            }
          }
          const tp = ev.payload as Extract<SessionEventPayload, { readonly type: 'tool_call' }>;
          payloadBytes +=
            Buffer.byteLength(tp.title, 'utf8') +
            (tp.inputText ? Buffer.byteLength(tp.inputText, 'utf8') : 0) +
            (tp.outputSnapshot ? Buffer.byteLength(tp.outputSnapshot, 'utf8') : 0) +
            (tp.presentation ? 512 : 0);
          break;
        }
        case 'status_note':
          payloadBytes += Buffer.byteLength(p.text, 'utf8');
          break;
        case 'turn_started':
          payloadBytes += p.promptPreview ? Buffer.byteLength(p.promptPreview, 'utf8') : 0;
          break;
        case 'turn_completed':
          payloadBytes +=
            (p.outputPreview ? Buffer.byteLength(p.outputPreview, 'utf8') : 0) +
            (p.diagnostic ? Buffer.byteLength(p.diagnostic, 'utf8') : 0);
          break;
        default:
          payloadBytes += 96;
          break;
      }

      if (page.length > 0 && usedBytes + payloadBytes > maxPageBytes) {
        const lastSeq = page[page.length - 1]!.seq;
        return {
          events: page,
          cursor: lastSeq,
          nextCursor: lastSeq,
        };
      }
      page.push(ev);
      usedBytes += payloadBytes;
    }

    return {
      events: page,
      cursor: latestSeq,
    };
  }

  private readTranscriptInternal(
    principal: OpaqueCallerPrincipal,
    afterSeq: number,
    options: ReadTranscriptRequestOptions,
    resolved: {
      readonly sessionId: string;
      readonly effectiveScope: 'card' | 'full' | undefined;
      readonly authorizedLive?: LiveLogicalSession;
      readonly authTarget?: ReturnType<SessionPool['toAuthTarget']>;
    },
  ): ReadTranscriptResult {
    const { sessionId, effectiveScope } = resolved;
    const turnsLimit = Math.max(1, Math.min(64, options.turnsLimit ?? 50));
    const scopeKey =
      effectiveScope === 'card'
        ? `card:${options.focusTurnId ?? ''}`
        : `full:${turnsLimit}`;
    const live = this.liveSessions.get(sessionId);

    if (live) {
      const authTarget =
        resolved.authorizedLive === live && resolved.authTarget
          ? resolved.authTarget
          : this.toAuthTarget(live);
      if (resolved.authorizedLive !== live) {
        authorizeSessionOperation(principal, authTarget, 'read_transcript');
      }
      const latestSeq = live.nextSeq - 1;
      let gapBeforeSeq: number | undefined;
      if (afterSeq > 0 && live.evictedBeforeSeq > afterSeq + 1) {
        gapBeforeSeq = live.evictedBeforeSeq;
      }

      const baseline: TranscriptBaseline = {
        epochId: live.epochId,
        scopeKey,
        turnsRevision: live.turnsRevision,
      };
      const kb = options.knownBaseline;
      const omitsTurns = Boolean(
        kb &&
          kb.epochId === baseline.epochId &&
          kb.scopeKey === baseline.scopeKey &&
          kb.turnsRevision === baseline.turnsRevision &&
          afterSeq > 0 &&
          afterSeq <= latestSeq &&
          gapBeforeSeq === undefined,
      );

      let inlineTurns: TranscriptTurnRecord[] = [];
      let totalTurns = live.turns.size;
      let turnsHasMore =
        effectiveScope === 'card' && options.focusTurnId
          ? totalTurns > (live.turns.has(options.focusTurnId) ? 1 : 0)
          : totalTurns > turnsLimit;

      if (!omitsTurns) {
        const orderedTurns = [...live.turns.values()].sort((a, b) => a.turnNumber - b.turnNumber);
        totalTurns = orderedTurns.length;
        const windowedTurns =
          effectiveScope === 'card' && options.focusTurnId
            ? orderedTurns.filter((t) => t.turnId === options.focusTurnId)
            : orderedTurns.slice(-turnsLimit);
        turnsHasMore = orderedTurns.length > windowedTurns.length;

        inlineTurns = windowedTurns.map((t) => {
          if (!isPersistedTurnSettled(t) && live.activeTurnId === t.turnId) {
            const liveBuilt = getActiveTurnBuiltOutput(live);
            const liveRec: PersistedTurnRecord = {
              ...t,
              ...(liveBuilt.closingSegmentId
                ? { closingSegmentId: liveBuilt.closingSegmentId }
                : {}),
              segments: liveBuilt.segments,
              segmentsComplete: true,
              outputText: liveBuilt.outputText,
              outputTotalChars: liveBuilt.outputTotalChars,
              outputByteLength: liveBuilt.outputByteLength,
              outputTruncated: liveBuilt.outputTruncated,
            };
            return toInlineTranscriptTurnRecord(liveRec, INLINE_TRANSCRIPT_OUTPUT_BYTES);
          }
          return toInlineTranscriptTurnRecord(t, INLINE_TRANSCRIPT_OUTPUT_BYTES);
        });
      }

      if (
        live.role === 'side_chat' &&
        (principal.kind === 'mcp_app' || principal.kind === 'direct_cli') &&
        !omitsTurns &&
        live.lastTurnId &&
        live.activeTurnId !== live.lastTurnId
      ) {
        const inlineLast = inlineTurns.find((t) => t.turnId === live.lastTurnId);
        if (inlineLast && !inlineLast.outputTruncated) {
          live.lastCollectedTurnId = live.lastTurnId;
        }
      }

      const rawEvents =
        afterSeq <= 0
          ? this.collectFullSnapshotLiveEvents(live)
          : live.events.filter((e) => e.seq > afterSeq);
      const turnsReserveBytes = omitsTurns ? 0 : inlineTurns.length * 4_096;
      const pagedEvents = this.boundTranscriptEventsPage(rawEvents, latestSeq, turnsReserveBytes);
      const now = Date.now();
      const validResolved = live.resolvedInteractions.filter(
        (r) => now - r.settledAt <= RESOLVED_INTERACTION_TTL_MS,
      );
      const isStaleWake = Boolean(
        live.detachedWakeSetAt !== undefined &&
          now - live.detachedWakeSetAt >= STALE_DETACHED_WAKE_MS,
      );
      const isSameDelegationOwner =
        principal.kind === 'mcp_app' &&
        Boolean(principal.verifiedOwnerConversationId) &&
        principal.verifiedOwnerConversationId === live.ownerConversationId;
      const activeWaiterGrace =
        Boolean(live.hadOwnerWaiterAtSettle) &&
        live.activeOwnerWaiterCount > 0 &&
        live.detachedWakeSetAt !== undefined &&
        now - live.detachedWakeSetAt < 1_500;
      const needsWake = Boolean(
        live.role === 'subagent' &&
          isSameDelegationOwner &&
          !isStaleWake &&
          !activeWaiterGrace &&
          live.detachedWakeTurnId &&
          live.lastMcpDeliveredTurnId !== live.detachedWakeTurnId &&
          (!live.wakeClaimExpiresAt || live.wakeClaimExpiresAt < now),
      );

      const canProjectCmds = canPrincipalProjectSessionCommands(principal, authTarget);
      const omitsCommands =
        canProjectCmds &&
        options.knownCommandsRevision !== undefined &&
        options.knownCommandsRevision === live.commandsRevision;

      return {
        status: live.state === 'closed' && !live.handle ? 'retained' : 'live',
        daemonInstanceId: this.daemonInstanceId,
        session: this.toSummary(live, principal),
        epochId: live.epochId,
        stateRevision: this.stateRevision,
        cursor: pagedEvents.cursor,
        ...(pagedEvents.nextCursor !== undefined ? { nextCursor: pagedEvents.nextCursor } : {}),
        ...(gapBeforeSeq ? { gapBeforeSeq } : {}),
        events: pagedEvents.events,
        turns: omitsTurns ? [] : inlineTurns,
        totalTurns,
        turnsHasMore,
        baseline,
        ...(!omitsTurns ? { turnsSnapshotSeq: latestSeq } : {}),
        ...(omitsTurns ? { turnsOmitted: true } : {}),
        ...(canProjectCmds
          ? omitsCommands
            ? { commandsRevision: live.commandsRevision, commandsOmitted: true }
            : { commands: [...live.liveCommands], commandsRevision: live.commandsRevision }
          : {}),
        pendingRequests: [...live.pendingRequests.values()].map(({ request }) => {
          const { details: _raw, ...clean } = request;
          return clean;
        }),
        ...(validResolved.length > 0 ? { resolvedInteractions: validResolved } : {}),
        ...(needsWake ? { needsConversationWake: true } : {}),
      };
    }

    const header = this.retainedStore.getHeader(sessionId);
    if (!header) {
      return {
        status: 'expired',
        daemonInstanceId: this.daemonInstanceId,
        stateRevision: this.stateRevision,
        cursor: afterSeq,
        events: [],
        turns: [],
        pendingRequests: [],
      };
    }
    const authTarget = this.toAuthTarget(header);
    authorizeSessionOperation(principal, authTarget, 'read_transcript');
    const storedTurns = this.retainedStore
      .readTurns(sessionId)
      .map((t) => this.normalizeRecoveredColdTurn(t));
    const epochId = this.makeSessionEpochId(header.sessionId);
    const baseline: TranscriptBaseline = {
      epochId,
      scopeKey,
      turnsRevision: header.revision * 1000 + storedTurns.length,
    };
    const kb = options.knownBaseline;
    const omitsTurns = Boolean(
      kb &&
        kb.epochId === baseline.epochId &&
        kb.scopeKey === baseline.scopeKey &&
        kb.turnsRevision === baseline.turnsRevision &&
        afterSeq > 0 &&
        afterSeq <= header.latestSeq,
    );
    const windowed = omitsTurns
      ? []
      : effectiveScope === 'card' && options.focusTurnId
        ? storedTurns.filter((t) => t.turnId === options.focusTurnId)
        : storedTurns.slice(-turnsLimit);
    const inlineRetainedTurns = omitsTurns
      ? []
      : windowed.map((t) => toInlineTranscriptTurnRecord(t, INLINE_TRANSCRIPT_OUTPUT_BYTES));
    const rawRetainedEvents = this.retainedStore.readEvents(sessionId, afterSeq);
    const pagedRetainedEvents = this.boundTranscriptEventsPage(
      rawRetainedEvents,
      header.latestSeq,
      inlineRetainedTurns.length * 4_096,
    );
    const canProjectCmds = canPrincipalProjectSessionCommands(principal, authTarget);
    const now = Date.now();
    const isSameDelegationOwner =
      principal.kind === 'mcp_app' &&
      Boolean(principal.verifiedOwnerConversationId) &&
      principal.verifiedOwnerConversationId === header.ownerConversationId;
    const coldNeedsWake = Boolean(
      header.role === 'subagent' &&
        isSameDelegationOwner &&
        header.pendingDelivery?.detachedWake &&
        header.pendingDelivery.expiresAt > now,
    );

    return {
      status: 'retained',
      daemonInstanceId: this.daemonInstanceId,
      session: this.toRetainedSummary(header, principal),
      epochId,
      stateRevision: this.stateRevision,
      cursor: pagedRetainedEvents.cursor,
      ...(pagedRetainedEvents.nextCursor !== undefined
        ? { nextCursor: pagedRetainedEvents.nextCursor }
        : {}),
      events: pagedRetainedEvents.events,
      turns: inlineRetainedTurns,
      totalTurns: storedTurns.length,
      turnsHasMore:
        effectiveScope === 'card' && options.focusTurnId
          ? storedTurns.length > (storedTurns.some((t) => t.turnId === options.focusTurnId) ? 1 : 0)
          : storedTurns.length > turnsLimit,
      baseline,
      ...(!omitsTurns ? { turnsSnapshotSeq: header.latestSeq } : {}),
      ...(omitsTurns ? { turnsOmitted: true } : {}),
      ...(canProjectCmds
        ? options.knownCommandsRevision === 0
          ? { commandsRevision: 0, commandsOmitted: true }
          : { commands: [], commandsRevision: 0 }
        : {}),
      pendingRequests: [],
      ...(coldNeedsWake ? { needsConversationWake: true } : {}),
    };
  }

  readTurnOutputBytes(
    principal: OpaqueCallerPrincipal,
    rawSessionId: string,
    turnId: string,
    byteOffset = 0,
    maxBytes = INLINE_TRANSCRIPT_OUTPUT_BYTES,
  ): {
    readonly turnId: string;
    readonly slice: string;
    readonly offset: number;
    readonly byteOffset: number;
    readonly nextByteOffset: number;
    readonly totalBytes: number;
    readonly totalChars: number;
    readonly truncated: boolean;
  } {
    const ownerId = getPrincipalOwnerId(principal);
    const sessionId = this.resolveSessionIdOrAlias(rawSessionId, ownerId);
    const live = this.liveSessions.get(sessionId);
    if (live) {
      authorizeSessionOperation(principal, this.toAuthTarget(live), 'read_turn_output');
      const turn =
        live.turns.get(turnId) ??
        (live.retainTranscripts ? this.retainedStore.getTurn(sessionId, turnId) : undefined);
      if (!turn) throw new Error(`Turn "${turnId}" not found on session "${sessionId}".`);
      if (isPersistedTurnSettled(turn)) {
        const sliced = sliceTurnRecordUtf8ByByteOffset(turn, byteOffset, maxBytes);
        if (!sliced.truncated) {
          if (live.role === 'subagent' && principal.kind === 'mcp_model') {
            this.acknowledgeTurnDeliveredToOwner(live, turn.turnId);
          } else if (
            (live.role === 'subagent' && principal.kind === 'waiter') ||
            (live.role === 'side_chat' &&
              (principal.kind === 'mcp_app' || principal.kind === 'direct_cli'))
          ) {
            live.lastCollectedTurnId = turn.turnId;
          }
        }
        return sliced;
      }
      return sliceUtf8ByByteOffset(
        getActiveTurnBuiltOutput(live).outputText,
        turnId,
        byteOffset,
        maxBytes,
      );
    }

    const header = this.retainedStore.getHeader(sessionId);
    if (!header) throw new Error(`Session "${rawSessionId}" not found.`);
    authorizeSessionOperation(principal, this.toAuthTarget(header), 'read_turn_output');
    const sliced = this.retainedStore.readTurnOutputBytesSlice(
      sessionId,
      turnId,
      byteOffset,
      maxBytes,
    );
    if (!sliced) throw new Error(`Turn "${turnId}" not found in retained store.`);
    return sliced;
  }

  async cancel(
    principal: OpaqueCallerPrincipal,
    rawSessionId: string,
    scope: CancelScope = 'session',
    options?: { readonly expectedTurnId?: string; readonly promoteKeepOpen?: boolean },
  ): Promise<SessionSummary> {
    const ownerId = getPrincipalOwnerId(principal);
    const sessionId = this.resolveSessionIdOrAlias(rawSessionId, ownerId);
    const live = this.liveSessions.get(sessionId);
    if (!live) {
      const header = this.retainedStore.getHeader(sessionId);
      if (!header) throw new Error(`Session "${rawSessionId}" not found.`);
      authorizeSessionOperation(
        principal,
        this.toAuthTarget(header),
        scope === 'turn' ? 'interrupt' : 'close',
      );
      return this.toRetainedSummary(header, principal);
    }

    authorizeSessionOperation(
      principal,
      this.toAuthTarget(live),
      scope === 'turn' ? 'interrupt' : 'close',
    );

    if (scope === 'turn') {
      if (options?.expectedTurnId && live.activeTurnId !== options.expectedTurnId) {
        return this.toSummary(live, principal);
      }
      if (options?.promoteKeepOpen) {
        live.keepOpen = true;
      }
      await this.interruptActiveTurn(live);
      this.bumpStateRevision();
      return this.toSummary(live, principal);
    }

    live.startupAbort?.abort();
    live.activeTurnAbort?.abort();
    await this.runSessionTransition(live, async () => {
      live.transitionGen += 1;
      await this.finalizeClose(live);
    });
    this.bumpStateRevision();
    return this.toSummary(live, principal);
  }

  private async interruptActiveTurn(session: LiveLogicalSession): Promise<void> {
    const turnId = session.activeTurnId;
    if (!turnId) {
      if (session.startupAbort) session.startupAbort.abort();
      return;
    }
    for (const [reqId, pending] of session.pendingRequests.entries()) {
      session.pendingRequests.delete(reqId);
      pending.deferred.resolve({ outcome: 'cancelled' });
      this.pushEvent(
        session,
        { type: 'action_revoked', requestId: reqId, reason: 'interrupted' },
        turnId,
      );
    }

    // Signal `startTurn` abort; drivers register their own cancel/interrupt + settle grace on `signal`.
    session.activeTurnAbort?.abort();

    if (session.activeTurnId === turnId) {
      const settledInTime = await new Promise<boolean>((resolveWait) => {
        const timer = setTimeout(() => {
          session.stateChangeWaiters.delete(wake);
          resolveWait(session.activeTurnId !== turnId);
        }, 5_000);
        const wake = () => {
          if (session.activeTurnId !== turnId) {
            clearTimeout(timer);
            session.stateChangeWaiters.delete(wake);
            resolveWait(true);
          }
        };
        session.stateChangeWaiters.add(wake);
      });

      if (!settledInTime && session.activeTurnId === turnId) {
        const turnRec = session.turns.get(turnId);
        await this.retireDriverHandleOnly(session, 'unresponsive_interrupt');
        const streamed = getActiveTurnBuiltOutput(session).outputText;
        this.settleActiveTurn(session, {
          turnId,
          turnNumber: turnRec?.turnNumber ?? session.turnCount,
          origin: turnRec?.origin ?? 'parent',
          userPrompt: turnRec?.promptText ?? '',
          effectiveTier: turnRec?.permissionTier ?? 'read-only',
          startedAt: turnRec?.startedAt ?? Date.now(),
          completedAt: Date.now(),
          outputText: streamed,
          outputPreview: makeCompactPreview(streamed),
          stopReason: 'cancelled',
          diagnostic: 'Force-closed unresponsive driver after 5s interrupt grace.',
          handleClosed: true,
        });
      }
    }
  }

  private finalizeClose(session: LiveLogicalSession): Promise<void> {
    if (session.closePromise) return session.closePromise;
    const promise = (async () => {
      const wasFailed = session.state === 'failed';
      session.state = 'closing';
      session.startupAbort?.abort();
      session.activeTurnAbort?.abort();

      if (session.activeTurnId) {
        const turnId = session.activeTurnId;
        const turnRec = session.turns.get(turnId);
        const streamed = getActiveTurnBuiltOutput(session).outputText;
        this.settleActiveTurn(session, {
          turnId,
          turnNumber: turnRec?.turnNumber ?? session.turnCount,
          origin: turnRec?.origin ?? 'parent',
          userPrompt: turnRec?.promptText ?? '',
          effectiveTier: turnRec?.permissionTier ?? 'read-only',
          startedAt: turnRec?.startedAt ?? Date.now(),
          completedAt: Date.now(),
          outputText: streamed,
          outputPreview: makeCompactPreview(streamed),
          stopReason: 'cancelled',
          handleClosed: true,
        });
      }

      await this.retireDriverHandleOnly(session, 'finalize_close');
      if (!wasFailed && (session.state as SessionState) !== 'failed') {
        session.state = 'closed';
      }
      session.updatedAt = Date.now();

      if (session.retainTranscripts) {
        this.flushSessionCheckpoint(session);
      } else {
        this.recordPrivacyTombstonesForSession(session, 'retention_disabled');
        this.retainedStore.deleteSession(session.sessionId);
        this.removeSessionAttachmentDir(session.sessionId);
        unlinkSubagentRoutingStub(session.transcriptFileUri);
        session.transcriptFileUri = undefined;
      }
      this.notifyWaiters(session);
      this.checkDrainEmpty();
    })().finally(() => {
      if (session.closePromise === promise) {
        session.closePromise = undefined;
      }
    });
    session.closePromise = promise;
    return promise;
  }

  async deleteSession(
    principal: OpaqueCallerPrincipal,
    rawSessionId: string,
  ): Promise<{ readonly deleted: boolean; readonly sessionId: string; readonly stateRevision: number }> {
    const ownerId = getPrincipalOwnerId(principal);
    const sessionId = this.resolveSessionIdOrAlias(rawSessionId, ownerId);
    const live = this.liveSessions.get(sessionId);
    if (live) {
      authorizeSessionOperation(principal, this.toAuthTarget(live), 'delete');
      live.startupAbort?.abort();
      live.activeTurnAbort?.abort();
      await this.runSessionTransition(live, async () => {
        live.deleted = true;
        live.transitionGen += 1;
        // 1. Terminate active driver subprocess tree first
        await this.finalizeClose(live);
        // 2. Atomically write durable privacy tombstone BEFORE deleting `session.json`!
        this.recordPrivacyTombstonesForSession(live, 'deleted_by_user');
        // 3. Remove in-memory & retained files
        this.liveSessions.delete(sessionId);
        this.retainedStore.deleteSession(sessionId);
        this.removeSessionAttachmentDir(sessionId);
        unlinkSubagentRoutingStub(live.transcriptFileUri);
      });
      const stateRevision = this.bumpStateRevision();
      return { deleted: true, sessionId, stateRevision };
    }
    const header = this.retainedStore.getHeader(sessionId);
    if (!header) {
      return { deleted: false, sessionId, stateRevision: this.stateRevision };
    }
    authorizeSessionOperation(principal, this.toAuthTarget(header), 'delete');
    // Atomically write durable privacy tombstone BEFORE deleting `session.json`!
    this.recordPrivacyTombstonesForSession(header, 'deleted_by_user');
    this.retainedStore.deleteSession(sessionId);
    this.removeSessionAttachmentDir(sessionId);
    const stateRevision = this.bumpStateRevision();
    return { deleted: true, sessionId, stateRevision };
  }

  /**
   * Called exclusively by `hook-stop.mjs` (`owner_interrupt` principal).
   * Interrupts active `role === "subagent"` sessions ONLY — never touches `side_chat`!
   */
  async interruptByOwner(principal: OpaqueCallerPrincipal): Promise<number> {
    if (principal.kind !== 'owner_interrupt') {
      throw new AuthorizationError('AUTH_DENIED', 'interruptByOwner requires owner_interrupt.');
    }
    const targets: LiveLogicalSession[] = [];
    for (const s of this.liveSessions.values()) {
      if (
        s.role === 'subagent' &&
        s.ownerConversationId === principal.ownerConversationId &&
        (s.state === 'running' || s.state === 'starting' || s.state === 'requires_action')
      ) {
        authorizeSessionOperation(principal, this.toAuthTarget(s), 'interrupt');
        targets.push(s);
      }
    }
    await Promise.all(targets.map((s) => this.interruptActiveTurn(s)));
    return targets.length;
  }

  async listNativeSessions(
    principal: OpaqueCallerPrincipal,
    input: ListNativeSessionsInput,
  ): Promise<NativeSessionListPage> {
    authorizeGlobalOperation(principal, 'list_native_sessions');
    const agentId = input.agent?.trim() || 'agy';
    if (agentId === 'codex') {
      return { driver: 'codex', targetId: 'codex', cwd: input.cwd, sessions: [] };
    }
    const driver = this.requireDriver('acp');
    if (!driver.listNativeSessions) {
      return { driver: 'acp', targetId: agentId, cwd: input.cwd, sessions: [] };
    }
    const scope = resolveCallerScope(principal, {
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.pluginDataDir ? { pluginDataDir: input.pluginDataDir } : {}),
      ...(input.callerEnv ? { callerEnv: input.callerEnv } : {}),
      ...(this.options.globalConfigPath
        ? { globalConfigPath: this.options.globalConfigPath }
        : {}),
      strictConfigErrors: true,
    });
    assertResolvedCallerScope(scope);
    const page = await driver.listNativeSessions({
      targetId: agentId,
      ...(scope.cwd ? { cwd: scope.cwd } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
      callerEnv: scope.callerEnv,
      driverConfig: scope.driverConfig,
      ...(input.signal ? { signal: input.signal } : {}),
    });

    const saturated = this.tombstoneStore.isTargetSaturated('acp', page.targetId);
    const boundIndex = this.buildBoundNativeIndex('acp', page.targetId);
    const decorated: NativeSessionSummary[] = page.sessions
      .map((item): NativeSessionSummary | null => {
        const bound = boundIndex.get(item.nativeSessionId);
        const tombstone: NativePrivacyTombstone | undefined = this.tombstoneStore.get(
          'acp',
          page.targetId,
          item.nativeSessionId,
        );

        if (bound?.tombstoned || tombstone?.kind === 'delivery_uncertain') {
          return null;
        }

        if (principal.kind === 'mcp_model') {
          // Never expose any side_chat or cross-owner subagent native session (or `boundElsewhere`) to `mcp_model`!
          if (bound) {
            if (bound.role !== 'subagent') return null;
            if (bound.ownerConversationId !== principal.ownerConversationId) return null;
            if (
              isWorkerModelPrincipal(principal) &&
              !bound.authorizedWorkerIds.includes(principal.workerConversationId)
            ) {
              return null;
            }
            return {
              ...item,
              boundSessionId: bound.sessionId,
              ...(bound.name ? { boundSessionName: bound.name } : {}),
              historyHydrated: bound.historyHydrated,
            };
          }
          if (tombstone) {
            if (tombstone.role !== 'subagent') return null;
            if (tombstone.delegationOwnerId !== principal.ownerConversationId) return null;
            if (isWorkerModelPrincipal(principal)) return null;
            if (tombstone.kind === 'deleted_by_user') return null;
            return item;
          }
          // Fail-closed when privacy tombstone index is saturated: unknown => hide!
          if (saturated) return null;
          return item;
        }

        if (principal.kind === 'mcp_app') {
          if (bound) {
            if (bound.role !== 'side_chat' || bound.sideChatAccess !== 'ui_private') {
              return null;
            }
            return {
              ...item,
              boundSessionId: bound.sessionId,
              ...(bound.name ? { boundSessionName: bound.name } : {}),
              historyHydrated: bound.historyHydrated,
            };
          }
          if (tombstone) {
            if (tombstone.role !== 'side_chat' || tombstone.sideChatAccess !== 'ui_private') {
              return null;
            }
            if (tombstone.kind === 'deleted_by_user') {
              return input.includeDeleted ? { ...item, deletedByUser: true } : null;
            }
            return item;
          }
          return item;
        }

        if (principal.kind === 'direct_cli') {
          if (bound) {
            if (bound.role !== 'side_chat') return null;
            if (bound.sideChatAccess === 'ui_private') {
              if (!principal.allowUiPrivateAccess) return null;
            } else if (bound.ownerConversationId !== principal.cliWorkspaceScopeId) {
              return null;
            }
            return {
              ...item,
              boundSessionId: bound.sessionId,
              ...(bound.name ? { boundSessionName: bound.name } : {}),
              historyHydrated: bound.historyHydrated,
            };
          }
          if (tombstone) {
            if (tombstone.role !== 'side_chat') return null;
            if (tombstone.sideChatAccess === 'ui_private') {
              if (!principal.allowUiPrivateAccess) return null;
            } else if (
              tombstone.cliWorkspaceScopeId &&
              tombstone.cliWorkspaceScopeId !== principal.cliWorkspaceScopeId
            ) {
              return null;
            }
            if (tombstone.kind === 'deleted_by_user' && !input.includeDeleted) {
              return null;
            }
            return tombstone.kind === 'deleted_by_user' ? { ...item, deletedByUser: true } : item;
          }
          return item;
        }

        return null;
      })
      .filter((x): x is NativeSessionSummary => x !== null);

    return {
      driver: 'acp',
      targetId: page.targetId,
      ...(page.cwd ? { cwd: page.cwd } : {}),
      sessions: decorated,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  async importNativeSession(
    principal: OpaqueCallerPrincipal,
    input: ImportNativeSessionInput,
  ): Promise<SessionSummary> {
    const role: SessionRole =
      input.role ?? (principal.kind === 'mcp_model' ? 'subagent' : 'side_chat');
    authorizeGlobalOperation(
      principal,
      role === 'side_chat' ? 'create_side_chat' : 'create_subagent',
    );
    if (
      principal.kind !== 'mcp_app' &&
      principal.kind !== 'mcp_model' &&
      principal.kind !== 'direct_cli'
    ) {
      throw new AuthorizationError('AUTH_DENIED', 'Principal cannot import native sessions.');
    }
    const agentId = input.agent.trim();
    if (!agentId || agentId === 'codex') {
      throw new Error('importNativeSession requires a non-codex ACP extra agent ID.');
    }

    const ownerConversationId = getPrincipalOwnerId(principal) ?? 'ui-global';
    const launchContext = normalizeLaunchContext(input.cwd);
    const aliasName = input.name ? assertSessionAliasName(input.name, 'name') : undefined;
    if (aliasName) {
      this.assertAliasAvailable(ownerConversationId, role, aliasName);
    }

    const sessionId = randomUUID();
    const viewToken = randomBytes(24).toString('base64url');
    const waitToken = randomBytes(24).toString('base64url');
    const now = Date.now();
    const sideChatAccess: SideChatAccess | undefined =
      role === 'side_chat'
        ? principal.kind === 'direct_cli' && !principal.allowUiPrivateAccess
          ? 'local_cli'
          : 'ui_private'
        : undefined;

    this.assertNativeSessionResumeAllowed(
      principal,
      'acp',
      agentId,
      input.nativeSessionId,
      role,
      Boolean(input.includeDeleted),
    );
    const releaseNativeReservation = this.reserveNativeOpening(
      'acp',
      agentId,
      input.nativeSessionId,
      {
        sessionId,
        ...(aliasName ? { name: aliasName } : {}),
        role,
        ...(sideChatAccess ? { sideChatAccess } : {}),
        ownerConversationId,
        authorizedWorkerIds: [],
      },
    );

    let session: LiveLogicalSession | undefined;
    let transcriptFileUri: string | undefined;
    try {
      const sanitizedEnv = captureSanitizedCallerEnv(input.callerEnv ?? process.env);
      const configEnv = captureCallerConfigEnv(sanitizedEnv);
      const loadedCfg = loadHarnessPluginConfig({
        cwd: launchContext.cwd,
        pluginDataDir: input.pluginDataDir,
        globalConfigPath: resolveCallerScopedConfigPath(
          configEnv,
          this.options.globalConfigPath,
          Boolean(input.callerEnv),
        ),
        env: configEnv,
      });
      const effective = resolveAgentAndEffectiveChoices({
        loadedConfig: loadedCfg,
        role,
        explicit: {
          agent: agentId,
          ...(input.runtime ? { runtime: input.runtime } : {}),
          ...(input.permissionTier ? { permissionTier: input.permissionTier } : {}),
        },
      });

      transcriptFileUri =
        role === 'subagent' && loadedCfg.merged.retainTranscripts
          ? writeSubagentRoutingStub({
              role: 'subagent',
              sessionId,
              agentId,
              viewToken,
              pluginDataDir: input.pluginDataDir,
              stateDir: this.paths.stateDir,
            })
          : undefined;

      session = {
        sessionId,
        createdAt: now,
        ownerConversationId,
        role,
        ...(sideChatAccess ? { sideChatAccess } : {}),
        ...(aliasName ? { name: aliasName } : {}),
        ...(input.label ? { label: input.label.trim().slice(0, 128) } : {}),
        ...(input.title ?? input.label
          ? { title: (input.title ?? input.label)!.trim().slice(0, 256) }
          : {}),
        launchContext,
        authorizedWorkerIds: new Set(),
        reviewLocked: false,
        viewToken,
        waitToken,
        waitTokenHash: hashCapabilityToken(waitToken),
        pinnedChoices: {
          agentId,
          driver: 'acp',
          targetId: agentId,
          runtime: effective.runtime,
          ...(effective.model ? { model: effective.model } : {}),
          ...(effective.effort ? { effort: effective.effort } : {}),
          requestedPermissionTier: effective.effectiveTier,
        },
        revision: 1,
        activeGeneration: 0,
        nativeBindings: [],
        nativeSessionId: input.nativeSessionId,
        needsHandoffOnNextTurn: false,
        transitionChain: Promise.resolve(),
        transitionDepth: 0,
        transitionGen: 0,
        keepOpen: true,
        retainTranscripts: loadedCfg.merged.retainTranscripts,
        idleTtlMs: loadedCfg.merged.sessionIdleTtlMs,
        rememberedScopes: new Set(),
        ...(input.pluginDataDir ? { pluginDataDir: input.pluginDataDir } : {}),
        callerEnv: sanitizedEnv,
        configEnv,
        explicitCallerEnvProvided: Boolean(input.callerEnv),
        ...(transcriptFileUri ? { transcriptFileUri } : {}),
        state: 'idle',
        turnCount: 0,
        activeTurnApprovalPolicy: 'ask',
        activeTurnAutoDeniedCount: 0,
        activeTurnSawTool: false,
        activeTurnLastWorkSeq: 0,
        activeTurnAssistantBytes: 0,
        activeTurnOmittedProgressCount: 0,
        activeTurnStreamTruncated: false,
        activeTurnSegments: new Map(),
        activeTurnThoughtFirstSeq: new Map(),
        activeTurnUnpersistedEvents: [],
        liveCommands: [],
        liveSkills: [],
        commandsRevision: 0,
        activeOwnerWaiterCount: 0,
        nextSeq: 1,
        evictedBeforeSeq: 0,
        turnsRevision: 1,
        epochId: this.makeSessionEpochId(sessionId),
        events: [],
        liveEventsBytes: 0,
        turns: new Map(),
        pendingRequests: new Map(),
        resolvedInteractions: [],
        stateChangeWaiters: new Set(),
        transcriptReadWaiters: new Set(),
        updatedAt: now,
      };

      this.liveSessions.set(sessionId, session);
      await this.openNextDriverGeneration({
        session,
        provenance: 'native',
        resumeNativeSessionId: input.nativeSessionId,
        hydrateHistory: true,
        loadedConfig: loadedCfg,
        signal: input.signal,
      });
      await this.retireDriverHandleOnly(session, 'native_import_complete');
      session.state = 'closed';
      if (session.retainTranscripts) {
        this.flushSessionCheckpoint(session);
        const header = this.retainedStore.getHeader(sessionId) ?? this.buildPersistedHeader(session, 'closed');
        this.liveSessions.delete(sessionId);
        this.tombstoneStore.clearTombstoneOnReimport('acp', agentId, input.nativeSessionId);
        this.setFocusedSession(ownerConversationId, sessionId);
        this.bumpStateRevision();
        return this.toRetainedSummary(header, principal);
      }
      this.tombstoneStore.clearTombstoneOnReimport('acp', agentId, input.nativeSessionId);
      this.setFocusedSession(ownerConversationId, sessionId);
      this.bumpStateRevision();
      return this.toSummary(session, principal);
    } catch (err) {
      if (session) {
        await this.retireDriverHandleOnly(session, 'failed_native_import');
      }
      this.liveSessions.delete(sessionId);
      unlinkSubagentRoutingStub(transcriptFileUri);
      this.bumpStateRevision();
      throw err;
    } finally {
      releaseNativeReservation();
    }
  }

  resolveAuthorizedPromptRoots(
    principal: OpaqueCallerPrincipal,
    rawSessionId: string,
    expectedRole?: SessionRole,
  ): {
    readonly sessionId: string;
    readonly cwd: string;
    readonly additionalDirectories: readonly string[];
  } {
    const ownerId = getPrincipalOwnerId(principal);
    const sessionId = this.resolveSessionIdOrAlias(rawSessionId, ownerId, expectedRole);
    const live = this.liveSessions.get(sessionId);
    if (live) {
      if (expectedRole && live.role !== expectedRole) {
        throw new AuthorizationError(
          'AUTH_ROLE_MISMATCH',
          `Session "${sessionId}" has role "${live.role}", expected "${expectedRole}".`,
        );
      }
      authorizeSessionOperation(
        principal,
        this.toAuthTarget(live),
        live.role === 'side_chat' ? 'side_send' : 'subagent_send',
      );
      return {
        sessionId: live.sessionId,
        cwd: live.launchContext.cwd,
        additionalDirectories: live.launchContext.additionalDirectories,
      };
    }

    const header = this.retainedStore.getHeader(sessionId);
    if (!header) {
      throw new Error(`Session "${rawSessionId}" not found.`);
    }
    if (expectedRole && header.role !== expectedRole) {
      throw new AuthorizationError(
        'AUTH_ROLE_MISMATCH',
        `Session "${sessionId}" has role "${header.role}", expected "${expectedRole}".`,
      );
    }
    authorizeSessionOperation(
      principal,
      this.toAuthTarget(header),
      header.role === 'side_chat' ? 'side_send' : 'subagent_send',
    );
    return {
      sessionId: header.sessionId,
      cwd: header.launchContext.cwd,
      additionalDirectories: header.launchContext.additionalDirectories,
    };
  }

  ackDelivery(
    principal: OpaqueCallerPrincipal,
    rawSessionId: string,
    turnId?: string,
  ): { readonly ok: boolean; readonly turnId?: string } {
    const session = this.getOrHydrateAuthorizedSession(
      principal,
      rawSessionId,
      undefined,
      'ack_delivery',
    );
    const deliveredTurnId = turnId ?? session.lastTurnId;
    if (deliveredTurnId) {
      this.acknowledgeTurnDeliveredToOwner(session, deliveredTurnId);
    }
    return { ok: true, ...(deliveredTurnId ? { turnId: deliveredTurnId } : {}) };
  }

  setFocusedSession(ownerConversationId: string, sessionId: string): void {
    this.focusedSessionByOwner.set(ownerConversationId, {
      sessionId,
      expiresAt: Date.now() + FOCUS_HINT_TTL_MS,
    });
  }

  getFocusedSessionId(ownerConversationId: string): string | undefined {
    const entry = this.focusedSessionByOwner.get(ownerConversationId);
    if (!entry) return undefined;
    if (entry.expiresAt < Date.now()) {
      this.focusedSessionByOwner.delete(ownerConversationId);
      return undefined;
    }
    return entry.sessionId;
  }

  ackDetachedWake(
    principal: OpaqueCallerPrincipal,
    rawSessionId: string,
    mode: 'claim' | 'confirm',
    turnId?: string,
  ): { readonly claimed?: boolean; readonly cleared?: boolean } {
    const session = this.getOrHydrateAuthorizedSession(
      principal,
      rawSessionId,
      'subagent',
      'ack_wake',
    );
    const now = Date.now();
    if (!session.detachedWakeTurnId || (turnId && session.detachedWakeTurnId !== turnId)) {
      return { claimed: false, cleared: true };
    }
    if (mode === 'claim') {
      if (session.wakeClaimExpiresAt && session.wakeClaimExpiresAt > now) {
        return { claimed: false, cleared: false };
      }
      session.wakeClaimExpiresAt = now + WAKE_CLAIM_LEASE_MS;
      return { claimed: true, cleared: false };
    }
    this.acknowledgeTurnDeliveredToOwner(session, session.detachedWakeTurnId);
    return { claimed: true, cleared: true };
  }

  dismissStaleWake(
    principal: OpaqueCallerPrincipal,
    rawSessionId: string,
  ): { readonly dismissed: boolean; readonly stateRevision: number } {
    const session = this.getOrHydrateAuthorizedSession(
      principal,
      rawSessionId,
      'subagent',
      'dismiss_stale_wake',
    );
    if (!session.detachedWakeTurnId) {
      return { dismissed: false, stateRevision: this.stateRevision };
    }
    const isSameOwner =
      principal.kind === 'mcp_app' &&
      Boolean(principal.verifiedOwnerConversationId) &&
      principal.verifiedOwnerConversationId === session.ownerConversationId;
    const isStale =
      session.detachedWakeSetAt !== undefined &&
      Date.now() - session.detachedWakeSetAt >= STALE_DETACHED_WAKE_MS;
    if (!isStale && !isSameOwner) {
      throw new AuthorizationError(
        'AUTH_OWNER_MISMATCH',
        'Cannot dismiss an active (< 24h) wake owned by another conversation.',
      );
    }
    session.detachedWakeTurnId = undefined;
    session.detachedWakeSetAt = undefined;
    session.wakeClaimExpiresAt = undefined;
    if (session.pendingDelivery?.detachedWake) {
      session.pendingDelivery = { ...session.pendingDelivery, detachedWake: false };
    }
    session.revision += 1;
    this.flushSessionCheckpoint(session);
    const stateRevision = this.bumpStateRevision();
    return { dismissed: true, stateRevision };
  }

  listDirectory(
    principal: OpaqueCallerPrincipal,
    options: {
      readonly path?: string;
      readonly showHidden?: boolean;
      readonly callerEnv?: Readonly<Record<string, string>>;
    } = {},
  ): ListHostDirectoryResult {
    authorizeGlobalOperation(principal, 'app_manage_workspaces');
    return listHostDirectory(options);
  }

  createDirectory(
    principal: OpaqueCallerPrincipal,
    options: {
      readonly parentPath: string;
      readonly name: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
    },
  ): { readonly path: string; readonly name: string } {
    authorizeGlobalOperation(principal, 'app_manage_workspaces');
    return createHostDirectory(options);
  }

  registerWorkspace(
    principal: OpaqueCallerPrincipal,
    options: {
      readonly path: string;
      readonly pluginDataDir: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
    },
  ): { readonly workspace: RegisteredWorkspaceRecord; readonly stateRevision: number } {
    authorizeGlobalOperation(principal, 'app_manage_workspaces');
    const workspace = this.workspaceRegistry.registerWorkspace(
      options.pluginDataDir,
      options.path,
      options.callerEnv,
    );
    return { workspace, stateRevision: this.bumpStateRevision() };
  }

  hideWorkspace(
    principal: OpaqueCallerPrincipal,
    options: {
      readonly path: string;
      readonly pluginDataDir: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
    },
  ): { readonly workspace: RegisteredWorkspaceRecord; readonly stateRevision: number } {
    authorizeGlobalOperation(principal, 'app_manage_workspaces');
    const workspace = this.workspaceRegistry.hideWorkspace(
      options.pluginDataDir,
      options.path,
      options.callerEnv,
    );
    return { workspace, stateRevision: this.bumpStateRevision() };
  }

  /**
   * Build a per-request workspace authorization checker shared across discovery,
   * directory browsing, file reading, file writing, and pinned-file projection.
   * Uses already-canonical registry keys and lazily scans live/retained/hook sources at most once.
   */
  private createAuthorizedWorkspaceMatcher(
    principal: OpaqueCallerPrincipal,
    context: {
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
    },
  ): (canonicalRoot: string) => boolean {
    if (principal.kind === 'direct_cli') {
      return (canonicalRoot) => !isFilesystemRootPath(canonicalRoot);
    }

    const registeredByKey = new Map<string, RegisteredWorkspaceRecord>();
    for (const reg of this.workspaceRegistry.listRecords(context.pluginDataDir)) {
      registeredByKey.set(normalizeWorkspaceIdentityKey(reg.path), reg);
    }

    let defaultKeyResolved = false;
    let defaultKey: string | undefined;
    const getDefaultKey = (): string | undefined => {
      if (defaultKeyResolved) return defaultKey;
      defaultKeyResolved = true;
      if (
        context.defaultWorkspaceCwd?.trim() &&
        !isFilesystemRootPath(context.defaultWorkspaceCwd)
      ) {
        try {
          const defCanon = canonicalizeExistingDirectory(
            context.defaultWorkspaceCwd,
            context.callerEnv,
          );
          defaultKey = normalizeWorkspaceIdentityKey(defCanon);
        } catch {
          defaultKey = undefined;
        }
      }
      return defaultKey;
    };

    let liveScanned = false;
    const liveActiveKeys = new Set<string>();
    const liveReadableKeys = new Set<string>();
    const ensureLiveScanned = (): void => {
      if (liveScanned) return;
      liveScanned = true;
      for (const live of this.liveSessions.values()) {
        if (!canPrincipalExecuteSessionOp(principal, this.toAuthTarget(live), 'read_transcript')) {
          continue;
        }
        const k = normalizeWorkspaceIdentityKey(live.launchContext.cwd);
        liveReadableKeys.add(k);
        if (
          live.state === 'running' ||
          live.state === 'starting' ||
          live.state === 'requires_action' ||
          live.pendingRequests.size > 0
        ) {
          liveActiveKeys.add(k);
        }
      }
    };

    let retainedReadableKeys: Set<string> | undefined;
    const getRetainedReadableKeys = (): Set<string> => {
      if (retainedReadableKeys) return retainedReadableKeys;
      retainedReadableKeys = new Set<string>();
      for (const header of this.retainedStore.listHeaders()) {
        if (!canPrincipalExecuteSessionOp(principal, this.toAuthTarget(header), 'read_transcript')) {
          continue;
        }
        retainedReadableKeys.add(normalizeWorkspaceIdentityKey(header.launchContext.cwd));
      }
      return retainedReadableKeys;
    };

    let hookKeys: Set<string> | undefined;
    const getHookKeys = (): Set<string> => {
      if (hookKeys) return hookKeys;
      hookKeys = new Set<string>();
      for (const hookCwd of this.workspaceRegistry.listRecentHookWorkspaceCwds(
        context.pluginDataDir,
      )) {
        hookKeys.add(normalizeWorkspaceIdentityKey(hookCwd));
      }
      return hookKeys;
    };

    return (canonicalRoot: string): boolean => {
      if (isFilesystemRootPath(canonicalRoot)) return false;
      const targetKey = normalizeWorkspaceIdentityKey(canonicalRoot);
      const matchedReg = registeredByKey.get(targetKey);
      if (matchedReg) {
        if (!matchedReg.hidden) return true;
        // "Hide from list" removes the workspace from authorization until re-added
        // unless an active running or pending-action session keeps the bucket live.
        ensureLiveScanned();
        return liveActiveKeys.has(targetKey);
      }

      if (getDefaultKey() === targetKey) {
        return true;
      }

      ensureLiveScanned();
      if (liveReadableKeys.has(targetKey)) {
        return true;
      }

      if (getRetainedReadableKeys().has(targetKey)) {
        return true;
      }

      if (getHookKeys().has(targetKey)) {
        return true;
      }

      return false;
    };
  }

  private isAuthorizedWorkbenchWorkspace(
    principal: OpaqueCallerPrincipal,
    canonicalRoot: string,
    context: {
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
    },
  ): boolean {
    return this.createAuthorizedWorkspaceMatcher(principal, context)(canonicalRoot);
  }

  private resolveAuthorizedWorkbenchWorkspaceRoot(
    principal: OpaqueCallerPrincipal,
    rawCwd: string,
    context: {
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
    },
  ): string {
    const canonicalRoot = canonicalizeExistingDirectory(rawCwd, context.callerEnv);
    if (!this.isAuthorizedWorkbenchWorkspace(principal, canonicalRoot, context)) {
      throw new AuthorizationError(
        'AUTH_POLICY_VIOLATION',
        `Workspace "${canonicalRoot}" is not in the authorized workspace set.`,
      );
    }
    return canonicalRoot;
  }

  private listAuthorizedPinnedFiles(
    principal: OpaqueCallerPrincipal,
    context: {
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
    },
  ): readonly PinnedFileRecord[] {
    if (!context.pluginDataDir) return [];
    const records = this.pinnedFilesStore.listRecords(context.pluginDataDir);
    if (records.length === 0) return [];
    const isAuthorized = this.createAuthorizedWorkspaceMatcher(principal, context);
    const authCache = new Map<string, boolean>();
    const out: PinnedFileRecord[] = [];
    for (const rec of records) {
      const wsKey = normalizeWorkspaceIdentityKey(rec.workspaceCwd);
      let allowed = authCache.get(wsKey);
      if (allowed === undefined) {
        allowed = isAuthorized(rec.workspaceCwd);
        if (!allowed) {
          try {
            const canonical = canonicalizeExistingDirectory(rec.workspaceCwd, context.callerEnv);
            if (normalizeWorkspaceIdentityKey(canonical) !== wsKey) {
              allowed = isAuthorized(canonical);
            }
          } catch {
            // Directory may be temporarily unavailable
          }
        }
        authCache.set(wsKey, allowed);
      }
      if (allowed) {
        out.push(rec);
      }
    }
    return out;
  }

  private resolveAuthorizedDiscoveryContext(
    rawPrincipal: OpaqueCallerPrincipal,
    input: {
      readonly sessionId?: string;
      readonly cwd?: string;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
    },
  ): {
    readonly canonicalRoot?: string;
    readonly includeUserSkills: boolean;
    readonly liveCommands: readonly SessionCommandDescriptor[];
    readonly liveSkills: readonly ObservedAgentSkill[];
    readonly sessionAgentId?: string;
  } {
    const principal = assertCallerPrincipal(rawPrincipal);
    if (principal.kind === 'file_token_readonly') {
      throw new AuthorizationError(
        'AUTH_READONLY_TOKEN',
        'Read-only transcript viewer cannot execute workspace discovery.',
      );
    }
    if (
      principal.kind === 'waiter' ||
      principal.kind === 'owner_interrupt' ||
      principal.kind === 'mcp_model'
    ) {
      throw new AuthorizationError(
        'AUTH_DENIED',
        `Principal "${principal.kind}" cannot execute workspace discovery.`,
      );
    }
    if (principal.kind === 'mcp_app' && principal.appScope === 'card_scoped') {
      throw new AuthorizationError(
        'AUTH_ROLE_MISMATCH',
        'Inline card lease cannot execute workspace discovery.',
      );
    }

    if (principal.kind === 'mcp_app' && principal.appScope === 'session_scoped') {
      const boundId = principal.boundSessionId;
      if (!boundId) {
        throw new AuthorizationError(
          'AUTH_TOKEN_INVALID',
          'session_scoped requires boundSessionId.',
        );
      }
      if (input.sessionId && input.sessionId.trim() && input.sessionId.trim() !== boundId) {
        throw new AuthorizationError(
          'AUTH_OWNER_MISMATCH',
          `session_scoped discovery is locked to "${boundId}".`,
        );
      }
      const live = this.liveSessions.get(boundId);
      if (live) {
        const target = this.toAuthTarget(live);
        const sendOp: SessionOperation =
          live.role === 'subagent' ? 'ui_followup_send' : 'side_send';
        if (!canPrincipalExecuteSessionOp(principal, target, sendOp)) {
          throw new AuthorizationError(
            'AUTH_OWNER_MISMATCH',
            'session_scoped discovery requires interactive same-owner compose authorization.',
          );
        }
        const canonicalRoot = canonicalizeExistingDirectory(
          live.launchContext.cwd,
          input.callerEnv,
        );
        if (isFilesystemRootPath(canonicalRoot)) {
          return {
            includeUserSkills: false,
            liveCommands: [...live.liveCommands],
            liveSkills: [...live.liveSkills],
            sessionAgentId: live.pinnedChoices.agentId,
          };
        }
        return {
          canonicalRoot,
          includeUserSkills: false,
          liveCommands: [...live.liveCommands],
          liveSkills: [...live.liveSkills],
          sessionAgentId: live.pinnedChoices.agentId,
        };
      }
      const header = this.retainedStore.getHeader(boundId);
      if (!header) {
        throw new AuthorizationError('AUTH_DENIED', `Bound session "${boundId}" not found.`);
      }
      const target = this.toAuthTarget(header);
      const sendOp: SessionOperation =
        header.role === 'subagent' ? 'ui_followup_send' : 'side_send';
      if (!canPrincipalExecuteSessionOp(principal, target, sendOp)) {
        throw new AuthorizationError(
          'AUTH_OWNER_MISMATCH',
          'session_scoped discovery requires interactive same-owner compose authorization.',
        );
      }
      const canonicalRoot = canonicalizeExistingDirectory(
        header.launchContext.cwd,
        input.callerEnv,
      );
      if (isFilesystemRootPath(canonicalRoot)) {
        return {
          includeUserSkills: false,
          liveCommands: [],
          liveSkills: [],
          sessionAgentId: header.pinnedChoices.agentId,
        };
      }
      return {
        canonicalRoot,
        includeUserSkills: false,
        liveCommands: [],
        liveSkills: [],
        sessionAgentId: header.pinnedChoices.agentId,
      };
    }

    let liveCommands: readonly SessionCommandDescriptor[] = [];
    let liveSkills: readonly ObservedAgentSkill[] = [];
    let sessionDerivedCwd: string | undefined;
    let sessionAgentId: string | undefined;
    const rawSid = input.sessionId?.trim();
    if (rawSid) {
      const ownerId = getPrincipalOwnerId(principal);
      const resolvedSid = this.resolveSessionIdOrAlias(rawSid, ownerId);
      const live = this.liveSessions.get(resolvedSid);
      if (live) {
        const target = this.toAuthTarget(live);
        authorizeSessionOperation(principal, target, 'read_transcript');
        if (!canPrincipalProjectSessionCommands(principal, target)) {
          throw new AuthorizationError(
            'AUTH_DENIED',
            'Caller is not authorized to compose on this session.',
          );
        }
        sessionDerivedCwd = live.launchContext.cwd;
        liveCommands = [...live.liveCommands];
        liveSkills = [...live.liveSkills];
        sessionAgentId = live.pinnedChoices.agentId;
      } else {
        const header = this.retainedStore.getHeader(resolvedSid);
        if (!header) {
          throw new Error(`Session "${rawSid}" not found.`);
        }
        const target = this.toAuthTarget(header);
        authorizeSessionOperation(principal, target, 'read_transcript');
        if (!canPrincipalProjectSessionCommands(principal, target)) {
          throw new AuthorizationError(
            'AUTH_DENIED',
            'Caller is not authorized to compose on this session.',
          );
        }
        sessionDerivedCwd = header.launchContext.cwd;
        sessionAgentId = header.pinnedChoices.agentId;
      }
    }

    const candidateRawCwd = sessionDerivedCwd ?? input.cwd?.trim();
    if (!candidateRawCwd || isFilesystemRootPath(candidateRawCwd)) {
      return {
        includeUserSkills: false,
        liveCommands,
        liveSkills,
        ...(sessionAgentId ? { sessionAgentId } : {}),
      };
    }

    const canonicalRoot = canonicalizeExistingDirectory(candidateRawCwd, input.callerEnv);
    if (isFilesystemRootPath(canonicalRoot)) {
      return {
        includeUserSkills: false,
        liveCommands,
        liveSkills,
        ...(sessionAgentId ? { sessionAgentId } : {}),
      };
    }

    if (!sessionDerivedCwd) {
      if (!this.isAuthorizedWorkbenchWorkspace(principal, canonicalRoot, input)) {
        throw new AuthorizationError(
          'AUTH_POLICY_VIOLATION',
          `Workspace "${canonicalRoot}" is not in the authorized workspace set.`,
        );
      }
    }

    return {
      canonicalRoot,
      includeUserSkills: true,
      liveCommands,
      liveSkills,
      ...(sessionAgentId ? { sessionAgentId } : {}),
    };
  }

  async searchWorkspaceFiles(
    rawPrincipal: OpaqueCallerPrincipal,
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
      readonly callerEnv?: Readonly<Record<string, string>>;
    },
  ): Promise<SearchWorkspaceFilesResult> {
    const principal = assertCallerPrincipal(rawPrincipal);
    const hasCustomFilters =
      input.includeHidden !== undefined ||
      input.respectGitignore !== undefined ||
      input.excludeRules !== undefined;
    const isWorkbenchApp =
      principal.kind === 'mcp_app' && principal.appScope === 'workbench';
    if (!isWorkbenchApp && principal.kind !== 'direct_cli' && hasCustomFilters) {
      throw new AuthorizationError(
        'AUTH_ROLE_MISMATCH',
        'Custom search filter overrides require a workbench lease.',
      );
    }
    const authCtx = this.resolveAuthorizedDiscoveryContext(principal, input);
    if (!authCtx.canonicalRoot) {
      return { items: [], truncated: false, indexTruncated: false };
    }
    const found = await this.discoveryCache.searchFiles(
      authCtx.canonicalRoot,
      input.query ?? '',
      input.limit ?? 24,
      {
        ...(input.includeHidden !== undefined ? { includeHidden: input.includeHidden } : {}),
        ...(input.respectGitignore !== undefined
          ? { respectGitignore: input.respectGitignore }
          : {}),
        ...(input.excludeRules !== undefined ? { excludeRules: input.excludeRules } : {}),
        maxLimit: isWorkbenchApp || principal.kind === 'direct_cli' ? 200 : 48,
      },
    );
    return {
      cwd: authCtx.canonicalRoot,
      items: found.items,
      truncated: found.truncated,
      indexTruncated: found.indexTruncated,
    };
  }

  async searchWorkspaceText(
    rawPrincipal: OpaqueCallerPrincipal,
    input: SearchWorkspaceTextInput & {
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    },
  ) {
    const principal = assertCallerPrincipal(rawPrincipal);
    if (principal.kind !== 'mcp_app' || principal.appScope !== 'workbench') {
      throw new AuthorizationError('AUTH_ROLE_MISMATCH', 'Text search requires a workbench lease.');
    }
    const root = this.resolveAuthorizedWorkbenchWorkspaceRoot(principal, input.cwd, input);
    return searchWorkspaceTextFs(root, input, input.signal);
  }

  async listWorkspaceDirectory(
    rawPrincipal: OpaqueCallerPrincipal,
    input: {
      readonly cwd: string;
      readonly relativePath?: string;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
    },
  ): Promise<ListWorkspaceDirectoryResult> {
    const principal = assertCallerPrincipal(rawPrincipal);
    authorizeGlobalOperation(principal, 'app_browse_workspace_files');
    const canonicalRoot = this.resolveAuthorizedWorkbenchWorkspaceRoot(principal, input.cwd, input);
    return listWorkspaceDirectoryFs({
      canonicalRoot,
      followWorkspaceLinks: true,
      ...(input.relativePath !== undefined ? { relativePath: input.relativePath } : {}),
    });
  }

  async readWorkspaceFile(
    rawPrincipal: OpaqueCallerPrincipal,
    input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly mode?: ReadWorkspaceFileMode;
      readonly offset?: number;
      readonly maxBytes?: number;
      readonly expectedVersion?: string;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
    },
  ): Promise<ReadWorkspaceFileResult> {
    const principal = assertCallerPrincipal(rawPrincipal);
    authorizeGlobalOperation(principal, 'app_browse_workspace_files');
    const canonicalRoot = this.resolveAuthorizedWorkbenchWorkspaceRoot(principal, input.cwd, input);
    return readWorkspaceFileFs({
      canonicalRoot,
      followWorkspaceLinks: true,
      relativePath: input.relativePath,
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.offset !== undefined ? { offset: input.offset } : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      ...(input.expectedVersion !== undefined
        ? { expectedVersion: input.expectedVersion }
        : {}),
    });
  }

  private async resolveCanonicalRelativePathForLock(
    canonicalRoot: string,
    normalizedRel: string,
  ): Promise<string | null> {
    if (!normalizedRel) return null;
    const segs = normalizedRel.split('/');
    // Walk from the deepest segment upward until we find an existing ancestor within `canonicalRoot`,
    // then re-append the non-existent suffix so both existing and newly-created targets through
    // symlinked directories serialize onto the same canonical physical path.
    for (let depth = segs.length; depth >= 1; depth -= 1) {
      const candidate = join(canonicalRoot, ...segs.slice(0, depth));
      try {
        const real = await realpath(candidate);
        if (!isRealpathWithinRoot(real, canonicalRoot)) {
          return null;
        }
        const resolvedBase = toPosixRelPath(relative(canonicalRoot, real));
        const tail = segs.slice(depth).join('/');
        if (resolvedBase && tail) return `${resolvedBase}/${tail}`;
        return resolvedBase || tail || null;
      } catch {
        // Ancestor does not exist yet; step up one segment.
      }
    }
    return null;
  }

  private async withWorkspaceFileLocks<T>(
    canonicalRoot: string,
    relativePaths: readonly string[],
    fn: () => Promise<T>,
    options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<T> {
    if (options?.signal?.aborted) {
      throw new WorkspaceFileError('IO_ERROR', 'Workspace file operation was cancelled.');
    }
    // Expand every path (and its canonical realpath equivalent) to its full ancestor prefix chain
    // so directory renames/deletes and symlink aliases serialize cleanly without deadlocks.
    const rawKeys: string[] = [];
    const addPrefixKeys = (normalized: string): void => {
      if (!normalized) {
        const key = `${canonicalRoot}\0`;
        rawKeys.push(process.platform === 'win32' ? key.toLowerCase() : key);
        return;
      }
      const segs = normalized.split('/');
      let prefix = '';
      for (const seg of segs) {
        prefix = prefix ? `${prefix}/${seg}` : seg;
        const rawKey = `${canonicalRoot}\0${prefix}`;
        rawKeys.push(process.platform === 'win32' ? rawKey.toLowerCase() : rawKey);
      }
    };
    for (const rel of relativePaths) {
      const normalized = normalizeWorkspaceRelativePath(rel);
      addPrefixKeys(normalized);
      if (normalized) {
        const canonicalRel = await this.resolveCanonicalRelativePathForLock(
          canonicalRoot,
          normalized,
        );
        if (canonicalRel && canonicalRel !== normalized) {
          addPrefixKeys(canonicalRel);
        }
      }
    }
    const uniqueSorted = [...new Set(rawKeys)].sort();
    const lockTimeoutMs = options?.timeoutMs ?? 12_000;
    const signal = options?.signal;
    const acquireNext = async (idx: number): Promise<T> => {
      if (idx >= uniqueSorted.length) {
        if (signal?.aborted) {
          throw new WorkspaceFileError('IO_ERROR', 'Workspace file operation was cancelled.');
        }
        return fn();
      }
      const lockKey = uniqueSorted[idx]!;
      const prev = this.workspaceFileWriteLocks.get(lockKey) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const chain = prev.then(() => gate);
      this.workspaceFileWriteLocks.set(lockKey, chain);
      // Clean up the map entry ONLY after `chain` itself settles (i.e. after `prev` has finished
      // AND this waiter's `gate` is released), so timing out or aborting a waiter never deletes
      // the lock while an earlier holder is still inside the critical section.
      void chain.finally(() => {
        if (this.workspaceFileWriteLocks.get(lockKey) === chain) {
          this.workspaceFileWriteLocks.delete(lockKey);
        }
      });

      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        if (signal?.aborted) {
          throw new WorkspaceFileError('IO_ERROR', 'Workspace file operation was cancelled.');
        }
        await Promise.race([
          prev,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(
                new WorkspaceFileError(
                  'IO_ERROR',
                  `Timed out waiting for workspace file lock on "${lockKey}".`,
                ),
              );
            }, lockTimeoutMs);
            timer.unref?.();
            if (signal) {
              onAbort = () => {
                reject(
                  new WorkspaceFileError('IO_ERROR', 'Workspace file operation was cancelled.'),
                );
              };
              signal.addEventListener('abort', onAbort, { once: true });
            }
          }),
        ]);
      } catch (err) {
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        release();
        throw err;
      }
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);

      try {
        return await acquireNext(idx + 1);
      } finally {
        release();
      }
    };
    return acquireNext(0);
  }

  async writeWorkspaceFile(
    rawPrincipal: OpaqueCallerPrincipal,
    input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly content: string;
      readonly expectedSha256?: string;
      readonly force?: boolean;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<WriteWorkspaceFileResult> {
    const principal = assertCallerPrincipal(rawPrincipal);
    authorizeGlobalOperation(principal, 'app_write_workspace_file');
    const canonicalRoot = this.resolveAuthorizedWorkbenchWorkspaceRoot(principal, input.cwd, input);
    return this.withWorkspaceFileLocks(
      canonicalRoot,
      [input.relativePath],
      async () => {
        const written = await writeWorkspaceFileFs({
          canonicalRoot,
          relativePath: input.relativePath,
          content: input.content,
          ...(input.expectedSha256 !== undefined ? { expectedSha256: input.expectedSha256 } : {}),
          ...(input.force !== undefined ? { force: input.force } : {}),
        });
        if (basename(written.relativePath).toLowerCase() === 'skill.md') {
          this.discoveryCache.invalidateSkills(canonicalRoot);
        }
        return written;
      },
      { timeoutMs: 12_000, ...(input.signal ? { signal: input.signal } : {}) },
    );
  }

  async createWorkspaceFile(
    rawPrincipal: OpaqueCallerPrincipal,
    input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly content?: string;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<CreateWorkspaceEntryResult> {
    const principal = assertCallerPrincipal(rawPrincipal);
    authorizeGlobalOperation(principal, 'app_write_workspace_file');
    const canonicalRoot = this.resolveAuthorizedWorkbenchWorkspaceRoot(principal, input.cwd, input);
    return this.withWorkspaceFileLocks(
      canonicalRoot,
      [input.relativePath],
      async () => {
        const created = await createWorkspaceFileFs({
          canonicalRoot,
          relativePath: input.relativePath,
          ...(input.content !== undefined ? { content: input.content } : {}),
        });
        if (basename(created.relativePath).toLowerCase() === 'skill.md') {
          this.discoveryCache.invalidateRoot(canonicalRoot);
        } else {
          this.discoveryCache.invalidateFiles(canonicalRoot);
        }
        return created;
      },
      { timeoutMs: 12_000, ...(input.signal ? { signal: input.signal } : {}) },
    );
  }

  async createWorkspaceDirectory(
    rawPrincipal: OpaqueCallerPrincipal,
    input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<CreateWorkspaceEntryResult> {
    const principal = assertCallerPrincipal(rawPrincipal);
    authorizeGlobalOperation(principal, 'app_write_workspace_file');
    const canonicalRoot = this.resolveAuthorizedWorkbenchWorkspaceRoot(principal, input.cwd, input);
    return this.withWorkspaceFileLocks(
      canonicalRoot,
      [input.relativePath],
      async () => {
        const created = await createWorkspaceDirectoryFs({
          canonicalRoot,
          relativePath: input.relativePath,
        });
        this.discoveryCache.invalidateFiles(canonicalRoot);
        return created;
      },
      { timeoutMs: 12_000, ...(input.signal ? { signal: input.signal } : {}) },
    );
  }

  async renameWorkspaceEntry(
    rawPrincipal: OpaqueCallerPrincipal,
    input: {
      readonly cwd: string;
      readonly oldRelativePath: string;
      readonly newRelativePath: string;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<RenameWorkspaceEntryResult> {
    const principal = assertCallerPrincipal(rawPrincipal);
    authorizeGlobalOperation(principal, 'app_write_workspace_file');
    const canonicalRoot = this.resolveAuthorizedWorkbenchWorkspaceRoot(principal, input.cwd, input);
    return this.withWorkspaceFileLocks(
      canonicalRoot,
      [input.oldRelativePath, input.newRelativePath],
      async () => {
        const renamed = await renameWorkspaceEntryFs({
          canonicalRoot,
          oldRelativePath: input.oldRelativePath,
          newRelativePath: input.newRelativePath,
        });
        this.discoveryCache.invalidateRoot(canonicalRoot);
        if (input.pluginDataDir) {
          const pinsChanged = this.pinnedFilesStore.renamePathPrefix(input.pluginDataDir, {
            workspaceCwd: canonicalRoot,
            oldRelativePath: renamed.oldRelativePath,
            newRelativePath: renamed.newRelativePath,
            kind: renamed.kind,
          });
          if (pinsChanged) {
            const stateRevision = this.bumpStateRevision();
            return {
              ...renamed,
              pinnedFiles: this.listAuthorizedPinnedFiles(principal, input),
              stateRevision,
            };
          }
        }
        return renamed;
      },
      { timeoutMs: 12_000, ...(input.signal ? { signal: input.signal } : {}) },
    );
  }

  async revealWorkspaceEntryInFileManager(
    rawPrincipal: OpaqueCallerPrincipal,
    input: {
      readonly cwd: string;
      readonly relativePath?: string;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
    },
  ): Promise<RevealWorkspaceEntryResult> {
    const principal = assertCallerPrincipal(rawPrincipal);
    authorizeGlobalOperation(principal, 'app_browse_workspace_files');
    const canonicalRoot = this.resolveAuthorizedWorkbenchWorkspaceRoot(principal, input.cwd, input);
    return revealWorkspaceEntryInFileManagerFs({
      canonicalRoot,
      ...(input.relativePath !== undefined ? { relativePath: input.relativePath } : {}),
      hostEnv: detectHostEnvironment(),
    });
  }

  async deleteWorkspaceEntry(
    rawPrincipal: OpaqueCallerPrincipal,
    input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly permanent: boolean;
      readonly linkOnly?: boolean;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<DeleteWorkspaceEntryResult> {
    const principal = assertCallerPrincipal(rawPrincipal);
    authorizeGlobalOperation(principal, 'app_write_workspace_file');
    const canonicalRoot = this.resolveAuthorizedWorkbenchWorkspaceRoot(principal, input.cwd, input);
    return this.withWorkspaceFileLocks(
      canonicalRoot,
      [input.relativePath],
      async () => {
        const deleted = await deleteWorkspaceEntryFs({
          canonicalRoot,
          relativePath: input.relativePath,
          permanent: input.permanent,
          linkOnly: input.linkOnly,
          hostEnv: detectHostEnvironment(),
        });
        this.discoveryCache.invalidateRoot(canonicalRoot);
        if (input.pluginDataDir) {
          const pinsChanged = this.pinnedFilesStore.removePathPrefix(input.pluginDataDir, {
            workspaceCwd: canonicalRoot,
            relativePath: deleted.relativePath,
            kind: deleted.kind,
          });
          if (pinsChanged) {
            const stateRevision = this.bumpStateRevision();
            return {
              ...deleted,
              pinnedFiles: this.listAuthorizedPinnedFiles(principal, input),
              stateRevision,
            };
          }
        }
        return deleted;
      },
      { timeoutMs: 25_000, ...(input.signal ? { signal: input.signal } : {}) },
    );
  }

  async updatePinnedFile(
    rawPrincipal: OpaqueCallerPrincipal,
    input: {
      readonly workspaceCwd: string;
      readonly relativePath: string;
      readonly pinned: boolean;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly pinned: boolean;
    readonly record?: PinnedFileRecord;
    readonly pinnedFiles: readonly PinnedFileRecord[];
    readonly stateRevision: number;
  }> {
    const principal = assertCallerPrincipal(rawPrincipal);
    authorizeGlobalOperation(principal, 'app_manage_pinned_files');

    if (input.pinned) {
      const canonicalRoot = this.resolveAuthorizedWorkbenchWorkspaceRoot(
        principal,
        input.workspaceCwd,
        input,
      );
      let canManageWorkspaces = false;
      try {
        authorizeGlobalOperation(principal, 'app_manage_workspaces');
        canManageWorkspaces = true;
      } catch {
        canManageWorkspaces = false;
      }
      return this.withWorkspaceFileLocks(
        canonicalRoot,
        [input.relativePath],
        async () => {
          const { record, changed } = await this.pinnedFilesStore.pinFile(input.pluginDataDir, {
            canonicalWorkspaceCwd: canonicalRoot,
            relativePath: input.relativePath,
          });
          // Anchor the workspace in WorkspaceRegistryStore (only when principal holds workspace-management
          // permission) so pinning survives hook expiry without granting circular self-authorization
          // to deregistered/hidden workspaces.
          let anchored = false;
          if (canManageWorkspaces) {
            const targetKey = normalizeWorkspaceIdentityKey(canonicalRoot);
            const alreadyRegistered = this.workspaceRegistry
              .listRecords(input.pluginDataDir)
              .some((reg) => normalizeWorkspaceIdentityKey(reg.path) === targetKey);
            if (!alreadyRegistered) {
              this.workspaceRegistry.registerWorkspace(
                input.pluginDataDir,
                canonicalRoot,
                input.callerEnv,
              );
              anchored = true;
            }
          }
          const stateRevision =
            changed || anchored ? this.bumpStateRevision() : this.stateRevision;
          return {
            pinned: true,
            record,
            pinnedFiles: this.listAuthorizedPinnedFiles(principal, input),
            stateRevision,
          };
        },
        { timeoutMs: 12_000, ...(input.signal ? { signal: input.signal } : {}) },
      );
    }

    // Unpinning stays callable even when a workspace was hidden or removed from disk.
    let targetCwd = input.workspaceCwd;
    try {
      targetCwd = canonicalizeExistingDirectory(input.workspaceCwd, input.callerEnv);
    } catch {
      const expanded = expandTildePath(input.workspaceCwd, input.callerEnv);
      targetCwd = resolve(expanded);
    }
    const removedCanonical = this.pinnedFilesStore.unpinFile(input.pluginDataDir, {
      workspaceCwd: targetCwd,
      relativePath: input.relativePath,
    });
    let removedRaw = false;
    if (!removedCanonical && targetCwd !== input.workspaceCwd) {
      removedRaw = this.pinnedFilesStore.unpinFile(input.pluginDataDir, {
        workspaceCwd: input.workspaceCwd,
        relativePath: input.relativePath,
      });
    }
    const stateRevision =
      removedCanonical || removedRaw ? this.bumpStateRevision() : this.stateRevision;
    return {
      pinned: false,
      pinnedFiles: this.listAuthorizedPinnedFiles(principal, input),
      stateRevision,
    };
  }

  async listSlashItems(
    principal: OpaqueCallerPrincipal,
    input: {
      readonly sessionId?: string;
      readonly cwd?: string;
      readonly agentId?: string;
      readonly query?: string;
      readonly defaultWorkspaceCwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
    },
  ): Promise<ListSlashItemsResult> {
    const authCtx = this.resolveAuthorizedDiscoveryContext(principal, input);
    if (!authCtx.canonicalRoot) {
      return {
        commands: authCtx.liveCommands,
        skills: [],
        truncated: false,
      };
    }
    const effectiveAgentId = authCtx.sessionAgentId ?? input.agentId?.trim() ?? undefined;
    const foundSkills = await this.discoveryCache.listSkills({
      canonicalWorkspaceRoot: authCtx.canonicalRoot,
      includeUserSkills: authCtx.includeUserSkills,
      allowExternalWorkspaceSkillSymlinks: authCtx.includeUserSkills,
      ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
      callerEnv: input.callerEnv,
      query: input.query,
    });
    const q = input.query?.trim().toLowerCase() ?? '';
    const mergedSkills = [...foundSkills.skills];
    const seenSkillNames = new Set(mergedSkills.map((sk) => sk.name.toLowerCase()));
    for (const liveSk of authCtx.liveSkills) {
      const skScope = liveSk.scope ?? 'agent';
      if (!authCtx.includeUserSkills && skScope === 'user') continue;
      const key = liveSk.name.toLowerCase();
      if (seenSkillNames.has(key)) continue;
      if (
        q &&
        !key.includes(q) &&
        !(liveSk.description?.toLowerCase().includes(q) ?? false)
      ) {
        continue;
      }
      seenSkillNames.add(key);
      mergedSkills.push({
        name: liveSk.name,
        ...(liveSk.description ? { description: liveSk.description } : {}),
        scope: skScope,
      });
    }
    const filteredCommands = q
      ? authCtx.liveCommands.filter(
          (c) =>
            c.name.toLowerCase().includes(q) ||
            (c.description?.toLowerCase().includes(q) ?? false),
        )
      : authCtx.liveCommands;
    return {
      cwd: authCtx.canonicalRoot,
      commands: filteredCommands,
      skills: mergedSkills,
      truncated: foundSkills.truncated,
    };
  }

  queryWorkbenchSessions(
    principal: OpaqueCallerPrincipal,
    input: QueryWorkbenchSessionsInput = {},
  ): QueryWorkbenchSessionsResult {
    authorizeGlobalOperation(principal, 'app_query_workbench_sessions');

    const includeSubagents = input.includeSubagents ?? true;
    const includeArchived = Boolean(input.includeArchived);
    const searchNeedle = input.searchQuery?.trim().toLowerCase() || '';
    const focusId = input.focusSessionId?.trim() || undefined;
    const singleCwdFilter = input.cwd?.trim()
      ? normalizeWorkspaceIdentityKey(input.cwd)
      : undefined;
    const parsedCursor = decodeWorkbenchKeysetCursor(input.cursor);
    const perGroupLimit = Math.max(
      1,
      Math.min(100, Math.floor(input.limit ?? (singleCwdFilter ? 20 : 5))),
    );

    interface WorkbenchRowCandidate {
      readonly sessionId: string;
      readonly pinned: boolean;
      readonly archived: boolean;
      readonly updatedAt: number;
      readonly cwd: string;
      readonly isRunning: boolean;
      readonly hasPendingAction: boolean;
      readonly live?: LiveLogicalSession;
      readonly header?: PersistedLogicalSessionHeader;
    }

    const compareCandidatesDesc = (a: WorkbenchRowCandidate, b: WorkbenchRowCandidate): number => {
      const ap = a.pinned ? 1 : 0;
      const bp = b.pinned ? 1 : 0;
      if (bp !== ap) return bp - ap;
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      return a.sessionId < b.sessionId ? 1 : a.sessionId > b.sessionId ? -1 : 0;
    };

    const isCandidateAfterCursor = (
      row: WorkbenchRowCandidate,
      cursor: WorkbenchKeysetCursor,
    ): boolean => {
      const rp = row.pinned ? 1 : 0;
      if (rp !== cursor.p) return rp < cursor.p;
      if (row.updatedAt !== cursor.u) return row.updatedAt < cursor.u;
      return row.sessionId < cursor.id;
    };

    const matchesSearchFields = (fields: {
      readonly title?: string;
      readonly label?: string;
      readonly name?: string;
      readonly agentId: string;
      readonly cwd: string;
      readonly sessionId: string;
      readonly lastOutputPreview?: string;
    }): boolean => {
      if (!searchNeedle) return true;
      return (
        Boolean(fields.title?.toLowerCase().includes(searchNeedle)) ||
        Boolean(fields.label?.toLowerCase().includes(searchNeedle)) ||
        Boolean(fields.name?.toLowerCase().includes(searchNeedle)) ||
        fields.agentId.toLowerCase().includes(searchNeedle) ||
        fields.cwd.toLowerCase().includes(searchNeedle) ||
        fields.sessionId.toLowerCase().includes(searchNeedle) ||
        Boolean(fields.lastOutputPreview?.toLowerCase().includes(searchNeedle))
      );
    };

    const materializeSummary = (cand: WorkbenchRowCandidate): SessionSummary =>
      cand.live ? this.toSummary(cand.live, principal) : this.toRetainedSummary(cand.header!, principal);

    const seenIds = new Set<string>();
    const allVisibleActive: WorkbenchRowCandidate[] = [];
    const archivedCandidates: WorkbenchRowCandidate[] = [];
    let archivedCount = 0;

    const considerCandidate = (
      cand: WorkbenchRowCandidate,
      matchedSearch: boolean,
    ): void => {
      if (cand.archived) {
        if (matchedSearch) {
          archivedCount += 1;
          if (includeArchived) {
            archivedCandidates.push(cand);
          }
        }
        return;
      }
      if (!matchedSearch && cand.sessionId !== focusId) {
        return;
      }
      allVisibleActive.push(cand);
    };

    for (const live of this.liveSessions.values()) {
      if (!includeSubagents && live.role === 'subagent') continue;
      if (!canPrincipalViewSessionInList(principal, this.toAuthTarget(live), live.role)) continue;
      seenIds.add(live.sessionId);
      const isRunning =
        live.state === 'running' || live.state === 'starting' || live.state === 'requires_action';
      const hasPendingAction = live.pendingRequests.size > 0 || live.state === 'requires_action';
      considerCandidate(
        {
          sessionId: live.sessionId,
          pinned: Boolean(live.pinned),
          archived: Boolean(live.archived),
          updatedAt: live.updatedAt,
          cwd: live.launchContext.cwd,
          isRunning,
          hasPendingAction,
          live,
        },
        matchesSearchFields({
          title: live.title,
          label: live.label,
          name: live.name,
          agentId: live.pinnedChoices.agentId,
          cwd: live.launchContext.cwd,
          sessionId: live.sessionId,
          lastOutputPreview: live.lastOutputPreview,
        }),
      );
    }

    for (const header of this.retainedStore.listHeaders()) {
      if (seenIds.has(header.sessionId)) continue;
      if (!includeSubagents && header.role === 'subagent') continue;
      if (!canPrincipalViewSessionInList(principal, this.toAuthTarget(header), header.role)) continue;
      considerCandidate(
        {
          sessionId: header.sessionId,
          pinned: Boolean(header.pinned),
          archived: Boolean(header.archived),
          updatedAt: header.updatedAt,
          cwd: header.launchContext.cwd,
          isRunning: false,
          hasPendingAction: false,
          header,
        },
        matchesSearchFields({
          title: header.title,
          label: header.label,
          name: header.name,
          agentId: header.pinnedChoices.agentId,
          cwd: header.launchContext.cwd,
          sessionId: header.sessionId,
          lastOutputPreview: header.lastOutputPreview,
        }),
      );
    }

    const registered = this.workspaceRegistry.listRecords(input.pluginDataDir);
    const registeredByKey = new Map<string, RegisteredWorkspaceRecord>();
    for (const rec of registered) {
      registeredByKey.set(normalizeWorkspaceIdentityKey(rec.path), rec);
    }

    interface GroupBucket {
      readonly key: string;
      readonly cwd: string;
      readonly hidden: boolean;
      readonly registeredUpdatedAt: number;
      readonly candidates: WorkbenchRowCandidate[];
    }
    const buckets = new Map<string, GroupBucket>();

    const ensureBucket = (cwd: string, reg?: RegisteredWorkspaceRecord): GroupBucket => {
      const key = normalizeWorkspaceIdentityKey(cwd);
      let bucket = buckets.get(key);
      if (!bucket) {
        const matchedReg = reg ?? registeredByKey.get(key);
        bucket = {
          key,
          cwd: matchedReg?.path ?? cwd,
          hidden: Boolean(matchedReg?.hidden),
          registeredUpdatedAt: matchedReg?.updatedAt ?? 0,
          candidates: [],
        };
        buckets.set(key, bucket);
      }
      return bucket;
    };

    for (const cand of allVisibleActive) {
      ensureBucket(cand.cwd).candidates.push(cand);
    }

    if (!searchNeedle) {
      for (const rec of registered) {
        if (!rec.hidden) {
          ensureBucket(rec.path, rec);
        }
      }
      if (input.defaultWorkspaceCwd && existsSync(input.defaultWorkspaceCwd)) {
        const key = normalizeWorkspaceIdentityKey(input.defaultWorkspaceCwd);
        if (!registeredByKey.get(key)?.hidden) {
          ensureBucket(input.defaultWorkspaceCwd);
        }
      }
      for (const hookCwd of this.workspaceRegistry.listRecentHookWorkspaceCwds(
        input.pluginDataDir,
      )) {
        const key = normalizeWorkspaceIdentityKey(hookCwd);
        if (!registeredByKey.get(key)?.hidden) {
          ensureBucket(hookCwd);
        }
      }
    }

    const defaultWsKey = input.defaultWorkspaceCwd
      ? normalizeWorkspaceIdentityKey(input.defaultWorkspaceCwd)
      : undefined;

    const sortableGroups: Array<{
      readonly key: string;
      readonly latestAt: number;
      readonly group: WorkbenchWorkspaceGroup;
    }> = [];
    const pinnedCandidates: WorkbenchRowCandidate[] = [];

    for (const [key, bucket] of buckets.entries()) {
      if (singleCwdFilter && key !== singleCwdFilter) continue;

      let runningCount = 0;
      let pendingActionCount = 0;
      let containsFocusedSession = false;
      for (const c of bucket.candidates) {
        if (c.isRunning) runningCount += 1;
        if (c.hasPendingAction) pendingActionCount += 1;
        if (focusId && c.sessionId === focusId) containsFocusedSession = true;
      }

      if (
        bucket.hidden &&
        runningCount === 0 &&
        pendingActionCount === 0 &&
        !containsFocusedSession &&
        !searchNeedle &&
        !singleCwdFilter
      ) {
        continue;
      }

      for (const c of bucket.candidates) {
        if (c.pinned && !c.archived) {
          pinnedCandidates.push(c);
        }
      }

      bucket.candidates.sort(compareCandidatesDesc);
      const afterCursor = parsedCursor
        ? bucket.candidates.filter((row) => isCandidateAfterCursor(row, parsedCursor))
        : bucket.candidates;
      // Materialize full SessionSummary + allowedActions ONLY for the paginated slice!
      const pageSlice = afterCursor.slice(0, perGroupLimit).map(materializeSummary);
      const hasMore = afterCursor.length > pageSlice.length;
      const lastInSlice = pageSlice.at(-1);
      const latestAt = Math.max(
        bucket.registeredUpdatedAt,
        bucket.candidates[0]?.updatedAt ?? 0,
      );

      sortableGroups.push({
        key,
        latestAt,
        group: {
          cwd: bucket.cwd,
          ...(bucket.hidden ? { hidden: true } : {}),
          sessionCount: bucket.candidates.length,
          runningCount,
          pendingActionCount,
          sessions: pageSlice,
          ...(hasMore && lastInSlice
            ? { hasMore: true, nextCursor: encodeWorkbenchKeysetCursor(lastInSlice) }
            : {}),
        },
      });
    }

    sortableGroups.sort((a, b) => {
      if (defaultWsKey) {
        const aIsDef = a.key === defaultWsKey ? 1 : 0;
        const bIsDef = b.key === defaultWsKey ? 1 : 0;
        if (bIsDef !== aIsDef) return bIsDef - aIsDef;
      }
      if (b.latestAt !== a.latestAt) return b.latestAt - a.latestAt;
      return a.group.cwd.localeCompare(b.group.cwd);
    });

    const workspaceGroups = sortableGroups.map((entry) => entry.group);
    const archivedSessions = includeArchived
      ? archivedCandidates.sort(compareCandidatesDesc).map(materializeSummary)
      : undefined;

    // Unpaginated projection of pinned sessions derived from the exact same visible filtered buckets.
    pinnedCandidates.sort(compareCandidatesDesc);
    const pinnedSessions = pinnedCandidates.map(materializeSummary);

    const allPinnedFiles = this.listAuthorizedPinnedFiles(principal, {
      ...(input.defaultWorkspaceCwd ? { defaultWorkspaceCwd: input.defaultWorkspaceCwd } : {}),
      ...(input.pluginDataDir ? { pluginDataDir: input.pluginDataDir } : {}),
      ...(input.callerEnv ? { callerEnv: input.callerEnv } : {}),
    });
    const pinnedFiles = searchNeedle
      ? allPinnedFiles.filter(
          (f) =>
            f.name.toLowerCase().includes(searchNeedle) ||
            f.relativePath.toLowerCase().includes(searchNeedle) ||
            f.workspaceCwd.toLowerCase().includes(searchNeedle),
        )
      : allPinnedFiles;

    return {
      daemonInstanceId: this.daemonInstanceId,
      stateRevision: this.stateRevision,
      ...(input.conversationWorkspaceCwd
        ? { conversationWorkspaceCwd: input.conversationWorkspaceCwd }
        : {}),
      workspaceGroups,
      pinnedSessions,
      pinnedFiles,
      archivedCount,
      ...(includeArchived ? { archivedSessions } : {}),
    };
  }

  async getWorkbenchState(
    principal: OpaqueCallerPrincipal,
    input: GetWorkbenchStateInput = {},
  ): Promise<WorkbenchPanelSnapshot> {
    authorizeGlobalOperation(principal, 'app_get_workbench_state');
    const ownerConversationId = getPrincipalOwnerId(principal);
    const entrypoint: WorkbenchEntrypoint = input.entrypoint ?? (ownerConversationId ? 'aux_pane' : 'global');
    const focusedSessionId =
      input.focusSessionId ??
      (ownerConversationId ? this.getFocusedSessionId(ownerConversationId) : undefined);

    const queried = this.queryWorkbenchSessions(principal, {
      includeSubagents: input.includeSubagents,
      includeArchived: false,
      focusSessionId: focusedSessionId,
      defaultWorkspaceCwd: input.defaultWorkspaceCwd,
      pluginDataDir: input.pluginDataDir,
      callerEnv: input.callerEnv,
    });

    const resolvedDefaultCwd =
      input.defaultWorkspaceCwd ?? queried.workspaceGroups[0]?.cwd;

    const prefsBundle = await this.panelService.resolveWorkbenchPreferencesBundle({
      ownerConversationId,
      agentId: input.agentId,
      cwd: resolvedDefaultCwd,
      pluginDataDir: input.pluginDataDir,
      callerEnv: input.callerEnv,
      ...(input.knownAgents ? { knownAgents: input.knownAgents } : {}),
    });

    const visibleWorkspaces = this.workspaceRegistry
      .listRecords(input.pluginDataDir)
      .filter((w) => !w.hidden);

    return {
      scopeMode: 'workbench',
      protocolVersion: 2,
      daemonInstanceId: this.daemonInstanceId,
      stateRevision: queried.stateRevision,
      entrypoint,
      ...(ownerConversationId ? { ownerConversationId } : {}),
      ...(resolvedDefaultCwd ? { defaultWorkspaceCwd: resolvedDefaultCwd } : {}),
      ...(input.conversationWorkspaceCwd
        ? { conversationWorkspaceCwd: input.conversationWorkspaceCwd }
        : {}),
      ...(focusedSessionId ? { focusedSessionId } : {}),
      globalConfigPath: prefsBundle.globalConfigPath,
      globalConfigFileUri: prefsBundle.globalConfigFileUri,
      ...(prefsBundle.configError ? { configError: prefsBundle.configError } : {}),
      workspaces: visibleWorkspaces,
      workspaceGroups: queried.workspaceGroups,
      pinnedSessions: queried.pinnedSessions,
      pinnedFiles: queried.pinnedFiles,
      archivedSessionCount: queried.archivedCount ?? 0,
      agents: prefsBundle.agents,
      activeAgentId: prefsBundle.activeAgentId,
      catalog: prefsBundle.catalog,
      effectiveGlobal: prefsBundle.effectiveGlobal,
      effectiveSubagent: prefsBundle.effectiveSubagent,
      preferences: prefsBundle.preferences,
      ...(input.mainContextPreview ? { mainContextPreview: input.mainContextPreview } : {}),
      supportsRecycleBin: detectHostEnvironment().platform === 'win32',
    };
  }

  // Forward panel service operations with principal enforcement
  async setGlobalPreferences(
    principal: OpaqueCallerPrincipal,
    patch: GlobalPreferencesPatch,
    options?: {
      readonly entrypoint?: WorkbenchEntrypoint;
      readonly agentId?: string;
      readonly cwd?: string;
      readonly includeSubagents?: boolean;
      readonly mainContextPreview?: ContextSeedPreview;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
    },
  ): Promise<WorkbenchPanelSnapshot> {
    const res = await this.panelService.setGlobalPreferences(principal, patch, options);
    this.bumpStateRevision();
    return this.getWorkbenchState(principal, {
      ...(options?.entrypoint ? { entrypoint: options.entrypoint } : {}),
      ...(options?.cwd ? { defaultWorkspaceCwd: options.cwd } : {}),
      ...(options?.agentId ? { agentId: options.agentId } : {}),
      ...(options?.includeSubagents !== undefined
        ? { includeSubagents: options.includeSubagents }
        : {}),
      ...(options?.mainContextPreview
        ? { mainContextPreview: options.mainContextPreview }
        : {}),
      ...(options?.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
      ...(options?.callerEnv ? { callerEnv: options.callerEnv } : {}),
      ...(res.knownAgents ? { knownAgents: res.knownAgents } : {}),
    });
  }

  probeCatalog(
    principal: OpaqueCallerPrincipal,
    options: {
      readonly agentId: string;
      readonly cwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly force?: boolean;
    },
  ): Promise<TargetModelCatalog> {
    return this.panelService.probeCatalog(principal, options);
  }

  private getAuthorizedLiveSession(
    principal: OpaqueCallerPrincipal,
    rawSessionId: string,
    operation: Parameters<typeof authorizeSessionOperation>[2],
  ): LiveLogicalSession {
    const ownerId = getPrincipalOwnerId(principal);
    const sessionId = this.resolveSessionIdOrAlias(rawSessionId, ownerId);
    const live = this.liveSessions.get(sessionId);
    if (!live) {
      throw new Error(`Session "${rawSessionId}" is not active in memory.`);
    }
    authorizeSessionOperation(principal, this.toAuthTarget(live), operation);
    return live;
  }

  private getOrHydrateAuthorizedSession(
    principal: OpaqueCallerPrincipal,
    rawSessionId: string,
    expectedRole: SessionRole | undefined,
    operation: Parameters<typeof authorizeSessionOperation>[2],
    callerEnv?: Readonly<Record<string, string>>,
    pluginDataDir?: string,
  ): LiveLogicalSession {
    const ownerId = getPrincipalOwnerId(principal);
    const sessionId = this.resolveSessionIdOrAlias(rawSessionId, ownerId, expectedRole);
    const live = this.liveSessions.get(sessionId);
    if (live) {
      if (expectedRole && live.role !== expectedRole) {
        throw new AuthorizationError(
          'AUTH_ROLE_MISMATCH',
          `Session "${sessionId}" has role "${live.role}", expected "${expectedRole}".`,
        );
      }
      authorizeSessionOperation(principal, this.toAuthTarget(live), operation);
      return live;
    }

    const header = this.retainedStore.getHeader(sessionId);
    if (!header) {
      throw new Error(`Session "${rawSessionId}" not found (expired or closed).`);
    }
    if (expectedRole && header.role !== expectedRole) {
      throw new AuthorizationError(
        'AUTH_ROLE_MISMATCH',
        `Session "${sessionId}" has role "${header.role}", expected "${expectedRole}".`,
      );
    }
    authorizeSessionOperation(principal, this.toAuthTarget(header), operation);
    return this.hydrateRetainedIntoLiveSession(header, callerEnv, pluginDataDir);
  }

  private hasUnexpiredUnreadEphemeralOutput(
    s: LiveLogicalSession,
    now: number,
  ): boolean {
    if (s.retainTranscripts || !s.lastTurnId || s.lastCollectedTurnId === s.lastTurnId) {
      return false;
    }
    const anchor = s.lastTurnSettledAt ?? s.updatedAt;
    const graceMs = Math.max(s.idleTtlMs, UNCOLLECTED_EPHEMERAL_RAM_GRACE_MS);
    return now - anchor < graceMs;
  }

  async reapIdleSessions(now = Date.now()): Promise<void> {
    if (this.closed || this.reapInFlight) return;
    this.reapInFlight = true;
    try {
      this.retainedStore.reapExpired(now);

      for (const s of [...this.liveSessions.values()]) {
        if (
          s.state === 'running' ||
          s.state === 'starting' ||
          s.state === 'requires_action' ||
          s.pendingRequests.size > 0 ||
          Boolean(s.closePromise)
        ) {
          continue;
        }
        const effectiveTtl = s.keepOpen
          ? s.idleTtlMs
          : Math.min(s.idleTtlMs, this.ephemeralIdleLingerMs);

        if (s.handle && now - s.updatedAt >= effectiveTtl) {
          await this.finalizeClose(s);
        }

        if (
          s.state === 'idle' &&
          !s.handle &&
          s.turnCount === 0 &&
          !s.nativeSessionId &&
          now - s.updatedAt >= effectiveTtl
        ) {
          this.liveSessions.delete(s.sessionId);
          continue;
        }

        if (!s.handle && (s.state === 'closed' || s.state === 'failed')) {
          if (!this.hasUnexpiredUnreadEphemeralOutput(s, now) && now - s.updatedAt >= 60_000) {
            this.liveSessions.delete(s.sessionId);
          }
        }
      }

      const hasUncollectedRamBuffer = [...this.liveSessions.values()].some((s) =>
        this.hasUnexpiredUnreadEphemeralOutput(s, now),
      );

      if (
        this.activeHandleCount() === 0 &&
        this.panelService.activeProbeCount === 0 &&
        !hasUncollectedRamBuffer &&
        ![...this.liveSessions.values()].some(
          (s) =>
            s.state === 'running' ||
            s.state === 'starting' ||
            s.state === 'requires_action' ||
            s.pendingRequests.size > 0,
        ) &&
        now - this.lastActivityAt >= this.daemonIdleTtlMs
      ) {
        this.options.onIdleEmpty?.();
      }
    } finally {
      this.reapInFlight = false;
    }
  }

  disposeAll(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.closed = true;
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = undefined;
    }
    this.disposePromise = (async () => {
      await Promise.all([...this.liveSessions.values()].map((s) => this.finalizeClose(s)));
      this.liveSessions.clear();
    })();
    return this.disposePromise;
  }

  async closeAll(): Promise<void> {
    await this.disposeAll();
  }
}

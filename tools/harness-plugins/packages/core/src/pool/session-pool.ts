import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveEffectiveSessionChoices } from '../catalog/choice-resolver.js';
import {
  DEFAULT_SUBAGENT_CONFIG,
  loadHarnessPluginConfig,
  type GlobalPreferencesPatch,
  type SubagentGlobalConfig,
} from '../config.js';
import {
  DAEMON_STORE_SCHEMA_VERSION,
  ensureDaemonStateDir,
  resolveDaemonPaths,
  type DaemonPaths,
} from '../daemon/protocol.js';
import {
  assertCancelScope,
  assertEffortIdentifier,
  assertOnApprovalRequest,
  assertPermissionTier,
  assertRuntimePreference,
  assertSessionAliasName,
  assertTurnIntent,
  canonicalizeAllowedRoots,
  canonicalizePathWithAncestor,
  evaluatePermissionPolicy,
  TIER_RANK,
  truncateUtf8Safe,
} from '../permissions/policy.js';
import {
  isChooserGuardRequest,
  isExactUuid,
  parseSessionIdFromStubOrUri,
  slicePreservingSurrogates,
} from '../pure/contracts.js';
import { captureCallerConfigEnv, captureSanitizedCallerEnv } from '../process/env.js';
import {
  CatalogCacheStore,
  ConversationDefaultsStore,
  type ConversationDefaultsPatch,
} from '../state/panel-stores.js';
import {
  compactEventsWithGapMarkers,
  DEFAULT_TRANSCRIPT_TURNS_LIMIT,
  isAuthorizedSessionPrincipal,
  MAX_INLINE_TRANSCRIPT_TURN_OUTPUT_BYTES,
  MAX_RETAINED_EVENTS_BYTES,
  MAX_RETAINED_TURN_OUTPUT_BYTES,
  RetainedTranscriptStore,
  unlinkSessionRoutingStub,
  writeSessionRoutingStub,
  type RetainedSessionRecord,
} from '../state/retained-transcripts.js';
import type {
  CancelScope,
  ConversationPanelSnapshot,
  DriverOpenSpec,
  DriverSessionHandle,
  DriverSessionSink,
  EffectiveSessionChoices,
  ElicitationAnswerValue,
  ElicitationSchemaField,
  GlobalPanelSnapshot,
  HydratedNativeTurn,
  NativeSessionListPage,
  NativeSessionSummary,
  OmittedPendingRequestSummary,
  OnApprovalRequest,
  PendingActionRequest,
  PendingActionResolution,
  PermissionTier,
  ReadTranscriptRequestOptions,
  ReadTranscriptResult,
  ResolvedRuntime,
  RuntimePreference,
  SessionEvent,
  SessionEventPayload,
  SessionState,
  SessionSummary,
  StopReason,
  SubagentDriver,
  TargetDescriptor,
  TargetModelCatalog,
  TranscriptTurnRecord,
  TurnIntent,
  WaitSnapshot,
} from '../types.js';
import {
  PanelStateService,
  resolveCallerScopedConfigPath,
  resolveDefaultTargetFromList,
  type IdleDefaultsApplyOutcome,
} from './panel-state-service.js';

export { isChooserGuardRequest };

export const DEFAULT_HOST_WAIT_MS = 90_000;
export const DEFAULT_UI_FIRST_WAIT_MS = 2_500;
export const MAX_HOST_WAIT_MS = 150_000;
export const EPHEMERAL_IDLE_LINGER_MS = 3 * 60_000;
export const MAX_INLINE_OUTPUT_CHARS = 262_144;
export const MAX_INLINE_OUTPUT_BYTES = 16 * 1024;
export const MAX_SNAPSHOT_IPC_BYTES = 24 * 1024;
export const MAX_DETAILED_PENDING_REQUESTS = 8;
const MAX_OMITTED_PENDING_DIRECTORY = 48;
const MAX_STORED_PROMPT_BYTES = 32 * 1024;
const MAX_LIVE_TURN_HISTORY = 64;
const MAX_UNRETAINED_LIVE_OUTPUT_TURNS = 8;
const MAX_UNRETAINED_LIVE_OUTPUT_BYTES = 4 * 1024 * 1024;

const MAX_EVENT_RING_SIZE = 2_000;
const MAX_EVENT_RING_BYTES = 2 * 1024 * 1024;
const MAX_SINGLE_DELTA_RING_CHARS = 256 * 1024;
const MAX_TOOL_OUTPUT_DELTA_RING_CHARS = 8 * 1024;
const MAX_DETAILS_PREVIEW_CHARS = 4_096;
const MAX_MULTI_PENDING_DETAILS_BYTES = 1_024;
const MAX_STORED_RAW_DETAILS_CHARS = 4 * 1024 * 1024;
const RING_COMPACT_THRESHOLD = 256;
const DELTA_COALESCE_WINDOW_MS = 50;
const PREVIEW_MAX_CHARS = 200;
const LIVE_STREAM_TAIL_CHARS = 512;
const CLOSED_RETENTION_MS = 60_000;
const FOCUS_SESSION_TTL_MS = 120_000;
const WAKE_CLAIM_LEASE_MS = 15_000;
const MAX_RESOLVED_REQUEST_LEDGER = 256;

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

async function waitOnPromiseBounded(promise: Promise<unknown>, maxMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, maxMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function summarizeSchemaProperty(
  fieldId: string,
  propRaw: unknown,
  isRequired: boolean,
): string {
  const prop =
    propRaw && typeof propRaw === 'object' && !Array.isArray(propRaw)
      ? (propRaw as Record<string, unknown>)
      : {};
  const rawType =
    typeof prop.type === 'string'
      ? prop.type
      : Array.isArray(prop.type)
        ? prop.type.join('|')
        : 'any';
  const itemType =
    rawType === 'array' &&
    prop.items &&
    typeof prop.items === 'object' &&
    typeof (prop.items as { type?: unknown }).type === 'string'
      ? `${String((prop.items as { type: string }).type)}[]`
      : rawType;

  const constraints: string[] = [itemType, ...(isRequired ? ['required'] : ['optional'])];
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    constraints.push(`enum=${JSON.stringify(prop.enum)}`);
  } else if (Array.isArray(prop.oneOf) && prop.oneOf.length > 0) {
    const choices = prop.oneOf
      .map((entry: unknown) => {
        if (!entry || typeof entry !== 'object') return undefined;
        const rec = entry as Record<string, unknown>;
        return rec.const !== undefined
          ? JSON.stringify(rec.const)
          : typeof rec.title === 'string'
            ? rec.title
            : undefined;
      })
      .filter((x): x is string => Boolean(x));
    if (choices.length > 0) {
      constraints.push(`choices=[${choices.join(', ')}]`);
    }
  }
  if (
    prop.items &&
    typeof prop.items === 'object' &&
    Array.isArray((prop.items as { enum?: unknown }).enum)
  ) {
    constraints.push(`itemEnum=${JSON.stringify((prop.items as { enum: unknown[] }).enum)}`);
  }
  for (const boundKey of [
    'minimum',
    'maximum',
    'minLength',
    'maxLength',
    'pattern',
    'format',
    'default',
  ]) {
    if (prop[boundKey] !== undefined) {
      constraints.push(`${boundKey}=${JSON.stringify(prop[boundKey])}`);
    }
  }

  const label =
    typeof prop.title === 'string' && prop.title.trim().length > 0
      ? prop.title.trim()
      : typeof prop.description === 'string' && prop.description.trim().length > 0
        ? prop.description.replace(/\s+/g, ' ').trim().slice(0, 120)
        : '';

  return `field [${fieldId}] (${constraints.join(', ')})${label ? `: ${label}` : ''}`;
}

export function extractElicitationSchemaFields(
  details: Record<string, unknown> | undefined,
): ElicitationSchemaField[] {
  if (!details) return [];
  const candidate = details.requestedSchema ?? details.schema;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return [];
  const schema = candidate as Record<string, unknown>;
  const props =
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : undefined;
  if (!props) return [];

  const requiredSet = new Set<string>(
    Array.isArray(schema.required)
      ? schema.required.filter((x): x is string => typeof x === 'string')
      : [],
  );

  const entries = Object.entries(props);
  entries.sort(([a], [b]) => Number(requiredSet.has(b)) - Number(requiredSet.has(a)));

  return entries.map(([fieldId, propRaw]): ElicitationSchemaField => {
    const prop =
      propRaw && typeof propRaw === 'object' && !Array.isArray(propRaw)
        ? (propRaw as Record<string, unknown>)
        : {};
    const rawType = typeof prop.type === 'string' ? prop.type : '';
    const isStringArray =
      rawType === 'array' &&
      prop.items &&
      typeof prop.items === 'object' &&
      (prop.items as { type?: unknown }).type === 'string';

    const type: ElicitationSchemaField['type'] =
      rawType === 'boolean'
        ? 'boolean'
        : rawType === 'integer'
          ? 'integer'
          : rawType === 'number'
            ? 'number'
            : isStringArray
              ? 'string_array'
              : 'string';

    let enumValues: string[] | undefined;
    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      enumValues = prop.enum.map((x) => String(x));
    } else if (Array.isArray(prop.oneOf) && prop.oneOf.length > 0) {
      const choices = prop.oneOf
        .map((entry: unknown) => {
          if (!entry || typeof entry !== 'object') return undefined;
          const rec = entry as Record<string, unknown>;
          return rec.const !== undefined ? String(rec.const) : undefined;
        })
        .filter((x): x is string => x !== undefined);
      if (choices.length > 0) enumValues = choices;
    }

    let itemEnumValues: string[] | undefined;
    if (
      prop.items &&
      typeof prop.items === 'object' &&
      Array.isArray((prop.items as { enum?: unknown }).enum)
    ) {
      itemEnumValues = (prop.items as { enum: unknown[] }).enum.map((x) => String(x));
    }

    let defaultValue: ElicitationAnswerValue | undefined;
    const def = prop.default;
    if (typeof def === 'string' || typeof def === 'number' || typeof def === 'boolean') {
      defaultValue = def;
    } else if (Array.isArray(def) && def.every((x) => typeof x === 'string')) {
      defaultValue = [...def];
    }

    const title =
      typeof prop.title === 'string' && prop.title.trim().length > 0
        ? prop.title.trim()
        : undefined;
    const description =
      typeof prop.description === 'string' && prop.description.trim().length > 0
        ? prop.description.replace(/\s+/g, ' ').trim().slice(0, 160)
        : undefined;

    return {
      id: fieldId,
      type,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      required: requiredSet.has(fieldId),
      ...(enumValues ? { enumValues } : {}),
      ...(itemEnumValues ? { itemEnumValues } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    };
  });
}

export function extractElicitationSchemaLines(
  details: Record<string, unknown> | undefined,
): string[] {
  if (!details) return [];
  const candidate = details.requestedSchema ?? details.schema;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return [];
  const schema = candidate as Record<string, unknown>;
  const props =
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : undefined;
  if (!props) return [];

  const requiredSet = new Set<string>(
    Array.isArray(schema.required)
      ? schema.required.filter((x): x is string => typeof x === 'string')
      : [],
  );

  const entries = Object.entries(props);
  entries.sort(([a], [b]) => Number(requiredSet.has(b)) - Number(requiredSet.has(a)));
  return entries.map(([fieldId, propRaw]) =>
    summarizeSchemaProperty(fieldId, propRaw, requiredSet.has(fieldId)),
  );
}

function formatBoundedActionDetails(details: Record<string, unknown> | undefined): {
  readonly schemaSummary?: readonly string[];
  readonly schemaFields?: readonly ElicitationSchemaField[];
  readonly detailsPreview?: string;
  readonly detailsTruncated?: boolean;
  readonly detailsTotalChars?: number;
  readonly rawDetailsJson?: string;
} {
  if (!details || Object.keys(details).length === 0) {
    return {};
  }
  const schemaSummary = extractElicitationSchemaLines(details);
  const schemaFields = extractElicitationSchemaFields(details);
  let serialized = '';
  try {
    serialized = JSON.stringify(details, null, 2);
  } catch {
    serialized = String(details);
  }
  if (!serialized) {
    return {
      ...(schemaSummary.length > 0 ? { schemaSummary } : {}),
      ...(schemaFields.length > 0 ? { schemaFields } : {}),
    };
  }
  const totalChars = serialized.length;
  const storedRaw =
    serialized.length <= MAX_STORED_RAW_DETAILS_CHARS
      ? serialized
      : slicePreservingSurrogates(serialized, 0, MAX_STORED_RAW_DETAILS_CHARS);
  const preview =
    serialized.length <= MAX_DETAILS_PREVIEW_CHARS
      ? serialized
      : slicePreservingSurrogates(serialized, 0, MAX_DETAILS_PREVIEW_CHARS);
  const truncated = preview.length < totalChars;
  return {
    ...(schemaSummary.length > 0 ? { schemaSummary } : {}),
    ...(schemaFields.length > 0 ? { schemaFields } : {}),
    detailsPreview: preview,
    ...(truncated ? { detailsTruncated: true } : {}),
    detailsTotalChars: totalChars,
    rawDetailsJson: storedRaw,
  };
}

interface PendingActionEntry {
  readonly request: PendingActionRequest;
  readonly deferred: Deferred<PendingActionResolution>;
  readonly providerRequestKey?: string;
  readonly rawDetailsJson?: string;
  readonly verifyPaths?: readonly string[];
}

interface RingSlot {
  readonly event: SessionEvent;
  readonly bytes: number;
}

interface ManagedSession {
  readonly sessionId: string;
  readonly name: string;
  readonly driver: SubagentDriver;
  readonly cwd: string;
  readonly additionalDirectories: readonly string[];
  readonly canonicalRoots: readonly string[];
  permissionTier: PermissionTier;
  maxPermissionTier: PermissionTier;
  currentModel?: string;
  currentEffort?: string;
  readonly idleTtlMs: number;
  keepOpen: boolean;
  retainTranscripts: boolean;
  activeTurnApprovalPolicy: OnApprovalRequest;
  currentTurnAutoDeniedCount: number;
  lastMcpDeliveredTurnId?: string;
  detachedWakeTurnId?: string;
  uncollectedPagedOutput: boolean;
  firstDeliveredAt?: number;
  readonly viewToken: string;
  readonly waitToken: string;
  readonly label?: string;
  readonly ownerConversationId?: string;
  readonly authorizedWorkerIds: Set<string>;
  transcriptFileUri?: string;
  activeTurnWorkerId?: string;
  activeTurnId?: string;
  lastTurnId?: string;
  readonly pluginDataDir?: string;
  configEnv: Readonly<Record<string, string>>;
  targetId: string;
  nativeSessionId: string;
  resolvedRuntime?: ResolvedRuntime;
  capabilities: { readonly steer: boolean; readonly resume: boolean };
  handle?: DriverSessionHandle;
  startupAbort?: AbortController;
  startupInterrupted: boolean;
  state: SessionState;
  turnCount: number;
  ring: Array<RingSlot | undefined>;
  ringHead: number;
  eventBytes: number;
  nextSeq: number;
  lastObservedSeq: number;
  lastCoalescedAt: number;
  readonly pendingRequests: Map<string, PendingActionEntry>;
  readonly resolvedRequestIds: Set<string>;
  readonly rememberedScopes: Set<string>;
  readonly turnHistory: Map<string, TranscriptTurnRecord>;
  readonly turnOutputs: Map<string, string>;
  readonly persistedTurnIds: Set<string>;
  activeTurnAbort?: AbortController;
  currentTurnSettled: boolean;
  activeMcpWaiters: number;
  liveStreamTail: string;
  currentTurnOutput?: string;
  currentTurnStopReason?: StopReason;
  currentTurnDiagnostic?: string;
  lastOutputPreview?: string;
  lastStopReason?: StopReason;
  lastDiagnostic?: string;
  historyEpoch: number;
  readonly createdAt: number;
  updatedAt: number;
  lifecycleTail: Promise<void>;
  persistenceTail: Promise<void>;
  closePromise?: Promise<SessionSummary>;
  readonly waiters: Set<() => void>;
}

export interface RunSessionInput {
  readonly driver: string;
  readonly prompt: string;
  readonly cwd: string;
  readonly additionalDirectories?: readonly string[];
  readonly target?: string;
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
  readonly callerOwnerId?: string;
  readonly workerConversationId?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly pluginDataDir?: string;
  readonly startupTimeoutMs?: number;
  readonly waitMs?: number;
  readonly waitSignal?: AbortSignal;
}

export interface ResumeSessionInput {
  readonly sessionId: string;
  readonly prompt: string;
  readonly permissionTier?: PermissionTier;
  readonly intent?: TurnIntent;
  readonly onApprovalRequest?: OnApprovalRequest;
  readonly keepOpen?: boolean;
  readonly model?: string;
  readonly effort?: string;
  readonly origin?: 'parent' | 'worker' | 'user_resume';
  readonly callerOwnerId?: string;
  readonly workerConversationId?: string;
  readonly configEnv?: Readonly<Record<string, string>>;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly pluginDataDir?: string;
  readonly expectedDriver?: string;
  readonly waitMs?: number;
  readonly waitSignal?: AbortSignal;
}

export interface ListNativeSessionsInput {
  readonly driver: string;
  readonly target?: string;
  readonly cwd?: string;
  readonly cursor?: string;
  readonly callerOwnerId?: string;
  readonly pluginDataDir?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface ImportNativeSessionInput {
  readonly driver: string;
  readonly nativeSessionId: string;
  readonly cwd: string;
  readonly target?: string;
  readonly name?: string;
  readonly label?: string;
  readonly runtime?: RuntimePreference;
  readonly permissionTier?: PermissionTier;
  readonly callerOwnerId?: string;
  readonly pluginDataDir?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface RespondSessionInput {
  readonly sessionId: string;
  readonly requestId?: string;
  readonly requestIds?: readonly string[];
  readonly resolution: PendingActionResolution;
  readonly origin?: 'mcp' | 'ui';
  readonly callerOwnerId?: string;
  readonly expectedDriver?: string;
  readonly waitMs?: number;
  readonly waitSignal?: AbortSignal;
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
  readonly daemonPaths?: DaemonPaths;
  readonly globalConfigPath?: string;
  readonly onIdleEmpty?: () => void;
  readonly reaperIntervalMs?: number;
  readonly sessionIdleTtlMs?: number;
  readonly ephemeralIdleLingerMs?: number;
  readonly daemonIdleTtlMs?: number;
  readonly maxActiveSessions?: number;
}

function estimateEventBytes(payload: SessionEventPayload): number {
  switch (payload.type) {
    case 'text_delta':
    case 'thought_delta':
    case 'status_note':
      return payload.text.length * 2 + 48;
    case 'turn_completed':
      return (
        payload.finalText.length * 2 +
        (payload.diagnostic ? payload.diagnostic.length * 2 : 0) +
        80
      );
    case 'tool_call':
      return (
        payload.title.length * 2 +
        (payload.outputDelta ? payload.outputDelta.length * 2 : 0) +
        (payload.outputSnapshot ? payload.outputSnapshot.length * 2 : 0) +
        (payload.locations ? payload.locations.reduce((n, s) => n + s.length * 2, 0) : 0) +
        96
      );
    case 'action_required':
      return (payload.requestId.length + payload.kind.length + payload.title.length) * 2 + 64;
    case 'plan_updated':
      return (
        payload.entries.reduce((n, e) => n + e.content.length * 2 + e.status.length + 16, 0) + 64
      );
    default:
      return 96;
  }
}

function capDeltaPayloadForRing(payload: SessionEventPayload): SessionEventPayload {
  if (
    payload.type === 'text_delta' ||
    payload.type === 'thought_delta' ||
    payload.type === 'status_note'
  ) {
    if (payload.text.length <= MAX_SINGLE_DELTA_RING_CHARS) {
      return payload;
    }
    return {
      ...payload,
      text: `${slicePreservingSurrogates(payload.text, 0, MAX_SINGLE_DELTA_RING_CHARS)}... [truncated in event ring]`,
    };
  }
  if (payload.type === 'tool_call') {
    let nextPayload = payload;
    if (
      nextPayload.outputDelta !== undefined &&
      nextPayload.outputDelta.length > MAX_TOOL_OUTPUT_DELTA_RING_CHARS
    ) {
      const tail = slicePreservingSurrogates(
        nextPayload.outputDelta,
        nextPayload.outputDelta.length - MAX_TOOL_OUTPUT_DELTA_RING_CHARS,
        MAX_TOOL_OUTPUT_DELTA_RING_CHARS,
      );
      nextPayload = { ...nextPayload, outputDelta: `... [truncated] ${tail}` };
    }
    if (
      nextPayload.outputSnapshot !== undefined &&
      nextPayload.outputSnapshot.length > MAX_TOOL_OUTPUT_DELTA_RING_CHARS
    ) {
      const tail = slicePreservingSurrogates(
        nextPayload.outputSnapshot,
        nextPayload.outputSnapshot.length - MAX_TOOL_OUTPUT_DELTA_RING_CHARS,
        MAX_TOOL_OUTPUT_DELTA_RING_CHARS,
      );
      nextPayload = { ...nextPayload, outputSnapshot: `... [truncated] ${tail}` };
    }
    return nextPayload;
  }
  return payload;
}

function makePreview(text: string | undefined): string | undefined {
  if (!text) return undefined;
  let out = '';
  let pendingSpace = false;
  const len = text.length;

  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    const isWs =
      c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12 || c === 0x00a0;
    if (isWs) {
      if (out.length > 0) {
        pendingSpace = true;
      }
      continue;
    }

    if (pendingSpace) {
      if (out.length >= PREVIEW_MAX_CHARS) {
        return `${slicePreservingSurrogates(out, 0, PREVIEW_MAX_CHARS)}...`;
      }
      out += ' ';
      pendingSpace = false;
    }

    if (isHighSurrogate(c) && i + 1 < len && isLowSurrogate(text.charCodeAt(i + 1))) {
      if (out.length + 2 > PREVIEW_MAX_CHARS) {
        return `${slicePreservingSurrogates(out, 0, PREVIEW_MAX_CHARS)}...`;
      }
      out += text.slice(i, i + 2);
      i += 1;
    } else {
      if (out.length >= PREVIEW_MAX_CHARS) {
        return `${slicePreservingSurrogates(out, 0, PREVIEW_MAX_CHARS)}...`;
      }
      out += text[i]!;
    }
  }

  return out.length > 0 ? out : undefined;
}

function validateResolutionForPendingRequest(
  request: PendingActionRequest,
  resolution: PendingActionResolution,
): void {
  if (resolution.outcome === 'cancelled') {
    return;
  }

  switch (request.kind) {
    case 'permission': {
      if (resolution.outcome === 'answers') {
        throw new Error(
          `Pending request "${request.requestId}" is a permission prompt; pass decision="approved", "denied", "selected", or "cancelled" instead of "answers".`,
        );
      }
      const offered = request.options ?? [];
      if (resolution.outcome === 'selected') {
        if (offered.length === 0) {
          throw new Error(
            `Pending permission request "${request.requestId}" does not offer selectable options; use decision="approved" or "denied".`,
          );
        }
        if (!offered.some((o) => o.optionId === resolution.optionId)) {
          throw new Error(
            `Invalid optionId "${resolution.optionId}" for request "${request.requestId}". Offered options: ${offered
              .map((o) => o.optionId)
              .join(', ')}.`,
          );
        }
      } else if (resolution.outcome === 'approved') {
        if (isChooserGuardRequest(request)) {
          throw new Error(
            `Pending permission request "${request.requestId}" requires explicit option selection (offered: ${offered
              .map((o) => `${o.optionId}[${o.kind}]`)
              .join(', ')}); pass decision="selected" with optionId or decision="denied".`,
          );
        }
        if (offered.length > 0) {
          const hasAllowOnce = offered.some((o) => o.kind === 'allow_once');
          if (!hasAllowOnce) {
            throw new Error(
              `Pending permission request "${request.requestId}" has no one-shot allow option (offered: ${offered
                .map((o) => `${o.optionId}[${o.kind}]`)
                .join(', ')}); pass decision="selected" with an explicit optionId or decision="denied".`,
            );
          }
        }
      }
      return;
    }

    case 'user_input': {
      if (resolution.outcome !== 'answers' && resolution.outcome !== 'denied') {
        throw new Error(
          `Pending request "${request.requestId}" is a user_input question; pass decision="answers" with answers={...}, "denied", or "cancelled".`,
        );
      }
      return;
    }

    case 'elicitation': {
      if (resolution.outcome === 'selected') {
        const offered = request.options ?? [];
        if (!offered.some((o) => o.optionId === resolution.optionId)) {
          throw new Error(
            `Pending elicitation "${request.requestId}" does not offer optionId "${resolution.optionId}"; pass decision="answers", "approved", "denied", or "cancelled".`,
          );
        }
      }
      return;
    }
  }
}

function findFirstSlotIndexAfterSeq(
  ring: ReadonlyArray<RingSlot | undefined>,
  head: number,
  afterSeq: number,
): number {
  let lo = head;
  let hi = ring.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const slot = ring[mid];
    if (!slot || slot.event.seq <= afterSeq) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function compactPendingRequestForMultiSnapshot(req: PendingActionRequest): PendingActionRequest {
  const truncatedTitle = truncateUtf8Safe(req.title, 256);
  const truncatedDetails =
    req.detailsPreview !== undefined
      ? truncateUtf8Safe(req.detailsPreview, MAX_MULTI_PENDING_DETAILS_BYTES)
      : undefined;
  const boundedSchema =
    req.schemaSummary && req.schemaSummary.length > 0
      ? req.schemaSummary.slice(0, 8).map((line) => truncateUtf8Safe(line, 180).slice)
      : undefined;

  const boundedFields =
    req.schemaFields && req.schemaFields.length > 0 ? req.schemaFields.slice(0, 8) : undefined;

  return {
    ...req,
    title: truncatedTitle.truncated ? `${truncatedTitle.slice}...` : truncatedTitle.slice,
    ...(boundedSchema ? { schemaSummary: boundedSchema } : {}),
    ...(boundedFields ? { schemaFields: boundedFields } : {}),
    ...(truncatedDetails !== undefined
      ? {
          detailsPreview: truncatedDetails.slice,
          ...(req.detailsTruncated || truncatedDetails.truncated
            ? { detailsTruncated: true }
            : {}),
        }
      : {}),
  };
}

export class SessionPool {
  private readonly drivers: ReadonlyMap<string, SubagentDriver>;
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly aliasTables = new Map<string, Map<string, string>>();
  private readonly aliasCounters = new Map<string, number>();
  private readonly lastFocusedSessionByOwnerDriver = new Map<
    string,
    { readonly sessionId: string; readonly focusedAt: number }
  >();
  private readonly wakeClaimLeases = new Map<
    string,
    { readonly turnId: string; readonly expiresAt: number }
  >();
  private readonly inFlightAuxAborts = new Set<AbortController>();
  private pendingSessionStarts = 0;
  private readonly ephemeralStateDir?: string;
  private readonly stateDir: string;
  private readonly retainedStore: RetainedTranscriptStore;
  private readonly conversationStore: ConversationDefaultsStore;
  private readonly catalogCacheStore: CatalogCacheStore;
  private readonly panelStateService: PanelStateService;
  private readonly reaperTimer: NodeJS.Timeout;
  private readonly ephemeralIdleLingerMs: number;
  private readonly daemonIdleTtlMs: number;
  private readonly poolMaxActiveSessions: number;
  private lastActivityAt = Date.now();
  private disposed = false;
  private disposePromise?: Promise<void>;

  constructor(private readonly options: SessionPoolOptions) {
    this.drivers = options.drivers;
    if (options.daemonPaths || options.stateDir) {
      const paths = ensureDaemonStateDir(
        options.daemonPaths ?? resolveDaemonPaths(options.stateDir),
      );
      this.stateDir = paths.stateDir;
      this.retainedStore = new RetainedTranscriptStore(paths.transcriptsDir);
      this.conversationStore = new ConversationDefaultsStore(paths.conversationDefaultsFile);
      this.catalogCacheStore = new CatalogCacheStore(paths.catalogCacheFile);
    } else {
      const tmp = mkdtempSync(join(tmpdir(), 'hagency-pool-state-'));
      this.ephemeralStateDir = tmp;
      this.stateDir = tmp;
      this.retainedStore = new RetainedTranscriptStore(
        join(tmp, `transcripts-s${DAEMON_STORE_SCHEMA_VERSION}`),
      );
      this.conversationStore = new ConversationDefaultsStore(
        join(tmp, `conversation-defaults-s${DAEMON_STORE_SCHEMA_VERSION}.json`),
      );
      this.catalogCacheStore = new CatalogCacheStore(
        join(tmp, `catalog-cache-s${DAEMON_STORE_SCHEMA_VERSION}.json`),
      );
    }

    this.panelStateService = new PanelStateService({
      drivers: this.drivers,
      ...(options.globalConfigPath ? { globalConfigPath: options.globalConfigPath } : {}),
      conversationStore: this.conversationStore,
      catalogCacheStore: this.catalogCacheStore,
      requireDriver: (id) => this.requireDriver(id),
      listConversationSessions: (ownerId, driverId) => this.listSessions(true, ownerId, driverId),
      assertProbeCapacity: () => {
        if (
          this.reservedSessionSlots + this.panelStateService.activeProbeCount >=
            this.poolMaxActiveSessions ||
          this.panelStateService.activeProbeCount >= 4
        ) {
          throw new Error(
            `SessionPool capacity reached (${this.poolMaxActiveSessions} active slots). Cancel an active session with cancel or wait for in-flight catalog probes to finish.`,
          );
        }
      },
      onGlobalConfigUpdated: async (updatedCfg, updatedPath) => {
        if (updatedCfg.retainTranscripts === false) {
          for (const s of this.sessions.values()) {
            const sessCfgPath = resolveCallerScopedConfigPath(
              s.configEnv,
              this.options.globalConfigPath,
            );
            if (sessCfgPath === updatedPath) {
              s.retainTranscripts = false;
            }
          }
        }
      },
      applyIdleConversationDefaults: (ownerId, driverId, updatedOverrides) =>
        this.applyIdleConversationDefaults(ownerId, driverId, updatedOverrides),
    });

    this.ephemeralIdleLingerMs = options.ephemeralIdleLingerMs ?? EPHEMERAL_IDLE_LINGER_MS;
    this.daemonIdleTtlMs = options.daemonIdleTtlMs ?? DEFAULT_SUBAGENT_CONFIG.daemonIdleTtlMs;
    this.poolMaxActiveSessions =
      options.maxActiveSessions ?? DEFAULT_SUBAGENT_CONFIG.maxActiveSessions;
    const intervalMs = options.reaperIntervalMs ?? 15_000;
    this.reaperTimer = setInterval(() => {
      void this.reapIdleSessions();
    }, intervalMs);
    this.reaperTimer.unref?.();
  }

  get activeSessionCount(): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (
        s.state === 'starting' ||
        s.state === 'closing' ||
        (s.handle !== undefined && s.state !== 'closed')
      ) {
        count += 1;
      }
    }
    return count;
  }

  private get reservedSessionSlots(): number {
    return this.activeSessionCount + this.pendingSessionStarts;
  }

  private isTerminalSession(session: ManagedSession): boolean {
    return session.state === 'closed' || (session.state === 'failed' && session.handle === undefined);
  }

  private isFailedSession(session: ManagedSession): boolean {
    return (
      session.state === 'failed' ||
      (session.state === 'closed' && session.lastStopReason === 'error')
    );
  }

  private servesSessionFromRam(session: ManagedSession): boolean {
    return (
      !this.isTerminalSession(session) ||
      session.turnCount === 0 ||
      session.turnHistory.size > 0 ||
      !session.retainTranscripts
    );
  }

  private isLatestTurnDeliveredToMcp(session: ManagedSession): boolean {
    return session.lastTurnId === undefined || session.lastMcpDeliveredTurnId === session.lastTurnId;
  }

  private hasActiveWakeLease(sessionId: string, turnId: string | undefined): boolean {
    if (!turnId) return false;
    const lease = this.wakeClaimLeases.get(sessionId);
    if (!lease) return false;
    if (Date.now() >= lease.expiresAt) {
      this.wakeClaimLeases.delete(sessionId);
      return false;
    }
    return lease.turnId === turnId;
  }

  private isLiveSessionWakeVisible(session: ManagedSession): boolean {
    const candidate = session.detachedWakeTurnId;
    if (!candidate || candidate !== session.lastTurnId) return false;
    if (session.lastMcpDeliveredTurnId === candidate) return false;
    return !this.hasActiveWakeLease(session.sessionId, candidate);
  }

  private pruneExpiredFocusAndWakeLeases(now = Date.now()): void {
    for (const [k, v] of this.lastFocusedSessionByOwnerDriver.entries()) {
      if (now - v.focusedAt > FOCUS_SESSION_TTL_MS) {
        this.lastFocusedSessionByOwnerDriver.delete(k);
      }
    }
    for (const [sid, lease] of this.wakeClaimLeases.entries()) {
      if (now >= lease.expiresAt) {
        this.wakeClaimLeases.delete(sid);
      }
    }
  }

  private hasPendingUnretainedOutput(session: ManagedSession): boolean {
    return (
      !session.retainTranscripts &&
      session.turnCount > 0 &&
      (!this.isLatestTurnDeliveredToMcp(session) || session.uncollectedPagedOutput)
    );
  }

  touch(): void {
    this.lastActivityAt = Date.now();
  }

  private aliasScopeKey(ownerConversationId: string | undefined, driverId: string): string {
    return `${ownerConversationId ?? '__unowned__'}::${driverId}`;
  }

  private cleanupAliasesForSessionIds(sessionIds: Iterable<string>): void {
    const targets = new Set(sessionIds);
    if (targets.size === 0) return;
    for (const [scopeKey, table] of [...this.aliasTables.entries()]) {
      for (const [alias, mappedId] of [...table.entries()]) {
        if (
          targets.has(mappedId) &&
          !this.sessions.has(mappedId) &&
          !this.retainedStore.readSessionRecord(mappedId, { enforceTtl: true })
        ) {
          table.delete(alias);
        }
      }
      if (table.size === 0) {
        this.aliasTables.delete(scopeKey);
        this.aliasCounters.delete(scopeKey);
      }
    }
  }

  private resolveCurrentRetainTranscripts(session: ManagedSession): boolean {
    if (!session.retainTranscripts) return false;
    try {
      const cfgPath = resolveCallerScopedConfigPath(
        session.configEnv,
        this.options.globalConfigPath,
      );
      const loaded = loadHarnessPluginConfig({
        cwd: session.cwd,
        pluginDataDir: session.pluginDataDir,
        globalConfigPath: cfgPath,
        ...(Object.keys(session.configEnv).length > 0 ? { env: session.configEnv } : {}),
      });
      return loaded.merged.retainTranscripts;
    } catch {
      return session.retainTranscripts;
    }
  }

  private ensureAliasScopeTable(
    ownerConversationId: string | undefined,
    driverId: string,
  ): { readonly scopeKey: string; readonly table: Map<string, string>; readonly prefix: string } {
    const scopeKey = this.aliasScopeKey(ownerConversationId, driverId);
    const prefix = driverId.replace(/[^a-z0-9-]/gi, '').toLowerCase() || 'agent';
    let table = this.aliasTables.get(scopeKey);
    if (!table) {
      table = new Map();
      this.aliasTables.set(scopeKey, table);
      const autoRe = new RegExp(`^${prefix}-(\\d+)$`);
      let maxSeen = this.aliasCounters.get(scopeKey) ?? 0;
      for (const retainedName of this.retainedStore.listRetainedNames(ownerConversationId, driverId)) {
        const m = autoRe.exec(retainedName);
        if (m?.[1]) {
          const num = Number(m[1]);
          if (Number.isSafeInteger(num) && num > maxSeen) {
            maxSeen = num;
          }
        }
      }
      if (maxSeen > 0) {
        this.aliasCounters.set(scopeKey, maxSeen);
      }
    }
    return { scopeKey, table, prefix };
  }

  private allocateSessionAlias(
    ownerConversationId: string | undefined,
    driverId: string,
    sessionId: string,
    requestedName?: string,
  ): string {
    const { scopeKey, table, prefix } = this.ensureAliasScopeTable(ownerConversationId, driverId);

    if (requestedName !== undefined) {
      const valid = assertSessionAliasName(requestedName, 'name');
      const existingId = table.get(valid);
      if (existingId && existingId !== sessionId) {
        const existingSession = this.sessions.get(existingId);
        if (
          existingSession &&
          existingSession.state !== 'closed' &&
          existingSession.state !== 'failed'
        ) {
          throw new Error(
            `Session alias "${valid}" is already in use by active session ${existingId}; choose another name or cancel it first.`,
          );
        }
      }
      table.set(valid, sessionId);
      return valid;
    }

    const retainedTaken = new Set(
      this.retainedStore.listRetainedNames(ownerConversationId, driverId),
    );
    let counter = (this.aliasCounters.get(scopeKey) ?? 0) + 1;
    while (true) {
      const candidate = `${prefix}-${counter}`;
      const existingId = table.get(candidate);
      const existingSession = existingId ? this.sessions.get(existingId) : undefined;
      const activeClash =
        existingSession &&
        existingSession.state !== 'closed' &&
        existingSession.state !== 'failed';
      const retainedClash = retainedTaken.has(candidate) && existingId !== sessionId;
      if (!activeClash && !retainedClash) {
        this.aliasCounters.set(scopeKey, counter);
        table.set(candidate, sessionId);
        return candidate;
      }
      counter += 1;
    }
  }

  private rehydrateSessionAlias(
    ownerConversationId: string | undefined,
    driverId: string,
    sessionId: string,
    storedName?: string,
  ): string {
    if (storedName !== undefined) {
      try {
        return this.allocateSessionAlias(ownerConversationId, driverId, sessionId, storedName);
      } catch {
        // If a newer active session explicitly reused `storedName`, keep UUID resume working with a fresh auto alias
      }
    }
    return this.allocateSessionAlias(ownerConversationId, driverId, sessionId, undefined);
  }

  private releaseSessionAlias(
    ownerConversationId: string | undefined,
    driverId: string,
    sessionId: string,
    aliasName: string,
  ): void {
    const scopeKey = this.aliasScopeKey(ownerConversationId, driverId);
    const table = this.aliasTables.get(scopeKey);
    if (table?.get(aliasName) === sessionId) {
      table.delete(aliasName);
    }
  }

  private queueClearConversationWake(sessionId: string): void {
    const live = this.sessions.get(sessionId);
    if (live) {
      live.persistenceTail = live.persistenceTail
        .then(() => this.retainedStore.clearConversationWake(sessionId))
        .catch(() => {});
      return;
    }
    void this.retainedStore.clearConversationWake(sessionId).catch(() => {});
  }

  private findNativeSessionHolder(params: {
    readonly driver: string;
    readonly targetId?: string;
    readonly nativeSessionId: string;
    readonly excludeSessionId?: string;
  }):
    | {
        readonly sessionId: string;
        readonly name?: string;
        readonly ownerConversationId?: string;
      }
    | undefined {
    const targetNative = params.nativeSessionId.trim();
    if (!targetNative) return undefined;
    const excludeSet = new Set<string>(params.excludeSessionId ? [params.excludeSessionId] : []);
    for (const s of this.sessions.values()) {
      if (excludeSet.has(s.sessionId)) continue;
      if (s.driver.driverId !== params.driver || s.nativeSessionId !== targetNative) continue;
      if (params.targetId && s.targetId !== params.targetId) continue;
      return {
        sessionId: s.sessionId,
        name: s.name,
        ...(s.ownerConversationId ? { ownerConversationId: s.ownerConversationId } : {}),
      };
    }
    return this.retainedStore.findAnyBoundNativeSession({
      driver: params.driver,
      targetId: params.targetId,
      nativeSessionId: targetNative,
      excludeSessionIds: excludeSet,
    });
  }

  private assertNativeSessionAvailableForRun(params: {
    readonly driver: string;
    readonly targetId?: string;
    readonly nativeSessionId: string;
    readonly callerOwnerId?: string;
    readonly excludeSessionId?: string;
  }): void {
    const holder = this.findNativeSessionHolder(params);
    if (!holder) return;
    if (holder.ownerConversationId === params.callerOwnerId) {
      const ref = holder.name ?? holder.sessionId;
      throw new Error(
        `Native session "${params.nativeSessionId}" is already bound in this conversation as session ${holder.sessionId}${
          holder.name ? ` [${holder.name}]` : ''
        }; call send(sessionId="${ref}") instead.`,
      );
    }
    throw new Error(
      `Native session "${params.nativeSessionId}" is already bound to another conversation and cannot be attached here.`,
    );
  }

  resolveSessionIdentifier(
    idOrAlias: string,
    callerOwnerId?: string,
    expectedDriver?: string,
  ): string {
    const trimmed = idOrAlias.trim();
    if (!trimmed) return trimmed;
    if (this.sessions.has(trimmed)) return trimmed;

    const fromStub = parseSessionIdFromStubOrUri(trimmed);
    if (fromStub && (this.sessions.has(fromStub) || this.retainedStore.readSessionRecord(fromStub))) {
      return fromStub;
    }

    if (expectedDriver) {
      const table = this.aliasTables.get(this.aliasScopeKey(callerOwnerId, expectedDriver));
      const mapped = table?.get(trimmed);
      if (mapped) return mapped;
    } else {
      for (const driverId of this.drivers.keys()) {
        const table = this.aliasTables.get(this.aliasScopeKey(callerOwnerId, driverId));
        const mapped = table?.get(trimmed);
        if (mapped) return mapped;
      }
    }

    const retainedByName = this.retainedStore.resolveAuthorizedSessionIdByName(
      trimmed,
      callerOwnerId,
      expectedDriver,
    );
    if (retainedByName) return retainedByName;

    return fromStub ?? trimmed;
  }

  async listTargets(
    driverId: string,
    cwd?: string,
    pluginDataDir?: string,
    callerEnv?: Readonly<Record<string, string>>,
  ): Promise<readonly TargetDescriptor[]> {
    this.touch();
    const driver = this.requireDriver(driverId);
    return driver.listTargets(cwd, pluginDataDir, callerEnv);
  }

  listSessions(
    includeClosed = false,
    callerOwnerId?: string,
    driverFilter?: string,
  ): SessionSummary[] {
    this.touch();
    const list: SessionSummary[] = [];
    const seenIds = new Set<string>();
    for (const session of this.sessions.values()) {
      if (!includeClosed && session.state === 'closed') continue;
      if (driverFilter && session.driver.driverId !== driverFilter) continue;
      if (
        !isAuthorizedSessionPrincipal({
          ownerConversationId: session.ownerConversationId,
          authorizedWorkerIds: session.authorizedWorkerIds,
          callerOwnerId,
        })
      ) {
        continue;
      }
      seenIds.add(session.sessionId);
      list.push(this.toSummary(session));
    }

    if (includeClosed) {
      const retained = this.retainedStore.listAuthorizedRetainedSummaries(
        callerOwnerId,
        driverFilter,
        seenIds,
      );
      list.push(...retained);
    }

    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  hasHydratedSessionHistory(sessionId: string): boolean {
    const live = this.sessions.get(sessionId);
    if (live && this.servesSessionFromRam(live)) {
      return live.turnHistory.size > 0 && live.ring.length > live.ringHead;
    }
    return this.retainedStore.hasSessionEvents(sessionId);
  }

  async listNativeSessions(input: ListNativeSessionsInput): Promise<NativeSessionListPage> {
    if (this.disposed) {
      throw new Error('SessionPool is shutting down and cannot list native sessions.');
    }
    this.touch();
    const driver = this.requireDriver(input.driver);
    if (!driver.listNativeSessions) {
      throw new Error(`Driver "${driver.driverId}" does not support native session listing.`);
    }
    if (this.reservedSessionSlots >= this.poolMaxActiveSessions) {
      await this.reclaimAndAssertCapacitySlot();
    }
    const explicitCwd = input.cwd?.trim() ? input.cwd.trim() : undefined;
    const callerConfigPath = resolveCallerScopedConfigPath(
      input.callerEnv,
      this.options.globalConfigPath,
    );
    const loadedConfig = loadHarnessPluginConfig({
      cwd: explicitCwd,
      pluginDataDir: input.pluginDataDir,
      globalConfigPath: callerConfigPath,
      ...(input.callerEnv ? { env: input.callerEnv } : {}),
    });
    const convOverrides = input.callerOwnerId
      ? this.conversationStore.get(input.callerOwnerId, driver.driverId)
      : undefined;
    const resolvedTarget =
      input.target?.trim() ||
      convOverrides?.defaultTarget ||
      loadedConfig.merged.acp.defaultTarget ||
      undefined;

    const listAbort = new AbortController();
    const onCallerAbort = () => listAbort.abort(input.signal?.reason);
    input.signal?.addEventListener('abort', onCallerAbort, { once: true });
    if (input.signal?.aborted) listAbort.abort(input.signal.reason);
    this.inFlightAuxAborts.add(listAbort);
    this.pendingSessionStarts += 1;

    let page: Awaited<ReturnType<NonNullable<SubagentDriver['listNativeSessions']>>>;
    try {
      page = await driver.listNativeSessions({
        ...(resolvedTarget ? { targetId: resolvedTarget } : {}),
        ...(explicitCwd ? { cwd: explicitCwd } : {}),
        ...(input.cursor !== undefined && input.cursor.length > 0 ? { cursor: input.cursor } : {}),
        ...(input.pluginDataDir ? { pluginDataDir: input.pluginDataDir } : {}),
        ...(input.callerEnv ? { callerEnv: input.callerEnv } : {}),
        config: loadedConfig.merged,
        signal: listAbort.signal,
      });
    } finally {
      input.signal?.removeEventListener('abort', onCallerAbort);
      this.inFlightAuxAborts.delete(listAbort);
      this.pendingSessionStarts = Math.max(0, this.pendingSessionStarts - 1);
    }

    const callerSessions = this.listSessions(true, input.callerOwnerId, driver.driverId);
    const boundByNativeKey = new Map<string, SessionSummary>();
    for (const s of callerSessions) {
      if (!s.nativeSessionId) continue;
      const key = `${s.targetId}::${s.nativeSessionId}`;
      if (!boundByNativeKey.has(key)) {
        boundByNativeKey.set(key, s);
      }
    }

    const sessions: NativeSessionSummary[] = page.sessions.map((item) => {
      const bound = boundByNativeKey.get(`${item.targetId}::${item.nativeSessionId}`);
      if (bound) {
        return {
          ...item,
          boundSessionId: bound.sessionId,
          ...(bound.name ? { boundSessionName: bound.name } : {}),
          historyHydrated: this.hasHydratedSessionHistory(bound.sessionId),
        };
      }
      const otherHolder = this.findNativeSessionHolder({
        driver: driver.driverId,
        targetId: item.targetId,
        nativeSessionId: item.nativeSessionId,
      });
      if (otherHolder) {
        return {
          ...item,
          boundElsewhere: true,
        };
      }
      return item;
    });

    return {
      driver: driver.driverId,
      targetId: page.targetId,
      ...(page.cwd ? { cwd: page.cwd } : {}),
      sessions,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  private applyHydratedHistoryToSession(
    session: ManagedSession,
    hydratedTurns: readonly HydratedNativeTurn[],
    totalTurnCount?: number,
  ): void {
    if (hydratedTurns.length === 0) return;

    const effectiveTotalTurns = Math.max(
      hydratedTurns.length,
      totalTurnCount !== undefined && Number.isSafeInteger(totalTurnCount)
        ? totalTurnCount
        : hydratedTurns.length,
    );
    const slice =
      hydratedTurns.length > MAX_LIVE_TURN_HISTORY
        ? hydratedTurns.slice(-MAX_LIVE_TURN_HISTORY)
        : hydratedTurns;
    const baseTurnOffset = effectiveTotalTurns - slice.length;

    const preserveUndelivered =
      !session.retainTranscripts &&
      this.hasPendingUnretainedOutput(session) &&
      session.lastTurnId !== undefined
        ? {
            turnId: session.lastTurnId,
            output: session.turnOutputs.get(session.lastTurnId) ?? session.currentTurnOutput,
          }
        : undefined;

    session.turnHistory.clear();
    session.turnOutputs.clear();
    session.persistedTurnIds.clear();
    session.ring = [];
    session.ringHead = 0;
    session.eventBytes = 0;
    session.nextSeq = Math.max(1, session.nextSeq);
    session.historyEpoch += 1;
    session.lastDiagnostic = undefined;

    const now = Date.now();
    const baseTs = Math.min(session.createdAt, now - slice.length * 1_000);
    const persistedTurnsToWrite: Array<{
      meta: Omit<TranscriptTurnRecord, 'outputText'>;
      outputText: string;
    }> = [];
    const allEvents: SessionEvent[] = [];

    for (let idx = 0; idx < slice.length; idx++) {
      const ht = slice[idx]!;
      const turnNumber = baseTurnOffset + idx + 1;
      const turnId = `turn-${turnNumber}`;
      const origin: TranscriptTurnRecord['origin'] = turnNumber === 1 ? 'parent' : 'user_resume';
      const boundedPrompt = truncateUtf8Safe(
        ht.promptText || '(Prompt)',
        MAX_STORED_PROMPT_BYTES,
      ).slice;
      const promptPreview = truncateUtf8Safe(
        boundedPrompt.replace(/\s+/g, ' ').trim(),
        180,
      ).slice;
      const fullOut = ht.outputText ?? '';
      const boundedOut = truncateUtf8Safe(fullOut, MAX_RETAINED_TURN_OUTPUT_BYTES);
      const outputPreview =
        boundedOut.slice.length > 0
          ? truncateUtf8Safe(boundedOut.slice.replace(/\s+/g, ' ').trim(), 240).slice
          : undefined;
      const stopReason: StopReason = ht.stopReason ?? 'completed';
      const startedAt = baseTs + idx * 1_000;
      const completedAt = startedAt + 500;

      allEvents.push({
        seq: session.nextSeq++,
        timestamp: startedAt,
        turnId,
        payload: {
          type: 'turn_started',
          turnId,
          origin,
          ...(promptPreview ? { promptPreview } : {}),
        },
      });
      for (const evPayload of ht.events) {
        allEvents.push({
          seq: session.nextSeq++,
          timestamp: startedAt + 250,
          turnId,
          payload: capDeltaPayloadForRing(evPayload),
        });
      }
      allEvents.push({
        seq: session.nextSeq++,
        timestamp: completedAt,
        turnId,
        payload: {
          type: 'turn_completed',
          turnId,
          stopReason,
          finalText: '',
          ...(ht.diagnostic ? { diagnostic: ht.diagnostic } : {}),
        },
      });

      const meta: Omit<TranscriptTurnRecord, 'outputText'> = {
        turnId,
        turnNumber,
        origin,
        promptText: boundedPrompt,
        permissionTier: session.permissionTier,
        ...(session.currentModel ? { model: session.currentModel } : {}),
        ...(session.currentEffort ? { effort: session.currentEffort } : {}),
        startedAt,
        completedAt,
        stopReason,
        ...(ht.diagnostic ? { diagnostic: ht.diagnostic } : {}),
        ...(outputPreview ? { outputPreview } : {}),
        outputTotalChars: boundedOut.slice.length,
        ...(boundedOut.truncated ? { outputTruncated: true } : {}),
      };
      session.turnHistory.set(turnId, meta);
      if (idx >= slice.length - 2) {
        session.turnOutputs.set(turnId, boundedOut.slice);
      }
      persistedTurnsToWrite.push({ meta, outputText: boundedOut.slice });
    }

    if (preserveUndelivered?.output !== undefined) {
      session.turnOutputs.set(preserveUndelivered.turnId, preserveUndelivered.output);
    }

    const compacted = compactEventsWithGapMarkers(allEvents, MAX_RETAINED_EVENTS_BYTES);
    for (const ev of compacted) {
      const bytes = estimateEventBytes(ev.payload);
      session.ring.push({ event: ev, bytes });
      session.eventBytes += bytes;
    }

    session.turnCount = effectiveTotalTurns;
    const lastMeta = persistedTurnsToWrite[persistedTurnsToWrite.length - 1]?.meta;
    session.lastTurnId = lastMeta?.turnId ?? `turn-${effectiveTotalTurns}`;
    session.lastStopReason = lastMeta?.stopReason ?? 'completed';
    session.lastOutputPreview = lastMeta?.outputPreview;
    session.lastDiagnostic = lastMeta?.diagnostic;
    session.lastObservedSeq = session.nextSeq - 1;
    if (!preserveUndelivered) {
      session.lastMcpDeliveredTurnId = session.lastTurnId;
    }

    if (session.retainTranscripts) {
      session.persistenceTail = session.persistenceTail
        .then(async () => {
          await this.retainedStore.clearSessionTurns(session.sessionId);
          for (const item of persistedTurnsToWrite) {
            await this.retainedStore.saveTurnCompleted(
              session.sessionId,
              item.meta,
              item.outputText,
            );
            session.persistedTurnIds.add(item.meta.turnId);
          }
          await this.retainedStore.saveCompactedEvents(session.sessionId, compacted);
          await this.persistRetainedSessionSnapshot(
            session,
            session.state === 'closed' ? session.updatedAt : undefined,
          );
        })
        .catch(() => {});
    }
  }

  async importNativeSession(input: ImportNativeSessionInput): Promise<SessionSummary> {
    if (this.disposed) {
      throw new Error('SessionPool is shutting down and cannot import sessions.');
    }
    this.touch();
    const nativeId = input.nativeSessionId?.trim();
    if (!nativeId) {
      throw new Error('nativeSessionId must be a non-empty string.');
    }
    const cwd = input.cwd?.trim();
    if (!cwd) {
      throw new Error('cwd must be a non-empty path.');
    }
    const driver = this.requireDriver(input.driver);
    if (!driver.supportsColdResume) {
      throw new Error(`Driver "${driver.driverId}" does not support importing native sessions.`);
    }

    const explicitTarget = input.target?.trim() || undefined;
    const foreignHolder = this.findNativeSessionHolder({
      driver: driver.driverId,
      targetId: explicitTarget,
      nativeSessionId: nativeId,
    });
    if (foreignHolder && foreignHolder.ownerConversationId !== input.callerOwnerId) {
      throw new Error(
        `Native session "${nativeId}" is already bound to another conversation and cannot be imported here.`,
      );
    }

    const existing = this.listSessions(true, input.callerOwnerId, driver.driverId).find(
      (s) => s.nativeSessionId === nativeId && (!explicitTarget || s.targetId === explicitTarget),
    );
    if (existing) {
      const liveExisting = this.sessions.get(existing.sessionId);
      if (liveExisting?.state === 'starting') {
        throw new Error(
          `Session ${existing.sessionId} is currently starting or hydrating; wait and retry.`,
        );
      }
      if (
        this.hasHydratedSessionHistory(existing.sessionId) ||
        existing.state === 'running' ||
        existing.state === 'requires_action' ||
        Boolean(liveExisting?.handle)
      ) {
        return existing;
      }

      if (this.reservedSessionSlots >= this.poolMaxActiveSessions) {
        await this.reclaimAndAssertCapacitySlot();
      }

      // Repair missing native history in-place while preserving existing sessionId & alias
      const resumeStub: ResumeSessionInput = {
        sessionId: existing.sessionId,
        prompt: '(hydrate)',
        ...(input.callerOwnerId ? { callerOwnerId: input.callerOwnerId } : {}),
        ...(input.pluginDataDir ? { pluginDataDir: input.pluginDataDir } : {}),
        ...(input.callerEnv ? { callerEnv: input.callerEnv } : {}),
        expectedDriver: driver.driverId,
      };
      const session =
        this.sessions.get(existing.sessionId) ??
        (() => {
          const auth = this.retainedStore.readAuthorizedSessionRecord({
            sessionId: existing.sessionId,
            callerOwnerId: input.callerOwnerId,
            expectedDriver: driver.driverId,
          });
          if (auth.status === 'expired') {
            throw new Error(`Session "${existing.sessionId}" expired before history repair.`);
          }
          return this.hydrateManagedSessionFromRetained(auth.record, driver, resumeStub);
        })();

      if (session.state === 'starting' || session.state === 'running' || Boolean(session.handle)) {
        throw new Error(
          `Session ${session.sessionId} is currently busy (${session.state}); wait and retry.`,
        );
      }

      const previousState = session.state;
      const repairAbort = new AbortController();
      const onCallerAbort = () => repairAbort.abort(input.signal?.reason);
      input.signal?.addEventListener('abort', onCallerAbort, { once: true });
      if (input.signal?.aborted) repairAbort.abort(input.signal.reason);

      session.startupAbort = repairAbort;
      session.startupInterrupted = false;
      session.state = 'starting';
      session.updatedAt = Date.now();
      this.sessions.set(session.sessionId, session);

      const callerEnv = {
        ...captureSanitizedCallerEnv(process.env),
        ...session.configEnv,
        ...(input.callerEnv ?? {}),
      };
      const callerConfigPath = resolveCallerScopedConfigPath(
        callerEnv,
        this.options.globalConfigPath,
      );
      const loadedConfig = loadHarnessPluginConfig({
        cwd: session.cwd,
        pluginDataDir: input.pluginDataDir ?? session.pluginDataDir,
        globalConfigPath: callerConfigPath,
        env: callerEnv,
      });
      const convOverrides = session.ownerConversationId
        ? this.conversationStore.get(session.ownerConversationId, driver.driverId)
        : undefined;
      const effective = resolveEffectiveSessionChoices({
        driverId: driver.driverId,
        loadedConfig,
        conversationOverrides: convOverrides,
        explicit: { target: session.targetId },
        defaultTargetFallback: session.targetId,
      });
      const openDefaults = driver.resolveOpenDefaults?.(loadedConfig.merged, session.targetId);
      const runtimePreference = assertRuntimePreference(
        session.resolvedRuntime ?? effective.runtime ?? openDefaults?.runtime ?? 'auto',
        'runtime',
      );

      let openedHandle: DriverSessionHandle | undefined;
      try {
        openedHandle = await driver.openSession(
          {
            sessionId: session.sessionId,
            cwd: session.cwd,
            additionalDirectories: session.additionalDirectories,
            permissionTier: session.permissionTier,
            maxPermissionTier: effective.effectiveMaxTier,
            runtimePreference,
            config: loadedConfig.merged,
            ...(session.targetId && session.targetId !== driver.driverId
              ? { target: session.targetId }
              : {}),
            resumeNativeSessionId: session.nativeSessionId,
            hydrateHistory: true,
            ...(session.currentModel ? { model: session.currentModel } : {}),
            ...(session.currentEffort ? { effort: session.currentEffort } : {}),
            ...(input.pluginDataDir ?? session.pluginDataDir
              ? { pluginDataDir: input.pluginDataDir ?? session.pluginDataDir }
              : {}),
            callerEnv,
            onHistoryHydrated: (turns, totalTurnCount) => {
              this.applyHydratedHistoryToSession(session, turns, totalTurnCount);
            },
          },
          this.createSink(session),
          repairAbort.signal,
        );
        session.targetId = openedHandle.targetId;
        session.nativeSessionId = openedHandle.nativeSessionId;
        session.resolvedRuntime = openedHandle.resolvedRuntime;
        if (openedHandle.currentModel) session.currentModel = openedHandle.currentModel;
        if (openedHandle.currentEffort) session.currentEffort = openedHandle.currentEffort;
      } catch (err: unknown) {
        session.startupAbort = undefined;
        if (!session.handle && session.state === 'starting') {
          session.state = previousState;
          session.updatedAt = Date.now();
          this.notifyWaiters(session);
        }
        throw err;
      } finally {
        input.signal?.removeEventListener('abort', onCallerAbort);
        await openedHandle?.close().catch(() => {});
      }

      session.startupAbort = undefined;
      if (!session.handle && session.state === 'starting') {
        session.state = 'closed';
        session.currentTurnSettled = true;
        session.updatedAt = Date.now();
        this.notifyWaiters(session);
        await session.persistenceTail;
        await this.persistRetainedSessionSnapshot(session, session.updatedAt);
        const summary = this.toSummary(session);
        if (!session.handle && session.state === 'closed' && !this.hasPendingUnretainedOutput(session)) {
          this.sessions.delete(session.sessionId);
        }
        return summary;
      }
      return this.toSummary(session);
    }

    if (this.reservedSessionSlots >= this.poolMaxActiveSessions) {
      await this.reclaimAndAssertCapacitySlot();
    }

    const effectiveCallerEnv = {
      ...captureSanitizedCallerEnv(process.env),
      ...(input.callerEnv ?? {}),
    };
    const callerConfigPath = resolveCallerScopedConfigPath(
      effectiveCallerEnv,
      this.options.globalConfigPath,
    );
    const loadedConfig = loadHarnessPluginConfig({
      cwd,
      pluginDataDir: input.pluginDataDir,
      globalConfigPath: callerConfigPath,
      env: effectiveCallerEnv,
    });
    const convOverrides = input.callerOwnerId
      ? this.conversationStore.get(input.callerOwnerId, driver.driverId)
      : undefined;
    const effective = resolveEffectiveSessionChoices({
      driverId: driver.driverId,
      loadedConfig,
      conversationOverrides: convOverrides,
      explicit: {
        ...(explicitTarget ? { target: explicitTarget } : {}),
        ...(input.runtime ? { runtime: input.runtime } : {}),
        ...(input.permissionTier ? { permissionTier: input.permissionTier } : {}),
      },
      defaultTargetFallback:
        explicitTarget ?? loadedConfig.merged.acp.defaultTarget ?? driver.driverId,
    });
    const resolvedTargetId = effective.targetId ?? driver.driverId;
    const targetHolder = this.findNativeSessionHolder({
      driver: driver.driverId,
      targetId: resolvedTargetId,
      nativeSessionId: nativeId,
    });
    if (targetHolder && targetHolder.ownerConversationId !== input.callerOwnerId) {
      throw new Error(
        `Native session "${nativeId}" is already bound to another conversation and cannot be imported here.`,
      );
    }
    if (targetHolder && targetHolder.ownerConversationId === input.callerOwnerId) {
      return this.importNativeSession({ ...input, target: resolvedTargetId });
    }

    const openDefaults = driver.resolveOpenDefaults?.(loadedConfig.merged, resolvedTargetId);
    const runtimePreference = assertRuntimePreference(
      effective.runtime ?? openDefaults?.runtime ?? 'auto',
      'runtime',
    );
    const effectiveModel = effective.model ?? openDefaults?.model;
    const effectiveEffort = effective.effort ?? openDefaults?.effort;

    let canonicalRoots: readonly string[] = [];
    try {
      canonicalRoots = canonicalizeAllowedRoots(cwd, []);
    } catch {
      canonicalRoots = [];
    }

    const sessionId = randomUUID();
    const viewToken = randomBytes(16).toString('hex');
    const waitToken = randomBytes(16).toString('hex');
    const aliasName = this.allocateSessionAlias(
      input.callerOwnerId,
      driver.driverId,
      sessionId,
      input.name,
    );
    let transcriptFileUri: string | undefined;
    try {
      transcriptFileUri = writeSessionRoutingStub({
        baseDir: input.pluginDataDir || this.stateDir,
        sessionId,
        driver: driver.driverId,
        viewToken,
      }).fileUri;
    } catch {
      transcriptFileUri = undefined;
    }

    const startupAbort = new AbortController();
    const onImportAbort = () => startupAbort.abort(input.signal?.reason);
    input.signal?.addEventListener('abort', onImportAbort, { once: true });
    if (input.signal?.aborted) startupAbort.abort(input.signal.reason);

    const now = Date.now();
    const session: ManagedSession = {
      sessionId,
      name: aliasName,
      driver,
      cwd,
      additionalDirectories: [],
      canonicalRoots,
      permissionTier: effective.effectiveTier,
      maxPermissionTier: effective.effectiveMaxTier,
      ...(effectiveModel ? { currentModel: effectiveModel } : {}),
      ...(effectiveEffort ? { currentEffort: effectiveEffort } : {}),
      idleTtlMs: this.options.sessionIdleTtlMs ?? loadedConfig.merged.sessionIdleTtlMs,
      keepOpen: true,
      retainTranscripts: true,
      activeTurnApprovalPolicy: 'ask',
      currentTurnAutoDeniedCount: 0,
      uncollectedPagedOutput: false,
      viewToken,
      waitToken,
      ...(input.label ? { label: input.label } : {}),
      ...(input.callerOwnerId ? { ownerConversationId: input.callerOwnerId } : {}),
      authorizedWorkerIds: new Set(),
      ...(transcriptFileUri ? { transcriptFileUri } : {}),
      ...(input.pluginDataDir ? { pluginDataDir: input.pluginDataDir } : {}),
      configEnv: captureCallerConfigEnv(effectiveCallerEnv),
      targetId: resolvedTargetId,
      nativeSessionId: nativeId,
      capabilities: { steer: false, resume: false },
      startupAbort,
      startupInterrupted: false,
      state: 'starting',
      turnCount: 0,
      ring: [],
      ringHead: 0,
      eventBytes: 0,
      nextSeq: 1,
      lastObservedSeq: 0,
      lastCoalescedAt: 0,
      pendingRequests: new Map(),
      resolvedRequestIds: new Set(),
      rememberedScopes: new Set(),
      turnHistory: new Map(),
      turnOutputs: new Map(),
      persistedTurnIds: new Set(),
      currentTurnSettled: true,
      activeMcpWaiters: 0,
      liveStreamTail: '',
      historyEpoch: 0,
      createdAt: now,
      updatedAt: now,
      lifecycleTail: Promise.resolve(),
      persistenceTail: Promise.resolve(),
      waiters: new Set(),
    };
    this.sessions.set(sessionId, session);

    let openedHandle: DriverSessionHandle | undefined;
    try {
      openedHandle = await driver.openSession(
        {
          sessionId,
          cwd,
          additionalDirectories: [],
          permissionTier: session.permissionTier,
          maxPermissionTier: session.maxPermissionTier,
          runtimePreference,
          config: loadedConfig.merged,
          ...(resolvedTargetId && resolvedTargetId !== driver.driverId
            ? { target: resolvedTargetId }
            : {}),
          resumeNativeSessionId: nativeId,
          hydrateHistory: true,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(effectiveEffort ? { effort: effectiveEffort } : {}),
          ...(input.pluginDataDir ? { pluginDataDir: input.pluginDataDir } : {}),
          callerEnv: effectiveCallerEnv,
          onCatalogObserved: (catalog) => {
            this.panelStateService.recordObservedCatalog(
              driver.driverId,
              catalog,
              effectiveCallerEnv,
            );
          },
          onHistoryHydrated: (turns, totalTurnCount) => {
            this.applyHydratedHistoryToSession(session, turns, totalTurnCount);
          },
        },
        this.createSink(session),
        startupAbort.signal,
      );
      session.targetId = openedHandle.targetId;
      session.nativeSessionId = openedHandle.nativeSessionId;
      session.resolvedRuntime = openedHandle.resolvedRuntime;
      session.permissionTier = openedHandle.effectivePermissionTier;
      if (openedHandle.currentModel) session.currentModel = openedHandle.currentModel;
      if (openedHandle.currentEffort) session.currentEffort = openedHandle.currentEffort;
    } catch (err: unknown) {
      session.startupAbort = undefined;
      this.sessions.delete(sessionId);
      this.releaseSessionAlias(input.callerOwnerId, driver.driverId, sessionId, aliasName);
      await session.persistenceTail.catch(() => {});
      unlinkSessionRoutingStub(transcriptFileUri);
      await this.retainedStore.deleteSession(sessionId, transcriptFileUri).catch(() => {});
      throw err;
    } finally {
      input.signal?.removeEventListener('abort', onImportAbort);
      await openedHandle?.close().catch(() => {});
    }

    session.startupAbort = undefined;
    if (session.startupInterrupted || startupAbort.signal.aborted || this.disposed) {
      this.sessions.delete(sessionId);
      this.releaseSessionAlias(input.callerOwnerId, driver.driverId, sessionId, aliasName);
      await session.persistenceTail.catch(() => {});
      unlinkSessionRoutingStub(transcriptFileUri);
      await this.retainedStore.deleteSession(sessionId, transcriptFileUri).catch(() => {});
      throw new Error(`Import of native session "${nativeId}" was cancelled.`);
    }

    if (session.ring.length === 0) {
      const noteEv: SessionEvent = {
        seq: session.nextSeq++,
        timestamp: Date.now(),
        payload: {
          type: 'status_note',
          tone: 'info',
          text: `Attached native session ${session.nativeSessionId} (no prior history replayed by target).`,
        },
      };
      session.ring.push({ event: noteEv, bytes: estimateEventBytes(noteEv.payload) });
      await this.retainedStore.saveCompactedEvents(sessionId, [noteEv]);
    }

    session.handle = undefined;
    session.state = 'closed';
    session.updatedAt = Date.now();
    this.notifyWaiters(session);
    await session.persistenceTail;
    await this.persistRetainedSessionSnapshot(session, session.updatedAt);
    const summary = this.toSummary(session);
    this.sessions.delete(sessionId);
    return summary;
  }

  focusTranscriptSession(
    driver: string,
    sessionId: string,
    callerOwnerId?: string,
  ): { readonly ok: boolean; readonly sessionId: string } {
    this.touch();
    if (!callerOwnerId || !callerOwnerId.trim()) {
      throw new Error('focusTranscriptSession requires a verified callerOwnerId.');
    }
    const owner = callerOwnerId.trim();
    this.pruneExpiredFocusAndWakeLeases();
    const resolvedId = this.resolveSessionIdentifier(sessionId, owner, driver);
    const live = this.sessions.get(resolvedId);
    if (live && this.servesSessionFromRam(live)) {
      this.requireAuthorizedSession(resolvedId, owner, driver);
    } else {
      this.retainedStore.readAuthorizedSessionRecord({
        sessionId: resolvedId,
        callerOwnerId: owner,
        expectedDriver: driver,
      });
    }
    this.lastFocusedSessionByOwnerDriver.set(`${driver}::${owner}`, {
      sessionId: resolvedId,
      focusedAt: Date.now(),
    });
    return { ok: true, sessionId: resolvedId };
  }

  resolveTranscriptViewerBootstrap(params: {
    readonly driver: string;
    readonly callerOwnerId?: string;
    readonly requestedSessionId?: string;
    readonly viewToken?: string;
  }): {
    readonly sessionId?: string;
    readonly viewToken?: string;
    readonly recentSessions: readonly SessionSummary[];
  } {
    this.touch();
    if (params.callerOwnerId === undefined) {
      if (!params.requestedSessionId || !params.viewToken) {
        return { recentSessions: [] };
      }
      const resolved = this.resolveSessionIdentifier(
        params.requestedSessionId,
        undefined,
        params.driver,
      );
      const live = this.sessions.get(resolved);
      if (live && this.servesSessionFromRam(live)) {
        const authLive = this.requireAuthorizedSession(resolved, undefined, params.driver, {
          capabilityToken: params.viewToken,
          capabilityKind: 'view',
        });
        return {
          sessionId: authLive.sessionId,
          viewToken: authLive.viewToken,
          recentSessions: [],
        };
      }
      const authRetained = this.retainedStore.readAuthorizedSessionRecord({
        sessionId: resolved,
        expectedDriver: params.driver,
        capabilityToken: params.viewToken,
        capabilityKind: 'view',
      });
      if (authRetained.status === 'expired') {
        return { sessionId: resolved, recentSessions: [] };
      }
      return {
        sessionId: authRetained.record.sessionId,
        ...(authRetained.record.viewToken ? { viewToken: authRetained.record.viewToken } : {}),
        recentSessions: [],
      };
    }

    const recentSessions = this.listSessions(true, params.callerOwnerId, params.driver).slice(
      0,
      16,
    );

    const resolveViewTokenForAuthorized = (targetId: string): string | undefined => {
      const live = this.sessions.get(targetId);
      if (live && this.servesSessionFromRam(live)) {
        this.requireAuthorizedSession(targetId, params.callerOwnerId, params.driver);
        return live.viewToken;
      }
      const rec = this.retainedStore.readAuthorizedSessionRecord({
        sessionId: targetId,
        callerOwnerId: params.callerOwnerId,
        expectedDriver: params.driver,
      });
      return rec.status === 'retained' ? rec.record.viewToken : undefined;
    };

    if (params.requestedSessionId) {
      const resolved = this.resolveSessionIdentifier(
        params.requestedSessionId,
        params.callerOwnerId,
        params.driver,
      );
      const token = resolveViewTokenForAuthorized(resolved);
      return {
        sessionId: resolved,
        ...(token ? { viewToken: token } : {}),
        recentSessions,
      };
    }

    const focusedKey = `${params.driver}::${params.callerOwnerId}`;
    const focused = this.lastFocusedSessionByOwnerDriver.get(focusedKey);
    if (focused && Date.now() - focused.focusedAt > FOCUS_SESSION_TTL_MS) {
      this.lastFocusedSessionByOwnerDriver.delete(focusedKey);
    } else if (focused && recentSessions.some((s) => s.sessionId === focused.sessionId)) {
      const token = resolveViewTokenForAuthorized(focused.sessionId);
      return {
        sessionId: focused.sessionId,
        ...(token ? { viewToken: token } : {}),
        recentSessions,
      };
    }

    const firstId = recentSessions[0]?.sessionId;
    const firstToken = firstId ? resolveViewTokenForAuthorized(firstId) : undefined;
    return {
      ...(firstId ? { sessionId: firstId } : {}),
      ...(firstToken ? { viewToken: firstToken } : {}),
      recentSessions,
    };
  }

  resolveAuthorizedPromptRoots(
    sessionId: string,
    callerOwnerId?: string,
    expectedDriver?: string,
  ): {
    readonly sessionId: string;
    readonly cwd: string;
    readonly additionalDirectories: readonly string[];
  } {
    this.touch();
    const resolvedId = this.resolveSessionIdentifier(sessionId, callerOwnerId, expectedDriver);
    if (this.sessions.has(resolvedId)) {
      const session = this.requireAuthorizedSession(resolvedId, callerOwnerId, expectedDriver);
      return {
        sessionId: session.sessionId,
        cwd: session.cwd,
        additionalDirectories: session.additionalDirectories,
      };
    }
    const retained = this.retainedStore.readAuthorizedSessionRecord({
      sessionId: resolvedId,
      callerOwnerId,
      expectedDriver,
    });
    if (retained.status === 'expired') {
      throw new Error(`Session "${resolvedId}" not found (it may have expired or been evicted).`);
    }
    return {
      sessionId: retained.record.sessionId,
      cwd: retained.record.cwd,
      additionalDirectories: retained.record.additionalDirectories ?? [],
    };
  }

  /**
   * Model-safe status, final-answer output pager, and pending-request detail pager.
   * Never returns `thought_delta`, `tool_call`, or `text_delta` events; serves retained turns across `close()`.
   */
  peek(
    sessionId: string,
    _afterSeq = 0,
    _limit = 0,
    callerOwnerId?: string,
    expectedDriver?: string,
    outputOffset?: number,
    outputLimit?: number,
    requestId?: string,
    detailsOffset?: number,
    detailsLimit?: number,
    turnId?: string,
    options?: {
      readonly origin?: 'mcp' | 'ui';
      readonly waitToken?: string;
      readonly viewToken?: string;
    },
  ): PeekSessionResult {
    this.touch();
    const origin = options?.origin ?? 'mcp';
    const capabilityKind: 'wait' | 'view' | undefined =
      requestId !== undefined
        ? options?.waitToken
          ? 'wait'
          : undefined
        : origin === 'ui'
          ? options?.viewToken
            ? 'view'
            : undefined
          : options?.waitToken
            ? 'wait'
            : undefined;
    const capabilityToken =
      capabilityKind === 'wait'
        ? options?.waitToken
        : capabilityKind === 'view'
          ? options?.viewToken
          : undefined;
    const authCap =
      capabilityKind && capabilityToken ? { capabilityKind, capabilityToken } : undefined;
    if (callerOwnerId === undefined && (options?.waitToken || options?.viewToken) && !authCap) {
      throw new Error('Invalid capability token scope for peek request.');
    }

    const resolvedId = this.resolveSessionIdentifier(sessionId, callerOwnerId, expectedDriver);
    const liveSession = this.sessions.get(resolvedId);

    if (liveSession && this.servesSessionFromRam(liveSession)) {
      const session = this.requireAuthorizedSession(
        resolvedId,
        callerOwnerId,
        expectedDriver,
        authCap,
      );
      const cursor = session.nextSeq - 1;
      const effectiveTurnId = turnId ?? session.lastTurnId ?? session.activeTurnId;

      if (turnId !== undefined) {
        const existsLive =
          session.activeTurnId === turnId || session.turnHistory.has(turnId);
        const existsDisk =
          !existsLive && session.retainTranscripts
            ? Boolean(this.retainedStore.readTurnMeta(session.sessionId, turnId))
            : false;
        if (!existsLive && !existsDisk) {
          throw new Error(
            `Turn "${turnId}" not found on session ${resolvedId} (latest turn: ${
              session.lastTurnId ?? 'none'
            }).`,
          );
        }
      }

      let outputFields: {
        outputSlice?: string;
        outputOffset?: number;
        outputTotalChars?: number;
        outputHasMore?: boolean;
      } = {};
      if (outputOffset !== undefined && effectiveTurnId) {
        const full =
          session.turnOutputs.get(effectiveTurnId) ??
          (session.retainTranscripts
            ? this.retainedStore.readTurnOutput(session.sessionId, effectiveTurnId)
            : undefined) ??
          (turnId === undefined && effectiveTurnId === session.lastTurnId
            ? session.currentTurnOutput
            : undefined);
        if (full !== undefined) {
          outputFields = this.sliceOutputForPeek(full, outputOffset, outputLimit);
        }
      }

      if (
        outputOffset !== undefined &&
        origin === 'mcp' &&
        session.currentTurnSettled &&
        effectiveTurnId === session.lastTurnId
      ) {
        this.markTurnDeliveredToMcp(session);
        if (!outputFields.outputHasMore) {
          session.uncollectedPagedOutput = false;
          session.firstDeliveredAt = Date.now();
        }
      }

      let detailsFields: {
        detailsSlice?: string;
        detailsOffset?: number;
        detailsTotalChars?: number;
        detailsHasMore?: boolean;
      } = {};
      if (requestId !== undefined) {
        const pendingEntry = session.pendingRequests.get(requestId);
        if (!pendingEntry) {
          throw new Error(
            `No pending action request "${requestId}" found on session ${resolvedId} (pending: ${session.pendingRequests.size}).`,
          );
        }
        const fullDetails = pendingEntry.rawDetailsJson ?? '';
        detailsFields = this.sliceDetailsForPeek(fullDetails, detailsOffset, detailsLimit);
      }

      return {
        session: this.toSummary(session),
        ...(effectiveTurnId ? { turnId: effectiveTurnId } : {}),
        cursor,
        ...outputFields,
        ...detailsFields,
      };
    }

    // Serve from RetainedTranscriptStore (or transient closed RAM copy if unretained) without scanning all turns/events
    if (liveSession && this.isTerminalSession(liveSession) && !liveSession.retainTranscripts) {
      this.requireAuthorizedSession(
        resolvedId,
        callerOwnerId,
        expectedDriver,
        authCap,
      );
      if (requestId !== undefined) {
        throw new Error(
          `No pending action request "${requestId}" found on closed session ${resolvedId} (pending: 0).`,
        );
      }
      throw new Error(
        `Session "${resolvedId}" was closed with retainTranscripts=false; retained turn outputs are unavailable after delivery expiry.`,
      );
    }

    const auth = this.retainedStore.readAuthorizedSessionRecord({
      sessionId: resolvedId,
      callerOwnerId,
      expectedDriver,
      ...(authCap ? authCap : {}),
    });
    if (auth.status === 'expired') {
      throw new Error(
        `Session "${resolvedId}" transcript has expired or been evicted from retention.`,
      );
    }
    if (requestId !== undefined) {
      throw new Error(
        `No pending action request "${requestId}" found on closed session ${resolvedId} (pending: 0).`,
      );
    }

    const effectiveTurnId = turnId ?? auth.record.lastTurnId;
    if (turnId !== undefined && !this.retainedStore.readTurnMeta(resolvedId, turnId)) {
      throw new Error(
        `Turn "${turnId}" not found on session ${resolvedId} (latest turn: ${
          auth.record.lastTurnId ?? 'none'
        }).`,
      );
    }

    let outputFields: {
      outputSlice?: string;
      outputOffset?: number;
      outputTotalChars?: number;
      outputHasMore?: boolean;
    } = {};
    if (outputOffset !== undefined && effectiveTurnId) {
      if (origin === 'mcp' && effectiveTurnId === auth.record.lastTurnId) {
        this.wakeClaimLeases.delete(resolvedId);
        this.queueClearConversationWake(resolvedId);
      }
      const full = this.retainedStore.readTurnOutput(resolvedId, effectiveTurnId);
      if (full !== undefined) {
        outputFields = this.sliceOutputForPeek(full, outputOffset, outputLimit);
      }
    }

    return {
      session: auth.session,
      ...(effectiveTurnId ? { turnId: effectiveTurnId } : {}),
      cursor: auth.record.latestSeq,
      ...outputFields,
    };
  }

  /**
   * Owner-authorized live & retained transcript stream (`app_read_transcript`),
   * strictly bounded per response (`<= 64 KiB` inline output per turn, paged turns)
   * so multi-turn transcripts never approach IPC frame limits.
   */
  readTranscript(
    params: {
      readonly sessionId: string;
      readonly afterSeq?: number;
      readonly callerOwnerId?: string;
      readonly expectedDriver?: string;
      readonly viewToken?: string;
    } & ReadTranscriptRequestOptions,
  ): ReadTranscriptResult {
    this.touch();
    const resolvedId = this.resolveSessionIdentifier(
      params.sessionId,
      params.callerOwnerId,
      params.expectedDriver,
    );
    const afterSeq = Math.max(0, Math.floor(params.afterSeq ?? 0));
    const live = this.sessions.get(resolvedId);
    const viewCap = params.viewToken
      ? ({ capabilityKind: 'view', capabilityToken: params.viewToken } as const)
      : undefined;

    if (live && this.servesSessionFromRam(live)) {
      const session = this.requireAuthorizedSession(
        resolvedId,
        params.callerOwnerId,
        params.expectedDriver,
        viewCap,
      );
      const transcriptStatus: ReadTranscriptResult['status'] = this.isTerminalSession(session)
        ? 'retained'
        : 'live';
      const cursor = session.nextSeq - 1;
      const isCardScope = params.scope === 'card';
      const sortedMeta = [...session.turnHistory.values()].sort(
        (a, b) => a.turnNumber - b.turnNumber,
      );
      const totalTurns = sortedMeta.length;
      const lastTurn = sortedMeta[sortedMeta.length - 1];
      const targetCardTurnId =
        params.focusTurnId ??
        params.includeOutputForTurnId ??
        session.activeTurnId ??
        session.lastTurnId;

      const buildBoundedLiveTurn = (
        t: TranscriptTurnRecord,
        includeBody: boolean,
      ): TranscriptTurnRecord => {
        const rawOut =
          session.turnOutputs.get(t.turnId) ??
          (session.retainTranscripts
            ? this.retainedStore.readTurnOutput(session.sessionId, t.turnId)
            : undefined) ??
          t.outputText;
        if (!includeBody || rawOut === undefined) {
          const { outputText: _drop, ...metaOnly } = t;
          return {
            ...metaOnly,
            ...(rawOut !== undefined && metaOnly.outputTotalChars === undefined
              ? { outputTotalChars: rawOut.length }
              : {}),
          };
        }
        const bounded = truncateUtf8Safe(rawOut, MAX_INLINE_TRANSCRIPT_TURN_OUTPUT_BYTES);
        return {
          ...t,
          outputText: bounded.slice,
          outputTotalChars: rawOut.length,
          ...(t.outputTruncated || bounded.truncated ? { outputTruncated: true } : {}),
        };
      };

      const isOwnerVerifiedView = params.callerOwnerId !== undefined || !session.ownerConversationId;
      const pendingRequests = [...session.pendingRequests.values()]
        .slice(0, MAX_DETAILED_PENDING_REQUESTS)
        .map((e) => {
          if (isOwnerVerifiedView) return e.request;
          const {
            questions: _q,
            schemaSummary: _ss,
            schemaFields: _sf,
            detailsPreview: _dp,
            detailsTruncated: _dt,
            detailsTotalChars: _dtc,
            details: _d,
            ...redacted
          } = e.request;
          return redacted;
        });

      if (isCardScope) {
        const cardTurnMeta = targetCardTurnId
          ? (session.turnHistory.get(targetCardTurnId) ??
            (session.retainTranscripts
              ? this.retainedStore.readSingleTurnRecord(session.sessionId, targetCardTurnId)
              : undefined))
          : lastTurn;
        const turnsVersion = `live-card:${session.turnCount}:${cardTurnMeta?.completedAt ?? 0}:${
          session.currentTurnSettled ? 1 : 0
        }:${session.historyEpoch}:${targetCardTurnId ?? ''}`;
        const turnsOmitted = params.knownTurnsVersion === turnsVersion;
        const turns =
          !turnsOmitted && cardTurnMeta ? [buildBoundedLiveTurn(cardTurnMeta, true)] : [];
        return {
          status: transcriptStatus,
          session: this.toSummary(session),
          cursor,
          events: [],
          turns,
          totalTurns,
          turnsVersion,
          ...(turnsOmitted ? { turnsOmitted: true } : {}),
          pendingRequests,
          ...(this.isLiveSessionWakeVisible(session) ? { needsConversationWake: true } : {}),
        };
      }

      const firstLiveSeq = session.ring[session.ringHead]?.event.seq;
      const gapBeforeSeq =
        afterSeq > 0 && firstLiveSeq !== undefined && firstLiveSeq > afterSeq + 1
          ? firstLiveSeq
          : undefined;
      const startIdx = findFirstSlotIndexAfterSeq(session.ring, session.ringHead, afterSeq);
      const events: SessionEvent[] = [];
      for (let i = startIdx; i < session.ring.length; i++) {
        const slot = session.ring[i];
        if (slot) events.push(slot.event);
      }
      if (cursor > session.lastObservedSeq) {
        session.lastObservedSeq = cursor;
      }

      const limit = Math.max(1, Math.min(params.turnsLimit ?? DEFAULT_TRANSCRIPT_TURNS_LIMIT, 64));
      let selectedMeta = sortedMeta.length > limit ? sortedMeta.slice(-limit) : sortedMeta;
      if (params.focusTurnId && !selectedMeta.some((t) => t.turnId === params.focusTurnId)) {
        const focused = sortedMeta.find((t) => t.turnId === params.focusTurnId);
        if (focused) {
          selectedMeta = [focused, ...selectedMeta.slice(-(limit - 1))].sort(
            (a, b) => a.turnNumber - b.turnNumber,
          );
        }
      }

      const extraOutputId = params.includeOutputForTurnId ?? '';
      const turnsVersion = `live:${session.turnCount}:${lastTurn?.completedAt ?? 0}:${
        session.currentTurnSettled ? 1 : 0
      }:${session.historyEpoch}:${limit}:${extraOutputId}`;
      const turnsOmitted = params.knownTurnsVersion === turnsVersion && !extraOutputId;
      const inlineBodyIds = new Set<string>([
        ...(lastTurn ? [lastTurn.turnId] : []),
        ...(params.focusTurnId ? [params.focusTurnId] : []),
        ...(params.includeOutputForTurnId ? [params.includeOutputForTurnId] : []),
      ]);
      const turns: TranscriptTurnRecord[] = turnsOmitted
        ? []
        : selectedMeta.map((t) => buildBoundedLiveTurn(t, inlineBodyIds.has(t.turnId)));

      return {
        status: transcriptStatus,
        session: this.toSummary(session),
        cursor,
        ...(gapBeforeSeq !== undefined ? { gapBeforeSeq } : {}),
        events,
        turns,
        totalTurns,
        ...(totalTurns > selectedMeta.length ? { turnsHasMore: true } : {}),
        turnsVersion,
        ...(turnsOmitted ? { turnsOmitted: true } : {}),
        pendingRequests,
        ...(this.isLiveSessionWakeVisible(session) ? { needsConversationWake: true } : {}),
      };
    }

    if (live && this.isTerminalSession(live) && !live.retainTranscripts) {
      this.requireAuthorizedSession(
        resolvedId,
        params.callerOwnerId,
        params.expectedDriver,
        viewCap,
      );
      return {
        status: 'expired',
        cursor: 0,
        events: [],
        turns: [],
        pendingRequests: [],
      };
    }

    const retainedRes = this.retainedStore.readAuthorizedRetainedTranscript({
      sessionId: resolvedId,
      afterSeq,
      callerOwnerId: params.callerOwnerId,
      expectedDriver: params.expectedDriver,
      ...(params.viewToken ? { viewToken: params.viewToken } : {}),
      ...(params.scope ? { scope: params.scope } : {}),
      ...(params.focusTurnId ? { focusTurnId: params.focusTurnId } : {}),
      ...(params.turnsLimit !== undefined ? { turnsLimit: params.turnsLimit } : {}),
      ...(params.includeOutputForTurnId
        ? { includeOutputForTurnId: params.includeOutputForTurnId }
        : {}),
      ...(params.knownTurnsVersion ? { knownTurnsVersion: params.knownTurnsVersion } : {}),
    });
    if (
      retainedRes.needsConversationWake &&
      this.hasActiveWakeLease(resolvedId, retainedRes.session?.lastTurnId)
    ) {
      const { needsConversationWake: _hideDuringLease, ...restRetained } = retainedRes;
      return restRetained;
    }
    return retainedRes;
  }

  async acknowledgeConversationWake(
    sessionId: string,
    callerOwnerId?: string,
    expectedDriver?: string,
    options?: { readonly turnId?: string; readonly lease?: boolean; readonly release?: boolean },
  ): Promise<{ readonly ok: boolean; readonly claimed: boolean; readonly turnId?: string }> {
    const resolvedId = this.resolveSessionIdentifier(sessionId, callerOwnerId, expectedDriver);
    const live = this.sessions.get(resolvedId);
    let targetTurnId: string | undefined;
    let hasPendingWake = false;

    if (live && this.servesSessionFromRam(live)) {
      this.requireAuthorizedSession(resolvedId, callerOwnerId, expectedDriver);
      targetTurnId = live.lastTurnId;
      hasPendingWake =
        Boolean(live.detachedWakeTurnId) &&
        live.detachedWakeTurnId === targetTurnId &&
        live.lastMcpDeliveredTurnId !== targetTurnId;
    } else {
      const auth = this.retainedStore.readAuthorizedSessionRecord({
        sessionId: resolvedId,
        callerOwnerId,
        expectedDriver,
      });
      if (auth.status === 'retained') {
        targetTurnId = auth.record.lastTurnId;
        hasPendingWake = Boolean(auth.record.needsConversationWake && targetTurnId);
      }
    }

    if (options?.release) {
      const activeLease = this.wakeClaimLeases.get(resolvedId);
      if (activeLease && (!options.turnId || activeLease.turnId === options.turnId)) {
        this.wakeClaimLeases.delete(resolvedId);
      }
      return { ok: true, claimed: false, ...(targetTurnId ? { turnId: targetTurnId } : {}) };
    }

    if (!hasPendingWake || !targetTurnId) {
      return { ok: true, claimed: false, ...(targetTurnId ? { turnId: targetTurnId } : {}) };
    }
    if (options?.turnId && options.turnId !== targetTurnId) {
      return { ok: true, claimed: false, turnId: targetTurnId };
    }

    if (options?.lease) {
      if (this.hasActiveWakeLease(resolvedId, targetTurnId)) {
        return { ok: true, claimed: false, turnId: targetTurnId };
      }
      this.wakeClaimLeases.set(resolvedId, {
        turnId: targetTurnId,
        expiresAt: Date.now() + WAKE_CLAIM_LEASE_MS,
      });
      return { ok: true, claimed: true, turnId: targetTurnId };
    }

    this.wakeClaimLeases.delete(resolvedId);
    if (live) {
      live.detachedWakeTurnId = undefined;
      if (live.retainTranscripts) {
        const clearStep = live.persistenceTail
          .catch(() => {})
          .then(async () => {
            await this.retainedStore.clearConversationWake(resolvedId).catch(() => {});
          });
        live.persistenceTail = clearStep;
        await clearStep;
      }
    } else {
      await this.retainedStore.clearConversationWake(resolvedId).catch(() => {});
    }
    return { ok: true, claimed: true, turnId: targetTurnId };
  }

  private clearSessionDetachedWake(session: ManagedSession): void {
    this.wakeClaimLeases.delete(session.sessionId);
    if (session.detachedWakeTurnId !== undefined) {
      session.detachedWakeTurnId = undefined;
      if (session.retainTranscripts) {
        session.persistenceTail = session.persistenceTail
          .catch(() => {})
          .then(async () => {
            await this.retainedStore.clearConversationWake(session.sessionId).catch(() => {});
          });
      }
    }
  }

  private markTurnDeliveredToMcp(session: ManagedSession): void {
    if (session.lastTurnId && session.lastMcpDeliveredTurnId !== session.lastTurnId) {
      session.lastMcpDeliveredTurnId = session.lastTurnId;
      session.firstDeliveredAt = Date.now();
    }
    this.clearSessionDetachedWake(session);
  }

  private markSnapshotDeliveredToMcp(session: ManagedSession, snap: WaitSnapshot): void {
    this.markTurnDeliveredToMcp(session);
    if (!session.retainTranscripts && snap.outputTruncated) {
      session.uncollectedPagedOutput = true;
    } else if (snap.status === 'settled' && !snap.outputTruncated) {
      session.uncollectedPagedOutput = false;
    }
  }

  private sliceOutputForPeek(
    full: string,
    outputOffset: number,
    outputLimit?: number,
  ): {
    outputSlice: string;
    outputOffset: number;
    outputTotalChars: number;
    outputHasMore: boolean;
  } {
    let actualOffset = Math.max(0, Math.floor(outputOffset));
    if (
      actualOffset > 0 &&
      actualOffset < full.length &&
      isLowSurrogate(full.charCodeAt(actualOffset)) &&
      isHighSurrogate(full.charCodeAt(actualOffset - 1))
    ) {
      actualOffset += 1;
    }
    const safeLimit = Math.max(
      1,
      Math.min(
        outputLimit !== undefined ? Math.floor(outputLimit) : MAX_INLINE_OUTPUT_CHARS,
        MAX_INLINE_OUTPUT_CHARS,
      ),
    );
    const chunk = slicePreservingSurrogates(full, actualOffset, safeLimit);
    return {
      outputSlice: chunk,
      outputOffset: actualOffset,
      outputTotalChars: full.length,
      outputHasMore: actualOffset + chunk.length < full.length,
    };
  }

  private sliceDetailsForPeek(
    fullDetails: string,
    detailsOffset?: number,
    detailsLimit?: number,
  ): {
    detailsSlice: string;
    detailsOffset: number;
    detailsTotalChars: number;
    detailsHasMore: boolean;
  } {
    let actualDetailsOffset = Math.max(0, Math.floor(detailsOffset ?? 0));
    if (
      actualDetailsOffset > 0 &&
      actualDetailsOffset < fullDetails.length &&
      isLowSurrogate(fullDetails.charCodeAt(actualDetailsOffset)) &&
      isHighSurrogate(fullDetails.charCodeAt(actualDetailsOffset - 1))
    ) {
      actualDetailsOffset += 1;
    }
    const safeDetailsLimit = Math.max(
      1,
      Math.min(
        detailsLimit !== undefined ? Math.floor(detailsLimit) : 16_384,
        MAX_INLINE_OUTPUT_CHARS,
      ),
    );
    const detailsChunk = slicePreservingSurrogates(
      fullDetails,
      actualDetailsOffset,
      safeDetailsLimit,
    );
    return {
      detailsSlice: detailsChunk,
      detailsOffset: actualDetailsOffset,
      detailsTotalChars: fullDetails.length,
      detailsHasMore: actualDetailsOffset + detailsChunk.length < fullDetails.length,
    };
  }

  async run(input: RunSessionInput): Promise<WaitSnapshot> {
    if (this.disposed) {
      throw new Error('SessionPool is shutting down and cannot accept new sessions.');
    }
    this.touch();
    if (!input.prompt || input.prompt.trim().length === 0) {
      throw new Error('Prompt must not be empty');
    }
    if (!input.cwd || input.cwd.trim().length === 0) {
      throw new Error('cwd must be a non-empty path');
    }

    const driver = this.requireDriver(input.driver);
    if (input.resumeNativeSessionId && !driver.supportsColdResume) {
      throw new Error(`Driver "${driver.driverId}" does not support resumeNativeSessionId.`);
    }
    const callerConfigPath = resolveCallerScopedConfigPath(
      input.callerEnv,
      this.options.globalConfigPath,
    );
    const loadedConfig = loadHarnessPluginConfig({
      cwd: input.cwd,
      pluginDataDir: input.pluginDataDir,
      globalConfigPath: callerConfigPath,
      ...(input.callerEnv ? { env: input.callerEnv } : {}),
    });
    const config = loadedConfig.merged;

    if (this.reservedSessionSlots >= this.poolMaxActiveSessions) {
      await this.reclaimAndAssertCapacitySlot();
    }

    const convOverrides = input.callerOwnerId
      ? this.conversationStore.get(input.callerOwnerId, driver.driverId)
      : undefined;

    this.pendingSessionStarts += 1;
    let sessionId: string;
    let session: ManagedSession;
    let sink: DriverSessionSink;
    let openSpec: DriverOpenSpec;
    let onApprovalRequest: OnApprovalRequest;
    try {
      let discoveredTargets: readonly TargetDescriptor[] | undefined;
      let discoveredDefaultTarget = driver.driverId === 'codex' ? 'codex' : undefined;
      if (
        driver.driverId === 'acp' &&
        !input.target &&
        !convOverrides?.defaultTarget &&
        !loadedConfig.workspaceLayer.acpDefaultTarget &&
        !loadedConfig.pluginLayer.acpDefaultTarget &&
        !loadedConfig.globalLayer.acpDefaultTarget
      ) {
        discoveredTargets = await driver.listTargets(
          input.cwd,
          input.pluginDataDir,
          input.callerEnv,
        );
        discoveredDefaultTarget = resolveDefaultTargetFromList(
          driver.driverId,
          undefined,
          discoveredTargets,
        );
      }

      if (this.disposed) {
        throw new Error('SessionPool is shutting down and cannot accept new sessions.');
      }

      const intent = input.intent !== undefined ? assertTurnIntent(input.intent) : undefined;
      onApprovalRequest =
        input.onApprovalRequest !== undefined
          ? assertOnApprovalRequest(input.onApprovalRequest)
          : 'ask';
      const keepOpen = input.keepOpen === true;
      const effective = resolveEffectiveSessionChoices({
        driverId: driver.driverId,
        loadedConfig,
        conversationOverrides: convOverrides,
        explicit: {
          ...(input.target ? { target: input.target } : {}),
          ...(input.runtime ? { runtime: input.runtime } : {}),
          ...(input.permissionTier ? { permissionTier: input.permissionTier } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
          ...(intent ? { intent } : {}),
        },
        defaultTargetFallback: discoveredDefaultTarget ?? input.target ?? driver.driverId,
      });

      const resolvedTargetId = effective.targetId ?? driver.driverId;
      const resumeNativeId = input.resumeNativeSessionId?.trim() || undefined;
      if (resumeNativeId) {
        this.assertNativeSessionAvailableForRun({
          driver: driver.driverId,
          targetId: resolvedTargetId,
          nativeSessionId: resumeNativeId,
          callerOwnerId: input.callerOwnerId,
        });
      }
      const openDefaults = driver.resolveOpenDefaults?.(config, resolvedTargetId);
      const permissionTier = effective.effectiveTier;
      const runtimePreference = assertRuntimePreference(
        effective.runtime ?? openDefaults?.runtime ?? 'auto',
        'runtime',
      );
      const effectiveModel = effective.model ?? openDefaults?.model;
      const effectiveEffort = effective.effort ?? openDefaults?.effort;

      const extraDirs = input.additionalDirectories ?? [];
      let canonicalRoots: readonly string[] = [];
      try {
        canonicalRoots = canonicalizeAllowedRoots(input.cwd, extraDirs);
      } catch {
        canonicalRoots = [];
      }

      sessionId = randomUUID();
      const viewToken = randomBytes(16).toString('hex');
      const waitToken = randomBytes(16).toString('hex');
      const aliasName = this.allocateSessionAlias(
        input.callerOwnerId,
        driver.driverId,
        sessionId,
        input.name,
      );

      let transcriptFileUri: string | undefined;
      try {
        const stub = writeSessionRoutingStub({
          baseDir: input.pluginDataDir || this.stateDir,
          sessionId,
          driver: driver.driverId,
          viewToken,
        });
        transcriptFileUri = stub.fileUri;
      } catch {
        transcriptFileUri = undefined;
      }

      const now = Date.now();
      const startupAbort = new AbortController();

      session = {
        sessionId,
        name: aliasName,
        driver,
        cwd: input.cwd,
        additionalDirectories: extraDirs,
        canonicalRoots,
        permissionTier,
        maxPermissionTier: effective.effectiveMaxTier,
        ...(effectiveModel ? { currentModel: effectiveModel } : {}),
        ...(effectiveEffort ? { currentEffort: effectiveEffort } : {}),
        idleTtlMs: this.options.sessionIdleTtlMs ?? config.sessionIdleTtlMs,
        keepOpen,
        retainTranscripts: config.retainTranscripts,
        activeTurnApprovalPolicy: onApprovalRequest,
        currentTurnAutoDeniedCount: 0,
        uncollectedPagedOutput: false,
        viewToken,
        waitToken,
        ...(input.label ? { label: input.label } : {}),
        ...(input.callerOwnerId ? { ownerConversationId: input.callerOwnerId } : {}),
        authorizedWorkerIds: new Set(
          input.workerConversationId ? [input.workerConversationId] : [],
        ),
        ...(transcriptFileUri ? { transcriptFileUri } : {}),
        ...(input.workerConversationId ? { activeTurnWorkerId: input.workerConversationId } : {}),
        ...(resumeNativeId ? {} : { activeTurnId: 'turn-1' }),
        ...(input.pluginDataDir ? { pluginDataDir: input.pluginDataDir } : {}),
        configEnv: captureCallerConfigEnv(input.callerEnv),
        targetId: resolvedTargetId,
        nativeSessionId: resumeNativeId ?? '',
        capabilities: { steer: false, resume: false },
        startupAbort,
        startupInterrupted: false,
        state: 'starting',
        turnCount: 0,
        ring: [],
        ringHead: 0,
        eventBytes: 0,
        nextSeq: 1,
        lastObservedSeq: 0,
        lastCoalescedAt: 0,
        pendingRequests: new Map(),
        resolvedRequestIds: new Set(),
        rememberedScopes: new Set(),
        turnHistory: new Map(),
        turnOutputs: new Map(),
        persistedTurnIds: new Set(),
        currentTurnSettled: false,
        activeMcpWaiters: 0,
        liveStreamTail: '',
        historyEpoch: 0,
        createdAt: now,
        updatedAt: now,
        lifecycleTail: Promise.resolve(),
        persistenceTail: Promise.resolve(),
        waiters: new Set(),
      };

      this.sessions.set(sessionId, session);
      if (session.retainTranscripts) {
        void this.persistRetainedSessionSnapshot(session).catch(() => {});
      }

      sink = this.createSink(session);
      openSpec = {
        sessionId,
        cwd: session.cwd,
        additionalDirectories: session.additionalDirectories,
        permissionTier: session.permissionTier,
        maxPermissionTier: session.maxPermissionTier,
        runtimePreference,
        config,
        ...(resolvedTargetId && resolvedTargetId !== driver.driverId
          ? { target: resolvedTargetId }
          : input.target
            ? { target: input.target }
            : {}),
        ...(input.resumeNativeSessionId
          ? {
              resumeNativeSessionId: input.resumeNativeSessionId.trim(),
              hydrateHistory: true,
              onHistoryHydrated: (turns: readonly HydratedNativeTurn[], totalTurnCount?: number) => {
                this.applyHydratedHistoryToSession(session, turns, totalTurnCount);
              },
            }
          : {}),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        ...(input.pluginDataDir ? { pluginDataDir: input.pluginDataDir } : {}),
        ...(input.callerEnv ? { callerEnv: input.callerEnv } : {}),
        ...(input.startupTimeoutMs ? { startupTimeoutMs: input.startupTimeoutMs } : {}),
        onCatalogObserved: (catalog) => {
          this.panelStateService.recordObservedCatalog(
            driver.driverId,
            catalog,
            input.callerEnv,
            discoveredTargets,
            session.resolvedRuntime ? { runtime: session.resolvedRuntime } : undefined,
          );
        },
      };
    } finally {
      this.pendingSessionStarts = Math.max(0, this.pendingSessionStarts - 1);
    }

    const startSeq = 0;
    const boundedWait = Math.max(
      0,
      Math.min(input.waitMs ?? DEFAULT_HOST_WAIT_MS, MAX_HOST_WAIT_MS),
    );

    let startupFailed = false;
    const startupTask = (async (): Promise<void> => {
      const openAbortSignal = session.startupAbort?.signal;
      let openedHandle: DriverSessionHandle | undefined;
      try {
        openedHandle = await driver.openSession(openSpec, sink, openAbortSignal);
      } catch (err: unknown) {
        startupFailed = true;
        session.startupAbort = undefined;
        session.activeTurnWorkerId = undefined;
        session.activeTurnId = undefined;
        this.releaseSessionAlias(
          session.ownerConversationId,
          session.driver.driverId,
          session.sessionId,
          session.name,
        );
        if (session.state === 'closing' || session.state === 'closed') {
          return;
        }
        if (session.startupInterrupted || openAbortSignal?.aborted) {
          session.state = 'closed';
          session.lastStopReason = 'cancelled';
          session.currentTurnSettled = true;
          session.currentTurnStopReason = 'cancelled';
          session.updatedAt = Date.now();
          this.notifyWaiters(session);
          await session.persistenceTail.catch(() => {});
          await this.retainedStore
            .deleteSession(session.sessionId, session.transcriptFileUri)
            .catch(() => {});
          return;
        }
        session.state = 'failed';
        session.lastStopReason = 'error';
        session.lastDiagnostic = err instanceof Error ? err.message : String(err);
        session.currentTurnSettled = true;
        session.currentTurnStopReason = 'error';
        session.currentTurnDiagnostic = session.lastDiagnostic;
        session.updatedAt = Date.now();
        this.notifyWaiters(session);
        await session.persistenceTail.catch(() => {});
        await this.retainedStore
          .deleteSession(session.sessionId, session.transcriptFileUri)
          .catch(() => {});
        return;
      }

      session.startupAbort = undefined;
      if (input.resumeNativeSessionId) {
        try {
          this.assertNativeSessionAvailableForRun({
            driver: driver.driverId,
            targetId: openedHandle.targetId,
            nativeSessionId: openedHandle.nativeSessionId,
            callerOwnerId: input.callerOwnerId,
            excludeSessionId: session.sessionId,
          });
        } catch (conflictErr: unknown) {
          startupFailed = true;
          await openedHandle.close().catch(() => {});
          this.releaseSessionAlias(
            session.ownerConversationId,
            session.driver.driverId,
            session.sessionId,
            session.name,
          );
          session.state = 'failed';
          session.lastStopReason = 'error';
          session.lastDiagnostic =
            conflictErr instanceof Error ? conflictErr.message : String(conflictErr);
          session.currentTurnSettled = true;
          session.currentTurnStopReason = 'error';
          session.currentTurnDiagnostic = session.lastDiagnostic;
          session.updatedAt = Date.now();
          this.notifyWaiters(session);
          await session.persistenceTail.catch(() => {});
          await this.retainedStore
            .deleteSession(session.sessionId, session.transcriptFileUri)
            .catch(() => {});
          return;
        }
      }
      session.targetId = openedHandle.targetId;
      session.nativeSessionId = openedHandle.nativeSessionId;
      session.resolvedRuntime = openedHandle.resolvedRuntime;
      if (openedHandle.currentModel) {
        session.currentModel = openedHandle.currentModel;
      }
      if (openedHandle.currentEffort) {
        session.currentEffort = openedHandle.currentEffort;
      }

      if (
        session.state === 'closing' ||
        session.state === 'closed' ||
        session.startupInterrupted ||
        openAbortSignal?.aborted
      ) {
        session.activeTurnWorkerId = undefined;
        session.activeTurnId = undefined;
        await openedHandle.close().catch(() => {});
        if (session.state !== 'closed') {
          session.state = 'closed';
          session.lastStopReason = 'cancelled';
          session.currentTurnSettled = true;
          session.currentTurnStopReason = 'cancelled';
          session.updatedAt = Date.now();
          this.notifyWaiters(session);
        }
        await this.retainedStore
          .deleteSession(session.sessionId, session.transcriptFileUri)
          .catch(() => {});
        return;
      }

      session.handle = openedHandle;
      session.capabilities = openedHandle.capabilities;
      session.permissionTier = openedHandle.effectivePermissionTier;
      this.enqueueTurn(session, {
        prompt: input.prompt,
        requestedTier: session.permissionTier,
        onApprovalRequest,
        origin: input.workerConversationId ? 'worker' : 'parent',
        workerConversationId: input.workerConversationId,
        model: session.currentModel,
        effort: session.currentEffort,
      });
    })();

    session.lifecycleTail = startupTask.catch(() => {});

    if (boundedWait === 0) {
      return this.buildSnapshot(session, startSeq, undefined, true);
    }

    const snapshot = await this.wait(
      sessionId,
      boundedWait,
      startSeq,
      input.callerOwnerId,
      input.driver,
      input.waitSignal,
      undefined,
      'mcp',
    );

    if ((startupFailed || session.turnCount === 0) && session.state === 'failed') {
      const diag = session.lastDiagnostic ?? 'Subagent startup failed';
      this.sessions.delete(sessionId);
      this.releaseSessionAlias(
        session.ownerConversationId,
        session.driver.driverId,
        session.sessionId,
        session.name,
      );
      await session.persistenceTail.catch(() => {});
      await this.retainedStore
        .deleteSession(sessionId, session.transcriptFileUri)
        .catch(() => {});
      throw new Error(diag);
    }

    return snapshot;
  }

  private async reclaimAndAssertCapacitySlot(): Promise<void> {
    if (this.reservedSessionSlots >= this.poolMaxActiveSessions) {
      const reclaimCandidate = [...this.sessions.values()]
        .filter(
          (s) =>
            s.state === 'idle' &&
            !s.keepOpen &&
            this.isLatestTurnDeliveredToMcp(s) &&
            !s.uncollectedPagedOutput,
        )
        .sort((a, b) => a.updatedAt - b.updatedAt)[0];
      if (reclaimCandidate) {
        await this.finalizeClose(reclaimCandidate).catch(() => {});
      }
    }
    if (this.reservedSessionSlots >= this.poolMaxActiveSessions) {
      throw new Error(
        `SessionPool capacity reached (${this.poolMaxActiveSessions} active sessions). Cancel an idle session with cancel before starting another.`,
      );
    }
  }

  private hydrateManagedSessionFromRetained(
    rec: RetainedSessionRecord,
    driver: SubagentDriver,
    input: ResumeSessionInput,
  ): ManagedSession {
    const extraDirs = rec.additionalDirectories ? [...rec.additionalDirectories] : [];
    let canonicalRoots: readonly string[] = [];
    try {
      canonicalRoots = canonicalizeAllowedRoots(rec.cwd, extraDirs);
    } catch {
      canonicalRoots = [];
    }

    const aliasName = this.rehydrateSessionAlias(
      rec.ownerConversationId,
      driver.driverId,
      rec.sessionId,
      rec.name,
    );
    const viewToken = rec.viewToken ?? randomBytes(16).toString('hex');
    const waitToken = rec.waitToken ?? randomBytes(16).toString('hex');

    let transcriptFileUri = rec.transcriptFileUri;
    if (!transcriptFileUri) {
      try {
        transcriptFileUri = writeSessionRoutingStub({
          baseDir: input.pluginDataDir || this.stateDir,
          sessionId: rec.sessionId,
          driver: driver.driverId,
          viewToken,
        }).fileUri;
      } catch {
        transcriptFileUri = undefined;
      }
    }

    const turnHistory = new Map<string, TranscriptTurnRecord>();
    const turnOutputs = new Map<string, string>();
    const persistedTurnIds = new Set<string>();
    const pagedTurns = this.retainedStore.readTurns(rec.sessionId, { turnsLimit: 64 });
    for (const t of pagedTurns.turns) {
      const { outputText, ...metaOnly } = t;
      turnHistory.set(t.turnId, metaOnly);
      persistedTurnIds.add(t.turnId);
      if (outputText !== undefined && !t.outputTruncated) {
        turnOutputs.set(t.turnId, outputText);
      }
    }

    const storedEvents = this.retainedStore.readEvents(rec.sessionId, 0).events;
    const ring: Array<RingSlot | undefined> = [];
    let eventBytes = 0;
    let maxSeq = rec.latestSeq;
    for (const ev of storedEvents) {
      const bytes = estimateEventBytes(ev.payload);
      ring.push({ event: ev, bytes });
      eventBytes += bytes;
      if (ev.seq > maxSeq) maxSeq = ev.seq;
    }

    const session: ManagedSession = {
      sessionId: rec.sessionId,
      name: aliasName,
      driver,
      cwd: rec.cwd,
      additionalDirectories: extraDirs,
      canonicalRoots,
      permissionTier: rec.permissionTier,
      maxPermissionTier: rec.permissionTier,
      ...(rec.model ? { currentModel: rec.model } : {}),
      ...(rec.effort ? { currentEffort: rec.effort } : {}),
      idleTtlMs: this.options.sessionIdleTtlMs ?? DEFAULT_SUBAGENT_CONFIG.sessionIdleTtlMs,
      keepOpen: true,
      retainTranscripts: true,
      activeTurnApprovalPolicy: 'ask',
      currentTurnAutoDeniedCount: 0,
      ...(rec.needsConversationWake
        ? { detachedWakeTurnId: rec.lastTurnId }
        : rec.lastTurnId
          ? { lastMcpDeliveredTurnId: rec.lastTurnId }
          : {}),
      uncollectedPagedOutput: false,
      viewToken,
      waitToken,
      ...(rec.label ? { label: rec.label } : {}),
      ...(rec.ownerConversationId ? { ownerConversationId: rec.ownerConversationId } : {}),
      authorizedWorkerIds: new Set(rec.authorizedWorkerIds ?? []),
      ...(transcriptFileUri ? { transcriptFileUri } : {}),
      ...(rec.lastTurnId ? { lastTurnId: rec.lastTurnId } : {}),
      ...(input.pluginDataDir ? { pluginDataDir: input.pluginDataDir } : {}),
      configEnv: captureCallerConfigEnv(input.configEnv ?? input.callerEnv),
      targetId: rec.targetId,
      nativeSessionId: rec.nativeSessionId,
      ...(rec.resolvedRuntime ? { resolvedRuntime: rec.resolvedRuntime } : {}),
      capabilities: { steer: false, resume: false },
      startupInterrupted: false,
      state: 'closed',
      turnCount: rec.turnCount,
      ring,
      ringHead: 0,
      eventBytes,
      nextSeq: maxSeq + 1,
      lastObservedSeq: maxSeq,
      lastCoalescedAt: 0,
      pendingRequests: new Map(),
      resolvedRequestIds: new Set(),
      rememberedScopes: new Set(),
      turnHistory,
      turnOutputs,
      persistedTurnIds,
      currentTurnSettled: true,
      activeMcpWaiters: 0,
      liveStreamTail: '',
      ...(rec.lastOutputPreview ? { lastOutputPreview: rec.lastOutputPreview } : {}),
      ...(rec.lastStopReason ? { lastStopReason: rec.lastStopReason } : {}),
      ...(rec.lastDiagnostic ? { lastDiagnostic: rec.lastDiagnostic } : {}),
      historyEpoch: rec.historyEpoch ?? 0,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      lifecycleTail: Promise.resolve(),
      persistenceTail: Promise.resolve(),
      waiters: new Set(),
    };
    this.sessions.set(rec.sessionId, session);
    return session;
  }

  private async reopenClosedSessionHandle(
    session: ManagedSession,
    input: ResumeSessionInput,
    effective: EffectiveSessionChoices,
    config: SubagentGlobalConfig,
    desiredTier: PermissionTier,
    desiredModel: string | undefined,
    desiredEffort: string | undefined,
  ): Promise<void> {
    if (this.reservedSessionSlots >= this.poolMaxActiveSessions) {
      await this.reclaimAndAssertCapacitySlot();
    }
    const startupAbort = new AbortController();
    session.startupAbort = startupAbort;
    session.startupInterrupted = false;
    session.closePromise = undefined;
    session.state = 'starting';
    session.updatedAt = Date.now();

    const openDefaults = session.driver.resolveOpenDefaults?.(config, session.targetId);
    const runtimePreference = assertRuntimePreference(
      session.resolvedRuntime ?? effective.runtime ?? openDefaults?.runtime ?? 'auto',
      'runtime',
    );
    const effectivePluginDataDir = input.pluginDataDir ?? session.pluginDataDir;
    const effectiveCallerEnv: Record<string, string> = {
      ...captureSanitizedCallerEnv(process.env),
      ...session.configEnv,
      ...(input.callerEnv ?? {}),
    };

    if (session.retainTranscripts) {
      if (session.turnHistory.size === 0) {
        const pagedTurns = this.retainedStore.readTurns(session.sessionId, { turnsLimit: 64 });
        for (const t of pagedTurns.turns) {
          const { outputText, ...metaOnly } = t;
          session.turnHistory.set(t.turnId, metaOnly);
          session.persistedTurnIds.add(t.turnId);
          if (outputText !== undefined && !t.outputTruncated) {
            session.turnOutputs.set(t.turnId, outputText);
          }
        }
      }
      if (session.ring.length <= session.ringHead) {
        const storedEvents = this.retainedStore.readEvents(session.sessionId, 0).events;
        session.ring = [];
        session.ringHead = 0;
        session.eventBytes = 0;
        for (const ev of storedEvents) {
          const bytes = estimateEventBytes(ev.payload);
          session.ring.push({ event: ev, bytes });
          session.eventBytes += bytes;
          if (ev.seq >= session.nextSeq) {
            session.nextSeq = ev.seq + 1;
          }
        }
      }
    }

    const needsHistoryHydration =
      session.turnHistory.size === 0 ||
      (session.ring.length <= session.ringHead &&
        !this.retainedStore.hasSessionEvents(session.sessionId));

    const openSpec: DriverOpenSpec = {
      sessionId: session.sessionId,
      cwd: session.cwd,
      additionalDirectories: session.additionalDirectories,
      permissionTier: desiredTier,
      maxPermissionTier: session.maxPermissionTier,
      runtimePreference,
      config,
      ...(session.targetId && session.targetId !== session.driver.driverId
        ? { target: session.targetId }
        : {}),
      resumeNativeSessionId: session.nativeSessionId,
      ...(needsHistoryHydration
        ? {
            hydrateHistory: true,
            onHistoryHydrated: (turns: readonly HydratedNativeTurn[], totalTurnCount?: number) => {
              this.applyHydratedHistoryToSession(session, turns, totalTurnCount);
            },
          }
        : {}),
      ...(desiredModel ? { model: desiredModel } : {}),
      ...(desiredEffort ? { effort: desiredEffort } : {}),
      ...(effectivePluginDataDir ? { pluginDataDir: effectivePluginDataDir } : {}),
      ...(effectiveCallerEnv ? { callerEnv: effectiveCallerEnv } : {}),
      onCatalogObserved: (catalog) => {
        this.panelStateService.recordObservedCatalog(
          session.driver.driverId,
          catalog,
          effectiveCallerEnv,
          undefined,
          session.resolvedRuntime ? { runtime: session.resolvedRuntime } : undefined,
        );
      },
    };

    let openedHandle: DriverSessionHandle;
    try {
      openedHandle = await session.driver.openSession(
        openSpec,
        this.createSink(session),
        startupAbort.signal,
      );
    } catch (err: unknown) {
      session.startupAbort = undefined;
      session.handle = undefined;
      session.state = 'closed';
      session.updatedAt = Date.now();
      this.notifyWaiters(session);
      throw err;
    }

    session.startupAbort = undefined;
    const postOpenState = (session as { state: SessionState }).state;
    if (
      session.startupInterrupted ||
      startupAbort.signal.aborted ||
      postOpenState === 'closing' ||
      postOpenState === 'closed'
    ) {
      await openedHandle.close().catch(() => {});
      session.handle = undefined;
      session.state = 'closed';
      session.updatedAt = Date.now();
      this.notifyWaiters(session);
      throw new Error(`Session ${session.sessionId} reopen was interrupted.`);
    }

    session.handle = openedHandle;
    session.capabilities = openedHandle.capabilities;
    session.targetId = openedHandle.targetId;
    session.nativeSessionId = openedHandle.nativeSessionId;
    session.resolvedRuntime = openedHandle.resolvedRuntime;
    session.permissionTier = openedHandle.effectivePermissionTier;
    if (openedHandle.currentModel) {
      session.currentModel = openedHandle.currentModel;
    }
    if (openedHandle.currentEffort) {
      session.currentEffort = openedHandle.currentEffort;
    }
    session.state = 'idle';
    session.updatedAt = Date.now();
  }

  async resume(input: ResumeSessionInput): Promise<WaitSnapshot> {
    if (this.disposed) {
      throw new Error('SessionPool is shutting down and cannot resume sessions.');
    }
    this.touch();
    if (!input.prompt || input.prompt.trim().length === 0) {
      throw new Error('Prompt must not be empty');
    }

    const resolvedId = this.resolveSessionIdentifier(
      input.sessionId,
      input.callerOwnerId,
      input.expectedDriver,
    );

    let session: ManagedSession;
    if (this.sessions.has(resolvedId)) {
      session = this.requireAuthorizedSession(
        resolvedId,
        input.callerOwnerId,
        input.expectedDriver,
      );
    } else {
      const retainedAuth = this.retainedStore.readAuthorizedSessionRecord({
        sessionId: resolvedId,
        callerOwnerId: input.callerOwnerId,
        expectedDriver: input.expectedDriver,
      });
      if (retainedAuth.status === 'expired') {
        throw new Error(`Session "${resolvedId}" not found (it may have expired or been evicted).`);
      }
      const retainedDriver = this.requireDriver(retainedAuth.record.driver);
      const canRecoverFailedRetained =
        Boolean(retainedDriver.supportsColdResume) &&
        Boolean(retainedAuth.record.nativeSessionId) &&
        retainedAuth.record.turnCount >= 1;
      if (
        (retainedAuth.record.state === 'failed' ||
          retainedAuth.record.lastStopReason === 'error') &&
        !canRecoverFailedRetained
      ) {
        throw new Error(
          `Session ${resolvedId} has failed${
            retainedAuth.record.lastDiagnostic ? ` (${retainedAuth.record.lastDiagnostic})` : ''
          } and cannot accept follow-up turns. Start a new session with run.`,
        );
      }
      if (!retainedDriver.supportsColdResume || !retainedAuth.record.nativeSessionId) {
        throw new Error(`Session ${resolvedId} is already closed. Start a new session with run.`);
      }
      session = this.hydrateManagedSessionFromRetained(retainedAuth.record, retainedDriver, input);
    }

    if (session.state === 'closing') {
      throw new Error(`Session ${resolvedId} is already closed. Start a new session with run.`);
    }
    if (session.state === 'failed') {
      if (
        !session.driver.supportsColdResume ||
        !session.nativeSessionId ||
        session.turnCount < 1
      ) {
        throw new Error(
          `Session ${resolvedId} has failed${
            session.lastDiagnostic ? ` (${session.lastDiagnostic})` : ''
          } and cannot accept follow-up turns. Start a new session with run.`,
        );
      }
      const staleHandle = session.handle;
      session.handle = undefined;
      if (staleHandle) {
        await staleHandle.close().catch(() => {});
      }
    }
    if (session.state === 'starting') {
      throw new Error(
        `Session ${resolvedId} is currently starting or hydrating; wait or cancel first.`,
      );
    }
    if (session.state === 'running') {
      throw new Error(
        `Session ${resolvedId} is currently running. Use steer to inject instructions mid-turn, or wait/cancel first.`,
      );
    }
    if (session.state === 'requires_action') {
      const firstId = session.pendingRequests.keys().next().value;
      throw new Error(
        `Session ${resolvedId} is waiting for action (${String(firstId)}). Call respond or cancel first.`,
      );
    }

    const needsColdReopen =
      session.state === 'closed' || session.state === 'failed' || !session.handle;
    if (needsColdReopen) {
      if (!session.driver.supportsColdResume || !session.nativeSessionId) {
        throw new Error(`Session ${resolvedId} is already closed. Start a new session with run.`);
      }
    } else if (session.state !== 'idle') {
      throw new Error(`Session ${resolvedId} cannot accept send from state "${session.state}".`);
    } else if (!session.handle || !session.handle.capabilities.resume) {
      throw new Error(`Session ${resolvedId} does not support multi-turn send.`);
    }

    if (input.configEnv || input.callerEnv) {
      session.configEnv = captureCallerConfigEnv(input.configEnv ?? input.callerEnv);
    }
    const resumeConfigPath = resolveCallerScopedConfigPath(
      session.configEnv,
      this.options.globalConfigPath,
    );
    const loadedConfig = loadHarnessPluginConfig({
      cwd: session.cwd,
      pluginDataDir: input.pluginDataDir ?? session.pluginDataDir,
      globalConfigPath: resumeConfigPath,
      ...(Object.keys(session.configEnv).length > 0 ? { env: session.configEnv } : {}),
    });
    const convOverrides = session.ownerConversationId
      ? this.conversationStore.get(session.ownerConversationId, session.driver.driverId)
      : undefined;
    const intent = input.intent !== undefined ? assertTurnIntent(input.intent) : undefined;
    const effective = resolveEffectiveSessionChoices({
      driverId: session.driver.driverId,
      loadedConfig,
      conversationOverrides: convOverrides,
      explicit: {
        target: session.targetId,
        ...(input.permissionTier ? { permissionTier: input.permissionTier } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(intent ? { intent } : {}),
      },
      defaultTargetFallback: session.targetId,
    });

    const prevMaxTier = session.maxPermissionTier;
    session.maxPermissionTier = effective.effectiveMaxTier;

    const nextTier =
      intent === 'review'
        ? 'read-only'
        : input.permissionTier !== undefined || convOverrides?.permissionTier !== undefined
          ? effective.effectiveTier
          : TIER_RANK[session.permissionTier] <= TIER_RANK[session.maxPermissionTier]
            ? session.permissionTier
            : session.maxPermissionTier;

    const nextModel = input.model ?? effective.model ?? session.currentModel;
    const isModelSwitchWithoutExplicitEffort =
      nextModel !== session.currentModel && input.effort === undefined;
    const nextEffort =
      input.effort !== undefined
        ? assertEffortIdentifier(input.effort, 'effort')
        : isModelSwitchWithoutExplicitEffort
          ? effective.effort
          : effective.effort ?? session.currentEffort;

    if (needsColdReopen) {
      await this.reopenClosedSessionHandle(
        session,
        input,
        effective,
        loadedConfig.merged,
        nextTier,
        nextModel,
        nextEffort,
      );
      if (!session.handle || !session.handle.capabilities.resume) {
        throw new Error(`Session ${resolvedId} does not support multi-turn send.`);
      }
    } else if (nextTier !== session.permissionTier) {
      try {
        session.handle?.validateTierChange?.(nextTier);
      } catch (err: unknown) {
        if (
          TIER_RANK[session.maxPermissionTier] < TIER_RANK[prevMaxTier] &&
          TIER_RANK[session.maxPermissionTier] < TIER_RANK[session.permissionTier]
        ) {
          await this.close(
            session.sessionId,
            session.ownerConversationId,
            session.driver.driverId,
          );
          throw new Error(
            `Session ${session.sessionId} was closed because maxPermissionTier was tightened to "${session.maxPermissionTier}" and the active handle cannot downgrade in-place: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        throw err;
      }
      if (TIER_RANK[nextTier] < TIER_RANK[session.permissionTier]) {
        session.rememberedScopes.clear();
      }
    }

    const onApprovalRequest =
      input.onApprovalRequest !== undefined
        ? assertOnApprovalRequest(input.onApprovalRequest)
        : 'ask';
    session.keepOpen = input.keepOpen !== undefined ? Boolean(input.keepOpen) : true;
    session.currentModel = nextModel;
    session.currentEffort = nextEffort;

    const startSeq = session.nextSeq - 1;
    this.enqueueTurn(session, {
      prompt: input.prompt,
      requestedTier: nextTier,
      onApprovalRequest,
      origin: input.origin ?? (input.workerConversationId ? 'worker' : 'parent'),
      workerConversationId: input.workerConversationId,
      model: nextModel,
      effort: nextEffort,
    });
    return this.wait(
      session.sessionId,
      input.waitMs ?? DEFAULT_HOST_WAIT_MS,
      startSeq,
      input.callerOwnerId,
      input.expectedDriver,
      input.waitSignal,
      undefined,
      input.origin === 'user_resume' ? 'ui' : 'mcp',
    );
  }

  async steer(
    sessionId: string,
    message: string,
    callerOwnerId?: string,
    expectedDriver?: string,
    expectedTurnId?: string,
    origin: 'parent' | 'ui' = 'parent',
  ): Promise<{
    readonly accepted: boolean;
    readonly reason?: string;
    readonly pendingRequestIds?: readonly string[];
    readonly session: SessionSummary;
  }> {
    this.touch();
    const resolvedId = this.resolveSessionIdentifier(sessionId, callerOwnerId, expectedDriver);
    const session = this.requireAuthorizedSession(resolvedId, callerOwnerId, expectedDriver);

    if (session.state === 'requires_action') {
      const pendingIds = [...session.pendingRequests.keys()];
      return {
        accepted: false,
        reason: `Session is paused waiting for action (${pendingIds.join(', ')}). Resolve pending request(s) with respond before steering.`,
        pendingRequestIds: pendingIds,
        session: this.toSummary(session),
      };
    }

    if (session.state !== 'running' || !session.handle) {
      return {
        accepted: false,
        reason: `Session is in state "${session.state}" (steer requires an active running turn; use send when idle).`,
        session: this.toSummary(session),
      };
    }
    if (expectedTurnId && session.activeTurnId && expectedTurnId !== session.activeTurnId) {
      return {
        accepted: false,
        reason: `Turn "${expectedTurnId}" is no longer active (active turn: "${session.activeTurnId}").`,
        session: this.toSummary(session),
      };
    }
    if (!session.handle.steerTurn || !session.handle.capabilities.steer) {
      return {
        accepted: false,
        reason:
          'Underlying harness target does not advertise mid-turn steering; wait or cancel first.',
        session: this.toSummary(session),
      };
    }

    const res = await session.handle.steerTurn(message);
    if (res.accepted && session.activeTurnId) {
      this.appendEvent(session, {
        type: 'steer_injected',
        turnId: session.activeTurnId,
        origin,
        messagePreview: makePreview(message) ?? message.slice(0, 200),
      });
    }
    session.updatedAt = Date.now();
    return {
      ...res,
      session: this.toSummary(session),
    };
  }

  async respond(input: RespondSessionInput): Promise<WaitSnapshot> {
    this.touch();
    const resolvedId = this.resolveSessionIdentifier(
      input.sessionId,
      input.callerOwnerId,
      input.expectedDriver,
    );
    const session = this.requireAuthorizedSession(
      resolvedId,
      input.callerOwnerId,
      input.expectedDriver,
    );
    const origin = input.origin ?? 'mcp';

    const isBatch = Array.isArray(input.requestIds) && input.requestIds.length > 0;
    const rawIds = isBatch
      ? [...new Set(input.requestIds!.map((id) => id.trim()).filter(Boolean))]
      : input.requestId
        ? [input.requestId.trim()]
        : [];

    if (rawIds.length === 0) {
      throw new Error('respond requires requestId or a non-empty requestIds array.');
    }

    if (isBatch) {
      const outcome = input.resolution.outcome;
      if (
        (outcome !== 'approved' && outcome !== 'denied' && outcome !== 'cancelled') ||
        (outcome === 'approved' && input.resolution.rememberForSession)
      ) {
        throw new Error(
          'Batch respond(requestIds) only supports one-shot decision="approved" (without rememberForSession), "denied", or "cancelled".',
        );
      }
    }

    // Phase 1: Pre-validate 100% of requested IDs BEFORE mutating any state
    const liveTargets: PendingActionEntry[] = [];
    let allAlreadyResolved = true;

    for (const id of rawIds) {
      const pending = session.pendingRequests.get(id);
      if (!pending) {
        if (session.resolvedRequestIds.has(id)) {
          continue;
        }
        throw new Error(
          `No matching pending action request "${id}" on session ${resolvedId} (current state: ${session.state}, pending: ${session.pendingRequests.size}).`,
        );
      }
      allAlreadyResolved = false;

      if (isBatch) {
        if (pending.request.kind !== 'permission') {
          throw new Error(
            `Batch respond cannot include non-permission request "${id}" (kind="${pending.request.kind}").`,
          );
        }
        if (isChooserGuardRequest(pending.request)) {
          throw new Error(
            `Batch respond cannot include chooser-guarded request "${id}"; resolve it individually with decision="selected".`,
          );
        }
      }
      validateResolutionForPendingRequest(pending.request, input.resolution);
      liveTargets.push(pending);
    }

    // Idempotent path: request(s) were already settled (e.g. via Side-Panel UI)
    if (allAlreadyResolved) {
      if (origin === 'mcp') {
        this.clearSessionDetachedWake(session);
      }
      const snapshot = await this.wait(
        session.sessionId,
        input.waitMs ?? DEFAULT_HOST_WAIT_MS,
        session.nextSeq - 1,
        input.callerOwnerId,
        input.expectedDriver,
        input.waitSignal,
        undefined,
        origin,
      );
      return {
        ...snapshot,
        alreadyResolved: true,
      };
    }

    const cursorBefore = session.nextSeq - 1;
    const now = Date.now();
    if (origin === 'mcp') {
      this.clearSessionDetachedWake(session);
    }

    for (const pending of liveTargets) {
      if (
        !isBatch &&
        input.resolution.outcome === 'approved' &&
        input.resolution.rememberForSession &&
        !isChooserGuardRequest(pending.request) &&
        pending.request.operation &&
        pending.request.scopeKey &&
        pending.request.operation !== 'delete'
      ) {
        const liveCanonicalPaths = this.canonicalizeLivePaths(session, pending.verifyPaths);
        if (liveCanonicalPaths !== undefined) {
          session.rememberedScopes.add(
            this.makeScopeGrantKey(
              session.permissionTier,
              pending.request.operation,
              pending.request.scopeKey,
              liveCanonicalPaths,
            ),
          );
        }
      }

      session.pendingRequests.delete(pending.request.requestId);
      this.recordResolvedRequest(session, pending.request.requestId);
      this.appendEvent(session, {
        type: 'action_resolved',
        requestId: pending.request.requestId,
        outcome: input.resolution.outcome,
      });
      pending.deferred.resolve(input.resolution);
    }

    if (session.pendingRequests.size === 0 && session.state === 'requires_action') {
      if (session.activeTurnAbort) {
        session.state = 'running';
      } else if (session.startupAbort && session.turnCount === 0 && !session.handle) {
        session.state = 'starting';
      } else {
        session.state = 'idle';
      }
    }
    session.updatedAt = now;
    this.notifyWaiters(session);

    return this.wait(
      session.sessionId,
      input.waitMs ?? DEFAULT_HOST_WAIT_MS,
      cursorBefore,
      input.callerOwnerId,
      input.expectedDriver,
      input.waitSignal,
      undefined,
      origin,
    );
  }

  private redactObserverSnapshot(snap: WaitSnapshot): WaitSnapshot {
    const s = snap.session;
    return {
      status: snap.status,
      session: {
        sessionId: s.sessionId,
        driver: s.driver,
        targetId: s.targetId,
        nativeSessionId: '',
        cwd: '',
        permissionTier: s.permissionTier,
        state: s.state,
        canSend: s.canSend,
        capabilities: s.capabilities,
        turnCount: s.turnCount,
        latestSeq: s.latestSeq,
        pendingRequestCount: s.pendingRequestCount,
        ...(s.lastStopReason ? { lastStopReason: s.lastStopReason } : {}),
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      },
      ...(snap.turnId ? { turnId: snap.turnId } : {}),
      cursor: snap.cursor,
      ...(snap.stopReason ? { stopReason: snap.stopReason } : {}),
    };
  }

  async wait(
    sessionId: string,
    waitMs = DEFAULT_HOST_WAIT_MS,
    afterSeq = 0,
    callerOwnerId?: string,
    expectedDriver?: string,
    waitSignal?: AbortSignal,
    turnId?: string,
    origin: 'mcp' | 'ui' | 'observer' = 'mcp',
    waitToken?: string,
  ): Promise<WaitSnapshot> {
    this.touch();
    const isObserver = origin === 'observer';
    const resolvedId = this.resolveSessionIdentifier(sessionId, callerOwnerId, expectedDriver);
    if (isObserver) {
      if (callerOwnerId !== undefined) {
        throw new Error('Observer wait cannot specify callerOwnerId.');
      }
      if (!isExactUuid(resolvedId)) {
        throw new Error('Observer wait requires an exact session UUID.');
      }
    }
    const waitCap =
      !isObserver && waitToken
        ? ({ capabilityKind: 'wait', capabilityToken: waitToken } as const)
        : undefined;
    const live = this.sessions.get(resolvedId);
    if (!live || this.isTerminalSession(live)) {
      if (live && this.servesSessionFromRam(live)) {
        if (isObserver) {
          if (expectedDriver !== undefined && live.driver.driverId !== expectedDriver) {
            throw new Error(
              `Session "${sessionId}" belongs to driver "${live.driver.driverId}", not "${expectedDriver}".`,
            );
          }
          return this.redactObserverSnapshot(this.buildSnapshot(live, afterSeq, turnId, false));
        }
        this.requireAuthorizedSession(resolvedId, callerOwnerId, expectedDriver, waitCap);
        const snap = this.buildSnapshot(live, afterSeq, turnId, origin === 'mcp');
        if (origin === 'mcp' && (!turnId || turnId === live.lastTurnId)) {
          this.markSnapshotDeliveredToMcp(live, snap);
        }
        return snap;
      }

      if (isObserver) {
        const rec = this.retainedStore.readSessionRecord(resolvedId, { enforceTtl: true });
        if (!rec) {
          throw new Error(
            `Session "${resolvedId}" not found (it may have expired or been evicted).`,
          );
        }
        if (expectedDriver !== undefined && rec.driver !== expectedDriver) {
          throw new Error(
            `Session "${sessionId}" belongs to driver "${rec.driver}", not "${expectedDriver}".`,
          );
        }
        const effectiveObserverTurnId = turnId ?? rec.lastTurnId;
        const matchedObserverMeta = effectiveObserverTurnId
          ? this.retainedStore.readTurnMeta(resolvedId, effectiveObserverTurnId)
          : undefined;
        if (turnId && !matchedObserverMeta) {
          throw new Error(
            `Turn "${turnId}" not found on closed session ${resolvedId} (latest turn: ${
              rec.lastTurnId ?? 'none'
            }).`,
          );
        }
        const settledObserverReason: StopReason =
          matchedObserverMeta?.stopReason ??
          rec.lastStopReason ??
          (rec.state === 'failed' ? 'error' : 'cancelled');
        return this.redactObserverSnapshot({
          status: 'settled',
          session: {
            sessionId: rec.sessionId,
            driver: rec.driver,
            targetId: rec.targetId,
            nativeSessionId: rec.nativeSessionId,
            cwd: '',
            permissionTier: rec.permissionTier,
            state: rec.state === 'failed' || rec.lastStopReason === 'error' ? 'failed' : 'closed',
            canSend: false,
            capabilities: { steer: false, resume: false },
            turnCount: rec.turnCount,
            latestSeq: rec.latestSeq,
            pendingRequestCount: 0,
            createdAt: rec.createdAt,
            updatedAt: rec.updatedAt,
          },
          ...(effectiveObserverTurnId ? { turnId: effectiveObserverTurnId } : {}),
          cursor: rec.latestSeq,
          stopReason: settledObserverReason,
        });
      }

      const auth = this.retainedStore.readAuthorizedSessionRecord({
        sessionId: resolvedId,
        callerOwnerId,
        expectedDriver,
        ...(waitCap ? waitCap : {}),
      });
      if (auth.status === 'expired') {
        throw new Error(
          `Session "${resolvedId}" transcript has expired or been evicted from retention.`,
        );
      }
      const effectiveTurnId = turnId ?? auth.record.lastTurnId;
      const matchedTurn = effectiveTurnId
        ? this.retainedStore.readSingleTurnRecord(
            resolvedId,
            effectiveTurnId,
            MAX_INLINE_OUTPUT_BYTES,
          )
        : undefined;
      if (turnId && !matchedTurn) {
        throw new Error(
          `Turn "${turnId}" not found on closed session ${resolvedId} (latest turn: ${
            auth.record.lastTurnId ?? 'none'
          }).`,
        );
      }
      if (origin === 'mcp' && effectiveTurnId === auth.record.lastTurnId) {
        this.wakeClaimLeases.delete(resolvedId);
        this.queueClearConversationWake(resolvedId);
      }
      const settledReason: StopReason =
        matchedTurn?.stopReason ??
        (matchedTurn && matchedTurn.completedAt === undefined
          ? auth.session.state === 'failed'
            ? 'error'
            : 'cancelled'
          : auth.record.lastStopReason ??
            (auth.session.state === 'failed' ? 'error' : 'cancelled'));
      return this.boundSnapshotForIpc({
        status: 'settled',
        session: auth.session,
        ...(effectiveTurnId ? { turnId: effectiveTurnId } : {}),
        cursor: auth.record.latestSeq,
        ...(matchedTurn?.outputText !== undefined ? { output: matchedTurn.outputText } : {}),
        ...(matchedTurn?.outputTotalChars !== undefined
          ? { outputTotalChars: matchedTurn.outputTotalChars }
          : {}),
        ...(matchedTurn?.outputTruncated ? { outputTruncated: true } : {}),
        stopReason: settledReason,
        ...(matchedTurn?.diagnostic ?? auth.record.lastDiagnostic
          ? { diagnostic: matchedTurn?.diagnostic ?? auth.record.lastDiagnostic }
          : {}),
        ...(matchedTurn?.autoDeniedCount ? { autoDeniedCount: matchedTurn.autoDeniedCount } : {}),
        ...(origin === 'mcp' && auth.record.waitToken ? { waitToken: auth.record.waitToken } : {}),
      });
    }

    const session = isObserver
      ? (() => {
          if (expectedDriver !== undefined && live.driver.driverId !== expectedDriver) {
            throw new Error(
              `Session "${sessionId}" belongs to driver "${live.driver.driverId}", not "${expectedDriver}".`,
            );
          }
          return live;
        })()
      : this.requireAuthorizedSession(resolvedId, callerOwnerId, expectedDriver, waitCap);
    const boundedWait = Math.max(0, Math.min(waitMs, MAX_HOST_WAIT_MS));

    if (origin === 'mcp') {
      session.activeMcpWaiters += 1;
    }

    try {
      if (
        boundedWait > 0 &&
        !waitSignal?.aborted &&
        (session.state === 'running' || session.state === 'starting') &&
        (!turnId || !session.activeTurnId || session.activeTurnId === turnId)
      ) {
        await new Promise<void>((resolve) => {
          const cleanup = (): void => {
            clearTimeout(timer);
            session.waiters.delete(onWake);
            waitSignal?.removeEventListener('abort', onAbort);
          };
          const onWake = (): void => {
            if (session.state !== 'running' && session.state !== 'starting') {
              cleanup();
              resolve();
            }
          };
          const onAbort = (): void => {
            cleanup();
            resolve();
          };
          const timer = setTimeout(() => {
            cleanup();
            resolve();
          }, boundedWait);

          session.waiters.add(onWake);
          waitSignal?.addEventListener('abort', onAbort, { once: true });
          onWake();
        });
      }

      const snap = this.buildSnapshot(session, afterSeq, turnId, origin === 'mcp');
      if (isObserver) {
        return this.redactObserverSnapshot(snap);
      }

      if (
        origin === 'mcp' &&
        session.currentTurnSettled &&
        (!turnId || turnId === session.lastTurnId)
      ) {
        this.markSnapshotDeliveredToMcp(session, snap);
      }

      return snap;
    } finally {
      if (origin === 'mcp') {
        session.activeMcpWaiters = Math.max(0, session.activeMcpWaiters - 1);
      }
    }
  }

  async cancel(
    sessionId: string,
    scope: CancelScope = 'session',
    callerOwnerId?: string,
    expectedDriver?: string,
  ): Promise<SessionSummary> {
    const validScope = assertCancelScope(scope, 'scope');
    if (validScope === 'turn') {
      return this.interrupt(sessionId, callerOwnerId, expectedDriver, { preserveKeepOpen: true });
    }
    return this.close(sessionId, callerOwnerId, expectedDriver);
  }

  async interrupt(
    sessionId: string,
    callerOwnerId?: string,
    expectedDriver?: string,
    options?: { readonly preserveKeepOpen?: boolean },
  ): Promise<SessionSummary> {
    this.touch();
    const resolvedId = this.resolveSessionIdentifier(sessionId, callerOwnerId, expectedDriver);
    const session = this.requireAuthorizedSession(resolvedId, callerOwnerId, expectedDriver);

    if (session.state === 'starting') {
      session.startupInterrupted = true;
      session.startupAbort?.abort(new Error('Interrupted during startup'));
      await waitOnPromiseBounded(session.lifecycleTail, 4_000);
      if (session.state === 'starting') {
        return this.finalizeClose(session, { clearWake: true });
      }
      this.notifyWaiters(session);
      return this.toSummary(session);
    }

    const targetAbort = session.activeTurnAbort;
    const targetTurnId = session.activeTurnId;
    if (
      !targetAbort &&
      session.state !== 'running' &&
      session.state !== 'requires_action'
    ) {
      return this.toSummary(session);
    }
    if (options?.preserveKeepOpen) {
      session.keepOpen = true;
    }
    this.cancelAllPendingActions(session);
    if (targetAbort) {
      targetAbort.abort(new Error('Interrupted by caller'));
    } else if (
      session.handle &&
      (session.state === 'running' || session.state === 'requires_action')
    ) {
      await session.handle.interruptTurn().catch(() => {});
    }
    await waitOnPromiseBounded(session.lifecycleTail, 5_000);

    // Force-close ONLY if the exact interrupted turn failed to converge (never killing a newly started next turn!)
    const targetStillActive =
      (targetAbort !== undefined && session.activeTurnAbort === targetAbort) ||
      (targetTurnId !== undefined &&
        session.activeTurnId === targetTurnId &&
        (session.state === 'running' || session.state === 'requires_action')) ||
      (targetAbort === undefined &&
        targetTurnId === undefined &&
        (session.state === 'running' || session.state === 'requires_action'));
    if (targetStillActive) {
      return this.finalizeClose(session, { clearWake: true });
    }

    return this.toSummary(session);
  }

  async interruptByOwnerConversation(
    ownerConversationId: string,
    driverFilter?: string,
  ): Promise<string[]> {
    this.touch();
    if (!ownerConversationId) return [];
    const interrupted: string[] = [];
    const tasks: Promise<unknown>[] = [];
    for (const session of this.sessions.values()) {
      if (driverFilter && session.driver.driverId !== driverFilter) continue;
      const matchesConversation =
        session.activeTurnWorkerId === ownerConversationId ||
        session.ownerConversationId === ownerConversationId;
      if (
        matchesConversation &&
        (session.state === 'running' ||
          session.state === 'requires_action' ||
          session.state === 'starting')
      ) {
        interrupted.push(session.sessionId);
        tasks.push(
          this.interrupt(
            session.sessionId,
            session.ownerConversationId,
            session.driver.driverId,
          ).catch(() => {}),
        );
      }
    }
    await Promise.all(tasks);
    return interrupted;
  }

  async close(
    sessionId: string,
    callerOwnerId?: string,
    expectedDriver?: string,
  ): Promise<SessionSummary> {
    this.touch();
    const resolvedId = this.resolveSessionIdentifier(sessionId, callerOwnerId, expectedDriver);
    const session = this.requireAuthorizedSession(resolvedId, callerOwnerId, expectedDriver);
    return this.finalizeClose(session, { clearWake: true });
  }

  /**
   * Single serialized session teardown & retention routine shared across explicit `cancel`,
   * background idle/linger reaping, `Stop` hook fallback, `onClosed`, and error/force-cancel turns.
   */
  private finalizeClose(
    session: ManagedSession,
    options?: {
      readonly fromLifecycleStep?: boolean;
      readonly terminalState?: 'closed' | 'failed';
      readonly clearWake?: boolean;
    },
  ): Promise<SessionSummary> {
    if (this.isTerminalSession(session) && !session.closePromise) {
      if (options?.clearWake) {
        this.clearSessionDetachedWake(session);
        this.queueClearConversationWake(session.sessionId);
      }
      return Promise.resolve(this.toSummary(session));
    }
    if (session.closePromise) return session.closePromise;

    session.closePromise = (async () => {
      session.state = 'closing';
      session.capabilities = { steer: false, resume: false };
      session.startupInterrupted = true;
      session.startupAbort?.abort(new Error('Session closed during startup'));
      this.cancelAllPendingActions(session);
      session.activeTurnAbort?.abort(new Error('Session closed'));

      const handle = session.handle;
      try {
        await handle?.close();
        if (!options?.fromLifecycleStep) {
          await waitOnPromiseBounded(session.lifecycleTail, 5_000);
        }
        await waitOnPromiseBounded(session.persistenceTail, 5_000);
      } catch {
        // Ignore teardown errors after process group kill
      } finally {
        session.handle = undefined;
      }

      const shouldRetain = this.resolveCurrentRetainTranscripts(session);
      session.retainTranscripts = shouldRetain;

      // Guarantee every unfinished turn has a terminal `cancelled` / `error` record + preserved partial output
      const closeTime = Date.now();
      for (const [tid, tMeta] of session.turnHistory.entries()) {
        if (tMeta.completedAt === undefined) {
          const partialText =
            session.turnOutputs.get(tid) ??
            (tid === session.lastTurnId
              ? (session.currentTurnOutput ?? session.liveStreamTail)
              : '');
          const termReason: StopReason =
            options?.terminalState === 'failed' || session.lastStopReason === 'error'
              ? 'error'
              : 'cancelled';
          const preview = makePreview(partialText);
          const finalizedMeta: TranscriptTurnRecord = {
            ...tMeta,
            completedAt: closeTime,
            stopReason: termReason,
            ...(termReason === 'error' && session.lastDiagnostic
              ? { diagnostic: session.lastDiagnostic }
              : {}),
            ...(session.currentTurnAutoDeniedCount > 0 && tid === session.lastTurnId
              ? { autoDeniedCount: session.currentTurnAutoDeniedCount }
              : {}),
            ...(preview ? { outputPreview: preview } : {}),
            outputTotalChars: partialText.length,
          };
          session.turnHistory.set(tid, finalizedMeta);
          if (partialText.length > 0) {
            session.turnOutputs.set(tid, partialText);
          }
          if (tid === session.lastTurnId) {
            session.currentTurnSettled = true;
            session.currentTurnOutput = partialText.length > 0 ? partialText : undefined;
            session.currentTurnStopReason = termReason;
            session.lastStopReason = termReason;
            if (preview) {
              session.lastOutputPreview = preview;
            }
          }
          this.appendEvent(session, {
            type: 'turn_completed',
            turnId: tid,
            stopReason: termReason,
            finalText: preview ?? '',
          });
        }
      }

      const liveEvents = this.collectLiveEvents(session);
      const finalState: SessionState =
        options?.terminalState ?? (session.lastStopReason === 'error' ? 'failed' : 'closed');
      session.state = finalState;
      session.activeTurnWorkerId = undefined;
      session.activeTurnId = undefined;
      if (options?.clearWake || this.disposed) {
        this.wakeClaimLeases.delete(session.sessionId);
        session.detachedWakeTurnId = undefined;
      }
      session.configEnv = {};
      session.updatedAt = Date.now();

      if (shouldRetain && session.turnCount > 0) {
        let allTurnsSaved = true;
        for (const t of session.turnHistory.values()) {
          if (t.completedAt !== undefined && !session.persistedTurnIds.has(t.turnId)) {
            const outText = session.turnOutputs.get(t.turnId) ?? t.outputText ?? '';
            const { outputText: _omitOut, ...metaForDisk } = t;
            try {
              await this.retainedStore.saveTurnCompleted(session.sessionId, metaForDisk, outText);
              session.persistedTurnIds.add(t.turnId);
            } catch {
              allTurnsSaved = false;
            }
          }
        }
        await this.retainedStore
          .saveCompactedEvents(session.sessionId, liveEvents)
          .catch(() => {});
        await this.persistRetainedSessionSnapshot(session, session.updatedAt).catch(() => {
          allTurnsSaved = false;
        });
        this.pruneRetainedSessionsSync();
        if (allTurnsSaved) {
          session.turnOutputs.clear();
          session.turnHistory.clear();
          session.currentTurnOutput = undefined;
        }
      } else {
        const oldStubUri = session.transcriptFileUri;
        session.transcriptFileUri = undefined;
        await this.retainedStore.deleteSession(session.sessionId, oldStubUri).catch(() => {});
        unlinkSessionRoutingStub(oldStubUri);

        // Preserve undelivered or partially-paged final turn output in memory under `retainTranscripts=false`
        // until full MCP read (or `sessionIdleTtlMs` expiry) so callers never lose answers.
        const preserveUndelivered =
          !this.disposed &&
          this.hasPendingUnretainedOutput(session) &&
          session.lastTurnId !== undefined;
        if (preserveUndelivered) {
          const keepId = session.lastTurnId!;
          for (const k of [...session.turnHistory.keys()]) {
            if (k !== keepId) session.turnHistory.delete(k);
          }
          for (const k of [...session.turnOutputs.keys()]) {
            if (k !== keepId) session.turnOutputs.delete(k);
          }
        } else {
          session.turnOutputs.clear();
          session.turnHistory.clear();
          session.currentTurnOutput = undefined;
        }
      }

      session.ring = [];
      session.ringHead = 0;
      session.eventBytes = 0;
      session.rememberedScopes.clear();
      session.liveStreamTail = '';
      this.notifyWaiters(session);
      return this.toSummary(session);
    })();

    return session.closePromise;
  }

  async getGlobalPanelState(params: {
    readonly driver: string;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly targetId?: string;
  }): Promise<GlobalPanelSnapshot> {
    this.touch();
    return this.panelStateService.getGlobalPanelState(params);
  }

  async getConversationPanelState(params: {
    readonly driver: string;
    readonly callerOwnerId: string;
    readonly cwd?: string;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly targetId?: string;
  }): Promise<ConversationPanelSnapshot> {
    this.touch();
    return this.panelStateService.getConversationPanelState(params);
  }

  async setConversationDefaults(params: {
    readonly driver: string;
    readonly callerOwnerId: string;
    readonly patch: ConversationDefaultsPatch;
    readonly cwd?: string;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly targetId?: string;
    readonly changingModel?: boolean;
  }): Promise<ConversationPanelSnapshot> {
    this.touch();
    return this.panelStateService.setConversationDefaults(params);
  }

  async setGlobalPreferences(params: {
    readonly driver: string;
    readonly expectedRevision: string;
    readonly patch: GlobalPreferencesPatch;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly targetId?: string;
  }): Promise<GlobalPanelSnapshot> {
    this.touch();
    return this.panelStateService.setGlobalPreferences(params);
  }

  async probeCatalog(params: {
    readonly driver: string;
    readonly targetId?: string;
    readonly cwd?: string;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly force?: boolean;
  }): Promise<TargetModelCatalog> {
    this.touch();
    return this.panelStateService.probeCatalog(params);
  }

  private async applyIdleConversationDefaults(
    callerOwnerId: string,
    driverId: string,
    updatedOverrides: import('../types.js').ConversationOverrideState | undefined,
  ): Promise<IdleDefaultsApplyOutcome> {
    const applyTasks: Promise<void>[] = [];
    const warnings: string[] = [];
    const retiredSessionIds: string[] = [];

    for (const session of this.sessions.values()) {
      if (
        session.ownerConversationId !== callerOwnerId ||
        session.driver.driverId !== driverId ||
        session.state !== 'idle' ||
        !session.handle
      ) {
        continue;
      }

      const task = session.lifecycleTail
        .catch(() => {})
        .then(async () => {
          if (session.state !== 'idle' || !session.handle) return;
          const cfgPath = resolveCallerScopedConfigPath(
            session.configEnv,
            this.options.globalConfigPath,
          );
          const loaded = loadHarnessPluginConfig({
            cwd: session.cwd,
            pluginDataDir: session.pluginDataDir,
            globalConfigPath: cfgPath,
            ...(Object.keys(session.configEnv).length > 0 ? { env: session.configEnv } : {}),
          });
          const eff = resolveEffectiveSessionChoices({
            driverId,
            loadedConfig: loaded,
            conversationOverrides: updatedOverrides,
            explicit: { target: session.targetId },
            defaultTargetFallback: session.targetId,
          });
          session.maxPermissionTier = eff.effectiveMaxTier;
          const nextTier = eff.effectiveTier;

          if (nextTier !== session.permissionTier) {
            try {
              session.handle.validateTierChange?.(nextTier);
            } catch {
              retiredSessionIds.push(session.sessionId);
              await this.close(
                session.sessionId,
                session.ownerConversationId,
                session.driver.driverId,
              ).catch(() => {});
              return;
            }
          }

          const syncAppliedState = (appliedTier: PermissionTier, fallbackModel?: string, fallbackEffort?: string): void => {
            if (TIER_RANK[appliedTier] < TIER_RANK[session.permissionTier]) {
              session.rememberedScopes.clear();
            }
            session.permissionTier = appliedTier;
            const nextModel = session.handle?.currentModel ?? fallbackModel;
            if (nextModel !== undefined) session.currentModel = nextModel;
            const nextEffort = session.handle?.currentEffort ?? fallbackEffort;
            if (nextEffort !== undefined) session.currentEffort = nextEffort;
            session.updatedAt = Date.now();
          };

          try {
            await session.handle.applySessionDefaults?.({
              permissionTier: nextTier,
              model: eff.model ?? null,
              effort: eff.effort ?? null,
            });
            syncAppliedState(session.handle.effectivePermissionTier ?? nextTier, eff.model, eff.effort);
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            const observedTier = session.handle.effectivePermissionTier;
            if (TIER_RANK[observedTier] > TIER_RANK[eff.effectiveMaxTier]) {
              retiredSessionIds.push(session.sessionId);
              await this.close(
                session.sessionId,
                session.ownerConversationId,
                session.driver.driverId,
              ).catch(() => {});
              warnings.push(
                `Idle session ${session.name || session.sessionId.slice(0, 8)} could not confirm permission ceiling (${msg}) and was closed.`,
              );
              return;
            }
            syncAppliedState(observedTier);
            warnings.push(
              `Idle session ${session.name || session.sessionId.slice(0, 8)} partially failed live update (${msg}); synchronized applied handle state.`,
            );
          }
        });

      session.lifecycleTail = task;
      applyTasks.push(task);
    }
    await Promise.all(applyTasks);
    return {
      ...(warnings.length > 0 ? { applyWarning: warnings.join(' ') } : {}),
      retiredSessionIds,
    };
  }

  async disposeAll(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    clearInterval(this.reaperTimer);
    this.disposePromise = (async () => {
      for (const ctrl of [...this.inFlightAuxAborts]) {
        ctrl.abort(new Error('SessionPool shutting down'));
      }
      this.inFlightAuxAborts.clear();
      const tasks: Promise<unknown>[] = [];
      for (const session of this.sessions.values()) {
        tasks.push(
          this.close(
            session.sessionId,
            session.ownerConversationId,
            session.driver.driverId,
          ).catch(() => {}),
        );
      }
      await Promise.all(tasks);
      if (this.ephemeralStateDir) {
        try {
          rmSync(this.ephemeralStateDir, { recursive: true, force: true });
        } catch {}
      }
    })();
    return this.disposePromise;
  }

  checkIdleDaemonExpiry(): void {
    if (this.disposed) return;
    const hasPendingUnretained = [...this.sessions.values()].some((s) =>
      this.hasPendingUnretainedOutput(s),
    );
    if (
      this.reservedSessionSlots === 0 &&
      !hasPendingUnretained &&
      Date.now() - this.lastActivityAt >= this.daemonIdleTtlMs
    ) {
      this.options.onIdleEmpty?.();
    }
  }

  private isSessionEligibleForReap(session: ManagedSession, now: number): boolean {
    if (session.state === 'idle') {
      const effectiveIdleTtl = session.keepOpen
        ? session.idleTtlMs
        : Math.min(session.idleTtlMs, this.ephemeralIdleLingerMs);
      return now - session.updatedAt >= effectiveIdleTtl;
    }
    if (session.state === 'requires_action') {
      return now - session.updatedAt >= session.idleTtlMs;
    }
    if (session.state === 'failed' && session.handle !== undefined) {
      return true;
    }
    return false;
  }

  private pruneRetainedSessionsSync(): void {
    const pinned = new Set<string>();
    for (const s of this.sessions.values()) {
      if (s.state !== 'closed' && s.state !== 'failed') {
        pinned.add(s.sessionId);
      }
    }
    const evicted = this.retainedStore.pruneClosedSessions(pinned);
    if (evicted.length > 0) {
      this.cleanupAliasesForSessionIds(evicted);
    }
  }

  async reapIdleSessions(): Promise<void> {
    if (this.disposed) return;
    try {
      const snapshotNow = Date.now();
      const candidates: ManagedSession[] = [];

      for (const session of this.sessions.values()) {
        if (this.isSessionEligibleForReap(session, snapshotNow)) {
          candidates.push(session);
        }
      }

      for (const s of candidates) {
        if (!this.disposed && this.isSessionEligibleForReap(s, Date.now())) {
          await this.finalizeClose(s).catch(() => {});
        }
      }

      const pruneNow = Date.now();
      this.pruneExpiredFocusAndWakeLeases(pruneNow);
      const deletedClosedIds: string[] = [];
      for (const [id, session] of this.sessions.entries()) {
        if (this.isTerminalSession(session)) {
          const hasUndeliveredUnretained = this.hasPendingUnretainedOutput(session);
          const retentionMs = hasUndeliveredUnretained
            ? session.idleTtlMs
            : Math.min(session.idleTtlMs, CLOSED_RETENTION_MS);
          const refTs = hasUndeliveredUnretained
            ? session.updatedAt
            : (session.firstDeliveredAt ?? session.updatedAt);
          if (pruneNow - refTs >= retentionMs) {
            this.sessions.delete(id);
            deletedClosedIds.push(id);
          }
        }
      }

      this.pruneRetainedSessionsSync();
      if (deletedClosedIds.length > 0) {
        this.cleanupAliasesForSessionIds(deletedClosedIds);
      }
      this.checkIdleDaemonExpiry();
    } catch {
      // Never allow background reaper exceptions to escape
    }
  }

  private trimLiveTurnMemory(session: ManagedSession, protectTurnId: string): void {
    while (session.turnHistory.size > MAX_LIVE_TURN_HISTORY) {
      const oldest = [...session.turnHistory.keys()].find((id) => id !== protectTurnId);
      if (!oldest) break;
      session.turnHistory.delete(oldest);
      if (session.persistedTurnIds.has(oldest) || !session.retainTranscripts) {
        session.turnOutputs.delete(oldest);
      }
    }

    if (session.retainTranscripts) {
      for (const k of [...session.turnOutputs.keys()]) {
        if (k !== protectTurnId && session.persistedTurnIds.has(k)) {
          session.turnOutputs.delete(k);
        }
      }
      return;
    }

    let totalOutBytes = 0;
    for (const val of session.turnOutputs.values()) {
      totalOutBytes += val.length * 2;
    }
    while (
      session.turnOutputs.size > MAX_UNRETAINED_LIVE_OUTPUT_TURNS ||
      (session.turnOutputs.size > 1 && totalOutBytes > MAX_UNRETAINED_LIVE_OUTPUT_BYTES)
    ) {
      const oldest = [...session.turnOutputs.keys()].find((id) => id !== protectTurnId);
      if (!oldest) break;
      const dropped = session.turnOutputs.get(oldest);
      session.turnOutputs.delete(oldest);
      if (dropped) {
        totalOutBytes = Math.max(0, totalOutBytes - dropped.length * 2);
      }
      const existingMeta = session.turnHistory.get(oldest);
      if (existingMeta && existingMeta.outputText !== undefined) {
        const { outputText: _drop, ...metaWithoutBody } = existingMeta;
        session.turnHistory.set(oldest, metaWithoutBody);
      }
    }
  }

  private queueSettledTurnPersistence(
    session: ManagedSession,
    turnId: string,
    settledMeta: TranscriptTurnRecord,
    finalText: string,
  ): Promise<void> {
    const step = session.persistenceTail
      .catch(() => {})
      .then(async () => {
        if (this.disposed && !session.retainTranscripts) return;
        const shouldRetain = this.resolveCurrentRetainTranscripts(session);
        session.retainTranscripts = shouldRetain;
        if (!shouldRetain) {
          this.trimLiveTurnMemory(session, turnId);
          return;
        }
        const { outputText: _omitOut, ...metaForDisk } = settledMeta;
        await this.retainedStore.saveTurnCompleted(session.sessionId, metaForDisk, finalText);
        session.persistedTurnIds.add(turnId);
        this.trimLiveTurnMemory(session, turnId);
        await this.retainedStore
          .saveCompactedEvents(session.sessionId, this.collectLiveEvents(session))
          .catch(() => {});
        await this.persistRetainedSessionSnapshot(session).catch(() => {});
      })
      .catch(() => {
        // Keep RAM copy intact when disk write fails so callers can still read the answer
      });
    session.persistenceTail = step;
    return step;
  }

  private enqueueTurn(
    session: ManagedSession,
    params: {
      readonly prompt: string;
      readonly requestedTier: PermissionTier;
      readonly onApprovalRequest?: OnApprovalRequest;
      readonly origin: 'parent' | 'worker' | 'user_resume';
      readonly workerConversationId?: string;
      readonly model?: string;
      readonly effort?: string;
    },
  ): void {
    const turnNumber = session.turnCount + 1;
    const turnId = `turn-${turnNumber}`;
    const abortController = new AbortController();
    const startedAt = Date.now();

    session.permissionTier = params.requestedTier;
    session.activeTurnApprovalPolicy = params.onApprovalRequest ?? 'ask';
    session.currentTurnAutoDeniedCount = 0;
    session.detachedWakeTurnId = undefined;
    session.uncollectedPagedOutput = false;
    session.firstDeliveredAt = undefined;
    this.wakeClaimLeases.delete(session.sessionId);
    if (params.workerConversationId) {
      session.authorizedWorkerIds.add(params.workerConversationId);
    }
    session.activeTurnWorkerId = params.workerConversationId;
    session.activeTurnId = turnId;
    session.lastTurnId = turnId;
    session.activeTurnAbort = abortController;
    session.state = 'running';
    session.turnCount = turnNumber;
    session.currentTurnSettled = false;
    session.liveStreamTail = '';
    session.currentTurnOutput = undefined;
    session.currentTurnStopReason = undefined;
    session.currentTurnDiagnostic = undefined;
    session.updatedAt = startedAt;

    session.retainTranscripts = this.resolveCurrentRetainTranscripts(session);
    this.trimLiveTurnMemory(session, turnId);

    const boundedPrompt = truncateUtf8Safe(params.prompt, MAX_STORED_PROMPT_BYTES).slice;
    const turnMeta: TranscriptTurnRecord = {
      turnId,
      turnNumber,
      origin: params.origin,
      promptText: boundedPrompt,
      permissionTier: params.requestedTier,
      ...(params.model ? { model: params.model } : {}),
      ...(params.effort ? { effort: params.effort } : {}),
      startedAt,
    };
    session.turnHistory.set(turnId, turnMeta);
    if (session.retainTranscripts) {
      session.persistenceTail = session.persistenceTail
        .catch(() => {})
        .then(async () => {
          if ((session.state as SessionState) === 'closed') return;
          await this.retainedStore.saveTurnStarted(session.sessionId, turnMeta).catch(() => {});
          await this.persistRetainedSessionSnapshot(session).catch(() => {});
        });
    }

    this.appendEvent(session, {
      type: 'turn_started',
      turnId,
      origin: params.origin,
      promptPreview: makePreview(params.prompt),
    });
    this.notifyWaiters(session);
    const turnStartSeq = session.nextSeq - 1;

    const next = session.lifecycleTail
      .catch(() => {})
      .then(async () => {
        const handle = session.handle;
        if (!handle || session.state === 'closing' || session.state === 'closed') {
          return;
        }
        try {
          const res = await handle.startTurn(
            params.prompt,
            params.requestedTier,
            abortController.signal,
            {
              ...(params.model ? { model: params.model } : {}),
              ...(params.effort ? { effort: params.effort } : {}),
            },
          );
          if ((session.state as SessionState) === 'closed') {
            return;
          }
          const isClosing = (session.state as SessionState) === 'closing';
          const effectiveStopReason: StopReason = isClosing
            ? res.stopReason === 'error'
              ? 'error'
              : 'cancelled'
            : res.stopReason;
          const effectiveText = isClosing
            ? res.stopReason === 'cancelled'
              ? res.finalText
              : session.liveStreamTail
            : res.finalText;
          const hasStorableText = effectiveText.length > 0 || effectiveStopReason === 'completed';

          session.permissionTier = handle.effectivePermissionTier;
          if (handle.currentModel) session.currentModel = handle.currentModel;
          if (handle.currentEffort) session.currentEffort = handle.currentEffort;
          session.currentTurnSettled = true;
          session.liveStreamTail = '';
          session.currentTurnOutput = hasStorableText ? effectiveText : undefined;
          if (hasStorableText) {
            session.turnOutputs.set(turnId, effectiveText);
          }
          session.currentTurnStopReason = effectiveStopReason;
          session.currentTurnDiagnostic = res.diagnostic;

          this.pruneTurnTextDeltas(session, turnStartSeq);

          const preview = makePreview(effectiveText);
          session.lastOutputPreview = preview;
          session.lastStopReason = effectiveStopReason;
          session.lastDiagnostic = res.diagnostic;

          const completedAt = Date.now();
          session.updatedAt = completedAt;
          if (
            !isClosing &&
            effectiveStopReason !== 'cancelled' &&
            session.activeMcpWaiters === 0 &&
            session.lastMcpDeliveredTurnId !== turnId
          ) {
            session.detachedWakeTurnId = turnId;
          }

          const settledMeta: TranscriptTurnRecord = {
            ...turnMeta,
            completedAt,
            stopReason: effectiveStopReason,
            ...(res.diagnostic ? { diagnostic: res.diagnostic } : {}),
            ...(session.currentTurnAutoDeniedCount > 0
              ? { autoDeniedCount: session.currentTurnAutoDeniedCount }
              : {}),
            ...(preview ? { outputPreview: preview } : {}),
            outputTotalChars: effectiveText.length,
          };
          session.turnHistory.set(turnId, settledMeta);

          this.appendEvent(session, {
            type: 'turn_completed',
            turnId,
            stopReason: effectiveStopReason,
            finalText: preview ?? '',
            ...(res.diagnostic ? { diagnostic: res.diagnostic } : {}),
          });

          // Persist settled turn BEFORE any handle teardown / `finalizeClose` so force-closed
          // cancelled turns (`res.handleClosed`), explicit closes, and error turns never drop output!
          const persistPromise = this.queueSettledTurnPersistence(
            session,
            turnId,
            settledMeta,
            effectiveText,
          );
          if (session.activeTurnAbort === abortController) {
            session.activeTurnAbort = undefined;
            session.activeTurnWorkerId = undefined;
            session.activeTurnId = undefined;
          }
          this.cancelAllPendingActions(session);

          if (isClosing) {
            await persistPromise;
            return;
          }

          if (res.handleClosed || effectiveStopReason === 'error') {
            if (res.handleClosed) {
              session.handle = undefined;
              session.capabilities = { steer: false, resume: false };
            }
            await persistPromise;
            await this.finalizeClose(session, {
              fromLifecycleStep: true,
              terminalState: effectiveStopReason === 'error' ? 'failed' : 'closed',
            });
          } else {
            await persistPromise;
            session.state = 'idle';
            this.notifyWaiters(session);
          }
        } catch (err: unknown) {
          if ((session.state as SessionState) === 'closed') {
            return;
          }
          const isClosing = (session.state as SessionState) === 'closing';
          const aborted = abortController.signal.aborted || isClosing;
          const stopReason: StopReason = aborted ? 'cancelled' : 'error';
          const diag = err instanceof Error ? err.message : String(err);
          const partialCurrentText = session.liveStreamTail;
          const preview = makePreview(partialCurrentText);

          session.permissionTier = handle.effectivePermissionTier;
          session.currentTurnSettled = true;
          session.liveStreamTail = '';
          session.currentTurnOutput = partialCurrentText.length > 0 ? partialCurrentText : undefined;
          if (partialCurrentText.length > 0) {
            session.turnOutputs.set(turnId, partialCurrentText);
          }
          session.currentTurnStopReason = stopReason;
          session.currentTurnDiagnostic = aborted ? undefined : diag;

          session.lastStopReason = stopReason;
          session.lastDiagnostic = aborted ? undefined : diag;
          if (preview) {
            session.lastOutputPreview = preview;
          }

          const completedAt = Date.now();
          session.updatedAt = completedAt;
          if (
            !isClosing &&
            !aborted &&
            session.activeMcpWaiters === 0 &&
            session.lastMcpDeliveredTurnId !== turnId
          ) {
            session.detachedWakeTurnId = turnId;
          }

          const settledMeta: TranscriptTurnRecord = {
            ...turnMeta,
            completedAt,
            stopReason,
            ...(aborted ? {} : { diagnostic: diag }),
            ...(session.currentTurnAutoDeniedCount > 0
              ? { autoDeniedCount: session.currentTurnAutoDeniedCount }
              : {}),
            ...(preview ? { outputPreview: preview } : {}),
            outputTotalChars: partialCurrentText.length,
          };
          session.turnHistory.set(turnId, settledMeta);

          this.appendEvent(session, {
            type: 'turn_completed',
            turnId,
            stopReason,
            finalText: preview ?? '',
            ...(aborted ? {} : { diagnostic: diag }),
          });

          const persistPromise = this.queueSettledTurnPersistence(
            session,
            turnId,
            settledMeta,
            partialCurrentText,
          );
          if (session.activeTurnAbort === abortController) {
            session.activeTurnAbort = undefined;
            session.activeTurnWorkerId = undefined;
            session.activeTurnId = undefined;
          }
          this.cancelAllPendingActions(session);

          if (isClosing) {
            await persistPromise;
            return;
          }

          if (aborted) {
            await persistPromise;
            session.state = 'idle';
            this.notifyWaiters(session);
          } else {
            await persistPromise;
            await this.finalizeClose(session, {
              fromLifecycleStep: true,
              terminalState: 'failed',
            });
          }
        } finally {
          if (session.activeTurnAbort === abortController) {
            session.activeTurnAbort = undefined;
            session.activeTurnWorkerId = undefined;
            session.activeTurnId = undefined;
          }
          this.cancelAllPendingActions(session);
          this.notifyWaiters(session);
        }
      });

    session.lifecycleTail = next;
  }

  private collectLiveEvents(session: ManagedSession): SessionEvent[] {
    const out: SessionEvent[] = [];
    for (let i = session.ringHead; i < session.ring.length; i++) {
      const slot = session.ring[i];
      if (slot) out.push(slot.event);
    }
    return out;
  }

  private async persistRetainedSessionSnapshot(
    session: ManagedSession,
    closedAt?: number,
  ): Promise<void> {
    const record: RetainedSessionRecord = {
      version: 1,
      sessionId: session.sessionId,
      name: session.name,
      ...(session.ownerConversationId ? { ownerConversationId: session.ownerConversationId } : {}),
      ...(session.authorizedWorkerIds.size > 0
        ? { authorizedWorkerIds: [...session.authorizedWorkerIds] }
        : {}),
      driver: session.driver.driverId,
      targetId: session.targetId,
      nativeSessionId: session.nativeSessionId,
      ...(session.resolvedRuntime ? { resolvedRuntime: session.resolvedRuntime } : {}),
      cwd: session.cwd,
      ...(session.additionalDirectories.length > 0
        ? { additionalDirectories: session.additionalDirectories }
        : {}),
      permissionTier: session.permissionTier,
      ...(session.currentModel ? { model: session.currentModel } : {}),
      ...(session.currentEffort ? { effort: session.currentEffort } : {}),
      ...(session.label ? { label: session.label } : {}),
      ...(session.activeTurnId ? { activeTurnId: session.activeTurnId } : {}),
      ...(session.lastTurnId ? { lastTurnId: session.lastTurnId } : {}),
      ...(session.transcriptFileUri ? { transcriptFileUri: session.transcriptFileUri } : {}),
      state: this.isFailedSession(session) ? 'failed' : session.state,
      turnCount: session.turnCount,
      latestSeq: session.nextSeq - 1,
      ...(session.lastOutputPreview ? { lastOutputPreview: session.lastOutputPreview } : {}),
      ...(session.lastStopReason ? { lastStopReason: session.lastStopReason } : {}),
      ...(session.lastDiagnostic ? { lastDiagnostic: session.lastDiagnostic } : {}),
      ...(session.historyEpoch > 0 ? { historyEpoch: session.historyEpoch } : {}),
      ...(session.detachedWakeTurnId !== undefined &&
      session.detachedWakeTurnId === session.lastTurnId &&
      session.lastMcpDeliveredTurnId !== session.lastTurnId
        ? { needsConversationWake: true }
        : {}),
      viewToken: session.viewToken,
      waitToken: session.waitToken,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      ...(closedAt !== undefined ? { closedAt } : {}),
    };
    await this.retainedStore.saveSessionRecord(record);
  }

  private recordResolvedRequest(session: ManagedSession, requestId: string): void {
    session.resolvedRequestIds.delete(requestId);
    session.resolvedRequestIds.add(requestId);
    if (session.resolvedRequestIds.size > MAX_RESOLVED_REQUEST_LEDGER) {
      const first = session.resolvedRequestIds.values().next().value;
      if (first) session.resolvedRequestIds.delete(first);
    }
  }

  private pruneTurnTextDeltas(session: ManagedSession, fromSeq: number): void {
    if (session.currentTurnOutput === undefined || session.currentTurnOutput.length === 0) return;
    const startIdx = findFirstSlotIndexAfterSeq(session.ring, session.ringHead, fromSeq);
    let keptCount = 0;
    for (let i = startIdx; i < session.ring.length; i++) {
      const slot = session.ring[i];
      if (!slot) continue;
      if (slot.event.payload.type === 'text_delta') {
        session.eventBytes = Math.max(0, session.eventBytes - slot.bytes);
        session.ring[i] = undefined;
      } else {
        keptCount += 1;
      }
    }
    if (keptCount < session.ring.length - startIdx) {
      const compacted: Array<RingSlot | undefined> = session.ring.slice(0, startIdx);
      for (let i = startIdx; i < session.ring.length; i++) {
        const slot = session.ring[i];
        if (slot) compacted.push(slot);
      }
      session.ring = compacted;
    }
  }

  private canonicalizeLivePaths(
    session: ManagedSession,
    paths?: readonly string[],
  ): readonly string[] | undefined {
    if (!paths || paths.length === 0) return [];
    const baseCanonical = session.canonicalRoots[0];
    try {
      return paths.map((p) =>
        canonicalizePathWithAncestor(p, session.cwd, 0, baseCanonical),
      );
    } catch {
      return undefined;
    }
  }

  private makeScopeGrantKey(
    tier: PermissionTier,
    operation: string,
    scopeKey: string,
    liveCanonicalPaths: readonly string[] = [],
  ): string {
    if (liveCanonicalPaths.length === 0) {
      return `${tier}::${operation}::${scopeKey}`;
    }
    const normalized =
      process.platform === 'win32'
        ? liveCanonicalPaths.map((p) => p.toLowerCase())
        : liveCanonicalPaths;
    return `${tier}::${operation}::${scopeKey}::paths=${JSON.stringify([...normalized].sort())}`;
  }

  private createSink(session: ManagedSession): DriverSessionSink {
    return {
      getMaxPermissionTier: () => session.maxPermissionTier,
      emit: (payload) => {
        if (session.state === 'closing' || session.state === 'closed') return;
        session.updatedAt = Date.now();
        if (payload.type === 'text_delta') {
          const combined = session.liveStreamTail + payload.text;
          session.liveStreamTail =
            combined.length <= LIVE_STREAM_TAIL_CHARS
              ? combined
              : combined.slice(-LIVE_STREAM_TAIL_CHARS);
        }
        this.appendEvent(session, payload);
      },
      onClosed: (diagnostic) => {
        if (
          session.state === 'closing' ||
          session.state === 'closed' ||
          session.state === 'failed'
        ) {
          return;
        }
        if (session.activeTurnAbort) return;

        if (diagnostic) {
          session.currentTurnDiagnostic = diagnostic;
          session.currentTurnStopReason = 'error';
          session.lastDiagnostic = diagnostic;
          session.lastStopReason = 'error';
        }
        session.updatedAt = Date.now();
        session.lifecycleTail = session.lifecycleTail
          .catch(() => {})
          .then(async () => {
            await this.finalizeClose(session, {
              fromLifecycleStep: true,
              terminalState: diagnostic ? 'failed' : 'closed',
            });
          });
      },
      evaluateAccess: ({ operation, paths, allowEmptyPaths, scopeKey }) => {
        const intrinsic = evaluatePermissionPolicy({
          tier: session.permissionTier,
          operation,
          cwd: session.cwd,
          additionalDirectories: session.additionalDirectories,
          ...(session.canonicalRoots.length > 0 ? { canonicalRoots: session.canonicalRoots } : {}),
          paths,
          allowEmptyPaths,
        });
        if (intrinsic === 'allow') {
          return 'allow';
        }
        if (session.activeTurnApprovalPolicy !== 'deny' && scopeKey && operation !== 'delete') {
          const liveCanonicalPaths = this.canonicalizeLivePaths(session, paths);
          if (
            liveCanonicalPaths !== undefined &&
            session.rememberedScopes.has(
              this.makeScopeGrantKey(
                session.permissionTier,
                operation,
                scopeKey,
                liveCanonicalPaths,
              ),
            )
          ) {
            return 'allow';
          }
        }
        return 'escalate';
      },
      revokeActionByProviderKey: (providerRequestKey, reason) => {
        if (!providerRequestKey) return false;
        let revokedAny = false;
        for (const [reqId, entry] of [...session.pendingRequests.entries()]) {
          if (entry.providerRequestKey !== providerRequestKey) continue;
          revokedAny = true;
          session.pendingRequests.delete(reqId);
          this.recordResolvedRequest(session, reqId);
          this.appendEvent(session, {
            type: 'action_revoked',
            requestId: reqId,
            reason: reason ?? 'Resolved on provider',
          });
          entry.deferred.resolve({ outcome: 'cancelled' });
        }
        if (revokedAny) {
          if (session.pendingRequests.size === 0 && session.state === 'requires_action') {
            session.state = session.activeTurnAbort ? 'running' : 'idle';
          }
          session.updatedAt = Date.now();
          this.notifyWaiters(session);
        }
        return revokedAny;
      },
      requestAction: async (reqInput) => {
        if (
          session.state === 'closing' ||
          session.state === 'closed' ||
          session.activeTurnAbort?.signal.aborted
        ) {
          return { outcome: 'cancelled' };
        }
        const effectiveVerifyPaths = reqInput.paths ?? reqInput.locations;
        const chooserGuarded = isChooserGuardRequest(reqInput);

        if (session.activeTurnApprovalPolicy === 'deny') {
          const autoReqId = randomUUID();
          session.currentTurnAutoDeniedCount += 1;
          session.updatedAt = Date.now();

          let autoResolution: PendingActionResolution;
          if (reqInput.kind === 'permission') {
            // Codex maps both `"decline"` (non-turn-aborting) and `"cancel"` wire decisions into
            // `kind: "reject_once"`, so prefer `"decline"` / non-cancel option IDs first.
            const rejectCandidates = (reqInput.options ?? []).filter(
              (o) => o.kind === 'reject_once',
            );
            const preferredReject =
              rejectCandidates.find((o) => /^decline$/i.test(o.optionId)) ??
              rejectCandidates.find((o) => !/cancel/i.test(o.optionId)) ??
              rejectCandidates[0];
            autoResolution = preferredReject
              ? { outcome: 'selected', optionId: preferredReject.optionId }
              : { outcome: 'denied', reason: 'Auto-declined by onApprovalRequest="deny"' };
          } else if (reqInput.kind === 'elicitation') {
            autoResolution = { outcome: 'cancelled' };
          } else {
            this.appendEvent(session, {
              type: 'status_note',
              text: `[auto-denied user_input] Declined interactive question "${reqInput.title}" under onApprovalRequest="deny".`,
            });
            autoResolution = {
              outcome: 'denied',
              reason: 'Auto-declined by onApprovalRequest="deny"',
            };
          }

          this.appendEvent(session, {
            type: 'action_required',
            requestId: autoReqId,
            kind: reqInput.kind,
            title: reqInput.title,
          });
          this.appendEvent(session, {
            type: 'action_resolved',
            requestId: autoReqId,
            outcome: autoResolution.outcome,
          });
          return autoResolution;
        }

        if (
          reqInput.kind === 'permission' &&
          !chooserGuarded &&
          reqInput.operation &&
          reqInput.scopeKey &&
          reqInput.operation !== 'delete'
        ) {
          const liveCanonicalPaths = this.canonicalizeLivePaths(session, effectiveVerifyPaths);
          if (
            liveCanonicalPaths !== undefined &&
            session.rememberedScopes.has(
              this.makeScopeGrantKey(
                session.permissionTier,
                reqInput.operation,
                reqInput.scopeKey,
                liveCanonicalPaths,
              ),
            )
          ) {
            const allowOnce = reqInput.options?.find((o) => o.kind === 'allow_once');
            if (allowOnce) {
              return { outcome: 'selected', optionId: allowOnce.optionId };
            }
            if (!reqInput.options || reqInput.options.length === 0) {
              return { outcome: 'approved' };
            }
          }
        }

        const {
          details: rawDetails,
          paths: _verifyPaths,
          providerRequestKey,
          ...restReq
        } = reqInput;
        const formattedDetails = formatBoundedActionDetails(rawDetails);
        const request: PendingActionRequest = {
          ...restReq,
          ...(session.activeTurnId ? { turnId: session.activeTurnId } : {}),
          ...(chooserGuarded ? { requiresExplicitSelection: true } : {}),
          ...(formattedDetails.schemaSummary
            ? { schemaSummary: formattedDetails.schemaSummary }
            : {}),
          ...(formattedDetails.schemaFields
            ? { schemaFields: formattedDetails.schemaFields }
            : {}),
          ...(formattedDetails.detailsPreview !== undefined
            ? { detailsPreview: formattedDetails.detailsPreview }
            : {}),
          ...(formattedDetails.detailsTruncated ? { detailsTruncated: true } : {}),
          ...(formattedDetails.detailsTotalChars !== undefined
            ? { detailsTotalChars: formattedDetails.detailsTotalChars }
            : {}),
          requestId: randomUUID(),
          sessionId: session.sessionId,
          createdAt: Date.now(),
        };
        const deferred = createDeferred<PendingActionResolution>();
        session.pendingRequests.set(request.requestId, {
          request,
          deferred,
          ...(providerRequestKey ? { providerRequestKey } : {}),
          ...(formattedDetails.rawDetailsJson !== undefined
            ? { rawDetailsJson: formattedDetails.rawDetailsJson }
            : {}),
          ...(effectiveVerifyPaths && effectiveVerifyPaths.length > 0
            ? { verifyPaths: effectiveVerifyPaths }
            : {}),
        });
        session.state = 'requires_action';
        session.updatedAt = Date.now();
        this.appendEvent(session, {
          type: 'action_required',
          requestId: request.requestId,
          kind: request.kind,
          title: request.title,
        });
        this.notifyWaiters(session);

        return deferred.promise;
      },
    };
  }

  private activeRingLength(session: ManagedSession): number {
    return session.ring.length - session.ringHead;
  }

  private appendEvent(session: ManagedSession, rawPayload: SessionEventPayload): void {
    const payload = capDeltaPayloadForRing(rawPayload);
    const now = Date.now();

    if (this.activeRingLength(session) > 0) {
      const lastIdx = session.ring.length - 1;
      const lastSlot = session.ring[lastIdx];

      if (
        payload.type === 'tool_call' &&
        payload.status === 'in_progress' &&
        (payload.outputDelta !== undefined || payload.outputSnapshot !== undefined) &&
        lastSlot &&
        lastSlot.event.seq > session.lastObservedSeq &&
        lastSlot.event.payload.type === 'tool_call' &&
        lastSlot.event.payload.toolCallId === payload.toolCallId &&
        lastSlot.event.payload.status === 'in_progress'
      ) {
        const nextOutFields: { outputDelta?: string; outputSnapshot?: string } = {};
        if (payload.outputSnapshot !== undefined) {
          nextOutFields.outputSnapshot = payload.outputSnapshot;
        } else if (lastSlot.event.payload.outputSnapshot !== undefined) {
          nextOutFields.outputSnapshot = lastSlot.event.payload.outputSnapshot;
        }
        if (payload.outputDelta !== undefined) {
          const combinedRaw = (lastSlot.event.payload.outputDelta ?? '') + payload.outputDelta;
          nextOutFields.outputDelta =
            combinedRaw.length <= MAX_TOOL_OUTPUT_DELTA_RING_CHARS
              ? combinedRaw
              : `... [truncated] ${slicePreservingSurrogates(
                  combinedRaw,
                  combinedRaw.length - MAX_TOOL_OUTPUT_DELTA_RING_CHARS,
                  MAX_TOOL_OUTPUT_DELTA_RING_CHARS,
                )}`;
        } else if (lastSlot.event.payload.outputDelta !== undefined) {
          nextOutFields.outputDelta = lastSlot.event.payload.outputDelta;
        }
        const mergedPayload: SessionEventPayload = {
          ...lastSlot.event.payload,
          ...(payload.title ? { title: payload.title } : {}),
          ...(payload.kind ? { kind: payload.kind } : {}),
          ...(payload.locations ? { locations: payload.locations } : {}),
          ...nextOutFields,
        };
        const newBytes = estimateEventBytes(mergedPayload);
        session.eventBytes = Math.max(0, session.eventBytes - lastSlot.bytes) + newBytes;
        session.ring[lastIdx] = {
          event: {
            seq: lastSlot.event.seq,
            timestamp: now,
            ...(lastSlot.event.turnId ? { turnId: lastSlot.event.turnId } : {}),
            payload: mergedPayload,
          },
          bytes: newBytes,
        };
        this.trimEventRing(session);
        return;
      }

      if (
        (payload.type === 'text_delta' || payload.type === 'thought_delta') &&
        now - session.lastCoalescedAt <= DELTA_COALESCE_WINDOW_MS &&
        lastSlot &&
        lastSlot.event.seq > session.lastObservedSeq &&
        lastSlot.event.payload.type === payload.type
      ) {
        if (
          lastSlot.event.payload.text.length + payload.text.length <=
          MAX_SINGLE_DELTA_RING_CHARS
        ) {
          const addedBytes = payload.text.length * 2;
          session.ring[lastIdx] = {
            event: {
              seq: lastSlot.event.seq,
              timestamp: now,
              ...(lastSlot.event.turnId ? { turnId: lastSlot.event.turnId } : {}),
              payload: {
                type: payload.type,
                text: lastSlot.event.payload.text + payload.text,
              },
            },
            bytes: lastSlot.bytes + addedBytes,
          };
          session.eventBytes += addedBytes;
          this.trimEventRing(session);
          return;
        }
      }
    }

    const eventTurnId =
      payload.type === 'turn_started' ||
      payload.type === 'turn_completed' ||
      payload.type === 'steer_injected'
        ? payload.turnId
        : (session.activeTurnId ?? session.lastTurnId);
    const bytes = estimateEventBytes(payload);
    const slot: RingSlot = {
      event: {
        seq: session.nextSeq++,
        timestamp: now,
        ...(eventTurnId ? { turnId: eventTurnId } : {}),
        payload,
      },
      bytes,
    };
    session.ring.push(slot);
    session.eventBytes += bytes;
    session.lastCoalescedAt = now;
    this.trimEventRing(session);
  }

  private trimEventRing(session: ManagedSession): void {
    let omittedCount = 0;
    while (
      this.activeRingLength(session) > MAX_EVENT_RING_SIZE ||
      (this.activeRingLength(session) > 0 && session.eventBytes > MAX_EVENT_RING_BYTES)
    ) {
      const removed = session.ring[session.ringHead];
      session.ring[session.ringHead] = undefined;
      session.ringHead += 1;
      if (removed) {
        session.eventBytes = Math.max(0, session.eventBytes - removed.bytes);
        if (removed.event.payload.type === 'gap') {
          omittedCount += removed.event.payload.omittedEvents;
        } else {
          omittedCount += 1;
        }
      }
    }

    if (omittedCount > 0 && session.ringHead < session.ring.length) {
      const survivor = session.ring[session.ringHead];
      if (survivor) {
        const gapPayload: SessionEventPayload =
          survivor.event.payload.type === 'gap'
            ? {
                type: 'gap',
                omittedEvents: survivor.event.payload.omittedEvents + omittedCount,
                beforeSeq: survivor.event.payload.beforeSeq,
              }
            : {
                type: 'gap',
                omittedEvents: omittedCount,
                beforeSeq: survivor.event.seq,
              };
        if (survivor.event.payload.type === 'gap') {
          session.ring[session.ringHead] = {
            event: { ...survivor.event, payload: gapPayload },
            bytes: 96,
          };
        } else if (session.ringHead > 0) {
          session.ringHead -= 1;
          session.ring[session.ringHead] = {
            event: {
              seq: Math.max(1, survivor.event.seq - 1),
              timestamp: survivor.event.timestamp,
              payload: gapPayload,
            },
            bytes: 96,
          };
          session.eventBytes += 96;
        }
      }
    }

    if (session.ringHead >= RING_COMPACT_THRESHOLD) {
      session.ring = session.ring.slice(session.ringHead);
      session.ringHead = 0;
    }
  }

  private cancelAllPendingActions(session: ManagedSession): void {
    if (session.pendingRequests.size === 0) return;
    const entries = [...session.pendingRequests.values()];
    session.pendingRequests.clear();
    for (const entry of entries) {
      this.recordResolvedRequest(session, entry.request.requestId);
      entry.deferred.resolve({ outcome: 'cancelled' });
    }
  }

  private notifyWaiters(session: ManagedSession): void {
    for (const waiter of [...session.waiters]) {
      waiter();
    }
  }

  private buildSnapshot(
    session: ManagedSession,
    _afterSeq: number,
    requestedTurnId?: string,
    includeWaitToken = false,
  ): WaitSnapshot {
    const cursor = session.nextSeq - 1;
    const summary = this.toSummary(session);
    const waitTokenField = includeWaitToken ? { waitToken: session.waitToken } : {};

    // Authoritative historical turn resolution when `requestedTurnId` differs from the active turn
    if (requestedTurnId !== undefined && requestedTurnId !== session.activeTurnId) {
      const memTurn = session.turnHistory.get(requestedTurnId);
      const diskTurn =
        !memTurn && session.retainTranscripts
          ? this.retainedStore.readSingleTurnRecord(
              session.sessionId,
              requestedTurnId,
              MAX_INLINE_OUTPUT_BYTES,
            )
          : undefined;
      const targetTurn = memTurn ?? diskTurn;
      if (!targetTurn) {
        throw new Error(
          `Turn "${requestedTurnId}" not found on session ${session.sessionId} (latest turn: ${
            session.lastTurnId ?? 'none'
          }).`,
        );
      }

      const rawHistOutput =
        session.turnOutputs.get(requestedTurnId) ??
        diskTurn?.outputText ??
        (session.retainTranscripts
          ? this.retainedStore.readTurnOutput(session.sessionId, requestedTurnId)
          : undefined) ??
        targetTurn.outputText;
      const histStopReason: StopReason =
        targetTurn.stopReason ??
        (targetTurn.completedAt !== undefined
          ? 'completed'
          : this.isFailedSession(session)
            ? 'error'
            : 'cancelled');

      return this.boundSnapshotForIpc({
        status: 'settled',
        session: summary,
        turnId: requestedTurnId,
        cursor,
        ...(rawHistOutput !== undefined ? { output: rawHistOutput } : {}),
        ...(targetTurn.outputTotalChars !== undefined
          ? { outputTotalChars: targetTurn.outputTotalChars }
          : {}),
        ...(targetTurn.outputTruncated ? { outputTruncated: true } : {}),
        stopReason: histStopReason,
        ...(targetTurn.diagnostic !== undefined ? { diagnostic: targetTurn.diagnostic } : {}),
        ...(targetTurn.autoDeniedCount ? { autoDeniedCount: targetTurn.autoDeniedCount } : {}),
        ...waitTokenField,
      });
    }

    const allPending = [...session.pendingRequests.values()].map((e) => e.request);
    const isSessionInFlight =
      session.state === 'starting' ||
      session.state === 'running' ||
      session.state === 'requires_action';
    const effectiveTurnId =
      requestedTurnId ??
      session.activeTurnId ??
      (isSessionInFlight ? undefined : session.lastTurnId);

    let status: WaitSnapshot['status'];
    switch (session.state) {
      case 'starting':
      case 'running':
        status = 'running';
        break;
      case 'requires_action':
        status = 'requires_action';
        break;
      case 'failed':
      case 'closing':
      case 'closed':
      case 'idle':
        status = 'settled';
        break;
    }

    const effectiveTurnMeta = effectiveTurnId ? session.turnHistory.get(effectiveTurnId) : undefined;
    const rawTurnOutput =
      (session.currentTurnSettled ? session.currentTurnOutput : undefined) ??
      (effectiveTurnId ? session.turnOutputs.get(effectiveTurnId) : undefined) ??
      (effectiveTurnId &&
      (session.state === 'closed' || session.state === 'closing' || session.state === 'failed') &&
      session.retainTranscripts
        ? this.retainedStore.readTurnOutput(session.sessionId, effectiveTurnId)
        : undefined);
    const settledStopReason: StopReason | undefined =
      status === 'settled'
        ? (effectiveTurnMeta && effectiveTurnMeta.completedAt === undefined
            ? this.isFailedSession(session)
              ? 'error'
              : 'cancelled'
            : session.currentTurnStopReason ??
              effectiveTurnMeta?.stopReason ??
              session.lastStopReason ??
              (this.isFailedSession(session)
                ? 'error'
                : session.state === 'closed' || session.state === 'closing'
                  ? 'cancelled'
                  : 'completed'))
        : undefined;
    const settledDiagnostic =
      status === 'settled'
        ? (session.currentTurnDiagnostic ?? effectiveTurnMeta?.diagnostic ?? session.lastDiagnostic)
        : undefined;
    const autoDeniedCount =
      effectiveTurnMeta?.autoDeniedCount ??
      (session.currentTurnAutoDeniedCount > 0 ? session.currentTurnAutoDeniedCount : undefined);

    return this.boundSnapshotForIpc({
      status,
      session: summary,
      ...(effectiveTurnId ? { turnId: effectiveTurnId } : {}),
      cursor,
      ...(rawTurnOutput !== undefined ? { output: rawTurnOutput } : {}),
      ...(effectiveTurnMeta?.outputTotalChars !== undefined
        ? { outputTotalChars: effectiveTurnMeta.outputTotalChars }
        : {}),
      ...(effectiveTurnMeta?.outputTruncated ? { outputTruncated: true } : {}),
      ...(settledStopReason !== undefined ? { stopReason: settledStopReason } : {}),
      ...(settledDiagnostic !== undefined ? { diagnostic: settledDiagnostic } : {}),
      ...(autoDeniedCount !== undefined && autoDeniedCount > 0 ? { autoDeniedCount } : {}),
      ...(allPending.length > 0 ? { pendingRequests: allPending } : {}),
      ...waitTokenField,
    });
  }

  /**
   * Enforces strict pre-IPC UTF-8 byte caps (`<= 16 KiB` default inline output,
   * `<= 24 KiB` serialized `WaitSnapshot` envelope) as a hard invariant.
   */
  private boundSnapshotForIpc(raw: {
    readonly status: WaitSnapshot['status'];
    readonly session: SessionSummary;
    readonly turnId?: string;
    readonly cursor: number;
    readonly output?: string;
    readonly outputTotalChars?: number;
    readonly outputTruncated?: boolean;
    readonly stopReason?: StopReason;
    readonly diagnostic?: string;
    readonly autoDeniedCount?: number;
    readonly pendingRequests?: readonly PendingActionRequest[];
    readonly waitToken?: string;
  }): WaitSnapshot {
    let outputFields: {
      output?: string;
      outputTruncated?: boolean;
      outputTotalChars?: number;
      outputReturnedChars?: number;
      outputByteLength?: number;
    } = {};

    if (raw.output !== undefined) {
      const boundedOut = truncateUtf8Safe(raw.output, MAX_INLINE_OUTPUT_BYTES);
      const effectiveTotalChars = Math.max(
        raw.output.length,
        raw.outputTotalChars ?? raw.output.length,
      );
      const isTruncated =
        boundedOut.truncated ||
        Boolean(raw.outputTruncated) ||
        boundedOut.slice.length < effectiveTotalChars;
      outputFields = {
        output: boundedOut.slice,
        outputByteLength: boundedOut.byteLength,
        ...(isTruncated
          ? {
              outputTruncated: true,
              outputTotalChars: effectiveTotalChars,
              outputReturnedChars: boundedOut.slice.length,
            }
          : {}),
      };
    }

    const boundedDiag =
      raw.diagnostic !== undefined ? truncateUtf8Safe(raw.diagnostic, 2_048).slice : undefined;

    const allPending = raw.pendingRequests ?? [];
    if (allPending.length === 0) {
      let candidate: WaitSnapshot = {
        status: raw.status,
        session: raw.session,
        ...(raw.turnId ? { turnId: raw.turnId } : {}),
        cursor: raw.cursor,
        ...outputFields,
        ...(raw.stopReason !== undefined ? { stopReason: raw.stopReason } : {}),
        ...(boundedDiag !== undefined ? { diagnostic: boundedDiag } : {}),
        ...(raw.autoDeniedCount !== undefined && raw.autoDeniedCount > 0
          ? { autoDeniedCount: raw.autoDeniedCount }
          : {}),
        ...(raw.waitToken ? { waitToken: raw.waitToken } : {}),
      };
      const serializedBytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
      if (serializedBytes > MAX_SNAPSHOT_IPC_BYTES && candidate.output !== undefined) {
        const shrinkBudget = Math.max(
          512,
          MAX_INLINE_OUTPUT_BYTES - (serializedBytes - MAX_SNAPSHOT_IPC_BYTES) - 512,
        );
        const reshrunk = truncateUtf8Safe(raw.output!, shrinkBudget);
        const effectiveTotalChars = Math.max(
          raw.output!.length,
          raw.outputTotalChars ?? raw.output!.length,
        );
        candidate = {
          ...candidate,
          output: reshrunk.slice,
          outputByteLength: reshrunk.byteLength,
          outputTruncated: true,
          outputTotalChars: effectiveTotalChars,
          outputReturnedChars: reshrunk.slice.length,
        };
      }
      return candidate;
    }

    // Prepare details ONLY for the `<= 8` candidates that can ever be rendered inline
    let detailedCount = Math.min(allPending.length, MAX_DETAILED_PENDING_REQUESTS);
    const preparedHead =
      allPending.length > 1
        ? allPending
            .slice(0, detailedCount)
            .map((r) => compactPendingRequestForMultiSnapshot(r))
        : allPending.slice(0, 1).map((r) => {
            if (!r.detailsPreview) return r;
            const b = truncateUtf8Safe(r.detailsPreview, 8_192);
            return b.truncated
              ? { ...r, detailsPreview: b.slice, detailsTruncated: true }
              : r;
          });

    const makeOmittedSummary = (
      req: PendingActionRequest,
      titleBytes: number,
    ): OmittedPendingRequestSummary => {
      const t = truncateUtf8Safe(req.title, titleBytes);
      const id = truncateUtf8Safe(req.requestId, 80).slice;
      return {
        requestId: id,
        kind: req.kind,
        title: t.truncated ? `${t.slice}...` : t.slice,
      };
    };

    let titleCapBytes = 120;
    let omittedCapCount = Math.min(allPending.length, MAX_OMITTED_PENDING_DIRECTORY);
    let shrankSinglePreview = false;
    let droppedInlineOutput = false;

    while (true) {
      const detailed = preparedHead.slice(0, detailedCount);
      const totalOmitted = allPending.length - detailedCount;
      const omittedSliceCount = Math.min(totalOmitted, omittedCapCount);
      const omitted =
        omittedSliceCount > 0
          ? allPending
              .slice(detailedCount, detailedCount + omittedSliceCount)
              .map((r) => makeOmittedSummary(r, titleCapBytes))
          : undefined;

      const snapshot: WaitSnapshot = {
        status: raw.status,
        session: raw.session,
        ...(raw.turnId ? { turnId: raw.turnId } : {}),
        cursor: raw.cursor,
        ...(droppedInlineOutput ? {} : outputFields),
        ...(raw.stopReason !== undefined ? { stopReason: raw.stopReason } : {}),
        ...(boundedDiag !== undefined ? { diagnostic: boundedDiag } : {}),
        ...(raw.autoDeniedCount !== undefined && raw.autoDeniedCount > 0
          ? { autoDeniedCount: raw.autoDeniedCount }
          : {}),
        ...(detailed.length > 0 ? { pendingRequests: detailed } : {}),
        ...(omitted && omitted.length > 0 ? { omittedPendingRequests: omitted } : {}),
        ...(totalOmitted > 0 ? { omittedPendingTotalCount: totalOmitted } : {}),
        ...(raw.waitToken ? { waitToken: raw.waitToken } : {}),
      };

      if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') <= MAX_SNAPSHOT_IPC_BYTES) {
        return snapshot;
      }

      if (!droppedInlineOutput && outputFields.output !== undefined) {
        droppedInlineOutput = true;
        continue;
      }
      if (detailedCount > 1) {
        detailedCount -= 1;
        continue;
      }
      if (detailedCount === 1) {
        if (!shrankSinglePreview && preparedHead[0]?.detailsPreview) {
          preparedHead[0] = {
            ...preparedHead[0],
            detailsPreview: truncateUtf8Safe(preparedHead[0].detailsPreview, 256).slice,
            detailsTruncated: true,
          };
          shrankSinglePreview = true;
          continue;
        }
        detailedCount = 0;
        continue;
      }
      if (titleCapBytes > 24) {
        titleCapBytes = Math.max(24, Math.floor(titleCapBytes / 2));
        continue;
      }
      if (omittedCapCount > 8) {
        omittedCapCount = Math.max(8, Math.floor(omittedCapCount / 2));
        continue;
      }
      if (omittedCapCount > 0) {
        omittedCapCount = 0;
        continue;
      }
      return snapshot;
    }
  }

  private toSummary(session: ManagedSession): SessionSummary {
    const boundedLabel = session.label
      ? truncateUtf8Safe(session.label, 128).slice
      : undefined;
    const boundedPreview = session.lastOutputPreview
      ? truncateUtf8Safe(session.lastOutputPreview, 256).slice
      : undefined;
    const boundedDiag =
      session.lastDiagnostic !== undefined
        ? truncateUtf8Safe(session.lastDiagnostic, 512).slice
        : undefined;

    return {
      sessionId: session.sessionId,
      name: session.name,
      driver: session.driver.driverId,
      targetId: session.targetId,
      nativeSessionId: session.nativeSessionId,
      ...(session.resolvedRuntime ? { resolvedRuntime: session.resolvedRuntime } : {}),
      cwd: session.cwd,
      ...(session.additionalDirectories.length > 0
        ? { additionalDirectories: session.additionalDirectories }
        : {}),
      permissionTier: session.permissionTier,
      ...(session.currentModel ? { model: session.currentModel } : {}),
      ...(session.currentEffort ? { effort: session.currentEffort } : {}),
      ...(boundedLabel ? { label: boundedLabel } : {}),
      ...(session.ownerConversationId ? { ownerConversationId: session.ownerConversationId } : {}),
      ...(session.activeTurnId ? { activeTurnId: session.activeTurnId } : {}),
      ...(session.lastTurnId ? { lastTurnId: session.lastTurnId } : {}),
      ...(session.transcriptFileUri ? { transcriptFileUri: session.transcriptFileUri } : {}),
      state: session.state,
      canSend: session.state === 'idle' && Boolean(session.handle?.capabilities.resume),
      capabilities: session.capabilities,
      turnCount: session.turnCount,
      latestSeq: session.nextSeq - 1,
      pendingRequestCount: session.pendingRequests.size,
      ...(boundedPreview ? { lastOutputPreview: boundedPreview } : {}),
      ...(session.lastStopReason !== undefined ? { lastStopReason: session.lastStopReason } : {}),
      ...(boundedDiag !== undefined ? { lastDiagnostic: boundedDiag } : {}),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  }

  private requireDriver(driverId: string): SubagentDriver {
    const driver = this.drivers.get(driverId);
    if (!driver) {
      throw new Error(`Unknown subagent driver "${driverId}"`);
    }
    return driver;
  }

  private requireAuthorizedSession(
    sessionId: string,
    callerOwnerId?: string,
    expectedDriver?: string,
    capability?: {
      readonly capabilityKind: 'view' | 'wait';
      readonly capabilityToken: string;
    },
  ): ManagedSession {
    const resolvedId = this.resolveSessionIdentifier(sessionId, callerOwnerId, expectedDriver);
    const session = this.sessions.get(resolvedId);
    if (!session) {
      throw new Error(
        `Session "${sessionId}" not found in active pool (it may have expired or been closed).`,
      );
    }
    if (expectedDriver !== undefined && session.driver.driverId !== expectedDriver) {
      throw new Error(
        `Session "${sessionId}" belongs to driver "${session.driver.driverId}", not "${expectedDriver}".`,
      );
    }
    const expectedToken =
      capability?.capabilityKind === 'wait'
        ? session.waitToken
        : capability?.capabilityKind === 'view'
          ? session.viewToken
          : undefined;
    if (
      !isAuthorizedSessionPrincipal({
        ownerConversationId: session.ownerConversationId,
        authorizedWorkerIds: session.authorizedWorkerIds,
        callerOwnerId,
        ...(capability ? { capabilityToken: capability.capabilityToken, expectedToken } : {}),
      })
    ) {
      throw new Error(
        `Session "${sessionId}" belongs to a different host conversation and cannot be accessed here.`,
      );
    }
    return session;
  }
}

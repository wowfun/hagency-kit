import { randomUUID } from 'node:crypto';
import { DEFAULT_SUBAGENT_CONFIG, loadSubagentConfig } from '../config.js';
import {
  assertRuntimePreference,
  canonicalizeAllowedRoots,
  canonicalizePathWithAncestor,
  clampPermissionTier,
  evaluatePermissionPolicy,
  TIER_RANK,
} from '../permissions/policy.js';
import { captureCallerConfigEnv } from '../process/env.js';
import type {
  DriverOpenSpec,
  DriverSessionHandle,
  DriverSessionSink,
  PendingActionRequest,
  PendingActionResolution,
  PermissionTier,
  ResolvedRuntime,
  RuntimePreference,
  SessionEvent,
  SessionEventPayload,
  SessionState,
  SessionSummary,
  StopReason,
  SubagentDriver,
  TargetDescriptor,
  WaitSnapshot,
} from '../types.js';

export const DEFAULT_HOST_WAIT_MS = 45_000;
export const MAX_HOST_WAIT_MS = 150_000;
export const MAX_INLINE_OUTPUT_CHARS = 262_144;

const MAX_EVENT_RING_SIZE = 2_000;
const MAX_EVENT_RING_BYTES = 2 * 1024 * 1024;
const MAX_SINGLE_DELTA_RING_CHARS = 256 * 1024;
const MAX_TOOL_OUTPUT_DELTA_RING_CHARS = 8 * 1024;
const MAX_DETAILS_PREVIEW_CHARS = 4_096;
const MAX_STORED_RAW_DETAILS_CHARS = 4 * 1024 * 1024;
const RING_COMPACT_THRESHOLD = 256;
const DELTA_COALESCE_WINDOW_MS = 50;
const PREVIEW_MAX_CHARS = 200;
const LIVE_STREAM_TAIL_CHARS = 512;
const CLOSED_RETENTION_MS = 60_000;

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

/**
 * Slices UTF-16 `text` without splitting surrogate pairs AND guarantees monotonic progress
 * (`chunk.length >= 1` code point whenever `start < text.length && maxLen >= 1`), preventing
 * `outputLimit: 1` from stalling at offset 0 on astral characters such as emoji.
 */
function slicePreservingSurrogates(text: string, start: number, maxLen: number): string {
  if (start >= text.length || maxLen <= 0) return '';
  let actualStart = Math.max(0, start);
  if (
    actualStart > 0 &&
    actualStart < text.length &&
    isLowSurrogate(text.charCodeAt(actualStart)) &&
    isHighSurrogate(text.charCodeAt(actualStart - 1))
  ) {
    actualStart += 1;
    if (actualStart >= text.length) return '';
  }

  let end = Math.min(text.length, actualStart + maxLen);
  if (
    end < text.length &&
    end > actualStart &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    if (end - 1 > actualStart) {
      end -= 1;
    } else {
      // `maxLen === 1` landed on an astral character: emit the complete 2-unit code point so paging advances!
      end += 1;
    }
  }
  return text.slice(actualStart, end);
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

  // Render required fields FIRST, followed by optional fields so every required field ID,
  // enum choice, and constraint is visible regardless of prose description length!
  const entries = Object.entries(props);
  entries.sort(([a], [b]) => Number(requiredSet.has(b)) - Number(requiredSet.has(a)));
  return entries.map(([fieldId, propRaw]) =>
    summarizeSchemaProperty(fieldId, propRaw, requiredSet.has(fieldId)),
  );
}

function formatBoundedActionDetails(details: Record<string, unknown> | undefined): {
  readonly schemaSummary?: readonly string[];
  readonly detailsPreview?: string;
  readonly detailsTruncated?: boolean;
  readonly detailsTotalChars?: number;
  readonly rawDetailsJson?: string;
} {
  if (!details || Object.keys(details).length === 0) {
    return {};
  }
  const schemaSummary = extractElicitationSchemaLines(details);
  let serialized = '';
  try {
    serialized = JSON.stringify(details, null, 2);
  } catch {
    serialized = String(details);
  }
  if (!serialized) {
    return schemaSummary.length > 0 ? { schemaSummary } : {};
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
    detailsPreview: preview,
    ...(truncated ? { detailsTruncated: true } : {}),
    detailsTotalChars: totalChars,
    rawDetailsJson: storedRaw,
  };
}

interface PendingActionEntry {
  readonly request: PendingActionRequest;
  readonly deferred: Deferred<PendingActionResolution>;
  readonly rawDetailsJson?: string;
  readonly verifyPaths?: readonly string[];
}

interface RingSlot {
  readonly event: SessionEvent;
  readonly bytes: number;
}

interface ManagedSession {
  readonly sessionId: string;
  readonly driver: SubagentDriver;
  readonly cwd: string;
  readonly additionalDirectories: readonly string[];
  readonly canonicalRoots: readonly string[];
  permissionTier: PermissionTier;
  maxPermissionTier: PermissionTier;
  readonly idleTtlMs: number;
  readonly label?: string;
  readonly ownerConversationId?: string;
  activeTurnWorkerId?: string;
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
  readonly rememberedScopes: Set<string>;
  activeTurnAbort?: AbortController;
  currentTurnSettled: boolean;
  liveStreamTail: string;
  currentTurnOutput?: string;
  currentTurnStopReason?: StopReason;
  currentTurnDiagnostic?: string;
  lastOutputPreview?: string;
  lastStopReason?: StopReason;
  lastDiagnostic?: string;
  readonly createdAt: number;
  updatedAt: number;
  lifecycleTail: Promise<void>;
  closePromise?: Promise<SessionSummary>;
  readonly waiters: Set<() => void>;
}

export interface RunSessionInput {
  readonly driver: string;
  readonly prompt: string;
  readonly cwd: string;
  readonly additionalDirectories?: readonly string[];
  readonly target?: string;
  readonly runtime?: RuntimePreference;
  readonly permissionTier?: PermissionTier;
  readonly model?: string;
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
  readonly callerOwnerId?: string;
  readonly workerConversationId?: string;
  readonly configEnv?: Readonly<Record<string, string>>;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly expectedDriver?: string;
  readonly waitMs?: number;
  readonly waitSignal?: AbortSignal;
}

export interface RespondSessionInput {
  readonly sessionId: string;
  readonly requestId: string;
  readonly resolution: PendingActionResolution;
  readonly callerOwnerId?: string;
  readonly expectedDriver?: string;
  readonly waitMs?: number;
  readonly waitSignal?: AbortSignal;
}

export interface PeekSessionResult {
  readonly session: SessionSummary;
  readonly cursor: number;
  readonly events: readonly SessionEvent[];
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
  readonly onIdleEmpty?: () => void;
  readonly reaperIntervalMs?: number;
  readonly sessionIdleTtlMs?: number;
  readonly daemonIdleTtlMs?: number;
  readonly maxActiveSessions?: number;
}

function estimateEventBytes(payload: SessionEventPayload): number {
  switch (payload.type) {
    case 'text_delta':
    case 'thought_delta':
      return payload.text.length * 2 + 48;
    case 'turn_completed':
      return payload.finalText.length * 2 + (payload.diagnostic ? payload.diagnostic.length * 2 : 0) + 80;
    case 'tool_call':
      return (
        payload.title.length * 2 +
        (payload.outputDelta ? payload.outputDelta.length * 2 : 0) +
        (payload.locations ? payload.locations.reduce((n, s) => n + s.length * 2, 0) : 0) +
        96
      );
    case 'action_required':
      return (payload.requestId.length + payload.kind.length + payload.title.length) * 2 + 64;
    case 'plan_updated':
      return payload.entries.reduce((n, e) => n + e.content.length * 2 + e.status.length + 16, 0) + 64;
    default:
      return 96;
  }
}

/**
 * Truncates oversized deltas at UTF-16 surrogate boundaries (`D-9`) so multi-byte
 * characters are NEVER split into replacement characters (`U+FFFD`).
 */
function capDeltaPayloadForRing(payload: SessionEventPayload): SessionEventPayload {
  if (payload.type === 'text_delta' || payload.type === 'thought_delta') {
    if (payload.text.length <= MAX_SINGLE_DELTA_RING_CHARS) {
      return payload;
    }
    return {
      type: payload.type,
      text: `${slicePreservingSurrogates(payload.text, 0, MAX_SINGLE_DELTA_RING_CHARS)}... [truncated in event ring]`,
    };
  }
  if (payload.type === 'tool_call' && payload.outputDelta !== undefined) {
    if (payload.outputDelta.length <= MAX_TOOL_OUTPUT_DELTA_RING_CHARS) {
      return payload;
    }
    const tail = slicePreservingSurrogates(
      payload.outputDelta,
      payload.outputDelta.length - MAX_TOOL_OUTPUT_DELTA_RING_CHARS,
      MAX_TOOL_OUTPUT_DELTA_RING_CHARS,
    );
    return {
      ...payload,
      outputDelta: `... [truncated] ${tail}`,
    };
  }
  return payload;
}

/**
 * Linear O(PREVIEW_MAX_CHARS) whitespace-normalizing preview builder: stops scanning as soon
 * as `PREVIEW_MAX_CHARS + 1` characters are collected so multi-megabyte outputs never allocate
 * a full normalized duplicate string on the daemon thread.
 */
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
        // Check if there is any further non-whitespace character or if this pair itself overflows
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
      } else if (resolution.outcome === 'approved' && offered.length > 0) {
        // M-6: Never silently substitute reject or persistent agent-side `allow_always` when
        // `allow_once` is absent! Require an explicit `decision="selected"` with `optionId`.
        const hasAllowOnce = offered.some((o) => o.kind === 'allow_once');
        if (!hasAllowOnce) {
          throw new Error(
            `Pending permission request "${request.requestId}" has no one-shot allow option (offered: ${offered
              .map((o) => `${o.optionId}[${o.kind}]`)
              .join(', ')}); pass decision="selected" with an explicit optionId or decision="denied".`,
          );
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

export class SessionPool {
  private readonly drivers: ReadonlyMap<string, SubagentDriver>;
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly reaperTimer: NodeJS.Timeout;
  private readonly daemonIdleTtlMs: number;
  private readonly poolMaxActiveSessions: number;
  private lastActivityAt = Date.now();
  private disposed = false;
  private disposePromise?: Promise<void>;

  constructor(private readonly options: SessionPoolOptions) {
    this.drivers = options.drivers;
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

  touch(): void {
    this.lastActivityAt = Date.now();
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
    for (const session of this.sessions.values()) {
      if (!includeClosed && session.state === 'closed') continue;
      if (driverFilter && session.driver.driverId !== driverFilter) continue;
      if (session.ownerConversationId !== callerOwnerId) {
        continue;
      }
      list.push(this.toSummary(session));
    }
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  peek(
    sessionId: string,
    afterSeq = 0,
    limit = 200,
    callerOwnerId?: string,
    expectedDriver?: string,
    outputOffset?: number,
    outputLimit?: number,
    requestId?: string,
    detailsOffset?: number,
    detailsLimit?: number,
  ): PeekSessionResult {
    this.touch();
    const session = this.requireAuthorizedSession(sessionId, callerOwnerId, expectedDriver);
    const startIdx = findFirstSlotIndexAfterSeq(session.ring, session.ringHead, afterSeq);
    const endIdx =
      limit >= 0 ? Math.min(session.ring.length, startIdx + limit) : session.ring.length;
    const sliced: SessionEvent[] = [];
    for (let i = startIdx; i < endIdx; i++) {
      const slot = session.ring[i];
      if (slot) sliced.push(slot.event);
    }
    const cursor = sliced.length > 0 ? sliced[sliced.length - 1]!.seq : session.nextSeq - 1;
    const effectiveCursor = Math.max(afterSeq, cursor);
    if (limit !== 0 && effectiveCursor > session.lastObservedSeq) {
      session.lastObservedSeq = effectiveCursor;
    }

    let outputFields: {
      outputSlice?: string;
      outputOffset?: number;
      outputTotalChars?: number;
      outputHasMore?: boolean;
    } = {};
    if (outputOffset !== undefined && session.currentTurnOutput !== undefined) {
      const full = session.currentTurnOutput;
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
      outputFields = {
        outputSlice: chunk,
        outputOffset: actualOffset,
        outputTotalChars: full.length,
        outputHasMore: actualOffset + chunk.length < full.length,
      };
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
          `No pending action request "${requestId}" found on session ${sessionId} (pending: ${session.pendingRequests.size}).`,
        );
      }
      const fullDetails = pendingEntry.rawDetailsJson ?? '';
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
      detailsFields = {
        detailsSlice: detailsChunk,
        detailsOffset: actualDetailsOffset,
        detailsTotalChars: fullDetails.length,
        detailsHasMore: actualDetailsOffset + detailsChunk.length < fullDetails.length,
      };
    }

    return {
      session: this.toSummary(session),
      cursor: effectiveCursor,
      events: sliced,
      ...outputFields,
      ...detailsFields,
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
    const config = loadSubagentConfig({
      cwd: input.cwd,
      pluginDataDir: input.pluginDataDir,
      ...(input.callerEnv ? { env: input.callerEnv } : {}),
    });

    // P-2: Daemon-wide `maxActiveSessions` has a single owner (`this.poolMaxActiveSessions`).
    if (this.activeSessionCount >= this.poolMaxActiveSessions) {
      throw new Error(
        `SessionPool capacity reached (${this.poolMaxActiveSessions} active sessions). Close an idle session before starting another.`,
      );
    }

    const permissionTier = clampPermissionTier(
      input.permissionTier,
      config.defaultPermissionTier,
      config.maxPermissionTier,
    );
    const openDefaults = driver.resolveOpenDefaults?.(config);
    const runtimePreference = assertRuntimePreference(
      input.runtime ?? openDefaults?.runtime ?? 'auto',
      'runtime',
    );

    const extraDirs = input.additionalDirectories ?? [];
    let canonicalRoots: readonly string[] = [];
    try {
      canonicalRoots = canonicalizeAllowedRoots(input.cwd, extraDirs);
    } catch {
      canonicalRoots = [];
    }

    const sessionId = randomUUID();
    const now = Date.now();
    const startupAbort = new AbortController();

    const session: ManagedSession = {
      sessionId,
      driver,
      cwd: input.cwd,
      additionalDirectories: extraDirs,
      canonicalRoots,
      permissionTier,
      maxPermissionTier: config.maxPermissionTier,
      idleTtlMs: this.options.sessionIdleTtlMs ?? config.sessionIdleTtlMs,
      ...(input.label ? { label: input.label } : {}),
      ...(input.callerOwnerId ? { ownerConversationId: input.callerOwnerId } : {}),
      ...(input.workerConversationId ? { activeTurnWorkerId: input.workerConversationId } : {}),
      ...(input.pluginDataDir ? { pluginDataDir: input.pluginDataDir } : {}),
      configEnv: captureCallerConfigEnv(input.callerEnv),
      targetId: input.target ?? driver.driverId,
      nativeSessionId: '',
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
      rememberedScopes: new Set(),
      currentTurnSettled: false,
      liveStreamTail: '',
      createdAt: now,
      updatedAt: now,
      lifecycleTail: Promise.resolve(),
      waiters: new Set(),
    };

    this.sessions.set(sessionId, session);

    const sink = this.createSink(session);
    const effectiveModel = input.model ?? openDefaults?.model;
    const openSpec: DriverOpenSpec = {
      sessionId,
      cwd: session.cwd,
      additionalDirectories: session.additionalDirectories,
      permissionTier: session.permissionTier,
      maxPermissionTier: session.maxPermissionTier,
      runtimePreference,
      config,
      ...(input.target ? { target: input.target } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(input.pluginDataDir ? { pluginDataDir: input.pluginDataDir } : {}),
      ...(input.callerEnv ? { callerEnv: input.callerEnv } : {}),
      ...(input.startupTimeoutMs ? { startupTimeoutMs: input.startupTimeoutMs } : {}),
    };

    const startSeq = 0;
    const boundedWait = Math.max(
      0,
      Math.min(input.waitMs ?? DEFAULT_HOST_WAIT_MS, MAX_HOST_WAIT_MS),
    );

    const startupTask = (async (): Promise<void> => {
      let openedHandle: DriverSessionHandle | undefined;
      try {
        openedHandle = await driver.openSession(openSpec, sink, startupAbort.signal);
      } catch (err: unknown) {
        session.startupAbort = undefined;
        session.activeTurnWorkerId = undefined;
        if (session.state === 'closing' || session.state === 'closed') {
          return;
        }
        if (session.startupInterrupted || startupAbort.signal.aborted) {
          session.state = 'closed';
          session.lastStopReason = 'cancelled';
          session.currentTurnSettled = true;
          session.currentTurnStopReason = 'cancelled';
          session.updatedAt = Date.now();
          this.notifyWaiters(session);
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
        return;
      }

      session.startupAbort = undefined;
      session.targetId = openedHandle.targetId;
      session.nativeSessionId = openedHandle.nativeSessionId;
      session.resolvedRuntime = openedHandle.resolvedRuntime;

      if (
        session.state === 'closing' ||
        session.state === 'closed' ||
        session.startupInterrupted ||
        startupAbort.signal.aborted
      ) {
        session.activeTurnWorkerId = undefined;
        await openedHandle.close().catch(() => {});
        if (session.state !== 'closed') {
          session.state = 'closed';
          session.lastStopReason = 'cancelled';
          session.currentTurnSettled = true;
          session.currentTurnStopReason = 'cancelled';
          session.updatedAt = Date.now();
          this.notifyWaiters(session);
        }
        return;
      }

      session.handle = openedHandle;
      session.capabilities = openedHandle.capabilities;
      session.permissionTier = openedHandle.effectivePermissionTier;
      this.enqueueTurn(
        session,
        input.prompt,
        session.permissionTier,
        input.workerConversationId,
      );
    })();

    session.lifecycleTail = startupTask.catch(() => {});

    if (boundedWait === 0) {
      return this.buildSnapshot(session, startSeq);
    }

    const snapshot = await this.wait(
      sessionId,
      boundedWait,
      startSeq,
      input.callerOwnerId,
      input.driver,
      input.waitSignal,
    );

    if (session.turnCount === 0 && session.state === 'failed') {
      const diag = session.lastDiagnostic ?? 'Subagent startup failed';
      this.sessions.delete(sessionId);
      throw new Error(diag);
    }

    return snapshot;
  }

  async resume(input: ResumeSessionInput): Promise<WaitSnapshot> {
    if (this.disposed) {
      throw new Error('SessionPool is shutting down and cannot resume sessions.');
    }
    this.touch();
    if (!input.prompt || input.prompt.trim().length === 0) {
      throw new Error('Prompt must not be empty');
    }

    const session = this.requireAuthorizedSession(
      input.sessionId,
      input.callerOwnerId,
      input.expectedDriver,
    );

    if (session.state === 'closed' || session.state === 'closing') {
      throw new Error(`Session ${input.sessionId} is already closed.`);
    }
    if (session.state === 'failed') {
      throw new Error(
        `Session ${input.sessionId} has failed${
          session.lastDiagnostic ? ` (${session.lastDiagnostic})` : ''
        } and cannot be resumed. Start a new session with run.`,
      );
    }
    if (session.state === 'running' || session.state === 'starting') {
      throw new Error(
        `Session ${input.sessionId} is currently running. Use steer to inject instructions mid-turn, or wait/interrupt first.`,
      );
    }
    if (session.state === 'requires_action') {
      const firstId = session.pendingRequests.keys().next().value;
      throw new Error(
        `Session ${input.sessionId} is waiting for action (${String(firstId)}). Call respond or interrupt first.`,
      );
    }
    if (session.state !== 'idle') {
      throw new Error(`Session ${input.sessionId} cannot be resumed from state "${session.state}".`);
    }
    if (!session.handle || !session.handle.capabilities.resume) {
      throw new Error(`Session ${input.sessionId} does not support multi-turn resume.`);
    }

    if (input.configEnv || input.callerEnv) {
      session.configEnv = captureCallerConfigEnv(input.configEnv ?? input.callerEnv);
    }
    const latestConfig = loadSubagentConfig({
      cwd: session.cwd,
      pluginDataDir: session.pluginDataDir,
      ...(Object.keys(session.configEnv).length > 0 ? { env: session.configEnv } : {}),
    });
    const prevMaxTier = session.maxPermissionTier;
    session.maxPermissionTier = latestConfig.maxPermissionTier;

    const nextTier = clampPermissionTier(
      input.permissionTier,
      session.permissionTier,
      session.maxPermissionTier,
    );

    if (nextTier !== session.permissionTier) {
      try {
        session.handle.validateTierChange?.(nextTier);
      } catch (err: unknown) {
        // If configuration narrowed `maxPermissionTier` below the session's active tier and the
        // handle cannot switch in-place, retire the session immediately so it cannot run above ceiling!
        if (TIER_RANK[session.maxPermissionTier] < TIER_RANK[prevMaxTier] && TIER_RANK[session.maxPermissionTier] < TIER_RANK[session.permissionTier]) {
          await this.close(session.sessionId, session.ownerConversationId, session.driver.driverId);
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

    const startSeq = session.nextSeq - 1;
    this.enqueueTurn(session, input.prompt, nextTier, input.workerConversationId);
    return this.wait(
      session.sessionId,
      input.waitMs ?? DEFAULT_HOST_WAIT_MS,
      startSeq,
      input.callerOwnerId,
      input.expectedDriver,
      input.waitSignal,
    );
  }

  async steer(
    sessionId: string,
    message: string,
    callerOwnerId?: string,
    expectedDriver?: string,
  ): Promise<{ readonly accepted: boolean; readonly reason?: string; readonly session: SessionSummary }> {
    this.touch();
    const session = this.requireAuthorizedSession(sessionId, callerOwnerId, expectedDriver);
    if (session.state !== 'running' || !session.handle) {
      return {
        accepted: false,
        reason: `Session is in state "${session.state}" (steer requires an active running turn; use resume when idle).`,
        session: this.toSummary(session),
      };
    }
    if (!session.handle.steerTurn || !session.handle.capabilities.steer) {
      return {
        accepted: false,
        reason: 'Underlying harness target does not advertise mid-turn steering; wait or interrupt first.',
        session: this.toSummary(session),
      };
    }
    const res = await session.handle.steerTurn(message);
    session.updatedAt = Date.now();
    return {
      ...res,
      session: this.toSummary(session),
    };
  }

  async respond(input: RespondSessionInput): Promise<WaitSnapshot> {
    this.touch();
    const session = this.requireAuthorizedSession(
      input.sessionId,
      input.callerOwnerId,
      input.expectedDriver,
    );
    const pending = session.pendingRequests.get(input.requestId);
    if (!pending) {
      throw new Error(
        `No matching pending action request "${input.requestId}" on session ${input.sessionId} (current state: ${session.state}, pending: ${session.pendingRequests.size}).`,
      );
    }

    validateResolutionForPendingRequest(pending.request, input.resolution);

    if (
      input.resolution.outcome === 'approved' &&
      input.resolution.rememberForSession &&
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

    const cursorBefore = session.nextSeq - 1;
    session.pendingRequests.delete(input.requestId);
    if (session.pendingRequests.size === 0 && session.state === 'requires_action') {
      if (session.activeTurnAbort) {
        session.state = 'running';
      } else if (session.startupAbort && session.turnCount === 0 && !session.handle) {
        session.state = 'starting';
      } else {
        session.state = 'idle';
      }
    }
    session.updatedAt = Date.now();
    this.appendEvent(session, {
      type: 'action_resolved',
      requestId: input.requestId,
      outcome: input.resolution.outcome,
    });
    pending.deferred.resolve(input.resolution);
    this.notifyWaiters(session);

    return this.wait(
      session.sessionId,
      input.waitMs ?? DEFAULT_HOST_WAIT_MS,
      cursorBefore,
      input.callerOwnerId,
      input.expectedDriver,
      input.waitSignal,
    );
  }

  async wait(
    sessionId: string,
    waitMs = DEFAULT_HOST_WAIT_MS,
    afterSeq = 0,
    callerOwnerId?: string,
    expectedDriver?: string,
    waitSignal?: AbortSignal,
  ): Promise<WaitSnapshot> {
    this.touch();
    const session = this.requireAuthorizedSession(sessionId, callerOwnerId, expectedDriver);
    const boundedWait = Math.max(0, Math.min(waitMs, MAX_HOST_WAIT_MS));

    if (
      boundedWait > 0 &&
      !waitSignal?.aborted &&
      (session.state === 'running' || session.state === 'starting')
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

    return this.buildSnapshot(session, afterSeq);
  }

  async interrupt(
    sessionId: string,
    callerOwnerId?: string,
    expectedDriver?: string,
  ): Promise<SessionSummary> {
    this.touch();
    const session = this.requireAuthorizedSession(sessionId, callerOwnerId, expectedDriver);

    if (session.state === 'starting') {
      session.startupInterrupted = true;
      session.startupAbort?.abort(new Error('Interrupted during startup'));
      await waitOnPromiseBounded(session.lifecycleTail, 4_000);
      this.notifyWaiters(session);
      return this.toSummary(session);
    }

    this.cancelAllPendingActions(session);
    if (session.activeTurnAbort) {
      session.activeTurnAbort.abort(new Error('Interrupted by caller'));
    } else if (
      session.handle &&
      (session.state === 'running' || session.state === 'requires_action')
    ) {
      await session.handle.interruptTurn().catch(() => {});
    }
    await waitOnPromiseBounded(session.lifecycleTail, 5_000);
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
    const session = this.requireAuthorizedSession(sessionId, callerOwnerId, expectedDriver);
    if (session.state === 'closed') return this.toSummary(session);
    if (session.closePromise) return session.closePromise;

    session.closePromise = (async () => {
      const wasStarting = session.state === 'starting';
      const wasClosing = session.state === 'closing';
      session.state = 'closing';
      session.capabilities = { steer: false, resume: false };
      session.startupInterrupted = true;
      session.startupAbort?.abort(new Error('Session closed during startup'));
      this.cancelAllPendingActions(session);
      session.activeTurnAbort?.abort(new Error('Session closed'));

      const handle = session.handle;
      try {
        await handle?.close();
        if (wasStarting || wasClosing) {
          // Hold capacity slot until `startupTask` / `onClosed` / `enqueueTurn` finishes teardown!
          await waitOnPromiseBounded(session.lifecycleTail, 5_000);
        }
      } catch {
        // Ignore teardown errors after process group kill
      } finally {
        session.handle = undefined;
      }

      session.state = 'closed';
      session.activeTurnWorkerId = undefined;
      session.configEnv = {};
      session.ring = [];
      session.ringHead = 0;
      session.eventBytes = 0;
      session.rememberedScopes.clear();
      session.currentTurnOutput = undefined;
      session.liveStreamTail = '';
      session.updatedAt = Date.now();
      this.notifyWaiters(session);
      return this.toSummary(session);
    })();

    return session.closePromise;
  }

  async disposeAll(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    clearInterval(this.reaperTimer);
    this.disposePromise = (async () => {
      const tasks: Promise<unknown>[] = [];
      for (const session of this.sessions.values()) {
        tasks.push(
          this.close(session.sessionId, session.ownerConversationId, session.driver.driverId).catch(
            () => {},
          ),
        );
      }
      await Promise.all(tasks);
    })();
    return this.disposePromise;
  }

  checkIdleDaemonExpiry(): void {
    if (this.disposed) return;
    if (this.activeSessionCount === 0 && Date.now() - this.lastActivityAt >= this.daemonIdleTtlMs) {
      this.options.onIdleEmpty?.();
    }
  }

  private isSessionEligibleForReap(session: ManagedSession, now: number): boolean {
    if (session.state === 'idle' || session.state === 'requires_action') {
      return now - session.updatedAt >= session.idleTtlMs;
    }
    if (session.state === 'failed') {
      return now - session.updatedAt >= Math.min(session.idleTtlMs, CLOSED_RETENTION_MS);
    }
    return false;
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
        // Re-verify state & expiry synchronously right before teardown so a session resumed
        // while an earlier neighbor was closing is NEVER closed!
        if (!this.disposed && this.isSessionEligibleForReap(s, Date.now())) {
          await this.close(s.sessionId, s.ownerConversationId, s.driver.driverId).catch(() => {});
        }
      }

      const pruneNow = Date.now();
      for (const [id, session] of this.sessions.entries()) {
        if (
          session.state === 'closed' &&
          pruneNow - session.updatedAt >= Math.min(session.idleTtlMs, CLOSED_RETENTION_MS)
        ) {
          this.sessions.delete(id);
        }
      }

      this.checkIdleDaemonExpiry();
    } catch {
      // Never allow background reaper exceptions to escape as unhandled rejections
    }
  }

  private enqueueTurn(
    session: ManagedSession,
    prompt: string,
    requestedTier: PermissionTier = session.permissionTier,
    workerConversationId?: string,
  ): void {
    const turnId = `turn-${session.turnCount + 1}`;
    const abortController = new AbortController();

    // H-1: Apply `requestedTier` IMMEDIATELY before `startTurn` runs so `sink.evaluateAccess`,
    // `sink.requestAction`, and `rememberedScopes` enforce the new tier throughout the turn!
    session.permissionTier = requestedTier;
    session.activeTurnWorkerId = workerConversationId;
    session.activeTurnAbort = abortController;
    session.state = 'running';
    session.turnCount += 1;
    session.currentTurnSettled = false;
    session.liveStreamTail = '';
    session.currentTurnOutput = undefined;
    session.currentTurnStopReason = undefined;
    session.currentTurnDiagnostic = undefined;
    session.updatedAt = Date.now();
    this.appendEvent(session, { type: 'turn_started', turnId });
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
          const res = await handle.startTurn(prompt, requestedTier, abortController.signal);
          if (
            (session.state as SessionState) === 'closing' ||
            (session.state as SessionState) === 'closed'
          ) {
            return;
          }

          session.permissionTier = handle.effectivePermissionTier;
          session.currentTurnSettled = true;
          session.liveStreamTail = '';
          session.currentTurnOutput = res.finalText;
          session.currentTurnStopReason = res.stopReason;
          session.currentTurnDiagnostic = res.diagnostic;

          // S-5: Drop settled turn's `text_delta` entries from the ring now that `currentTurnOutput` owns the final text.
          this.pruneTurnTextDeltas(session, turnStartSeq);

          const preview = makePreview(res.finalText);
          session.lastOutputPreview = preview;
          session.lastStopReason = res.stopReason;
          session.lastDiagnostic = res.diagnostic;

          if (res.handleClosed) {
            session.handle = undefined;
            session.capabilities = { steer: false, resume: false };
            session.state = 'closed';
          } else if (res.stopReason === 'error') {
            session.state = 'closing';
            session.capabilities = { steer: false, resume: false };
            try {
              await handle.close();
            } catch {} finally {
              session.handle = undefined;
            }
            if ((session.state as SessionState) !== 'closed') {
              session.state = 'failed';
            }
          } else {
            session.state = 'idle';
          }

          session.updatedAt = Date.now();
          this.appendEvent(session, {
            type: 'turn_completed',
            turnId,
            stopReason: res.stopReason,
            finalText: preview ?? '',
            ...(res.diagnostic ? { diagnostic: res.diagnostic } : {}),
          });
        } catch (err: unknown) {
          if (
            (session.state as SessionState) === 'closing' ||
            (session.state as SessionState) === 'closed'
          ) {
            return;
          }

          const aborted = abortController.signal.aborted;
          const stopReason: StopReason = aborted ? 'cancelled' : 'error';
          const diag = err instanceof Error ? err.message : String(err);
          const partialCurrentText = session.liveStreamTail;
          const preview = makePreview(partialCurrentText);

          session.permissionTier = handle.effectivePermissionTier;
          session.currentTurnSettled = true;
          session.liveStreamTail = '';
          session.currentTurnOutput = partialCurrentText;
          session.currentTurnStopReason = stopReason;
          session.currentTurnDiagnostic = aborted ? undefined : diag;

          session.lastStopReason = stopReason;
          session.lastDiagnostic = aborted ? undefined : diag;
          if (preview) {
            session.lastOutputPreview = preview;
          }

          if (aborted) {
            session.state = 'idle';
          } else {
            session.state = 'closing';
            session.capabilities = { steer: false, resume: false };
            try {
              await handle.close();
            } catch {} finally {
              session.handle = undefined;
            }
            if ((session.state as SessionState) !== 'closed') {
              session.state = 'failed';
            }
          }

          session.updatedAt = Date.now();
          this.appendEvent(session, {
            type: 'turn_completed',
            turnId,
            stopReason,
            finalText: preview ?? '',
            ...(aborted ? {} : { diagnostic: diag }),
          });
        } finally {
          if (session.activeTurnAbort === abortController) {
            session.activeTurnAbort = undefined;
            session.activeTurnWorkerId = undefined;
          }
          this.cancelAllPendingActions(session);
          this.notifyWaiters(session);
        }
      });

    session.lifecycleTail = next;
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
    // Compact holes so binary search invariants (`slot !== undefined` in active range) hold!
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
        // If a turn is actively running (`activeTurnAbort` set), `enqueueTurn`'s catch/result path owns teardown.
        if (session.activeTurnAbort) return;

        const handle = session.handle;
        session.state = 'closing';
        session.capabilities = { steer: false, resume: false };
        this.cancelAllPendingActions(session);
        if (diagnostic) {
          session.currentTurnDiagnostic = diagnostic;
          session.currentTurnStopReason = 'error';
          session.lastDiagnostic = diagnostic;
          session.lastStopReason = 'error';
        }
        session.updatedAt = Date.now();

        const closeTask = (async () => {
          try {
            await handle?.close();
          } catch {
            // Ignore teardown errors
          } finally {
            session.handle = undefined;
            if ((session.state as SessionState) !== 'closed') {
              session.state = diagnostic ? 'failed' : 'closed';
            }
            session.updatedAt = Date.now();
            this.notifyWaiters(session);
          }
        })();
        session.lifecycleTail = session.lifecycleTail.catch(() => {}).then(() => closeTask);
      },
      evaluateAccess: ({ operation, paths, allowEmptyPaths, scopeKey }) => {
        if (scopeKey && operation !== 'delete') {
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
        return evaluatePermissionPolicy({
          tier: session.permissionTier,
          operation,
          cwd: session.cwd,
          additionalDirectories: session.additionalDirectories,
          ...(session.canonicalRoots.length > 0 ? { canonicalRoots: session.canonicalRoots } : {}),
          paths,
          allowEmptyPaths,
        });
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
        if (
          reqInput.kind === 'permission' &&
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

        const { details: rawDetails, paths: _verifyPaths, ...restReq } = reqInput;
        const formattedDetails = formatBoundedActionDetails(rawDetails);
        const request: PendingActionRequest = {
          ...restReq,
          ...(formattedDetails.schemaSummary
            ? { schemaSummary: formattedDetails.schemaSummary }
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

      // M-7: Coalesce consecutive streaming `outputDelta` chunks for the same `toolCallId`
      // so noisy commands (`npm install`, `cargo test`) occupy 1 bounded slot instead of 2,000!
      if (
        payload.type === 'tool_call' &&
        payload.status === 'in_progress' &&
        payload.outputDelta !== undefined &&
        lastSlot &&
        lastSlot.event.seq > session.lastObservedSeq &&
        lastSlot.event.payload.type === 'tool_call' &&
        lastSlot.event.payload.toolCallId === payload.toolCallId &&
        lastSlot.event.payload.status === 'in_progress'
      ) {
        const combinedRaw = (lastSlot.event.payload.outputDelta ?? '') + payload.outputDelta;
        const boundedOut =
          combinedRaw.length <= MAX_TOOL_OUTPUT_DELTA_RING_CHARS
            ? combinedRaw
            : `... [truncated] ${slicePreservingSurrogates(
                combinedRaw,
                combinedRaw.length - MAX_TOOL_OUTPUT_DELTA_RING_CHARS,
                MAX_TOOL_OUTPUT_DELTA_RING_CHARS,
              )}`;
        const mergedPayload: SessionEventPayload = {
          ...lastSlot.event.payload,
          outputDelta: boundedOut,
        };
        const newBytes = estimateEventBytes(mergedPayload);
        session.eventBytes = Math.max(0, session.eventBytes - lastSlot.bytes) + newBytes;
        session.ring[lastIdx] = {
          event: {
            seq: lastSlot.event.seq,
            timestamp: now,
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

    const bytes = estimateEventBytes(payload);
    const slot: RingSlot = {
      event: {
        seq: session.nextSeq++,
        timestamp: now,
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
    while (
      this.activeRingLength(session) > MAX_EVENT_RING_SIZE ||
      (this.activeRingLength(session) > 0 && session.eventBytes > MAX_EVENT_RING_BYTES)
    ) {
      const removed = session.ring[session.ringHead];
      session.ring[session.ringHead] = undefined;
      session.ringHead += 1;
      if (removed) {
        session.eventBytes = Math.max(0, session.eventBytes - removed.bytes);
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
      entry.deferred.resolve({ outcome: 'cancelled' });
    }
  }

  private notifyWaiters(session: ManagedSession): void {
    for (const waiter of [...session.waiters]) {
      waiter();
    }
  }

  private buildSnapshot(session: ManagedSession, afterSeq: number): WaitSnapshot {
    const cursor = session.nextSeq - 1;
    if (cursor > session.lastObservedSeq) {
      session.lastObservedSeq = cursor;
    }

    const summary = this.toSummary(session);
    const allPending = [...session.pendingRequests.values()].map((e) => e.request);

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
        status = 'failed';
        break;
      case 'closing':
      case 'closed':
        status = 'closed';
        break;
      case 'idle':
        status =
          session.currentTurnSettled && session.currentTurnStopReason === 'completed'
            ? 'completed'
            : 'idle';
        break;
    }

    // H-2: Keep `recentEvents` only as a lightweight live progress preview while `status === 'running'`
    // (capping individual text fields to 512 chars); callers wanting full event logs call `peek`.
    const recentEvents: SessionEvent[] = [];
    if (status === 'running') {
      const startIdx = findFirstSlotIndexAfterSeq(session.ring, session.ringHead, afterSeq);
      const sliceFrom = Math.max(startIdx, session.ring.length - 15);
      for (let i = sliceFrom; i < session.ring.length; i++) {
        const slot = session.ring[i];
        if (!slot) continue;
        const p = slot.event.payload;
        if (p.type === 'thought_delta' && p.text.length > 512) {
          recentEvents.push({
            ...slot.event,
            payload: { type: 'thought_delta', text: slicePreservingSurrogates(p.text, p.text.length - 512, 512) },
          });
        } else if (p.type === 'text_delta' && p.text.length > 512) {
          recentEvents.push({
            ...slot.event,
            payload: { type: 'text_delta', text: slicePreservingSurrogates(p.text, p.text.length - 512, 512) },
          });
        } else if (p.type === 'tool_call' && p.outputDelta && p.outputDelta.length > 512) {
          recentEvents.push({
            ...slot.event,
            payload: { ...p, outputDelta: slicePreservingSurrogates(p.outputDelta, p.outputDelta.length - 512, 512) },
          });
        } else {
          recentEvents.push(slot.event);
        }
      }
    }

    let outputFields: {
      output?: string;
      outputTruncated?: boolean;
      outputTotalChars?: number;
      outputReturnedChars?: number;
    } = {};
    if (session.currentTurnSettled && session.currentTurnOutput !== undefined) {
      const fullOut = session.currentTurnOutput;
      if (fullOut.length <= MAX_INLINE_OUTPUT_CHARS) {
        outputFields = { output: fullOut };
      } else {
        const inlineSlice = slicePreservingSurrogates(fullOut, 0, MAX_INLINE_OUTPUT_CHARS);
        outputFields = {
          output: inlineSlice,
          outputTruncated: true,
          outputTotalChars: fullOut.length,
          outputReturnedChars: inlineSlice.length,
        };
      }
    }

    return {
      status,
      session: summary,
      cursor,
      ...outputFields,
      ...(session.currentTurnSettled && session.currentTurnStopReason !== undefined
        ? { stopReason: session.currentTurnStopReason }
        : {}),
      ...(session.currentTurnSettled && session.currentTurnDiagnostic !== undefined
        ? { diagnostic: session.currentTurnDiagnostic }
        : {}),
      ...(allPending.length > 0 ? { pendingRequests: allPending } : {}),
      recentEvents,
    };
  }

  private toSummary(session: ManagedSession): SessionSummary {
    return {
      sessionId: session.sessionId,
      driver: session.driver.driverId,
      targetId: session.targetId,
      nativeSessionId: session.nativeSessionId,
      ...(session.resolvedRuntime ? { resolvedRuntime: session.resolvedRuntime } : {}),
      cwd: session.cwd,
      permissionTier: session.permissionTier,
      ...(session.label ? { label: session.label } : {}),
      ...(session.ownerConversationId ? { ownerConversationId: session.ownerConversationId } : {}),
      state: session.state,
      capabilities: session.capabilities,
      turnCount: session.turnCount,
      latestSeq: session.nextSeq - 1,
      pendingRequestCount: session.pendingRequests.size,
      ...(session.lastOutputPreview ? { lastOutputPreview: session.lastOutputPreview } : {}),
      ...(session.lastStopReason !== undefined ? { lastStopReason: session.lastStopReason } : {}),
      ...(session.lastDiagnostic !== undefined ? { lastDiagnostic: session.lastDiagnostic } : {}),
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
  ): ManagedSession {
    const session = this.sessions.get(sessionId);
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
    if (session.ownerConversationId !== callerOwnerId) {
      throw new Error(
        `Session "${sessionId}" belongs to a different host conversation and cannot be accessed here.`,
      );
    }
    return session;
  }
}

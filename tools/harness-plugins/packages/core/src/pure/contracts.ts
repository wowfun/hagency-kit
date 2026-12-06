import type {
  CancelScope,
  CodexWindowsSandboxMode,
  InspectAction,
  OnApprovalRequest,
  PendingActionRequest,
  PermissionTier,
  RuntimePreference,
  TurnIntent,
} from '../types.js';

export const PERMISSION_TIERS: readonly PermissionTier[] = [
  'read-only',
  'workspace-write',
  'auto-review',
  'full-access',
] as const;

export const RUNTIME_PREFERENCES: readonly RuntimePreference[] = [
  'auto',
  'native',
  'wsl',
  'windows',
] as const;

export const CODEX_WINDOWS_SANDBOX_MODES: readonly CodexWindowsSandboxMode[] = [
  'auto',
  'mxc',
  'unelevated',
  'elevated',
  'inherit',
] as const;

export const TURN_INTENTS: readonly TurnIntent[] = ['review', 'task'] as const;

export const ON_APPROVAL_REQUEST_MODES: readonly OnApprovalRequest[] = ['ask', 'deny'] as const;

export const CANCEL_SCOPES: readonly CancelScope[] = ['session', 'turn'] as const;

export const INSPECT_ACTIONS: readonly InspectAction[] = [
  'targets',
  'sessions',
  'native_sessions',
  'output',
  'request',
] as const;

export const TIER_RANK: Readonly<Record<PermissionTier, number>> = {
  'read-only': 0,
  'workspace-write': 1,
  'auto-review': 2,
  'full-access': 3,
};

export function tierRank(tier: PermissionTier): number {
  return TIER_RANK[tier];
}

const EFFORT_IDENTIFIER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
const SAFE_TOKEN_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;
export const UUID_EXACT_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBAGENT_ROUTING_STUB_REGEX =
  /session-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.[a-zA-Z0-9_-]+-subagent/i;

export function isExactUuid(val: unknown): val is string {
  return typeof val === 'string' && UUID_EXACT_PATTERN.test(val.trim());
}

export function isPermissionTier(val: unknown): val is PermissionTier {
  return typeof val === 'string' && Object.prototype.hasOwnProperty.call(TIER_RANK, val);
}

export function assertPermissionTier(val: unknown, label = 'permissionTier'): PermissionTier {
  if (!isPermissionTier(val)) {
    throw new Error(
      `Invalid ${label} "${String(val)}": expected one of ${PERMISSION_TIERS.join(', ')}.`,
    );
  }
  return val;
}

export function isRuntimePreference(val: unknown): val is RuntimePreference {
  return val === 'auto' || val === 'native' || val === 'wsl' || val === 'windows';
}

export function assertRuntimePreference(val: unknown, label = 'runtime'): RuntimePreference {
  if (!isRuntimePreference(val)) {
    throw new Error(
      `Invalid ${label} "${String(val)}": expected one of ${RUNTIME_PREFERENCES.join(', ')}.`,
    );
  }
  return val;
}

export function isCodexWindowsSandboxMode(val: unknown): val is CodexWindowsSandboxMode {
  return (
    val === 'auto' ||
    val === 'mxc' ||
    val === 'unelevated' ||
    val === 'elevated' ||
    val === 'inherit'
  );
}

export function assertCodexWindowsSandboxMode(
  val: unknown,
  label = 'windowsSandbox',
): CodexWindowsSandboxMode {
  if (!isCodexWindowsSandboxMode(val)) {
    throw new Error(
      `Invalid ${label} "${String(val)}": expected one of ${CODEX_WINDOWS_SANDBOX_MODES.join(', ')}.`,
    );
  }
  return val;
}

export function isTurnIntent(val: unknown): val is TurnIntent {
  return val === 'review' || val === 'task';
}

export function assertTurnIntent(val: unknown, label = 'intent'): TurnIntent {
  if (!isTurnIntent(val)) {
    throw new Error(`Invalid ${label} "${String(val)}": expected "review" or "task".`);
  }
  return val;
}

export function assertOnApprovalRequest(
  val: unknown,
  label = 'onApprovalRequest',
): OnApprovalRequest {
  if (val !== 'ask' && val !== 'deny') {
    throw new Error(`Invalid ${label} "${String(val)}": expected "ask" or "deny".`);
  }
  return val;
}

export function assertCancelScope(val: unknown, label = 'scope'): CancelScope {
  if (val !== 'session' && val !== 'turn') {
    throw new Error(`Invalid ${label} "${String(val)}": expected "session" or "turn".`);
  }
  return val;
}

export function assertInspectAction(val: unknown, label = 'action'): InspectAction {
  if (
    val !== 'targets' &&
    val !== 'sessions' &&
    val !== 'native_sessions' &&
    val !== 'output' &&
    val !== 'request'
  ) {
    throw new Error(
      `Invalid ${label} "${String(val)}": expected one of ${INSPECT_ACTIONS.join(', ')}.`,
    );
  }
  return val;
}

export function isEffortIdentifier(val: unknown): val is string {
  return typeof val === 'string' && EFFORT_IDENTIFIER_PATTERN.test(val.trim());
}

export function assertEffortIdentifier(val: unknown, label = 'effort'): string {
  if (typeof val !== 'string' || !EFFORT_IDENTIFIER_PATTERN.test(val.trim())) {
    throw new Error(
      `Invalid ${label} "${String(val)}": expected 1-64 alphanumeric/._:- characters starting with a letter or digit.`,
    );
  }
  return val.trim();
}

export function minPermissionTier(...tiers: readonly PermissionTier[]): PermissionTier {
  if (tiers.length === 0) return 'read-only';
  let chosen = tiers[0]!;
  for (let i = 1; i < tiers.length; i++) {
    const t = tiers[i]!;
    if (TIER_RANK[t] < TIER_RANK[chosen]) {
      chosen = t;
    }
  }
  return chosen;
}

export function clampPermissionTier(
  requested: PermissionTier | undefined,
  defaultTier: PermissionTier,
  maxTier: PermissionTier,
): PermissionTier {
  const validDefault = assertPermissionTier(defaultTier, 'defaultPermissionTier');
  const validMax = assertPermissionTier(maxTier, 'maxPermissionTier');
  const effective =
    requested !== undefined ? assertPermissionTier(requested, 'permissionTier') : validDefault;
  return minPermissionTier(effective, validMax);
}

export function isChooserGuardRequest(
  req: Pick<PendingActionRequest, 'requiresExplicitSelection' | 'options'>,
): boolean {
  if (req.requiresExplicitSelection) return true;
  const opts = req.options ?? [];
  if (opts.length === 0) return false;
  if (opts.some((o) => o.kind === 'choice')) return true;
  let allowOnceCount = 0;
  for (const o of opts) {
    if (o.kind === 'allow_once') {
      allowOnceCount += 1;
      if (allowOnceCount > 1) return true;
    }
  }
  return false;
}

export function parseSessionIdFromRoutingUri(input: string): string | undefined {
  const match = SUBAGENT_ROUTING_STUB_REGEX.exec(input);
  return match?.[1];
}

export function extractSessionIdFromRoutingMetadata(
  input: unknown,
  maxDepth = 3,
): string | undefined {
  if (maxDepth < 0 || input === null || input === undefined) return undefined;
  if (typeof input === 'string') {
    return parseSessionIdFromRoutingUri(input);
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      const found = extractSessionIdFromRoutingMetadata(item, maxDepth - 1);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof input === 'object') {
    for (const val of Object.values(input as Record<string, unknown>)) {
      const found = extractSessionIdFromRoutingMetadata(val, maxDepth - 1);
      if (found) return found;
    }
  }
  return undefined;
}

export interface ParsedRoutingStubInfo {
  readonly sessionId: string;
  readonly driver?: string;
  readonly viewToken?: string;
}

export function parseRoutingStubInfo(input: string): ParsedRoutingStubInfo | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  if (SAFE_TOKEN_PATTERN.test(trimmed)) return { sessionId: trimmed };
  try {
    const parsed = JSON.parse(trimmed) as {
      sessionId?: unknown;
      driver?: unknown;
      viewToken?: unknown;
    };
    if (typeof parsed.sessionId === 'string' && SAFE_TOKEN_PATTERN.test(parsed.sessionId)) {
      return {
        sessionId: parsed.sessionId,
        ...(typeof parsed.driver === 'string' && SAFE_TOKEN_PATTERN.test(parsed.driver)
          ? { driver: parsed.driver }
          : {}),
        ...(typeof parsed.viewToken === 'string' && SAFE_TOKEN_PATTERN.test(parsed.viewToken)
          ? { viewToken: parsed.viewToken }
          : {}),
      };
    }
  } catch {}
  const fromUri = parseSessionIdFromRoutingUri(trimmed);
  if (fromUri) return { sessionId: fromUri };
  return undefined;
}

export function parseSessionIdFromStubOrUri(input: string): string | undefined {
  return parseRoutingStubInfo(input)?.sessionId;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Slices UTF-16 `text` without splitting surrogate pairs and guarantees monotonic progress
 * (`chunk.length >= 1` code point whenever `start < text.length && maxLen >= 1`).
 */
export function slicePreservingSurrogates(text: string, start: number, maxLen: number): string {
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
      end += 1;
    }
  }
  return text.slice(actualStart, end);
}

/**
 * Appends `delta` to `current` up to `maxChars` UTF-16 code units without leaving a trailing
 * lone high surrogate at the cap boundary.
 */
export function appendCappedSurrogateSafe(
  current: string,
  delta: string,
  maxChars: number,
): { readonly next: string; readonly truncated: boolean } {
  if (!delta || maxChars <= 0) {
    return { next: current, truncated: delta.length > 0 && maxChars <= 0 };
  }
  if (current.length >= maxChars) {
    return { next: current, truncated: true };
  }
  const remaining = maxChars - current.length;
  if (delta.length <= remaining) {
    return { next: current + delta, truncated: false };
  }
  const chunk = slicePreservingSurrogates(delta, 0, remaining);
  const clamped = chunk.length > remaining ? '' : chunk;
  return { next: current + clamped, truncated: true };
}

import type {
  CancelScope,
  InspectAction,
  OnApprovalRequest,
  PendingActionRequest,
  PermissionTier,
  TurnIntent,
} from '../types.js';

export const PERMISSION_TIERS: readonly PermissionTier[] = [
  'read-only',
  'workspace-write',
  'auto-review',
  'full-access',
] as const;

export const TURN_INTENTS: readonly TurnIntent[] = ['review', 'task'] as const;

export const ON_APPROVAL_REQUEST_MODES: readonly OnApprovalRequest[] = ['ask', 'deny'] as const;

export const CANCEL_SCOPES: readonly CancelScope[] = ['session', 'turn'] as const;

export const INSPECT_ACTIONS: readonly InspectAction[] = [
  'agents',
  'sessions',
  'native_sessions',
  'output',
  'request',
] as const;

export const MAX_TEXT_SEARCH_QUERY = 256;

export function assertWorkspaceTextQuery(query: string): void {
  if (!query.trim() || query.length > MAX_TEXT_SEARCH_QUERY || /[\0\r\n]/.test(query)) {
    throw new Error('Search for a single line of text up to ' + MAX_TEXT_SEARCH_QUERY + ' characters.');
  }
}

export const SUBAGENT_STUB_EXTENSION = '.extra-agent' as const;

export const TIER_RANK: Readonly<Record<PermissionTier, number>> = {
  'read-only': 0,
  'workspace-write': 1,
  'auto-review': 2,
  'full-access': 3,
};

export function tierRank(tier: PermissionTier): number {
  return TIER_RANK[tier];
}

const SAFE_TOKEN_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;
export const UUID_EXACT_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXTRA_AGENT_ROUTING_STUB_REGEX =
  /session-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.extra-agent/i;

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
    val !== 'agents' &&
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
  const match = EXTRA_AGENT_ROUTING_STUB_REGEX.exec(input);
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
  readonly agentId?: string;
  readonly viewToken?: string;
}

export function parseRoutingStubInfo(input: string): ParsedRoutingStubInfo | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  if (SAFE_TOKEN_PATTERN.test(trimmed)) return { sessionId: trimmed };
  try {
    const parsed = JSON.parse(trimmed) as {
      sessionId?: unknown;
      agentId?: unknown;
      viewToken?: unknown;
    };
    if (typeof parsed.sessionId === 'string' && SAFE_TOKEN_PATTERN.test(parsed.sessionId)) {
      return {
        sessionId: parsed.sessionId,
        ...(typeof parsed.agentId === 'string' && SAFE_TOKEN_PATTERN.test(parsed.agentId)
          ? { agentId: parsed.agentId }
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

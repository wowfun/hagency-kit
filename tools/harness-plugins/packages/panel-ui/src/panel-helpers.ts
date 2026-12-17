import type { InteractionResolution } from '@pretty-aui/session/interaction';
import type { SessionSnapshot } from '@pretty-aui/session/store';
import type { PermissionTier, SessionSummary } from '../../core/src/types.js';
import type { McpAppClient } from './mcp-app-client.js';
import { createButton } from './ui/button.js';

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function mkBanner(
  tone: 'info' | 'warn' | 'error',
  text?: string,
  role?: string,
): HTMLElement {
  const box = el('div', 'aui-banner', text);
  box.dataset.tone = tone;
  if (role) box.setAttribute('role', role);
  return box;
}

export function createWakeBanner(onWake: () => void) {
  const banner = mkBanner('info');
  banner.hidden = true;
  const button = createButton({
    label: 'Notify conversation',
    variant: 'primary',
    onClick: onWake,
  });
  banner.append(
    el(
      'span',
      undefined,
      'Background subagent turn settled. Notify conversation to collect output.',
    ),
    button,
  );
  return { banner, button };
}

export async function claimAndSendWakeNotice(params: {
  readonly app: McpAppClient;
  readonly sessionId: string;
  readonly wakeTurnId?: string;
  readonly nameTag: string;
}): Promise<{ readonly cleared: boolean; readonly error?: string }> {
  const { app, sessionId, wakeTurnId, nameTag } = params;
  const leaseRes = await app.callActionTool('app_session_action', {
    sessionId,
    action: 'ack_wake',
    lease: true,
    ...(wakeTurnId ? { turnId: wakeTurnId } : {}),
  });
  if (leaseRes.isError) {
    return {
      cleared: false,
      error: leaseRes.content?.[0]?.text ?? 'Failed to claim wake notice',
    };
  }
  const leaseSc = leaseRes.structuredContent as { claimed?: boolean; turnId?: string } | undefined;
  if (!leaseSc?.claimed) return { cleared: true };
  const effTurn = leaseSc.turnId ?? wakeTurnId;
  let sent = false;
  try {
    sent = await app.sendConversationMessage(
      `Subagent session ${nameTag} (${sessionId}) settled in the background; call inspect(action="output", sessionId="${sessionId}"${effTurn ? `, turnId="${effTurn}"` : ''}) to collect its final answer.`,
    );
  } finally {
    if (sent) {
      await app
        .callActionTool('app_session_action', {
          sessionId,
          action: 'ack_wake',
          ...(effTurn ? { turnId: effTurn } : {}),
        })
        .catch(() => {});
    }
  }
  return { cleared: sent };
}

const STATE_LABELS: Record<string, string> = {
  starting: 'Starting',
  running: 'Running',
  requires_action: 'Action Required',
  idle: 'Idle',
  completed: 'Completed',
  cancelled: 'Cancelled',
  closing: 'Closing',
  closed: 'Closed',
  failed: 'Failed',
};

export const formatSessionStateLabel = (s?: string): string =>
  (s && STATE_LABELS[s]) || s || 'Unknown';

export function formatElapsedSeconds(startedAt: number, endAt: number): string {
  const s = Math.max(0, Math.floor((endAt - startedAt) / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

export interface CardVisualState {
  readonly dotClass: string;
  readonly label: string;
  readonly isActive: boolean;
  readonly isFailed: boolean;
}

const STOP_LABELS: Record<string, string> = {
  cancelled: 'Cancelled',
  refusal: 'Refused',
  max_tokens: 'Max Tokens',
  max_turn_requests: 'Turn Limit',
};

export function deriveCardVisualState(params: {
  readonly rawState: string | undefined;
  readonly stopReason?: string;
  readonly isPinnedHistoricalTurn?: boolean;
  readonly isTurnSettled?: boolean;
  readonly pollStopped?: boolean;
}): CardVisualState {
  const raw = params.rawState ?? 'starting';
  const stop = params.stopReason;
  const mk = (dotClass: string, label: string, isActive = false, isFailed = false) => ({
    dotClass,
    label,
    isActive,
    isFailed,
  });

  if (
    params.pollStopped &&
    !params.isPinnedHistoricalTurn &&
    !params.isTurnSettled &&
    (raw === 'starting' || raw === 'running' || raw === 'requires_action')
  ) {
    return mk('closing', 'Disconnected');
  }
  if (!params.isPinnedHistoricalTurn) {
    if (raw === 'requires_action') return mk('requires_action', 'Action Required', true);
    if ((raw === 'starting' || raw === 'running') && !params.isTurnSettled) {
      return mk(raw, STATE_LABELS[raw]!, true);
    }
  }
  if (stop === 'error') return mk('failed', 'Failed', false, true);
  if (stop && STOP_LABELS[stop]) return mk('cancelled', STOP_LABELS[stop]!);
  if (stop === 'completed') return mk('completed', 'Completed');
  if (!params.isPinnedHistoricalTurn && raw === 'failed') return mk('failed', 'Failed', false, true);
  return mk(raw, formatSessionStateLabel(raw));
}

export function formatTierTitle(
  tier: PermissionTier,
  driver?: string,
  agentId?: string,
): string {
  const oc = agentId === 'opencode';
  return tier === 'read-only'
    ? oc
      ? 'Read-only (Plan)'
      : 'Read-only'
    : tier === 'workspace-write'
      ? 'Workspace Write'
      : tier === 'auto-review'
        ? driver === 'codex' || agentId === 'codex'
          ? 'Auto-Review (Guardian)'
          : 'Auto-Review'
        : 'Full Access';
}

export function formatTierDescription(
  tier: PermissionTier,
  driver?: string,
  agentId?: string,
): string {
  return tier === 'read-only'
    ? 'Inspect files and plan only; blocks file edits and shell mutations.'
    : tier === 'workspace-write'
      ? 'Edit files inside the workspace; asks before shell commands or outside writes.'
      : tier === 'auto-review'
        ? driver === 'codex' || agentId === 'codex'
          ? 'Auto-accepts workspace edits; Codex Guardian reviews commands before prompting.'
          : agentId === 'opencode' || agentId === 'dsh'
            ? 'Auto-accepts workspace edits; asks before shell commands or external actions.'
            : 'Auto-accepts workspace edits; asks before higher-risk commands or external actions.'
        : 'Runs commands and file edits without approval prompts (input questions still pause).';
}

export function mapInteractionResolutionToWire(
  resolution: InteractionResolution,
): Record<string, unknown> {
  if (resolution.type === 'permission') {
    const d = resolution.decision;
    if (d.outcome === 'selected') {
      return { outcome: 'selected', optionId: d.optionId };
    }
    if (d.outcome === 'approved') {
      return {
        outcome: 'approved',
        ...(d.rememberForSession ? { rememberForSession: true } : {}),
      };
    }
    return { outcome: d.outcome };
  }
  if (resolution.type === 'user_input') {
    return { outcome: 'answers', answers: resolution.answers };
  }
  if (resolution.type === 'elicitation') {
    if (resolution.decision.action === 'accept') {
      return { outcome: 'answers', answers: resolution.decision.content ?? {} };
    }
    if (resolution.decision.action === 'decline') {
      return { outcome: 'denied' };
    }
    return { outcome: 'cancelled' };
  }
  if (resolution.decision.action === 'approve') {
    return { outcome: 'approved' };
  }
  if (resolution.decision.action === 'revise') {
    return { outcome: 'denied' };
  }
  return { outcome: 'cancelled' };
}

export const LONG_POLL_WAIT_MS = 2_000;
export const BACKLOG_MIN_INTER_POLL_MS = 32;

export function resolvePollWaitMs(sessionState?: string, afterSeq = 0): number {
  if (afterSeq <= 0) return 0;
  if (
    sessionState === 'starting' ||
    sessionState === 'running' ||
    sessionState === 'requires_action' ||
    sessionState === 'closing'
  ) {
    return LONG_POLL_WAIT_MS;
  }
  return 0;
}

export interface PollScheduleInput {
  readonly status?: 'live' | 'retained' | 'expired';
  readonly sessionState?: string;
  readonly canSend?: boolean;
  readonly pendingRequestCount?: number;
  readonly needsConversationWake?: boolean;
  readonly isPinnedTurnSettled?: boolean;
  readonly burstActive?: boolean;
  readonly hadRecentActivity?: boolean;
  readonly requestedWaitMs?: number;
  readonly waited?: boolean;
  readonly elapsedMs?: number;
  readonly unwaitedFastEmptyStreak?: number;
  readonly errorCount?: number;
  readonly jitter?: boolean;
}

export function computeNextPollDelayMs(input: PollScheduleInput): number | null {
  const errorCount = input.errorCount ?? 0;
  if (errorCount >= 3) {
    return null;
  }
  const withJitter = (baseMs: number): number => {
    if (input.jitter === false) return baseMs;
    return Math.max(150, Math.round(baseMs * (0.9 + Math.random() * 0.2)));
  };
  if (errorCount === 1) return withJitter(3_000);
  if (errorCount >= 2) return withJitter(6_000);

  if (input.status === 'expired') {
    return null;
  }
  const hasPending = (input.pendingRequestCount ?? 0) > 0 || Boolean(input.needsConversationWake);
  if (input.isPinnedTurnSettled && !hasPending) {
    return null;
  }
  const st = input.sessionState;
  const isTerminalOrEvicted =
    input.status === 'retained' ||
    st === 'closed' ||
    (st === 'failed' && input.canSend === false);
  if (isTerminalOrEvicted && !hasPending) {
    return null;
  }
  if (st === 'starting' || st === 'running' || st === 'requires_action' || st === 'closing') {
    if ((input.requestedWaitMs ?? 0) > 0) {
      if (input.hadRecentActivity) {
        return BACKLOG_MIN_INTER_POLL_MS;
      }
      if (input.waited === true || (input.elapsedMs ?? 0) >= 100) {
        return 16;
      }
      // Anti-spin fallback when a stub/degraded endpoint returns empty in <100ms without `waited: true`
      const streak = Math.max(1, input.unwaitedFastEmptyStreak ?? 1);
      return Math.min(1_000, 250 * 2 ** (streak - 1));
    }
    if (input.burstActive || input.hadRecentActivity) {
      return withJitter(180);
    }
    return withJitter(600);
  }
  return withJitter(4_500);
}

export function formatSideChatModelContextPayload(params: {
  readonly summary: SessionSummary | undefined;
  readonly snapshot: SessionSnapshot | null;
}): string {
  const { summary, snapshot } = params;
  const agent = summary?.agentId ?? 'extra-agent';
  const title = summary?.title ?? summary?.label ?? snapshot?.title ?? 'Extra Side Chat';
  const header = [
    `[Attached Extra Side Chat Context]`,
    `Title: ${title}`,
    `Agent: ${agent}${summary?.model ? ` (${summary.model})` : ''}`,
  ].join('\n');

  const messages =
    snapshot?.items.filter(
      (item): item is Extract<typeof item, { readonly kind: 'message' }> =>
        item.kind === 'message' && (item.role === 'user' || item.role === 'assistant'),
    ) ?? [];
  if (messages.length === 0) {
    return header;
  }

  const recent = messages.slice(-8);
  const body = recent
    .map((m) => `${m.role === 'user' ? 'User' : `Assistant (${agent})`}: ${m.text.trim()}`)
    .join('\n\n');
  return `${header}\n\n${body}`;
}

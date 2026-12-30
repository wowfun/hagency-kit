import type { InteractionResolution } from '@pretty-aui/session/interaction';
import type { SessionSnapshot } from '@pretty-aui/session/store';
import type { PermissionTier, SessionSummary } from '@hagency/extra-core/browser';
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

export function normalizeClientWorkspaceKey(cwd: string): string {
  const normalized = cwd.trim().replaceAll('\\', '/');
  if (!normalized) return '';
  let stripped = normalized;
  while (stripped.length > 1 && stripped.endsWith('/')) {
    if (/^[A-Za-z]:\/$/.test(stripped)) break;
    stripped = stripped.slice(0, -1);
  }
  if (/^[A-Za-z]:(?:\/|$)/.test(stripped) || stripped.startsWith('//')) {
    return stripped.toLowerCase();
  }
  return stripped;
}

export function normalizeClientRelativePath(raw: string): string | null {
  const replaced = raw.trim().replaceAll('\\', '/');
  if (!replaced || replaced === '.' || replaced === './' || replaced === '/') return '';
  const segments = replaced.split('/');
  const out: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return out.join('/');
}

export function makeCanonicalFileTabId(workspaceCwd: string, relativePath: string): string {
  const wsKey = normalizeClientWorkspaceKey(workspaceCwd);
  const rel = normalizeClientRelativePath(relativePath) ?? '';
  return `file:${encodeURIComponent(wsKey)}/${rel}`;
}

const RASTER_IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'ico',
  'avif',
  'bmp',
]);

const MARKDOWN_EXTENSIONS = new Set(['md', 'mdx', 'markdown', 'mkd']);

export function classifyFileReadMode(relativePath: string): {
  readonly readMode: 'text' | 'bytes';
  readonly viewerKindHint: 'markdown' | 'text' | 'image';
} {
  const base = relativePath.replaceAll('\\', '/').split('/').at(-1) ?? '';
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  if (RASTER_IMAGE_EXTENSIONS.has(ext)) {
    return { readMode: 'bytes', viewerKindHint: 'image' };
  }
  if (MARKDOWN_EXTENSIONS.has(ext)) {
    return { readMode: 'text', viewerKindHint: 'markdown' };
  }
  return { readMode: 'text', viewerKindHint: 'text' };
}

export function decodeBase64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export interface ParsedWorkspaceFileError {
  readonly code?: string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export function parseWorkspaceFileError(res: {
  readonly content?: ReadonlyArray<{ readonly text?: string }>;
  readonly structuredContent?: Record<string, unknown>;
}): ParsedWorkspaceFileError {
  const sc = res.structuredContent;
  const rawText = res.content?.[0]?.text ?? 'File operation failed.';
  const strippedToolPrefix = rawText.replace(/^Error in [A-Za-z0-9_.-]+:\s*/, '');
  const scCode = typeof sc?.errorCode === 'string' ? sc.errorCode : undefined;
  const scDetails =
    sc?.details && typeof sc.details === 'object'
      ? (sc.details as Record<string, unknown>)
      : undefined;
  if (scCode) {
    const cleanMsg = strippedToolPrefix.startsWith(`${scCode}:`)
      ? strippedToolPrefix.slice(scCode.length + 1).trim() || strippedToolPrefix
      : strippedToolPrefix;
    return {
      code: scCode,
      message: cleanMsg,
      ...(scDetails ? { details: scDetails } : {}),
    };
  }
  const m = /^([A-Z][A-Z0-9_]{2,}):\s*(.*)$/.exec(strippedToolPrefix);
  if (m) {
    return {
      code: m[1]!,
      message: m[2]!.trim() || strippedToolPrefix,
      ...(scDetails ? { details: scDetails } : {}),
    };
  }
  return {
    message: strippedToolPrefix,
    ...(scDetails ? { details: scDetails } : {}),
  };
}

export type ResolvedMarkdownLink =
  | { readonly kind: 'external'; readonly url: string }
  | { readonly kind: 'heading'; readonly slug: string }
  | {
      readonly kind: 'file';
      readonly workspaceCwd: string;
      readonly relativePath: string;
      readonly line?: number;
      readonly heading?: string;
    };

function safeDecodeUriComponent(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function parseLineAnchor(fragment: string): { readonly line: number } | null {
  const m = /^L(\d+)(?:-L?\d+)?$/i.exec(fragment.trim());
  if (!m) return null;
  const line = Number(m[1]);
  if (!Number.isFinite(line) || line < 1) return null;
  return { line };
}

function matchPathAgainstAuthorizedWorkspaces(
  absPath: string,
  authorizedWorkspaces: readonly string[],
): { readonly workspaceCwd: string; readonly relativePath: string } | null {
  const normCandidate = normalizeClientWorkspaceKey(absPath);
  if (!normCandidate) return null;

  const sorted = [...authorizedWorkspaces]
    .map((ws) => ({ raw: ws, key: normalizeClientWorkspaceKey(ws) }))
    .filter((w) => Boolean(w.key))
    .sort((a, b) => b.key.length - a.key.length);

  for (const ws of sorted) {
    if (normCandidate === ws.key) {
      return { workspaceCwd: ws.raw, relativePath: '' };
    }
    const prefix = ws.key.endsWith('/') ? ws.key : `${ws.key}/`;
    if (normCandidate.startsWith(prefix)) {
      const normalizedOrig = absPath.trim().replaceAll('\\', '/');
      const rawRel = normalizedOrig.slice(prefix.length);
      const cleanRel = normalizeClientRelativePath(rawRel);
      if (cleanRel === null) return null;
      return { workspaceCwd: ws.raw, relativePath: cleanRel };
    }
  }
  return null;
}

export function resolveMarkdownWorkspaceLink(params: {
  readonly rawUri: string;
  readonly baseWorkspaceCwd?: string;
  readonly baseRelativeFilePath?: string;
  readonly authorizedWorkspaces: readonly string[];
}): ResolvedMarkdownLink | null {
  const raw = params.rawUri.trim();
  if (!raw) return null;
  if (/^(?:https?:|mailto:)/i.test(raw)) {
    return { kind: 'external', url: raw };
  }

  if (raw.startsWith('#')) {
    const frag = raw.slice(1);
    const lineMatch = parseLineAnchor(frag);
    if (lineMatch && params.baseWorkspaceCwd && params.baseRelativeFilePath) {
      return {
        kind: 'file',
        workspaceCwd: params.baseWorkspaceCwd,
        relativePath: params.baseRelativeFilePath,
        line: lineMatch.line,
      };
    }
    const slug = safeDecodeUriComponent(frag).trim();
    return slug ? { kind: 'heading', slug } : null;
  }

  const hashIdx = raw.indexOf('#');
  const withoutHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const rawFragment = hashIdx >= 0 ? raw.slice(hashIdx + 1) : '';
  const queryIdx = withoutHash.indexOf('?');
  let pathPart = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;

  let line: number | undefined;
  let heading: string | undefined;

  if (rawFragment) {
    const lineMatch = parseLineAnchor(rawFragment);
    if (lineMatch) {
      line = lineMatch.line;
    } else {
      heading = safeDecodeUriComponent(rawFragment).trim() || undefined;
    }
  }

  // Optional `:line` or `:line:col` suffix on file paths (e.g. `src/app.ts:42:3`)
  if (line === undefined) {
    const colonLine = /^(.{2,}?):(\d+)(?::(\d+))?$/.exec(pathPart);
    if (colonLine) {
      const candidateLine = Number(colonLine[2]);
      if (Number.isFinite(candidateLine) && candidateLine >= 1) {
        pathPart = colonLine[1]!;
        line = candidateLine;
      }
    }
  }

  if (/^file:/i.test(pathPart)) {
    let filePath = pathPart.replace(/^file:\/\//i, '');
    if (filePath.startsWith('localhost/')) {
      filePath = filePath.slice('localhost'.length);
    }
    if (/^\/[A-Za-z]:\//.test(filePath)) {
      filePath = filePath.slice(1);
    }
    filePath = safeDecodeUriComponent(filePath);
    const matched = matchPathAgainstAuthorizedWorkspaces(filePath, params.authorizedWorkspaces);
    if (!matched) return null;
    return {
      kind: 'file',
      workspaceCwd: matched.workspaceCwd,
      relativePath: matched.relativePath,
      ...(line !== undefined ? { line } : {}),
      ...(heading ? { heading } : {}),
    };
  }

  // Reject any other explicit URI scheme (javascript:, data:, vscode:, etc.)
  if (/^[A-Za-z][A-Za-z0-9+.-]{1,}:/.test(pathPart)) {
    return null;
  }

  const decodedPath = safeDecodeUriComponent(pathPart);

  // Absolute filesystem path
  if (decodedPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(decodedPath)) {
    const matched = matchPathAgainstAuthorizedWorkspaces(decodedPath, params.authorizedWorkspaces);
    if (!matched) return null;
    return {
      kind: 'file',
      workspaceCwd: matched.workspaceCwd,
      relativePath: matched.relativePath,
      ...(line !== undefined ? { line } : {}),
      ...(heading ? { heading } : {}),
    };
  }

  // Relative path resolved against baseWorkspaceCwd + baseRelativeFilePath's parent directory
  if (!params.baseWorkspaceCwd) return null;
  const baseRel = params.baseRelativeFilePath
    ? normalizeClientRelativePath(params.baseRelativeFilePath)
    : '';
  const baseDir =
    baseRel && baseRel.includes('/') ? baseRel.slice(0, baseRel.lastIndexOf('/')) : '';
  const combined = baseDir ? `${baseDir}/${decodedPath}` : decodedPath;
  const normalizedRel = normalizeClientRelativePath(combined);
  if (normalizedRel === null) return null;

  return {
    kind: 'file',
    workspaceCwd: params.baseWorkspaceCwd,
    relativePath: normalizedRel,
    ...(line !== undefined ? { line } : {}),
    ...(heading ? { heading } : {}),
  };
}

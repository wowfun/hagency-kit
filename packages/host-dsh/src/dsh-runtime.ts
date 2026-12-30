import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  loadSubagentConfig,
  minPermissionTier,
  truncateUtf8Safe,
  type ContextSeedPreview,
  type PermissionTier,
} from '@hagency/extra-core';
import { isSafeConversationId } from '@hagency/extra-host-mcp/hosts';
import type {
  MainConversationSnapshot,
  ResolvedCallIdentity,
} from '@hagency/extra-host-mcp/mcp-server';

/** Prefix isolating Extra Harness owners created by DSH from other host harnesses. */
export const DSH_OWNER_PREFIX = 'dsh-';
export const DSH_APPROVAL_MODE = 'ask';

const EVENT_PAGE_SIZE = 128;
const MAX_CONTEXT_EVENTS = 2_048;
const MAX_CONTEXT_MESSAGES = 24;
const MAX_CONTEXT_MESSAGE_BYTES = 2_400;
const MAX_CONTEXT_TOTAL_BYTES = 20_000;
const MAX_DSH_SNAPSHOT_CACHE_ENTRIES = 64;

const dshSnapshotMemo = new Map<string, MainConversationSnapshot | undefined>();

export interface DshSessionLike {
  readonly id?: string;
  readonly seq?: number;
  readonly header?: {
    readonly parentSession?: string;
    readonly origin?: string;
    readonly cwd?: string;
  };
  readEvents?(fromSeq?: number, toSeqExclusive?: number): Promise<readonly DshEventLike[]>;
  snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): readonly DshEventLike[];
}

export interface DshEventLike {
  readonly type?: string;
  readonly seq?: number;
  readonly data?: {
    readonly source?: { readonly kind?: string };
    readonly content?: readonly unknown[];
    readonly message?: { readonly content?: readonly unknown[] };
  };
}

export interface DshAgentLike {
  readonly id?: string;
  readonly session?: DshSessionLike;
}

export type DshContext = {
  get?(name: string): unknown;
  on?(name: string, listener: (...args: unknown[]) => void): (() => void) | void;
  effect?(callback: () => (() => void) | void, label?: string): void;
};

export function normalizeDshSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length <= 120 && isSafeConversationId(trimmed) ? trimmed : undefined;
}

export function dshOwnerId(sessionId: string): string {
  const id = normalizeDshSessionId(sessionId);
  if (!id) throw new Error('A valid DSH session identity is required.');
  return `${DSH_OWNER_PREFIX}${id}`;
}

export function dshSessionIdFromOwner(ownerId: string): string | undefined {
  if (!ownerId.startsWith(DSH_OWNER_PREFIX)) return undefined;
  return normalizeDshSessionId(ownerId.slice(DSH_OWNER_PREFIX.length));
}

function service<T>(ctx: DshContext, name: string): T | undefined {
  try {
    return ctx.get?.(name) as T | undefined;
  } catch {
    return undefined;
  }
}

function sessionOfAgent(agent: DshAgentLike): DshSessionLike | undefined {
  return agent.session?.id ? agent.session : undefined;
}

export function lookupDshSession(ctx: DshContext, sessionId: string): DshSessionLike | undefined {
  const id = normalizeDshSessionId(sessionId);
  if (!id) return undefined;
  const sessions = service<{ get?(id: string): DshSessionLike | undefined }>(ctx, 'sessions');
  const fromSessions = sessions?.get?.(id);
  if (fromSessions?.id) return fromSessions;
  const agents = service<{ get?(id: string): DshAgentLike | undefined }>(ctx, 'agents');
  return sessionOfAgent(agents?.get?.(id) ?? {});
}

export function resolveDshWorkspace(ctx: DshContext, session: DshSessionLike | undefined): string | undefined {
  if (session) {
    try {
      const working = service<{ get?(session: DshSessionLike): string | undefined }>(ctx, 'workingDirectory');
      const fromService = working?.get?.(session);
      if (typeof fromService === 'string' && fromService.trim() && isAbsolute(fromService.trim())) {
        return fromService.trim();
      }
    } catch {}
    const headerCwd = session.header?.cwd;
    if (typeof headerCwd === 'string' && headerCwd.trim() && isAbsolute(headerCwd.trim())) {
      return headerCwd.trim();
    }
  }
  try {
    const working = service<{ readonly defaultDirectory?: string }>(ctx, 'workingDirectory');
    const fallback = working?.defaultDirectory;
    if (typeof fallback === 'string' && fallback.trim() && isAbsolute(fallback.trim())) {
      return fallback.trim();
    }
  } catch {}
  return undefined;
}

function resolveUserRoot(ctx: DshContext, session: DshSessionLike): { session: DshSessionLike; worker: boolean } {
  let current = session;
  const seen = new Set<string>();
  while (current.header?.origin === 'subagent') {
    const parentId = normalizeDshSessionId(current.header.parentSession);
    if (!parentId || seen.has(current.id ?? '') || seen.has(parentId)) break;
    seen.add(current.id ?? '');
    const parent = lookupDshSession(ctx, parentId);
    if (!parent) break;
    current = parent;
  }
  return { session: current, worker: current.id !== session.id };
}

export function resolveDshPermissionCap(ctx: DshContext, session: DshSessionLike): PermissionTier {
  const presets = service<{
    current?(session: DshSessionLike): string;
    resolve?(name: string): { readonly sandbox?: string } | undefined;
  }>(ctx, 'permissionPresets');
  if (!presets?.current || !presets.resolve) return 'read-only';
  try {
    const preset = presets.current(session);
    const spec = presets.resolve(preset);
    switch (spec?.sandbox) {
      case 'read-only':
        return 'read-only';
      case 'workspace-write':
        return 'workspace-write';
      case 'danger-full-access':
        return 'full-access';
      default:
        return 'read-only';
    }
  } catch {
    return 'read-only';
  }
}

export function resolveDshModelPermissionTier(
  ctx: DshContext,
  session: DshSessionLike,
  agentId?: string,
): PermissionTier {
  const cap = resolveDshPermissionCap(ctx, session);
  try {
    const cwd = resolveDshWorkspace(ctx, session);
    const config = loadSubagentConfig({
      env: process.env,
      ...(cwd ? { cwd } : {}),
    });
    let defaultTier = config.defaultPermissionTier;
    const requestedAgent = agentId?.trim() || config.acp.defaultTarget || config.defaultAgent;
    if (requestedAgent) {
      const targetTier = config.acp.targetDefaults[requestedAgent]?.defaultPermissionTier;
      if (targetTier) defaultTier = minPermissionTier(defaultTier, targetTier);
    }
    return minPermissionTier(defaultTier, cap);
  } catch {
    return 'read-only';
  }
}

export function resolveDshModelIdentity(
  ctx: DshContext,
  session: DshSessionLike,
): ResolvedCallIdentity {
  const sessionId = normalizeDshSessionId(session.id);
  if (!sessionId) throw new Error('A valid DSH session identity is required.');
  const root = resolveUserRoot(ctx, session);
  const rootId = normalizeDshSessionId(root.session.id) ?? sessionId;
  const workspaceCwd = resolveDshWorkspace(ctx, session);
  if (!workspaceCwd) {
    throw new Error(
      'This DSH session has no absolute workspace directory; set a workspace before delegating to an extra agent.',
    );
  }
  return {
    ownerId: dshOwnerId(rootId),
    ...(root.worker ? { workerId: dshOwnerId(sessionId) } : {}),
    fromMeta: false,
    workspaceCwd,
  };
}

export function resolveDshViewIdentity(
  ctx: DshContext,
  session: DshSessionLike | undefined,
): { readonly identity: ResolvedCallIdentity; readonly hasConversationSurface: boolean } {
  const sessionId = normalizeDshSessionId(session?.id);
  if (!session || !sessionId) {
    const workspaceCwd = resolveDshWorkspace(ctx, session);
    return {
      identity: { fromMeta: false, ...(workspaceCwd ? { workspaceCwd } : {}) },
      hasConversationSurface: false,
    };
  }
  const root = resolveUserRoot(ctx, session);
  const rootId = normalizeDshSessionId(root.session.id) ?? sessionId;
  const workspaceCwd = resolveDshWorkspace(ctx, session);
  return {
    identity: {
      ownerId: dshOwnerId(rootId),
      ...(root.worker ? { workerId: dshOwnerId(sessionId) } : {}),
      fromMeta: false,
      ...(workspaceCwd ? { workspaceCwd } : {}),
    },
    hasConversationSurface: true,
  };
}

function textBlocksOf(blocks: readonly unknown[] | undefined): string {
  if (!Array.isArray(blocks)) return '';
  const parts: string[] = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const candidate = block as { readonly type?: unknown; readonly text?: unknown };
    if (candidate.type === 'text' && typeof candidate.text === 'string') {
      const text = candidate.text.trim();
      if (text) parts.push(text);
    }
  }
  return parts.join('\n').trim();
}

function eventMessage(event: DshEventLike): { readonly role: 'User' | 'Assistant'; readonly text: string } | undefined {
  if (!event.data) return undefined;
  if (event.type === 'user/message') {
    if (event.data.source?.kind !== 'user') return undefined;
    const text = textBlocksOf(event.data.content);
    return text ? { role: 'User', text } : undefined;
  }
  if (event.type === 'assistant/message') {
    const text = textBlocksOf(event.data.message?.content ?? event.data.content);
    return text ? { role: 'Assistant', text } : undefined;
  }
  return undefined;
}

/**
 * Build the main-chat context seed from DSH's committed session log. Only
 * human-authored user text and assistant text enter the snapshot; tool data,
 * reasoning, injected context, and system/developer messages are excluded.
 */
export async function buildDshMainConversationSnapshot(
  ctx: DshContext,
  params: {
    readonly ownerId: string;
    readonly maxByteOffset?: number;
  },
): Promise<MainConversationSnapshot | undefined> {
  const sessionId = dshSessionIdFromOwner(params.ownerId);
  if (!sessionId) return undefined;
  const session = lookupDshSession(ctx, sessionId);
  if (!session) return undefined;
  const sessionSeq = Number.isSafeInteger(session.seq) && (session.seq ?? -1) >= 0 ? session.seq! : undefined;
  const requestedUpper = params.maxByteOffset;
  if (requestedUpper !== undefined) {
    if (!Number.isSafeInteger(requestedUpper) || requestedUpper <= 0) return undefined;
    if (sessionSeq !== undefined && requestedUpper > sessionSeq) return undefined;
  }
  const upper = requestedUpper ?? sessionSeq;
  if (upper === undefined) return undefined;

  const memoKey = `${params.ownerId}\0${upper}`;
  if (dshSnapshotMemo.has(memoKey)) {
    return dshSnapshotMemo.get(memoKey);
  }

  const cacheResult = (value: MainConversationSnapshot | undefined) => {
    if (dshSnapshotMemo.size >= MAX_DSH_SNAPSHOT_CACHE_ENTRIES && !dshSnapshotMemo.has(memoKey)) {
      const oldest = dshSnapshotMemo.keys().next().value;
      if (oldest !== undefined) dshSnapshotMemo.delete(oldest);
    }
    dshSnapshotMemo.set(memoKey, value);
    return value;
  };

  const collected: Array<{ readonly role: 'User' | 'Assistant'; readonly text: string }> = [];
  let totalBytes = 0;
  const lower = Math.max(0, upper - MAX_CONTEXT_EVENTS);
  try {
    pages: for (let end = upper; end > lower; end -= EVENT_PAGE_SIZE) {
      const start = Math.max(lower, end - EVENT_PAGE_SIZE);
      const events = session.readEvents
        ? await session.readEvents(start, end)
        : session.snapshotEvents?.(start, end);
      if (!events || events.length > end - start) return undefined;
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const message = eventMessage(events[index]!);
        if (!message) continue;
        const bounded = truncateUtf8Safe(message.text, MAX_CONTEXT_MESSAGE_BYTES);
        const text = bounded.truncated ? bounded.slice + '…' : bounded.slice;
        const bytes = Buffer.byteLength(text, 'utf8') + (message.role === 'User' ? 12 : 16);
        if (totalBytes + bytes > MAX_CONTEXT_TOTAL_BYTES) break pages;
        collected.push({ role: message.role, text });
        totalBytes += bytes;
        if (collected.length >= MAX_CONTEXT_MESSAGES) break pages;
      }
    }
  } catch {
    return undefined;
  }
  if (collected.length === 0) return cacheResult(undefined);
  const chronological = collected.reverse();
  const formatted = chronological.map((message) => `[${message.role}]:\n${message.text}`).join('\n\n');
  const byteLength = Buffer.byteLength(formatted, 'utf8');
  const digest = createHash('sha256').update(formatted, 'utf8').digest('hex');
  const preview: ContextSeedPreview = {
    source: 'main_chat',
    ownerConversationId: params.ownerId,
    throughByteOffset: upper,
    digest,
    messageCount: chronological.length,
    byteLength,
  };
  return cacheResult({
    ownerConversationId: params.ownerId,
    throughByteOffset: upper,
    digest,
    messageCount: chronological.length,
    byteLength,
    text: formatted,
    preview,
  });
}

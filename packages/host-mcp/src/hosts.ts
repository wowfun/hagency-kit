import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';

export type Host = 'agy' | 'codex' | 'dsh';
export interface ResolvedCallIdentity {
  readonly ownerId?: string;
  readonly workerId?: string;
  readonly fromMeta: boolean;
  /** Workspace supplied by a host whose conversation identity is not backed by hook files. */
  readonly workspaceCwd?: string;
}

// Shared by the lightweight lifecycle hook and the MCP transport. Keep this module free of SDK imports.
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function isSafeConversationId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= 128 &&
    !id.includes('\0') &&
    id !== '.' &&
    id !== '..' &&
    !/[/\\]/.test(id)
  );
}

export function codexOwner(id: unknown): string | undefined {
  return typeof id === 'string' && uuid.test(id) ? `codex-${id.toLowerCase()}` : undefined;
}

export function isReservedOwner(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith('codex-') && uuid.test(id.slice(6));
}

export function codexIdentity(meta: Record<string, unknown> | undefined): ResolvedCallIdentity {
  const thread = codexOwner(meta?.threadId);
  const root = meta?.sessionId === undefined ? thread : codexOwner(meta.sessionId);
  if (!thread || !root) throw new Error('A valid Codex _meta.threadId and session identity are required.');
  return { ownerId: root, ...(root !== thread ? { workerId: thread } : {}), fromMeta: true };
}

export function pickFirstNonEmptyString(candidates: readonly unknown[]): string | undefined {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) {
      return c.trim();
    }
  }
  return undefined;
}

export function agyIdentity(
  meta: Record<string, unknown> | undefined,
  dedicatedFallbackOwnerId: string,
  isSharedMultiplexedTransport: boolean,
  allowUnscoped: boolean,
): ResolvedCallIdentity {
  if (meta) {
    const rootId = pickFirstNonEmptyString([
      meta['antigravity.google/root_conversation_id'],
      meta.rootConversationId,
    ]);
    const activeId = pickFirstNonEmptyString([
      meta['antigravity.google/conversation_id'],
      meta.conversationId,
    ]);
    const ownerId = rootId ?? activeId;
    if (isReservedOwner(ownerId) || isReservedOwner(activeId)) {
      throw new Error('Invalid Antigravity conversation identity.');
    }
    if (ownerId) {
      const workerId = activeId && rootId && activeId !== rootId ? activeId : undefined;
      return {
        ownerId,
        ...(workerId ? { workerId } : {}),
        fromMeta: true,
      };
    }
  }

  if (isSharedMultiplexedTransport) {
    if (allowUnscoped) {
      return {
        ownerId: undefined,
        fromMeta: false,
      };
    }
    throw new Error(
      'Missing conversation identity in MCP _meta on a shared multiplexed transport; pass _meta["antigravity.google/root_conversation_id"] or _meta["antigravity.google/conversation_id"].',
    );
  }

  if (isReservedOwner(dedicatedFallbackOwnerId)) {
    throw new Error('Invalid Antigravity conversation identity.');
  }
  return {
    ownerId: dedicatedFallbackOwnerId,
    fromMeta: false,
  };
}

export function pluginDataFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const key = env.PLUGIN_DATA !== undefined ? 'PLUGIN_DATA'
    : Object.keys(env).find(name => name.toUpperCase() === 'PLUGIN_DATA');
  const dir = key && env[key]?.trim();
  return dir && isAbsolute(dir) ? dir : undefined;
}

export function resolveDshPluginDataDir(env: NodeJS.ProcessEnv): string {
  const home = env.DSH_HOME?.trim();
  return join(home && isAbsolute(home) ? home : join(homedir(), '.dsh'), 'extra-harness');
}

export function resolvePluginData(
  host: Host,
  explicit: string | undefined,
  env: NodeJS.ProcessEnv,
  agyDefault: (env: NodeJS.ProcessEnv) => string,
): string | undefined {
  if (explicit?.trim()) return resolve(explicit.trim());
  if (host === 'dsh') return resolveDshPluginDataDir(env);
  const fromEnv = pluginDataFromEnv(env);
  if (fromEnv || host === 'codex') return fromEnv;
  const dir = agyDefault(env);
  return existsSync(dir) ? dir : undefined;
}

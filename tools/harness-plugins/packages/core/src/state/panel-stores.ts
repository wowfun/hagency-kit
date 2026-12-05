import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { writeAtomicPrivateJsonFile } from '../config.js';
import {
  assertEffortIdentifier,
  assertPermissionTier,
  assertRuntimePreference,
} from '../permissions/policy.js';
import type {
  ConversationOverrideState,
  PermissionTier,
  RuntimePreference,
  TargetModelCatalog,
} from '../types.js';

const CONVERSATION_MAX_ENTRIES = 256;
const CONVERSATION_TTL_MS = 7 * 24 * 60 * 60_000;

const CATALOG_MAX_ENTRIES = 64;
const CATALOG_MAX_BYTES = 1024 * 1024;
const CATALOG_TTL_MS = 24 * 60 * 60_000;

const PARTITION_RELEVANT_ENV_KEYS = new Set([
  'CODEX_HOME',
  'DSH_HOME',
  'DSH_AGENTS_HOME',
  'XDG_CONFIG_HOME',
]);

export interface ConversationDefaultsPatch {
  readonly resetAll?: boolean;
  readonly defaultTarget?: string | null;
  readonly runtime?: RuntimePreference | null;
  readonly permissionTier?: PermissionTier | null;
  readonly targetOverrides?: Readonly<
    Record<
      string,
      {
        readonly model?: string | null;
        readonly effort?: string | null;
      }
    >
  >;
}

interface PersistedConversationFile {
  readonly version: 1;
  readonly entries: Record<string, ConversationOverrideState>;
}

function createCoalescedFlusher(writeFn: () => Promise<void>): () => Promise<void> {
  let inFlight: Promise<void> | undefined;
  let dirtyWhileRunning = false;

  const drain = async (): Promise<void> => {
    do {
      dirtyWhileRunning = false;
      await writeFn();
    } while (dirtyWhileRunning);
  };

  return (): Promise<void> => {
    if (inFlight) {
      dirtyWhileRunning = true;
      return inFlight;
    }
    inFlight = drain().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };
}

export class ConversationDefaultsStore {
  private readonly entries = new Map<string, ConversationOverrideState>();
  private readonly scheduleFlush: () => Promise<void>;

  constructor(private readonly filePath: string) {
    this.scheduleFlush = createCoalescedFlusher(async () => {
      const payload: PersistedConversationFile = {
        version: 1,
        entries: Object.fromEntries(this.entries.entries()),
      };
      await writeAtomicPrivateJsonFile(this.filePath, `${JSON.stringify(payload, null, 2)}\n`);
    });
    this.loadFromDisk();
  }

  private makeKey(ownerConversationId: string, driver: string): string {
    return `${ownerConversationId}::${driver}`;
  }

  private loadFromDisk(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as PersistedConversationFile;
      if (!parsed || parsed.version !== 1 || typeof parsed.entries !== 'object') return;
      const now = Date.now();
      for (const [key, state] of Object.entries(parsed.entries)) {
        if (!state || typeof state !== 'object') continue;
        if (typeof state.updatedAt !== 'number' || now - state.updatedAt > CONVERSATION_TTL_MS) {
          continue;
        }
        this.entries.set(key, {
          ...(typeof state.defaultTarget === 'string' && state.defaultTarget
            ? { defaultTarget: state.defaultTarget }
            : {}),
          ...(state.runtime ? { runtime: state.runtime } : {}),
          ...(state.permissionTier ? { permissionTier: state.permissionTier } : {}),
          targetOverrides:
            state.targetOverrides && typeof state.targetOverrides === 'object'
              ? state.targetOverrides
              : {},
          updatedAt: state.updatedAt,
        });
      }
      this.pruneInMemory(now);
    } catch {
      // Ignore corrupt transient UI state file; rebuilt cleanly on next save
    }
  }

  private pruneInMemory(now = Date.now()): void {
    for (const [k, v] of [...this.entries.entries()]) {
      if (now - v.updatedAt > CONVERSATION_TTL_MS) {
        this.entries.delete(k);
      }
    }
    if (this.entries.size <= CONVERSATION_MAX_ENTRIES) return;
    const sorted = [...this.entries.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    while (sorted.length > CONVERSATION_MAX_ENTRIES) {
      const oldest = sorted.shift();
      if (oldest) this.entries.delete(oldest[0]);
    }
  }

  get(ownerConversationId: string, driver: string): ConversationOverrideState | undefined {
    const key = this.makeKey(ownerConversationId, driver);
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (Date.now() - hit.updatedAt > CONVERSATION_TTL_MS) {
      this.entries.delete(key);
      return undefined;
    }
    return hit;
  }

  async patch(
    ownerConversationId: string,
    driver: string,
    input: ConversationDefaultsPatch,
  ): Promise<ConversationOverrideState | undefined> {
    if (!ownerConversationId || !driver) {
      throw new Error('ownerConversationId and driver are required for conversation overrides.');
    }
    const key = this.makeKey(ownerConversationId, driver);
    const now = Date.now();

    if (input.resetAll) {
      this.entries.delete(key);
      await this.scheduleFlush();
      return undefined;
    }

    const prev = this.get(ownerConversationId, driver) ?? {
      targetOverrides: {},
      updatedAt: now,
    };

    let defaultTarget = prev.defaultTarget;
    if (input.defaultTarget !== undefined) {
      const trimmed = typeof input.defaultTarget === 'string' ? input.defaultTarget.trim() : '';
      defaultTarget = trimmed.length > 0 ? trimmed : undefined;
    }

    let runtime = prev.runtime;
    if (input.runtime !== undefined) {
      runtime =
        input.runtime === null ? undefined : assertRuntimePreference(input.runtime, 'runtime');
    }

    let permissionTier = prev.permissionTier;
    if (input.permissionTier !== undefined) {
      permissionTier =
        input.permissionTier === null
          ? undefined
          : assertPermissionTier(input.permissionTier, 'permissionTier');
    }

    const targetOverrides: Record<string, { readonly model?: string; readonly effort?: string }> = {
      ...prev.targetOverrides,
    };
    if (input.targetOverrides) {
      for (const [targetId, patchEntry] of Object.entries(input.targetOverrides)) {
        const prevTarget = targetOverrides[targetId] ?? {};
        let nextModel = prevTarget.model;
        if (patchEntry.model !== undefined) {
          const trimmed = typeof patchEntry.model === 'string' ? patchEntry.model.trim() : '';
          nextModel = trimmed.length > 0 ? trimmed : undefined;
        }
        let nextEffort = prevTarget.effort;
        if (patchEntry.effort !== undefined) {
          const trimmed = typeof patchEntry.effort === 'string' ? patchEntry.effort.trim() : '';
          nextEffort =
            trimmed.length > 0 ? assertEffortIdentifier(trimmed, 'effort') : undefined;
        }
        if (nextModel || nextEffort) {
          targetOverrides[targetId] = {
            ...(nextModel ? { model: nextModel } : {}),
            ...(nextEffort ? { effort: nextEffort } : {}),
          };
        } else {
          delete targetOverrides[targetId];
        }
      }
    }

    const hasAnyOverride =
      defaultTarget !== undefined ||
      runtime !== undefined ||
      permissionTier !== undefined ||
      Object.keys(targetOverrides).length > 0;

    if (!hasAnyOverride) {
      this.entries.delete(key);
      await this.scheduleFlush();
      return undefined;
    }

    const nextState: ConversationOverrideState = {
      ...(defaultTarget ? { defaultTarget } : {}),
      ...(runtime ? { runtime } : {}),
      ...(permissionTier ? { permissionTier } : {}),
      targetOverrides,
      updatedAt: now,
    };
    this.entries.set(key, nextState);
    this.pruneInMemory(now);
    await this.scheduleFlush();
    return nextState;
  }
}

export interface CatalogPartitionInput {
  readonly driver: string;
  readonly targetId: string;
  readonly binaryPath?: string;
  readonly version?: string;
  readonly runtime?: string;
  readonly homeDir?: string;
  readonly configPath?: string;
  readonly args?: readonly string[];
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly envKeys?: readonly string[];
}

/**
 * Computes a caller-partitioned cache key using non-secret structural metadata
 * and non-secret profile/routing environment values — zero API keys or secret tokens enter keys or disk.
 */
export function buildCatalogPartitionKey(input: CatalogPartitionInput): string {
  const profileEnvEntries: Array<[string, string]> = [];
  if (input.callerEnv) {
    for (const [k, v] of Object.entries(input.callerEnv)) {
      const upper = k.toUpperCase();
      if (PARTITION_RELEVANT_ENV_KEYS.has(upper) && typeof v === 'string') {
        profileEnvEntries.push([upper, v]);
      }
    }
    profileEnvEntries.sort((a, b) => a[0].localeCompare(b[0]));
  }
  const relevantEnvKeys = input.envKeys
    ? [
        ...new Set(
          input.envKeys
            .map((k) => k.toUpperCase())
            .filter((k) => PARTITION_RELEVANT_ENV_KEYS.has(k)),
        ),
      ].sort()
    : profileEnvEntries.map((e) => e[0]);

  const canonical = JSON.stringify({
    driver: input.driver,
    targetId: input.targetId,
    binaryPath: input.binaryPath ?? '',
    version: input.version ?? '',
    runtime: input.runtime ?? '',
    homeDir: input.homeDir ?? '',
    configPath: input.configPath ?? '',
    args: input.args ? [...input.args] : [],
    envKeys: relevantEnvKeys,
    profileDigest:
      profileEnvEntries.length > 0
        ? createHash('sha256').update(JSON.stringify(profileEnvEntries)).digest('hex')
        : '',
  });
  return createHash('sha256').update(canonical).digest('hex');
}

interface StoredCatalogEntry {
  readonly savedAt: number;
  readonly catalog: TargetModelCatalog;
}

interface IndexedCatalogEntry {
  readonly entry: StoredCatalogEntry;
  readonly byteLength: number;
}

interface PersistedCatalogCacheFile {
  readonly version: 1;
  readonly entries: Record<string, StoredCatalogEntry>;
}

const CATALOG_ENVELOPE_OVERHEAD_BYTES = 40;

export class CatalogCacheStore {
  private readonly entries = new Map<string, IndexedCatalogEntry>();
  private totalBytes = CATALOG_ENVELOPE_OVERHEAD_BYTES;
  private readonly scheduleFlush: () => Promise<void>;

  constructor(private readonly filePath: string) {
    this.scheduleFlush = createCoalescedFlusher(async () => {
      const plainEntries: Record<string, StoredCatalogEntry> = {};
      for (const [k, v] of this.entries.entries()) {
        plainEntries[k] = v.entry;
      }
      const payload: PersistedCatalogCacheFile = {
        version: 1,
        entries: plainEntries,
      };
      await writeAtomicPrivateJsonFile(this.filePath, `${JSON.stringify(payload)}\n`);
    });
    this.loadFromDisk();
  }

  private measureEntryBytes(key: string, entry: StoredCatalogEntry): number {
    return Buffer.byteLength(JSON.stringify(key), 'utf8') +
      Buffer.byteLength(JSON.stringify(entry), 'utf8') +
      2;
  }

  private putIndexed(key: string, entry: StoredCatalogEntry): void {
    const prev = this.entries.get(key);
    if (prev) {
      this.totalBytes = Math.max(CATALOG_ENVELOPE_OVERHEAD_BYTES, this.totalBytes - prev.byteLength);
      this.entries.delete(key);
    }
    const byteLength = this.measureEntryBytes(key, entry);
    if (byteLength + CATALOG_ENVELOPE_OVERHEAD_BYTES > CATALOG_MAX_BYTES) {
      return;
    }
    this.entries.set(key, { entry, byteLength });
    this.totalBytes += byteLength;
  }

  private deleteIndexed(key: string): void {
    const prev = this.entries.get(key);
    if (!prev) return;
    this.entries.delete(key);
    this.totalBytes = Math.max(CATALOG_ENVELOPE_OVERHEAD_BYTES, this.totalBytes - prev.byteLength);
  }

  private loadFromDisk(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      if (Buffer.byteLength(raw, 'utf8') > CATALOG_MAX_BYTES * 2) return;
      const parsed = JSON.parse(raw) as PersistedCatalogCacheFile;
      if (!parsed || parsed.version !== 1 || typeof parsed.entries !== 'object') return;
      const now = Date.now();
      for (const [key, entry] of Object.entries(parsed.entries)) {
        if (!entry || typeof entry.savedAt !== 'number' || !entry.catalog) continue;
        if (now - entry.savedAt > CATALOG_TTL_MS) continue;
        this.putIndexed(key, entry);
      }
      this.pruneInMemory(now);
    } catch {
      // Ignore corrupt cache file
    }
  }

  private pruneInMemory(now = Date.now()): void {
    for (const [k, v] of [...this.entries.entries()]) {
      if (now - v.entry.savedAt > CATALOG_TTL_MS) {
        this.deleteIndexed(k);
      }
    }
    if (this.entries.size <= CATALOG_MAX_ENTRIES && this.totalBytes <= CATALOG_MAX_BYTES) {
      return;
    }
    const sorted = [...this.entries.entries()].sort(
      (a, b) => a[1].entry.savedAt - b[1].entry.savedAt,
    );
    while (
      sorted.length > 0 &&
      (this.entries.size > CATALOG_MAX_ENTRIES || this.totalBytes > CATALOG_MAX_BYTES)
    ) {
      const oldest = sorted.shift();
      if (!oldest) break;
      this.deleteIndexed(oldest[0]);
    }
  }

  get(partitionKey: string): TargetModelCatalog | undefined {
    const indexed = this.entries.get(partitionKey);
    if (!indexed) return undefined;
    const { entry } = indexed;
    if (Date.now() - entry.savedAt > CATALOG_TTL_MS) {
      this.deleteIndexed(partitionKey);
      return undefined;
    }
    return {
      ...entry.catalog,
      origin: 'cached',
      fetchedAt: entry.catalog.fetchedAt ?? entry.savedAt,
      models: entry.catalog.models.map((m) => ({
        ...m,
        status: m.status === 'custom' ? 'custom' : 'cached',
      })),
    };
  }

  async set(partitionKey: string, catalog: TargetModelCatalog): Promise<void> {
    if (catalog.models.length === 0 && (catalog.standaloneEfforts?.length ?? 0) === 0) {
      return;
    }
    const now = Date.now();
    this.putIndexed(partitionKey, {
      savedAt: now,
      catalog: {
        ...catalog,
        fetchedAt: catalog.fetchedAt ?? now,
      },
    });
    this.pruneInMemory(now);
    await this.scheduleFlush();
  }
}

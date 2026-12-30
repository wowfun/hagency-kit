import type { TargetModelCatalog } from '../types.js';

const MAX_CATALOG_ENTRIES = 64;
const CATALOG_TTL_MS = 24 * 60 * 60_000;

export function buildCatalogPartitionKey(params: {
  readonly agentId: string;
  readonly binaryPath?: string;
  readonly runtime?: string;
  readonly homeDir?: string;
  readonly configScopeDigest?: string;
}): string {
  return [
    params.agentId,
    params.binaryPath ?? '',
    params.runtime ?? '',
    params.homeDir ?? '',
    params.configScopeDigest ?? '',
  ].join('\0');
}

/**
 * In-memory LRU cache for disposable CLI model catalog probes (`LRU <= 64`, `24 h` TTL).
 * Eliminates double-SHA256 env hashing, JSON byte-envelope estimation, and disk churn.
 */
export class CatalogCacheStore {
  private readonly entries = new Map<
    string,
    { readonly catalog: TargetModelCatalog; readonly updatedAt: number }
  >();

  get(key: string, now = Date.now()): TargetModelCatalog | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (now - hit.updatedAt > CATALOG_TTL_MS) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, hit);
    return {
      ...hit.catalog,
      origin: hit.catalog.origin === 'live-session' ? 'live-session' : 'cached',
    };
  }

  set(key: string, catalog: TargetModelCatalog, now = Date.now()): void {
    this.entries.delete(key);
    if (this.entries.size >= MAX_CATALOG_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, {
      catalog: { ...catalog, fetchedAt: catalog.fetchedAt ?? now },
      updatedAt: now,
    });
  }
}

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { canonical, numbered } from './history.js';

export interface LegacyUrlClaim {
  live: string[];
  deleted: string[];
}

export interface AllocationManifest {
  version: 1;
  sourceCommit?: string;
  policy: 'append-only-monotonic';
  maxItemNumbers: Record<string, number>;
  liveIdentities: Record<string, string[]>;
  tombstoneIdentities: Record<string, string[]>;
  legacyUrlClaims?: Record<string, LegacyUrlClaim>;
  livePaths?: string[];
  deletedPaths?: string[];
}

function sortRecord<T>(obj: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.keys(obj)
      .sort()
      .map((k) => [k, obj[k]!]),
  );
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

export function validateAllocation(raw: unknown): AllocationManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('allocation.json must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    throw new Error(`Unsupported allocation.json version: ${String(obj.version)}`);
  }
  if (obj.policy !== undefined && obj.policy !== 'append-only-monotonic') {
    throw new Error(`Invalid allocation.json policy: ${String(obj.policy)}`);
  }
  if (!obj.maxItemNumbers || typeof obj.maxItemNumbers !== 'object' || Array.isArray(obj.maxItemNumbers)) {
    throw new Error('allocation.json requires maxItemNumbers object');
  }
  const maxItemNumbers: Record<string, number> = {};
  for (const [group, val] of Object.entries(obj.maxItemNumbers as Record<string, unknown>)) {
    if (!/^[a-z0-9_-]+\/\d{4}-\d{2}\/\d{2}$/.test(group)) {
      throw new Error(`Invalid allocation group key: ${group}`);
    }
    if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 1) {
      throw new Error(`Invalid maxItemNumbers watermark for ${group}: ${String(val)}`);
    }
    maxItemNumbers[group] = val;
  }

  const parseIdentityMap = (field: unknown, label: string): Record<string, string[]> => {
    if (field === undefined) return {};
    if (!field || typeof field !== 'object' || Array.isArray(field)) {
      throw new Error(`allocation.json ${label} must be an object`);
    }
    const out: Record<string, string[]> = {};
    for (const [idKey, rawPaths] of Object.entries(field as Record<string, unknown>)) {
      const list = Array.isArray(rawPaths)
        ? rawPaths
        : typeof rawPaths === 'string'
          ? [rawPaths]
          : null;
      if (!list || list.some((p) => typeof p !== 'string' || !numbered(p))) {
        throw new Error(`Invalid numbered path list in ${label} for ${idKey}`);
      }
      out[idKey] = uniqueSorted(list as string[]);
    }
    return sortRecord(out);
  };

  const liveIdentities = parseIdentityMap(obj.liveIdentities, 'liveIdentities');
  const tombstoneIdentities = parseIdentityMap(obj.tombstoneIdentities, 'tombstoneIdentities');

  let legacyUrlClaims: Record<string, LegacyUrlClaim> | undefined;
  if (obj.legacyUrlClaims !== undefined) {
    if (!obj.legacyUrlClaims || typeof obj.legacyUrlClaims !== 'object' || Array.isArray(obj.legacyUrlClaims)) {
      throw new Error('allocation.json legacyUrlClaims must be an object');
    }
    legacyUrlClaims = {};
    for (const [uk, rawEntry] of Object.entries(obj.legacyUrlClaims as Record<string, unknown>)) {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        throw new Error(`Invalid legacyUrlClaims entry for ${uk}`);
      }
      const entry = rawEntry as { live?: unknown; deleted?: unknown };
      if (!Array.isArray(entry.live) || !Array.isArray(entry.deleted)) {
        throw new Error(`legacyUrlClaims entry ${uk} requires live and deleted arrays`);
      }
      legacyUrlClaims[uk] = {
        live: uniqueSorted(entry.live.map(String)),
        deleted: uniqueSorted(entry.deleted.map(String)),
      };
    }
    legacyUrlClaims = sortRecord(legacyUrlClaims);
  }

  return {
    version: 1,
    ...(typeof obj.sourceCommit === 'string' ? { sourceCommit: obj.sourceCommit } : {}),
    policy: 'append-only-monotonic',
    maxItemNumbers: sortRecord(maxItemNumbers),
    liveIdentities,
    tombstoneIdentities,
    ...(legacyUrlClaims ? { legacyUrlClaims } : {}),
    ...(Array.isArray(obj.livePaths) ? { livePaths: uniqueSorted(obj.livePaths.map(String)) } : {}),
    ...(Array.isArray(obj.deletedPaths) ? { deletedPaths: uniqueSorted(obj.deletedPaths.map(String)) } : {}),
  };
}

export async function loadAllocation(path: string, signal?: AbortSignal): Promise<AllocationManifest> {
  const raw = JSON.parse(await readFile(path, { encoding: 'utf8', signal }));
  return validateAllocation(raw);
}

export async function loadOptionalAllocation(
  path: string | undefined,
  signal?: AbortSignal,
): Promise<AllocationManifest | undefined> {
  if (!path || !existsSync(path)) return undefined;
  return loadAllocation(path, signal);
}

/**
 * Compute the next append-only / monotonic allocation manifest after inspecting
 * and updating a content directory:
 * - `maxItemNumbers` never decrease.
 * - `tombstoneIdentities` are permanent (never removed automatically).
 * - Any previously live identity whose paths are no longer present moves to `tombstoneIdentities`.
 */
export function mergeAllocationMonotonic(
  previous: AllocationManifest | undefined,
  observedNumbers: ReadonlyMap<string, number>,
  liveFiles: ReadonlySet<string>,
  liveIdsByPath: ReadonlyMap<string, string>,
): AllocationManifest {
  const maxItemNumbers: Record<string, number> = { ...(previous?.maxItemNumbers ?? {}) };
  for (const [group, num] of observedNumbers) {
    if (num >= 1) {
      maxItemNumbers[group] = Math.max(maxItemNumbers[group] ?? 0, num);
    }
  }

  const currentCanonLiveSet = new Set<string>();
  for (const file of liveFiles) {
    if (file.startsWith('_translations/')) continue;
    if (numbered(file)) currentCanonLiveSet.add(file);
  }

  const tombstoneMap = new Map<string, Set<string>>();
  for (const [idKey, paths] of Object.entries(previous?.tombstoneIdentities ?? {})) {
    tombstoneMap.set(idKey, new Set(paths));
  }

  const liveMap = new Map<string, Set<string>>();
  for (const [idKey, paths] of Object.entries(previous?.liveIdentities ?? {})) {
    const stillLive = paths.filter((p) => currentCanonLiveSet.has(p));
    const nowGone = paths.filter((p) => !currentCanonLiveSet.has(p));
    if (stillLive.length > 0) {
      liveMap.set(idKey, new Set(stillLive));
    }
    if (nowGone.length > 0 && stillLive.length === 0) {
      const tomb = tombstoneMap.get(idKey) ?? new Set<string>();
      for (const p of nowGone) tomb.add(p);
      tombstoneMap.set(idKey, tomb);
    }
  }

  for (const [path, idKey] of liveIdsByPath) {
    const canon = canonical(path);
    if (!numbered(canon) || !currentCanonLiveSet.has(canon)) continue;
    const set = liveMap.get(idKey) ?? new Set<string>();
    set.add(canon);
    liveMap.set(idKey, set);
  }

  const liveIdentities: Record<string, string[]> = {};
  for (const [idKey, set] of liveMap) {
    liveIdentities[idKey] = uniqueSorted(set);
  }

  const tombstoneIdentities: Record<string, string[]> = {};
  for (const [idKey, set] of tombstoneMap) {
    if (!liveIdentities[idKey]) {
      tombstoneIdentities[idKey] = uniqueSorted(set);
    }
  }

  const deletedPathSet = new Set<string>(previous?.deletedPaths ?? []);
  for (const oldLive of previous?.livePaths ?? []) {
    if (!currentCanonLiveSet.has(oldLive)) deletedPathSet.add(oldLive);
  }
  for (const curLive of currentCanonLiveSet) {
    deletedPathSet.delete(curLive);
  }

  return {
    version: 1,
    ...(previous?.sourceCommit ? { sourceCommit: previous.sourceCommit } : {}),
    policy: 'append-only-monotonic',
    maxItemNumbers: sortRecord(maxItemNumbers),
    liveIdentities: sortRecord(liveIdentities),
    tombstoneIdentities: sortRecord(tombstoneIdentities),
    ...(previous?.legacyUrlClaims ? { legacyUrlClaims: previous.legacyUrlClaims } : {}),
    ...(previous?.livePaths !== undefined || previous === undefined
      ? { livePaths: uniqueSorted(currentCanonLiveSet) }
      : {}),
    ...(previous?.deletedPaths !== undefined || previous === undefined
      ? { deletedPaths: uniqueSorted(deletedPathSet) }
      : {}),
  };
}

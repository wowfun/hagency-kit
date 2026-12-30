import type { ResolvedRuntime } from './types.js';

export interface CandidateBinary {
  readonly path: string;
  readonly runtime: ResolvedRuntime;
}

export interface RawProbeObservation {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly firstLine?: string;
}

export interface CachedProbeRecord {
  readonly entrypointStamp: string;
  readonly shimStamp?: string;
  readonly observation: RawProbeObservation;
}

export interface HarnessRuntimeCacheOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
}

/**
 * Instance-owned cache for binary discovery, raw invocation probes, WSL/Windows
 * user-directory/build lookups, and directory case stamps.
 * Replaces all module-level mutable caches across public packages.
 */
export class HarnessRuntimeCache {
  readonly ttlMs: number;
  readonly maxEntries: number;

  private readonly binarySearches = new Map<
    string,
    { readonly expiresAt: number; readonly results: readonly CandidateBinary[] }
  >();
  private readonly inFlightBinarySearches = new Map<string, Promise<readonly CandidateBinary[]>>();
  private readonly rawProbes = new Map<string, CachedProbeRecord>();
  private readonly probeLastKnownVersionByPath = new Map<
    string,
    { readonly stamp: string; readonly firstLine: string | undefined }
  >();
  private readonly wslWindowsUserDirs = new Map<string, Promise<readonly string[]>>();
  private readonly workspaceParentNames = new Map<
    string,
    { readonly stamp: string; readonly names: readonly string[] }
  >();
  private readonly customEntries = new Map<
    string,
    { readonly expiresAt: number; readonly value: unknown }
  >();
  private readonly inFlightCustom = new Map<string, Promise<unknown>>();
  private wslWindowsBuildPromise: Promise<number | undefined> | undefined;

  constructor(options: HarnessRuntimeCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 120_000;
    this.maxEntries = options.maxEntries ?? 128;
  }

  private setBounded<K, V>(map: Map<K, V>, key: K, val: V): void {
    if (map.size >= this.maxEntries && !map.has(key)) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, val);
  }

  getBinarySearch(key: string, now = Date.now()): readonly CandidateBinary[] | undefined {
    const hit = this.binarySearches.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= now) {
      this.binarySearches.delete(key);
      return undefined;
    }
    return [...hit.results];
  }

  setBinarySearch(key: string, results: readonly CandidateBinary[], now = Date.now()): void {
    this.setBounded(this.binarySearches, key, {
      expiresAt: now + this.ttlMs,
      results: [...results],
    });
  }

  getInFlightBinarySearch(key: string): Promise<readonly CandidateBinary[]> | undefined {
    return this.inFlightBinarySearches.get(key);
  }

  setInFlightBinarySearch(
    key: string,
    promise: Promise<readonly CandidateBinary[]> | undefined,
  ): void {
    if (promise === undefined) {
      this.inFlightBinarySearches.delete(key);
    } else {
      this.inFlightBinarySearches.set(key, promise);
    }
  }

  getRawProbe(
    key: string,
    entrypointStamp: string,
    shimStamp: string | undefined,
  ): RawProbeObservation | undefined {
    const hit = this.rawProbes.get(key);
    if (!hit) return undefined;
    if (hit.entrypointStamp !== entrypointStamp || hit.shimStamp !== shimStamp) {
      this.rawProbes.delete(key);
      return undefined;
    }
    return hit.observation;
  }

  setRawProbe(
    key: string,
    entrypointPath: string,
    entrypointStamp: string,
    shimStamp: string | undefined,
    observation: RawProbeObservation,
  ): void {
    this.setBounded(this.rawProbes, key, {
      entrypointStamp,
      ...(shimStamp !== undefined ? { shimStamp } : {}),
      observation,
    });
    if (observation.exitCode === 0) {
      this.setBounded(this.probeLastKnownVersionByPath, entrypointPath, {
        stamp: entrypointStamp,
        firstLine: observation.firstLine,
      });
    }
  }

  getLastKnownFirstLineForPath(
    entrypointPath: string,
    currentStamp: string | undefined,
  ): string | undefined {
    if (!currentStamp) {
      this.probeLastKnownVersionByPath.delete(entrypointPath);
      return undefined;
    }
    const hit = this.probeLastKnownVersionByPath.get(entrypointPath);
    if (!hit) return undefined;
    if (hit.stamp !== currentStamp) {
      this.probeLastKnownVersionByPath.delete(entrypointPath);
      return undefined;
    }
    return hit.firstLine;
  }

  getOrCreateWslWindowsUserDirs(
    mountKey: string,
    factory: () => Promise<readonly string[]>,
  ): Promise<readonly string[]> {
    let pending = this.wslWindowsUserDirs.get(mountKey);
    if (!pending) {
      pending = factory().catch((err) => {
        this.wslWindowsUserDirs.delete(mountKey);
        throw err;
      });
      this.wslWindowsUserDirs.set(mountKey, pending);
    }
    return pending;
  }

  getWorkspaceParentNames(parent: string, stamp: string): readonly string[] | undefined {
    const hit = this.workspaceParentNames.get(parent);
    return hit?.stamp === stamp ? hit.names : undefined;
  }

  setWorkspaceParentNames(parent: string, stamp: string, names: readonly string[]): void {
    this.workspaceParentNames.delete(parent);
    if (names.length <= 4_096) {
      if (this.workspaceParentNames.size >= 64) {
        const oldest = this.workspaceParentNames.keys().next().value;
        if (oldest !== undefined) this.workspaceParentNames.delete(oldest);
      }
      this.workspaceParentNames.set(parent, { stamp, names });
    }
  }

  getCustom<T>(key: string, now = Date.now()): T | undefined {
    const hit = this.customEntries.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= now) {
      this.customEntries.delete(key);
      return undefined;
    }
    return hit.value as T;
  }

  setCustom<T>(key: string, value: T, ttlMs = this.ttlMs, now = Date.now()): void {
    this.setBounded(this.customEntries, key, {
      expiresAt: now + ttlMs,
      value,
    });
  }

  getOrRunCustom<T>(key: string, factory: () => Promise<T>): Promise<T> {
    const existing = this.inFlightCustom.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    const p = factory().finally(() => {
      this.inFlightCustom.delete(key);
    });
    this.inFlightCustom.set(key, p);
    return p;
  }

  getOrDetectWslWindowsBuild(
    detector: () => Promise<number | undefined>,
  ): Promise<number | undefined> {
    if (!this.wslWindowsBuildPromise) {
      this.wslWindowsBuildPromise = detector();
    }
    return this.wslWindowsBuildPromise;
  }

  clear(): void {
    this.binarySearches.clear();
    this.inFlightBinarySearches.clear();
    this.rawProbes.clear();
    this.probeLastKnownVersionByPath.clear();
    this.wslWindowsUserDirs.clear();
    this.workspaceParentNames.clear();
    this.customEntries.clear();
    this.inFlightCustom.clear();
    this.wslWindowsBuildPromise = undefined;
  }
}

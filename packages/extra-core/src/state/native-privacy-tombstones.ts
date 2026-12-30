import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { NativeSessionBinding, SessionRole, SideChatAccess } from '../types.js';
import { writePrivateFileAtomicSync } from './atomic-file.js';

export const MAX_NATIVE_PRIVACY_TOMBSTONES = 16_384;
const MIN_COMPACT_JOURNAL_LINES = 256;

export type NativeTombstoneKind =
  | 'deleted_by_user'
  | 'evicted_retained'
  | 'retention_disabled'
  | 'delivery_uncertain';

export interface NativePrivacyTombstone {
  readonly key: string;
  readonly driver: string;
  readonly targetId: string;
  readonly nativeSessionId: string;
  readonly sessionId: string;
  readonly role: SessionRole;
  readonly sideChatAccess?: SideChatAccess;
  readonly delegationOwnerId?: string;
  readonly cliWorkspaceScopeId?: string;
  readonly kind: NativeTombstoneKind;
  readonly recordedAt: number;
}

type TombstoneJournalRecord =
  | { readonly op: 'put'; readonly entry: NativePrivacyTombstone }
  | { readonly op: 'del'; readonly key: string }
  | { readonly op: 'sat'; readonly target: string };

export function buildNativeBindingKey(
  driver: string,
  targetId: string,
  nativeSessionId: string,
): string {
  return `${driver}\0${targetId}\0${nativeSessionId}`;
}

export function buildNativeTargetKey(driver: string, targetId: string): string {
  return `${driver}\0${targetId}`;
}

export class NativePrivacyTombstoneStore {
  private readonly journalPath: string;
  private readonly entries = new Map<string, NativePrivacyTombstone>();
  private readonly saturatedTargets = new Set<string>();
  private loaded = false;
  private unreadable = false;
  private journalLines = 0;
  private batchDepth = 0;
  private pendingLines: string[] = [];

  constructor(persistDir: string) {
    const absPersist = resolve(persistDir);
    this.journalPath = join(absPersist, 'native-privacy-tombstones-s1.jsonl');
  }

  private isValidTombstoneEntry(entry: unknown): entry is NativePrivacyTombstone {
    if (!entry || typeof entry !== 'object') return false;
    const rec = entry as Partial<NativePrivacyTombstone>;
    return (
      typeof rec.driver === 'string' &&
      typeof rec.targetId === 'string' &&
      typeof rec.nativeSessionId === 'string' &&
      rec.nativeSessionId.length > 0 &&
      (rec.kind === 'deleted_by_user' ||
        rec.kind === 'evicted_retained' ||
        rec.kind === 'retention_disabled' ||
        rec.kind === 'delivery_uncertain')
    );
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    if (!existsSync(this.journalPath)) {
      this.unreadable = false;
      this.loaded = true;
      return;
    }

    let raw: string;
    try {
      raw = readFileSync(this.journalPath, 'utf8');
    } catch {
      // Fail closed when the journal path exists on disk (e.g. EACCES / EISDIR) so unknown native IDs are never exposed as public.
      this.unreadable = true;
      return;
    }

    this.unreadable = false;
    this.entries.clear();
    this.saturatedTargets.clear();
    let parsedLines = 0;
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      parsedLines += 1;
      try {
        const record = JSON.parse(trimmed) as TombstoneJournalRecord;
        if (!record || typeof record !== 'object') continue;
        if (record.op === 'put' && this.isValidTombstoneEntry(record.entry)) {
          const key = buildNativeBindingKey(
            record.entry.driver,
            record.entry.targetId,
            record.entry.nativeSessionId,
          );
          this.entries.set(key, { ...record.entry, key });
        } else if (record.op === 'del' && typeof record.key === 'string') {
          const existing = this.entries.get(record.key);
          if (existing && existing.kind !== 'delivery_uncertain') {
            this.entries.delete(record.key);
          }
        } else if (record.op === 'sat' && typeof record.target === 'string' && record.target) {
          this.saturatedTargets.add(record.target);
        }
      } catch {
        // Tolerate trailing partial line on sudden power loss
      }
    }
    this.loaded = true;
    this.journalLines = parsedLines;
    this.maybeCompact();
  }

  private isEvictable(entry: NativePrivacyTombstone): boolean {
    return entry.role === 'subagent' && entry.kind !== 'delivery_uncertain';
  }

  private markTargetSaturated(driver: string, targetId: string): void {
    const targetKey = buildNativeTargetKey(driver, targetId);
    if (!this.saturatedTargets.has(targetKey)) {
      this.saturatedTargets.add(targetKey);
      this.enqueueRecord({ op: 'sat', target: targetKey });
    }
  }

  private enforceCapacity(): void {
    if (this.entries.size <= MAX_NATIVE_PRIVACY_TOMBSTONES) return;

    // First evict oldest `subagent` tombstones while marking each evicted record's target saturated
    // so a forgotten delegated native ID can never reclassify as public to another model owner.
    for (const entry of this.entries.values()) {
      if (this.entries.size <= MAX_NATIVE_PRIVACY_TOMBSTONES) break;
      if (!this.isEvictable(entry)) continue;
      this.markTargetSaturated(entry.driver, entry.targetId);
      this.entries.delete(entry.key);
      this.enqueueRecord({ op: 'del', key: entry.key });
    }

    if (this.entries.size > MAX_NATIVE_PRIVACY_TOMBSTONES) {
      for (const oldest of this.entries.values()) {
        if (this.entries.size <= MAX_NATIVE_PRIVACY_TOMBSTONES) break;
        this.markTargetSaturated(oldest.driver, oldest.targetId);
        this.entries.delete(oldest.key);
        this.enqueueRecord({ op: 'del', key: oldest.key });
      }
    }
  }

  private enqueueRecord(record: TombstoneJournalRecord): void {
    this.pendingLines.push(JSON.stringify(record));
  }

  private maybeCompact(): void {
    const liveRecords = this.entries.size + this.saturatedTargets.size;
    if (this.journalLines <= Math.max(MIN_COMPACT_JOURNAL_LINES, liveRecords * 2)) {
      return;
    }
    const snapshotLines: string[] = [];
    for (const target of this.saturatedTargets) {
      snapshotLines.push(JSON.stringify({ op: 'sat', target } satisfies TombstoneJournalRecord));
    }
    for (const entry of this.entries.values()) {
      snapshotLines.push(JSON.stringify({ op: 'put', entry } satisfies TombstoneJournalRecord));
    }
    try {
      writePrivateFileAtomicSync(
        this.journalPath,
        snapshotLines.length > 0 ? `${snapshotLines.join('\n')}\n` : '',
      );
      this.journalLines = snapshotLines.length;
    } catch {
      // Keep append-only journal intact if compaction rename fails transiently
    }
  }

  private flushPending(): void {
    if (this.batchDepth > 0 || this.pendingLines.length === 0) return;
    if (this.unreadable) {
      throw new Error(`Native privacy journal is unreadable or unwritable: ${this.journalPath}`);
    }
    const payload = `${this.pendingLines.join('\n')}\n`;
    const count = this.pendingLines.length;
    mkdirSync(dirname(this.journalPath), { recursive: true, mode: 0o700 });
    appendFileSync(this.journalPath, payload, {
      encoding: 'utf8',
      mode: 0o600,
    });
    this.pendingLines = [];
    this.journalLines += count;
    this.maybeCompact();
  }

  withBatch<T>(fn: () => T): T {
    this.ensureLoaded();
    const snapshotEntries = new Map(this.entries);
    const snapshotSaturated = new Set(this.saturatedTargets);
    const snapshotPendingLen = this.pendingLines.length;
    this.batchDepth += 1;
    let bodySucceeded = false;
    try {
      const result = fn();
      bodySucceeded = true;
      return result;
    } finally {
      this.batchDepth -= 1;
      if (!bodySucceeded) {
        this.entries.clear();
        for (const [k, v] of snapshotEntries) this.entries.set(k, v);
        this.saturatedTargets.clear();
        for (const t of snapshotSaturated) this.saturatedTargets.add(t);
        this.pendingLines.length = snapshotPendingLen;
      } else if (this.batchDepth === 0) {
        try {
          this.flushPending();
        } catch (flushErr) {
          this.entries.clear();
          for (const [k, v] of snapshotEntries) this.entries.set(k, v);
          this.saturatedTargets.clear();
          for (const t of snapshotSaturated) this.saturatedTargets.add(t);
          this.pendingLines.length = snapshotPendingLen;
          throw flushErr;
        }
      }
    }
  }

  isUnreadable(): boolean {
    this.ensureLoaded();
    return this.unreadable;
  }

  get(driver: string, targetId: string, nativeSessionId: string): NativePrivacyTombstone | undefined {
    this.ensureLoaded();
    return this.entries.get(buildNativeBindingKey(driver, targetId, nativeSessionId));
  }

  isTargetSaturated(driver: string, targetId: string): boolean {
    this.ensureLoaded();
    if (this.unreadable) return true;
    return this.saturatedTargets.has(buildNativeTargetKey(driver, targetId));
  }

  listDeletedSessionIds(): readonly string[] {
    this.ensureLoaded();
    const ids = new Set<string>();
    for (const entry of this.entries.values()) {
      if (entry.kind === 'deleted_by_user' && entry.sessionId) {
        ids.add(entry.sessionId);
      }
    }
    return [...ids];
  }

  recordSessionTombstones(
    params: {
      readonly sessionId: string;
      readonly role: SessionRole;
      readonly sideChatAccess?: SideChatAccess;
      readonly delegationOwnerId?: string;
      readonly cliWorkspaceScopeId?: string;
      readonly driver?: string;
      readonly targetId?: string;
      readonly nativeSessionId?: string;
      readonly nativeBindings?: readonly NativeSessionBinding[];
      readonly kind: NativeTombstoneKind;
    },
    now = Date.now(),
  ): void {
    this.withBatch(() => {
      const stagedByKey = new Map<
        string,
        {
          readonly driver: string;
          readonly targetId: string;
          readonly nativeId: string;
          readonly kind: NativeTombstoneKind;
        }
      >();

      const collect = (
        driver: string | undefined,
        targetId: string | undefined,
        nativeId: string | undefined,
        overrideKind?: NativeTombstoneKind,
      ): void => {
        const d = driver?.trim();
        const t = targetId?.trim();
        const n = nativeId?.trim();
        if (!d || !t || !n) return;
        const key = buildNativeBindingKey(d, t, n);
        const prevStaged = stagedByKey.get(key);
        const existing = this.entries.get(key);
        const effectiveKind: NativeTombstoneKind =
          existing?.kind === 'delivery_uncertain' ||
          prevStaged?.kind === 'delivery_uncertain' ||
          overrideKind === 'delivery_uncertain' ||
          params.kind === 'delivery_uncertain'
            ? 'delivery_uncertain'
            : (overrideKind ?? params.kind);
        stagedByKey.set(key, { driver: d, targetId: t, nativeId: n, kind: effectiveKind });
      };

      collect(params.driver, params.targetId, params.nativeSessionId);
      if (params.nativeBindings) {
        for (const b of params.nativeBindings) {
          collect(
            b.driver,
            b.targetId,
            b.nativeSessionId,
            b.tombstone === 'delivery_uncertain' ? 'delivery_uncertain' : undefined,
          );
        }
      }

      let mutated = false;
      for (const [key, item] of stagedByKey) {
        const existing = this.entries.get(key);
        if (
          existing &&
          existing.sessionId === params.sessionId &&
          existing.role === params.role &&
          existing.sideChatAccess === params.sideChatAccess &&
          existing.delegationOwnerId === params.delegationOwnerId &&
          existing.cliWorkspaceScopeId === params.cliWorkspaceScopeId &&
          existing.kind === item.kind
        ) {
          continue;
        }
        const nextEntry: NativePrivacyTombstone = {
          key,
          driver: item.driver,
          targetId: item.targetId,
          nativeSessionId: item.nativeId,
          sessionId: params.sessionId,
          role: params.role,
          ...(params.sideChatAccess ? { sideChatAccess: params.sideChatAccess } : {}),
          ...(params.delegationOwnerId ? { delegationOwnerId: params.delegationOwnerId } : {}),
          ...(params.cliWorkspaceScopeId
            ? { cliWorkspaceScopeId: params.cliWorkspaceScopeId }
            : {}),
          kind: item.kind,
          recordedAt: now,
        };
        this.entries.set(key, nextEntry);
        this.enqueueRecord({ op: 'put', entry: nextEntry });
        mutated = true;
      }

      if (mutated) {
        this.enforceCapacity();
      }
    });
  }

  clearTombstoneOnReimport(driver: string, targetId: string, nativeSessionId: string): void {
    this.withBatch(() => {
      const key = buildNativeBindingKey(driver, targetId, nativeSessionId);
      const existing = this.entries.get(key);
      if (!existing || existing.kind === 'delivery_uncertain') return;
      this.entries.delete(key);
      this.enqueueRecord({ op: 'del', key });
    });
  }
}

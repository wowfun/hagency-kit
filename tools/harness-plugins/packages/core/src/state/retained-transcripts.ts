import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DAEMON_STORE_SCHEMA_VERSION } from '../daemon/protocol.js';
import { truncateUtf8Safe } from '../permissions/policy.js';
import { isExactUuid, slicePreservingSurrogates } from '../pure/contracts.js';
import { resolveEffectiveSideChatAccess } from '../pure/principal.js';
import type {
  NativeSessionBinding,
  PermissionTier,
  ResolvedRuntime,
  SessionAttachmentSummary,
  SessionEvent,
  SessionLaunchContext,
  SessionPinnedChoices,
  SessionRole,
  SessionSummary,
  SideChatAccess,
  StopReason,
  TimingProvenance,
  TranscriptTurnRecord,
  TranscriptTurnSegment,
  TurnOrigin,
} from '../types.js';
import { writePrivateFileAtomicSync } from './atomic-file.js';

export const MAX_RETAINED_SESSIONS = 64;
export const MAX_RETAINED_TURNS_PER_SESSION = 64;
export const MAX_RETAINED_TURN_OUTPUT_BYTES = 16 * 1024 * 1024;
export const MAX_TOTAL_RETAINED_DISK_BYTES = 256 * 1024 * 1024;
export const MAX_RETAINED_EVENTS_PER_SESSION = 512;
export const RETAINED_SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
const MAX_HYDRATED_LOG_CACHE = 16;
const MAX_HYDRATED_LOG_CACHE_BYTES = 64 * 1024 * 1024;
const COMPACT_LOG_LINE_THRESHOLD = 160;

export interface PersistedLogicalSessionHeader {
  readonly schemaVersion: typeof DAEMON_STORE_SCHEMA_VERSION;
  readonly sessionId: string;
  readonly ownerConversationId: string;
  readonly authorizedWorkerIds: readonly string[];
  readonly role: SessionRole;
  readonly sideChatAccess?: SideChatAccess;
  readonly name?: string;
  readonly label?: string;
  readonly title?: string;
  readonly pinned?: boolean;
  readonly archived?: boolean;
  readonly revision: number;
  readonly launchContext: SessionLaunchContext;
  readonly reviewLocked: boolean;
  readonly pinnedChoices: SessionPinnedChoices;
  readonly resolvedRuntime?: ResolvedRuntime;
  readonly activeGeneration: number;
  readonly nativeBindings: readonly NativeSessionBinding[];
  readonly nativeSessionId: string;
  readonly transcriptFileUri?: string;
  readonly viewToken?: string;
  readonly state: 'closed' | 'failed';
  readonly inProgress?: boolean;
  readonly turnCount: number;
  readonly latestSeq: number;
  readonly lastTurnId?: string;
  readonly lastSettledSubmission?: {
    readonly scopeKey?: string;
    readonly submissionId: string;
    readonly payloadDigest: string;
    readonly turnId: string;
  };
  readonly pendingDelivery?: {
    readonly turnId: string;
    readonly expiresAt: number;
    readonly waitTokenHash?: string;
    readonly ownerConversationId?: string;
    readonly detachedWake?: boolean;
  };
  readonly lastOutputPreview?: string;
  readonly lastStopReason?: StopReason;
  readonly lastDiagnostic?: string;
  readonly deliveryUncertain?: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface PersistedTurnRecord {
  readonly turnId: string;
  readonly turnNumber: number;
  readonly origin: TurnOrigin;
  readonly agentId: string;
  readonly promptText: string;
  readonly attachments?: readonly SessionAttachmentSummary[];
  readonly permissionTier: PermissionTier;
  readonly model?: string;
  readonly effort?: string;
  readonly startedAt?: number;
  readonly completedAt?: number;
  readonly timingProvenance?: TimingProvenance;
  readonly startedSeq?: number;
  readonly completedSeq?: number;
  readonly inProgress?: boolean;
  readonly stopReason?: StopReason;
  readonly diagnostic?: string;
  readonly autoDeniedCount?: number;
  readonly deliveryUncertain?: boolean;
  readonly closingSegmentId?: string;
  readonly segments?: readonly TranscriptTurnSegment[];
  readonly segmentsComplete?: boolean;
  readonly outputPreview?: string;
  readonly outputText: string;
  readonly outputTotalChars: number;
  readonly outputByteLength: number;
  readonly outputTruncated: boolean;
}

export type SessionLogEntry =
  | { readonly kind: 'turn'; readonly turn: PersistedTurnRecord }
  | { readonly kind: 'events'; readonly events: readonly SessionEvent[] };

interface HydratedSessionLog {
  readonly turnsById: Map<string, PersistedTurnRecord>;
  readonly events: SessionEvent[];
  approxBytes: number;
}

function tryRemoveRoutingStub(transcriptFileUri: string | undefined): void {
  if (!transcriptFileUri?.startsWith('file://')) return;
  try {
    const localPath = fileURLToPath(transcriptFileUri);
    if (/\.extra-agent$/i.test(localPath)) {
      rmSync(localPath, { force: true });
    }
  } catch {}
}

function estimateEventBytes(ev: SessionEvent): number {
  const p = ev.payload;
  switch (p.type) {
    case 'message_segment':
      return 192 + p.text.length * 2;
    case 'tool_call':
      return (
        256 +
        (p.title?.length ?? 0) * 2 +
        (p.inputText?.length ?? 0) * 2 +
        (p.outputSnapshot?.length ?? 0) * 2 +
        (p.outputDelta?.length ?? 0) * 2
      );
    case 'status_note':
      return 160 + p.text.length * 2;
    default:
      return 256;
  }
}

export function coalesceToolSnapshotEvents(events: readonly SessionEvent[]): SessionEvent[] {
  if (events.length <= 1) return [...events];
  const lastSnapshotSeqByTool = new Map<string, number>();
  for (const ev of events) {
    if (
      ev.payload.type === 'tool_call' &&
      ev.payload.status === 'in_progress' &&
      ev.payload.outputDelta === undefined &&
      ev.payload.outputSnapshot !== undefined
    ) {
      const key = `${ev.turnId ?? ''}\0${ev.payload.toolCallId}`;
      lastSnapshotSeqByTool.set(key, ev.seq);
    }
  }
  if (lastSnapshotSeqByTool.size === 0) return [...events];
  return events.filter((ev) => {
    if (
      ev.payload.type === 'tool_call' &&
      ev.payload.status === 'in_progress' &&
      ev.payload.outputDelta === undefined &&
      ev.payload.outputSnapshot !== undefined
    ) {
      const key = `${ev.turnId ?? ''}\0${ev.payload.toolCallId}`;
      const latestSeq = lastSnapshotSeqByTool.get(key);
      if (latestSeq !== undefined && latestSeq > ev.seq) {
        return false;
      }
    }
    return true;
  });
}

function estimateHydratedLogBytes(log: {
  readonly turnsById: ReadonlyMap<string, PersistedTurnRecord>;
  readonly events: readonly SessionEvent[];
}): number {
  let bytes = 0;
  for (const ev of log.events) {
    bytes += estimateEventBytes(ev);
  }
  for (const turn of log.turnsById.values()) {
    bytes +=
      (turn.outputByteLength > 0 ? turn.outputByteLength : turn.outputText.length * 2) +
      turn.promptText.length * 2 +
      256;
  }
  return bytes;
}

export interface RetainedTranscriptStoreHooks {
  isProtectedSession?(sessionId: string): boolean;
  onBeforeEvictHeader?(header: PersistedLogicalSessionHeader): void;
  withEvictionBatch?<T>(fn: () => T): T;
  onRemoveSessionFiles?(sessionId: string): void;
}

export class RetainedTranscriptStore {
  private readonly headers = new Map<string, PersistedLogicalSessionHeader>();
  private readonly lastWrittenHeaderJson = new Map<string, string>();
  private readonly hydratedLogs = new Map<string, HydratedSessionLog>();
  private readonly logLineCounts = new Map<string, number>();
  private readonly sessionDiskBytes = new Map<string, number>();
  private totalRetainedDiskBytes = 0;
  private totalHydratedBytes = 0;
  private loaded = false;

  constructor(
    private readonly transcriptsDir: string,
    private readonly hooks?: RetainedTranscriptStoreHooks,
  ) {}

  private runWithEvictionBatch<T>(fn: () => T): T {
    return this.hooks?.withEvictionBatch ? this.hooks.withEvictionBatch(fn) : fn();
  }

  private isProtected(sessionId: string): boolean {
    return Boolean(this.hooks?.isProtectedSession?.(sessionId));
  }

  private evictVictims(victims: readonly PersistedLogicalSessionHeader[]): void {
    if (victims.length === 0) return;
    // Commit durable privacy tombstones as one atomic batch BEFORE removing any session files.
    // If the tombstone journal fails to flush, the exception aborts deletion so ownership headers remain intact.
    this.runWithEvictionBatch(() => {
      for (const victim of victims) {
        this.hooks?.onBeforeEvictHeader?.(victim);
      }
    });
    for (const victim of victims) {
      this.removeSessionFiles(victim.sessionId, victim.transcriptFileUri);
    }
  }

  private ensureLoaded(now = Date.now()): void {
    if (this.loaded) return;
    this.loaded = true;
    let entries: string[];
    try {
      entries = readdirSync(this.transcriptsDir);
    } catch {
      return;
    }

    const expiredVictims: PersistedLogicalSessionHeader[] = [];
    for (const dirName of entries) {
      if (!isExactUuid(dirName)) continue;
      const headerPath = join(this.transcriptsDir, dirName, 'session.json');
      try {
        const rawJson = readFileSync(headerPath, 'utf8');
        const parsed = JSON.parse(rawJson) as PersistedLogicalSessionHeader;
        if (
          parsed &&
          parsed.schemaVersion === DAEMON_STORE_SCHEMA_VERSION &&
          parsed.sessionId === dirName
        ) {
          if (now - parsed.updatedAt > RETAINED_SESSION_TTL_MS && !this.isProtected(dirName)) {
            expiredVictims.push(parsed);
          } else {
            this.headers.set(dirName, parsed);
            this.lastWrittenHeaderJson.set(dirName, rawJson.trimEnd());
            let approxDisk = Buffer.byteLength(rawJson, 'utf8');
            try {
              approxDisk += statSync(join(this.transcriptsDir, dirName, 'log.jsonl')).size;
            } catch {}
            this.setSessionDiskBytes(dirName, approxDisk);
          }
        }
      } catch {
        // Ignore unreadable or partially removed directory
      }
    }
    if (expiredVictims.length > 0) {
      try {
        this.evictVictims(expiredVictims);
      } catch {
        // Retain headers in memory if tombstone commit failed so privacy is preserved
        for (const v of expiredVictims) {
          this.headers.set(v.sessionId, v);
        }
      }
    }
    this.enforceMaxRetainedSessions();
  }

  private sessionDir(sessionId: string): string {
    return join(this.transcriptsDir, sessionId);
  }

  private evictHeaderAndFiles(header: PersistedLogicalSessionHeader): void {
    this.evictVictims([header]);
  }

  private dropHydratedCacheEntry(sessionId: string): void {
    const prev = this.hydratedLogs.get(sessionId);
    if (prev) {
      this.totalHydratedBytes = Math.max(0, this.totalHydratedBytes - prev.approxBytes);
      this.hydratedLogs.delete(sessionId);
    }
  }

  private enforceHydratedCacheBudget(pinnedSessionId?: string): void {
    while (
      this.hydratedLogs.size > MAX_HYDRATED_LOG_CACHE ||
      (this.totalHydratedBytes > MAX_HYDRATED_LOG_CACHE_BYTES && this.hydratedLogs.size > 1)
    ) {
      let victimKey: string | undefined;
      for (const k of this.hydratedLogs.keys()) {
        if (k !== pinnedSessionId) {
          victimKey = k;
          break;
        }
      }
      if (!victimKey) break;
      this.dropHydratedCacheEntry(victimKey);
    }
  }

  private setSessionDiskBytes(sessionId: string, nextBytes: number): void {
    const prev = this.sessionDiskBytes.get(sessionId) ?? 0;
    this.totalRetainedDiskBytes = Math.max(0, this.totalRetainedDiskBytes - prev) + nextBytes;
    this.sessionDiskBytes.set(sessionId, nextBytes);
  }

  private removeSessionFiles(sessionId: string, transcriptFileUri?: string): void {
    this.headers.delete(sessionId);
    this.lastWrittenHeaderJson.delete(sessionId);
    this.logLineCounts.delete(sessionId);
    const prevDisk = this.sessionDiskBytes.get(sessionId) ?? 0;
    if (prevDisk > 0) {
      this.totalRetainedDiskBytes = Math.max(0, this.totalRetainedDiskBytes - prevDisk);
    }
    this.sessionDiskBytes.delete(sessionId);
    this.dropHydratedCacheEntry(sessionId);
    tryRemoveRoutingStub(transcriptFileUri);
    try {
      rmSync(this.sessionDir(sessionId), { recursive: true, force: true });
    } catch {}
    try {
      this.hooks?.onRemoveSessionFiles?.(sessionId);
    } catch {}
  }

  private enforceMaxRetainedSessions(protectedSessionId?: string): void {
    if (
      this.headers.size <= MAX_RETAINED_SESSIONS &&
      this.totalRetainedDiskBytes <= MAX_TOTAL_RETAINED_DISK_BYTES
    ) {
      return;
    }
    const sorted = [...this.headers.values()].sort((a, b) => a.updatedAt - b.updatedAt);
    const pinnedFallback: PersistedLogicalSessionHeader[] = [];
    const victims: PersistedLogicalSessionHeader[] = [];
    let projectedCount = this.headers.size;
    let projectedBytes = this.totalRetainedDiskBytes;

    for (let i = 0; i < sorted.length; i += 1) {
      if (
        projectedCount <= MAX_RETAINED_SESSIONS &&
        (projectedBytes <= MAX_TOTAL_RETAINED_DISK_BYTES || projectedCount <= 1)
      ) {
        break;
      }
      const victim = sorted[i]!;
      if (victim.sessionId === protectedSessionId || this.isProtected(victim.sessionId)) {
        continue;
      }
      if (victim.pinned) {
        pinnedFallback.push(victim);
        continue;
      }
      victims.push(victim);
      projectedCount -= 1;
      projectedBytes = Math.max(0, projectedBytes - (this.sessionDiskBytes.get(victim.sessionId) ?? 0));
    }
    for (let i = 0; i < pinnedFallback.length; i += 1) {
      if (
        projectedCount <= MAX_RETAINED_SESSIONS &&
        (projectedBytes <= MAX_TOTAL_RETAINED_DISK_BYTES || projectedCount <= 1)
      ) {
        break;
      }
      const victim = pinnedFallback[i]!;
      victims.push(victim);
      projectedCount -= 1;
      projectedBytes = Math.max(0, projectedBytes - (this.sessionDiskBytes.get(victim.sessionId) ?? 0));
    }
    if (victims.length > 0) {
      this.evictVictims(victims);
    }
  }

  reapExpired(now = Date.now()): void {
    this.ensureLoaded(now);
    const victims: PersistedLogicalSessionHeader[] = [];
    for (const header of this.headers.values()) {
      if (now - header.updatedAt > RETAINED_SESSION_TTL_MS && !this.isProtected(header.sessionId)) {
        victims.push(header);
      }
    }
    if (victims.length > 0) {
      this.evictVictims(victims);
    }
  }

  writeSessionHeader(header: PersistedLogicalSessionHeader): void {
    this.ensureLoaded();
    const serialized = JSON.stringify(header);
    if (this.lastWrittenHeaderJson.get(header.sessionId) === serialized) {
      this.headers.set(header.sessionId, header);
      return;
    }
    const headerPath = join(this.sessionDir(header.sessionId), 'session.json');
    writePrivateFileAtomicSync(headerPath, `${serialized}\n`);
    const prevHeaderJson = this.lastWrittenHeaderJson.get(header.sessionId);
    const prevHeaderBytes = prevHeaderJson ? Buffer.byteLength(prevHeaderJson, 'utf8') : 0;
    const nextHeaderBytes = Buffer.byteLength(serialized, 'utf8');
    const prevSessionBytes = this.sessionDiskBytes.get(header.sessionId) ?? 0;
    this.setSessionDiskBytes(
      header.sessionId,
      Math.max(0, prevSessionBytes - prevHeaderBytes) + nextHeaderBytes,
    );
    this.lastWrittenHeaderJson.set(header.sessionId, serialized);
    this.headers.set(header.sessionId, header);
    try {
      this.enforceMaxRetainedSessions(header.sessionId);
    } catch {
      // Never fail a live session header write if an unrelated background eviction tombstone write fails
    }
  }

  private compactSessionLog(sessionId: string, hydrated: HydratedSessionLog): void {
    const logPath = join(this.sessionDir(sessionId), 'log.jsonl');
    const orderedTurns = [...hydrated.turnsById.values()].sort(
      (a, b) => a.turnNumber - b.turnNumber,
    );
    const lines: string[] = [];
    for (const turn of orderedTurns) {
      lines.push(JSON.stringify({ kind: 'turn', turn }));
    }
    if (hydrated.events.length > 0) {
      lines.push(JSON.stringify({ kind: 'events', events: hydrated.events }));
    }
    try {
      const payload = lines.length > 0 ? `${lines.join('\n')}\n` : '';
      writePrivateFileAtomicSync(logPath, payload);
      this.logLineCounts.set(sessionId, lines.length);
      const headerJson = this.lastWrittenHeaderJson.get(sessionId);
      const headerBytes = headerJson ? Buffer.byteLength(headerJson, 'utf8') : 0;
      this.setSessionDiskBytes(sessionId, headerBytes + Buffer.byteLength(payload, 'utf8'));
    } catch {
      // Keep existing append-only log if atomic compaction fails
    }
  }

  appendLogEntries(sessionId: string, entries: readonly SessionLogEntry[]): void {
    if (entries.length === 0) return;
    this.ensureLoaded();
    const dir = this.sessionDir(sessionId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const logPath = join(dir, 'log.jsonl');

    const lines: string[] = [];
    const cached = this.hydratedLogs.get(sessionId);
    for (const entry of entries) {
      if (entry.kind === 'turn') {
        const alreadyBounded =
          !entry.turn.outputTruncated &&
          entry.turn.outputByteLength >= 0 &&
          entry.turn.outputByteLength <= MAX_RETAINED_TURN_OUTPUT_BYTES &&
          (entry.turn.outputText.length * 3 <= MAX_RETAINED_TURN_OUTPUT_BYTES ||
            entry.turn.outputByteLength > 0);
        const normalizedTurn: PersistedTurnRecord = alreadyBounded
          ? entry.turn
          : (() => {
              const bounded = truncateUtf8Safe(
                entry.turn.outputText,
                MAX_RETAINED_TURN_OUTPUT_BYTES,
              );
              const clampedSegments = entry.turn.segments
                ?.filter((seg) => seg.byteOffset < bounded.byteLength && seg.charOffset < bounded.slice.length)
                .map((seg) => ({
                  ...seg,
                  charLength: Math.min(seg.charLength, bounded.slice.length - seg.charOffset),
                  byteLength: Math.min(seg.byteLength, bounded.byteLength - seg.byteOffset),
                }));
              return {
                ...entry.turn,
                outputText: bounded.slice,
                outputByteLength: bounded.byteLength,
                outputTruncated: entry.turn.outputTruncated || bounded.truncated,
                ...(clampedSegments !== undefined ? { segments: clampedSegments } : {}),
              };
            })();
        lines.push(JSON.stringify({ kind: 'turn', turn: normalizedTurn }));
        if (cached) {
          cached.turnsById.set(normalizedTurn.turnId, normalizedTurn);
          this.pruneHydratedTurns(cached);
        }
      } else if (entry.events.length > 0) {
        const nonDeltaEvents = coalesceToolSnapshotEvents(
          entry.events
            .filter(
              (e) =>
                !(e.payload.type === 'message_segment' && e.payload.role === 'assistant'),
            )
            .map((e) =>
              e.payload.type === 'message_segment' &&
              e.payload.role === 'thought' &&
              e.payload.text.length > 32_768
                ? {
                    ...e,
                    payload: {
                      ...e.payload,
                      text: slicePreservingSurrogates(e.payload.text, 0, 32_768),
                    },
                  }
                : e,
            ),
        );
        if (nonDeltaEvents.length > 0) {
          lines.push(JSON.stringify({ kind: 'events', events: nonDeltaEvents }));
          if (cached) {
            const merged = coalesceToolSnapshotEvents([...cached.events, ...nonDeltaEvents]);
            cached.events.splice(
              0,
              cached.events.length,
              ...merged.slice(Math.max(0, merged.length - MAX_RETAINED_EVENTS_PER_SESSION)),
            );
          }
        }
      }
    }
    if (lines.length === 0) return;

    if (cached) {
      this.totalHydratedBytes = Math.max(0, this.totalHydratedBytes - cached.approxBytes);
      cached.approxBytes = estimateHydratedLogBytes(cached);
      this.totalHydratedBytes += cached.approxBytes;
      this.enforceHydratedCacheBudget(sessionId);
    }

    const chunk = `${lines.join('\n')}\n`;
    appendFileSync(logPath, chunk, { encoding: 'utf8', mode: 0o600 });
    const nextSessionBytes =
      (this.sessionDiskBytes.get(sessionId) ?? 0) + Buffer.byteLength(chunk, 'utf8');
    this.setSessionDiskBytes(sessionId, nextSessionBytes);
    const nextLineCount = (this.logLineCounts.get(sessionId) ?? 0) + lines.length;
    this.logLineCounts.set(sessionId, nextLineCount);
    if (nextLineCount > COMPACT_LOG_LINE_THRESHOLD || nextSessionBytes > 4 * 1024 * 1024) {
      const targetHydrated = cached ?? this.loadHydratedLog(sessionId);
      this.compactSessionLog(sessionId, targetHydrated);
    }
    try {
      this.enforceMaxRetainedSessions(sessionId);
    } catch {
      // Never fail a live session log append if an unrelated background eviction tombstone write fails
    }
  }

  private pruneHydratedTurns(hydrated: HydratedSessionLog): void {
    const excess = hydrated.turnsById.size - MAX_RETAINED_TURNS_PER_SESSION;
    if (excess <= 0) return;
    const ordered = [...hydrated.turnsById.values()].sort((a, b) => a.turnNumber - b.turnNumber);
    for (let i = 0; i < excess; i += 1) {
      hydrated.turnsById.delete(ordered[i]!.turnId);
    }
  }

  private loadHydratedLog(sessionId: string): HydratedSessionLog {
    const existing = this.hydratedLogs.get(sessionId);
    if (existing) {
      this.hydratedLogs.delete(sessionId);
      this.hydratedLogs.set(sessionId, existing);
      return existing;
    }

    const turnsById = new Map<string, PersistedTurnRecord>();
    const events: SessionEvent[] = [];
    const seenSeqs = new Set<number>();
    const logPath = join(this.sessionDir(sessionId), 'log.jsonl');
    let rawLineCount = 0;

    try {
      const raw = readFileSync(logPath, 'utf8');
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        rawLineCount += 1;
        try {
          const parsed = JSON.parse(trimmed) as SessionLogEntry;
          if (parsed.kind === 'turn' && parsed.turn?.turnId) {
            turnsById.set(parsed.turn.turnId, parsed.turn);
          } else if (parsed.kind === 'events' && Array.isArray(parsed.events)) {
            for (const ev of parsed.events) {
              if (typeof ev?.seq === 'number' && !seenSeqs.has(ev.seq)) {
                seenSeqs.add(ev.seq);
                events.push(ev);
              }
            }
          }
        } catch {
          // Tolerate trailing partial line after sudden crash
        }
      }
    } catch {}

    events.sort((a, b) => a.seq - b.seq);
    const coalesced = coalesceToolSnapshotEvents(events);
    const boundedEvents =
      coalesced.length > MAX_RETAINED_EVENTS_PER_SESSION
        ? coalesced.slice(coalesced.length - MAX_RETAINED_EVENTS_PER_SESSION)
        : coalesced;
    const hydrated: HydratedSessionLog = { turnsById, events: boundedEvents, approxBytes: 0 };
    this.pruneHydratedTurns(hydrated);
    hydrated.approxBytes = estimateHydratedLogBytes(hydrated);
    this.logLineCounts.set(sessionId, rawLineCount);
    if (rawLineCount > COMPACT_LOG_LINE_THRESHOLD) {
      this.compactSessionLog(sessionId, hydrated);
    }

    this.hydratedLogs.set(sessionId, hydrated);
    this.totalHydratedBytes += hydrated.approxBytes;
    this.enforceHydratedCacheBudget(sessionId);
    return hydrated;
  }

  getHeader(sessionId: string, now = Date.now()): PersistedLogicalSessionHeader | undefined {
    this.ensureLoaded(now);
    const header = this.headers.get(sessionId);
    if (!header) return undefined;
    if (now - header.updatedAt > RETAINED_SESSION_TTL_MS && !this.isProtected(sessionId)) {
      this.evictHeaderAndFiles(header);
      return undefined;
    }
    return header;
  }

  findBySettledSubmission(
    scopeKey: string,
    submissionId: string,
    now = Date.now(),
  ): PersistedLogicalSessionHeader | undefined {
    this.ensureLoaded(now);
    let best: PersistedLogicalSessionHeader | undefined;
    for (const header of this.headers.values()) {
      const settled = header.lastSettledSubmission;
      if (!settled || settled.submissionId !== submissionId) continue;
      if (settled.scopeKey && settled.scopeKey !== scopeKey) continue;
      if (now - header.updatedAt > RETAINED_SESSION_TTL_MS && !this.isProtected(header.sessionId)) {
        continue;
      }
      if (!best || header.updatedAt > best.updatedAt) {
        best = header;
      }
    }
    return best;
  }

  findByAlias(
    ownerConversationId: string,
    role: SessionRole,
    aliasName: string,
    now = Date.now(),
  ): PersistedLogicalSessionHeader | undefined {
    this.ensureLoaded(now);
    let best: PersistedLogicalSessionHeader | undefined;
    for (const header of this.headers.values()) {
      if (
        header.ownerConversationId === ownerConversationId &&
        header.role === role &&
        header.name === aliasName &&
        now - header.updatedAt <= RETAINED_SESSION_TTL_MS
      ) {
        if (!best || header.updatedAt > best.updatedAt) {
          best = header;
        }
      }
    }
    return best;
  }

  listHeaders(now = Date.now()): readonly PersistedLogicalSessionHeader[] {
    this.ensureLoaded(now);
    const out: PersistedLogicalSessionHeader[] = [];
    const expired: PersistedLogicalSessionHeader[] = [];
    for (const header of this.headers.values()) {
      if (now - header.updatedAt > RETAINED_SESSION_TTL_MS && !this.isProtected(header.sessionId)) {
        expired.push(header);
        continue;
      }
      out.push(header);
    }
    if (expired.length > 0) {
      try {
        this.evictVictims(expired);
      } catch {
        // Keep headers visible rather than dropping privacy metadata if tombstone journal fails
        out.push(...expired);
      }
    }
    return out;
  }

  getTurn(sessionId: string, turnId: string | undefined, now = Date.now()): PersistedTurnRecord | undefined {
    if (!this.getHeader(sessionId, now)) return undefined;
    const hydrated = this.loadHydratedLog(sessionId);
    if (turnId) return hydrated.turnsById.get(turnId);
    let latest: PersistedTurnRecord | undefined;
    for (const t of hydrated.turnsById.values()) {
      if (!latest || t.turnNumber > latest.turnNumber) latest = t;
    }
    return latest;
  }

  readTurns(sessionId: string, now = Date.now()): readonly PersistedTurnRecord[] {
    if (!this.getHeader(sessionId, now)) return [];
    const hydrated = this.loadHydratedLog(sessionId);
    return [...hydrated.turnsById.values()].sort((a, b) => a.turnNumber - b.turnNumber);
  }

  readEvents(sessionId: string, afterSeq = 0, now = Date.now()): readonly SessionEvent[] {
    if (!this.getHeader(sessionId, now)) return [];
    const hydrated = this.loadHydratedLog(sessionId);
    return afterSeq <= 0
      ? [...hydrated.events]
      : hydrated.events.filter((e) => e.seq > afterSeq);
  }

  readTurnOutputSlice(
    sessionId: string,
    turnId: string | undefined,
    offset = 0,
    limit = 200_000,
    now = Date.now(),
  ):
    | {
        readonly turnId: string;
        readonly slice: string;
        readonly offset: number;
        readonly totalChars: number;
        readonly totalBytes: number;
        readonly hasMore: boolean;
      }
    | undefined {
    const target = this.getTurn(sessionId, turnId, now);
    if (!target) return undefined;
    const safeOffset = Math.max(0, Math.floor(offset));
    const safeLimit = Math.max(1, Math.min(512_000, Math.floor(limit)));
    const slice = slicePreservingSurrogates(target.outputText, safeOffset, safeLimit);
    const nextOffset = safeOffset + slice.length;
    return {
      turnId: target.turnId,
      slice,
      offset: safeOffset,
      totalChars: target.outputText.length,
      totalBytes: target.outputByteLength,
      hasMore: nextOffset < target.outputText.length || target.outputTruncated,
    };
  }

  readTurnOutputBytesSlice(
    sessionId: string,
    turnId: string,
    byteOffset = 0,
    maxBytes = 32 * 1024,
    now = Date.now(),
  ):
    | {
        readonly turnId: string;
        readonly slice: string;
        readonly offset: number;
        readonly byteOffset: number;
        readonly nextByteOffset: number;
        readonly totalBytes: number;
        readonly totalChars: number;
        readonly truncated: boolean;
      }
    | undefined {
    const target = this.getTurn(sessionId, turnId, now);
    if (!target) return undefined;
    return sliceTurnRecordUtf8ByByteOffset(target, byteOffset, maxBytes);
  }

  deleteSession(sessionId: string): boolean {
    this.ensureLoaded();
    const header = this.headers.get(sessionId);
    const dirExists = existsSync(this.sessionDir(sessionId));
    if (!header && !dirExists) return false;
    this.removeSessionFiles(sessionId, header?.transcriptFileUri);
    return true;
  }

  toSessionSummary(
    header: PersistedLogicalSessionHeader,
    supportsDriverColdResume: boolean,
  ): SessionSummary {
    const latestBinding = header.nativeBindings.at(-1);
    const effectiveSideChatAccess = resolveEffectiveSideChatAccess(
      header.role,
      header.sideChatAccess,
    );
    const canColdReopen =
      header.role === 'side_chat' ||
      Boolean(
        supportsDriverColdResume &&
          header.nativeSessionId &&
          !latestBinding?.tombstone &&
          (header.state === 'closed' || header.turnCount >= 1),
      );
    return {
      sessionId: header.sessionId,
      role: header.role,
      ...(effectiveSideChatAccess ? { sideChatAccess: effectiveSideChatAccess } : {}),
      ...(header.name ? { name: header.name } : {}),
      ...(header.title ? { title: header.title } : {}),
      ...(header.label ? { label: header.label } : {}),
      ...(header.pinned ? { pinned: true } : {}),
      ...(header.archived ? { archived: true } : {}),
      revision: header.revision,
      agentId: header.pinnedChoices.agentId,
      driver: header.pinnedChoices.driver,
      targetId: header.pinnedChoices.targetId,
      nativeSessionId: header.nativeSessionId,
      activeGeneration: header.activeGeneration,
      nativeBindings: header.nativeBindings,
      ...(header.resolvedRuntime ? { resolvedRuntime: header.resolvedRuntime } : {}),
      cwd: header.launchContext.cwd,
      ...(header.launchContext.additionalDirectories.length > 0
        ? { additionalDirectories: header.launchContext.additionalDirectories }
        : {}),
      reviewLocked: header.reviewLocked,
      permissionTier: header.reviewLocked
        ? 'read-only'
        : header.pinnedChoices.requestedPermissionTier,
      ...(header.pinnedChoices.model ? { model: header.pinnedChoices.model } : {}),
      ...(header.pinnedChoices.effort ? { effort: header.pinnedChoices.effort } : {}),
      ownerConversationId: header.ownerConversationId,
      ...(header.role === 'subagent'
        ? { delegationOwnerId: header.ownerConversationId }
        : { originConversationId: header.ownerConversationId }),
      ...(header.lastTurnId ? { lastTurnId: header.lastTurnId } : {}),
      ...(header.transcriptFileUri ? { transcriptFileUri: header.transcriptFileUri } : {}),
      state: header.state,
      canSend: canColdReopen,
      capabilities: {
        steer: false,
        resume: canColdReopen,
      },
      turnCount: header.turnCount,
      latestSeq: header.latestSeq,
      pendingRequestCount: 0,
      ...(header.lastOutputPreview ? { lastOutputPreview: header.lastOutputPreview } : {}),
      ...(header.lastStopReason ? { lastStopReason: header.lastStopReason } : {}),
      ...(header.lastDiagnostic ? { lastDiagnostic: header.lastDiagnostic } : {}),
      ...(header.deliveryUncertain ? { deliveryUncertain: true } : {}),
      createdAt: header.createdAt,
      updatedAt: header.updatedAt,
    };
  }
}

export function readRetainedTurnRecord(
  transcriptsDir: string,
  sessionId: string,
  turnId?: string,
): PersistedTurnRecord | undefined {
  if (!isExactUuid(sessionId)) return undefined;
  const logPath = join(transcriptsDir, sessionId, 'log.jsonl');
  let raw: string;
  try {
    raw = readFileSync(logPath, 'utf8');
  } catch {
    return undefined;
  }
  let matched: PersistedTurnRecord | undefined;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as SessionLogEntry;
      if (parsed.kind === 'turn' && parsed.turn?.turnId) {
        if (turnId) {
          if (parsed.turn.turnId === turnId) {
            matched = parsed.turn;
          }
        } else if (!matched || parsed.turn.turnNumber >= matched.turnNumber) {
          matched = parsed.turn;
        }
      }
    } catch {
      // Ignore trailing partial line
    }
  }
  return matched;
}

const settledTurnUtf8Cache = new WeakMap<PersistedTurnRecord, Buffer>();

export function getCachedSettledTurnUtf8Buffer(turn: PersistedTurnRecord): Buffer | undefined {
  if (turn.completedAt === undefined && turn.stopReason === undefined) {
    return undefined;
  }
  let buf = settledTurnUtf8Cache.get(turn);
  if (!buf) {
    buf = Buffer.from(turn.outputText, 'utf8');
    settledTurnUtf8Cache.set(turn, buf);
  }
  return buf;
}

export function sliceTurnRecordUtf8ByByteOffset(
  turn: PersistedTurnRecord,
  rawByteOffset: number,
  maxBytes: number,
): {
  readonly turnId: string;
  readonly slice: string;
  readonly offset: number;
  readonly byteOffset: number;
  readonly nextByteOffset: number;
  readonly totalBytes: number;
  readonly totalChars: number;
  readonly truncated: boolean;
} {
  const cachedBuf = getCachedSettledTurnUtf8Buffer(turn);
  return sliceUtf8ByByteOffset(
    turn.outputText,
    turn.turnId,
    rawByteOffset,
    maxBytes,
    cachedBuf,
  );
}

export function sliceUtf8ByByteOffset(
  fullText: string,
  turnId: string,
  rawByteOffset: number,
  maxBytes: number,
  preencodedBuf?: Buffer,
): {
  readonly turnId: string;
  readonly slice: string;
  readonly offset: number;
  readonly byteOffset: number;
  readonly nextByteOffset: number;
  readonly totalBytes: number;
  readonly totalChars: number;
  readonly truncated: boolean;
} {
  const buf = preencodedBuf ?? Buffer.from(fullText, 'utf8');
  const totalBytes = buf.byteLength;
  let start = Math.max(0, Math.min(totalBytes, Math.floor(rawByteOffset)));
  while (start < totalBytes && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  const cap = Math.max(1, Math.floor(maxBytes));
  let end = Math.min(totalBytes, start + cap);
  while (end > start && end < totalBytes && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  const slice = buf.subarray(start, end).toString('utf8');
  const prefixChars = start === 0 ? 0 : buf.subarray(0, start).toString('utf8').length;
  return {
    turnId,
    slice,
    offset: prefixChars,
    byteOffset: start,
    nextByteOffset: end,
    totalBytes,
    totalChars: fullText.length,
    truncated: end < totalBytes,
  };
}

export function toInlineTranscriptTurnRecord(
  turn: PersistedTurnRecord,
  inlineByteCap = 32 * 1024,
): TranscriptTurnRecord {
  const fitsWithoutSlice =
    turn.outputText.length * 3 <= inlineByteCap ||
    (turn.outputByteLength > 0 && turn.outputByteLength <= inlineByteCap);
  const byteSliced = fitsWithoutSlice
    ? undefined
    : sliceTurnRecordUtf8ByByteOffset(turn, 0, inlineByteCap);
  const isTruncated = Boolean(turn.outputTruncated || byteSliced?.truncated);
  const boundedPrompt =
    turn.promptText.length * 3 <= inlineByteCap
      ? turn.promptText
      : (() => {
          const p = truncateUtf8Safe(turn.promptText, inlineByteCap);
          return p.truncated ? `${p.slice}…` : p.slice;
        })();
  return {
    turnId: turn.turnId,
    turnNumber: turn.turnNumber,
    origin: turn.origin,
    agentId: turn.agentId,
    promptText: boundedPrompt,
    ...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
    permissionTier: turn.permissionTier,
    ...(turn.model ? { model: turn.model } : {}),
    ...(turn.effort ? { effort: turn.effort } : {}),
    ...(turn.startedAt !== undefined ? { startedAt: turn.startedAt } : {}),
    ...(turn.completedAt !== undefined ? { completedAt: turn.completedAt } : {}),
    ...(turn.timingProvenance ? { timingProvenance: turn.timingProvenance } : {}),
    ...(turn.stopReason ? { stopReason: turn.stopReason } : {}),
    ...(turn.diagnostic ? { diagnostic: turn.diagnostic } : {}),
    ...(turn.autoDeniedCount ? { autoDeniedCount: turn.autoDeniedCount } : {}),
    ...(turn.deliveryUncertain ? { deliveryUncertain: true } : {}),
    ...(turn.closingSegmentId ? { closingSegmentId: turn.closingSegmentId } : {}),
    ...(turn.segments !== undefined ? { segments: turn.segments } : {}),
    ...(turn.segmentsComplete !== undefined ? { segmentsComplete: turn.segmentsComplete } : {}),
    ...(turn.outputPreview ? { outputPreview: turn.outputPreview } : {}),
    outputText: byteSliced ? byteSliced.slice : turn.outputText,
    outputTotalChars: turn.outputTotalChars,
    outputByteLength: turn.outputByteLength,
    ...(isTruncated
      ? {
          outputNextByteOffset: byteSliced ? byteSliced.nextByteOffset : turn.outputByteLength,
          outputTruncated: true,
        }
      : {}),
  };
}

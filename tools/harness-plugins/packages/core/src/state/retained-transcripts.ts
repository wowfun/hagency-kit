import { timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeAtomicPrivateJsonFile } from '../config.js';
import { tightenWindowsPrivateDirAcl } from '../daemon/protocol.js';
import { truncateUtf8Safe } from '../permissions/policy.js';
import {
  isExactUuid,
  parseRoutingStubInfo,
  parseSessionIdFromStubOrUri,
} from '../pure/contracts.js';
import type {
  PendingActionRequest,
  PermissionTier,
  ReadTranscriptRequestOptions,
  ReadTranscriptResult,
  ResolvedRuntime,
  SessionEvent,
  SessionState,
  SessionSummary,
  StopReason,
  TranscriptTurnRecord,
} from '../types.js';

export { parseRoutingStubInfo, parseSessionIdFromStubOrUri };

export const MAX_RETAINED_TURN_OUTPUT_BYTES = 2 * 1024 * 1024;
export const MAX_RETAINED_EVENTS_BYTES = 512 * 1024;
export const MAX_RETAINED_TURNS_PER_SESSION = 64;
export const MAX_RETAINED_BYTES_PER_SESSION = 16 * 1024 * 1024;
export const MAX_RETAINED_CLOSED_SESSIONS = 64;
export const MAX_RETAINED_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_INLINE_TRANSCRIPT_TURN_OUTPUT_BYTES = 64 * 1024;
export const DEFAULT_TRANSCRIPT_TURNS_LIMIT = 24;
export const RETAINED_TTL_MS = 7 * 24 * 60 * 60_000;

const SAFE_TOKEN_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;
const GAP_MARKER_ESTIMATED_BYTES = 112;
const PRUNE_IDLE_RECHECK_MS = 60_000;

function assertSafePathToken(val: string, label: string): string {
  if (!SAFE_TOKEN_PATTERN.test(val)) {
    throw new Error(`Invalid ${label} "${val}"`);
  }
  return val;
}

export interface RetainedSessionRecord {
  readonly version: 1;
  readonly sessionId: string;
  readonly name?: string;
  readonly ownerConversationId?: string;
  readonly authorizedWorkerIds?: readonly string[];
  readonly driver: string;
  readonly targetId: string;
  readonly nativeSessionId: string;
  readonly resolvedRuntime?: ResolvedRuntime;
  readonly cwd: string;
  readonly additionalDirectories?: readonly string[];
  readonly permissionTier: PermissionTier;
  readonly model?: string;
  readonly effort?: string;
  readonly label?: string;
  readonly activeTurnId?: string;
  readonly lastTurnId?: string;
  readonly transcriptFileUri?: string;
  readonly state: SessionState;
  readonly turnCount: number;
  readonly latestSeq: number;
  readonly lastOutputPreview?: string;
  readonly lastStopReason?: StopReason;
  readonly lastDiagnostic?: string;
  readonly historyEpoch?: number;
  readonly needsConversationWake?: boolean;
  readonly viewToken?: string;
  readonly waitToken?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt?: number;
}

type PersistedTurnMeta = Omit<TranscriptTurnRecord, 'outputText'>;

interface EvictedMeta {
  readonly ownerConversationId?: string;
  readonly authorizedWorkerIds?: readonly string[];
  readonly viewToken?: string;
  readonly waitToken?: string;
  readonly driver: string;
  readonly evictedAt: number;
}

export function matchesCapabilityToken(
  provided: string | undefined,
  expected: string | undefined,
): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function isAuthorizedSessionPrincipal(params: {
  readonly ownerConversationId?: string;
  readonly authorizedWorkerIds?: Iterable<string>;
  readonly callerOwnerId?: string;
  readonly capabilityToken?: string;
  readonly expectedToken?: string;
}): boolean {
  if (params.callerOwnerId !== undefined) {
    if (params.ownerConversationId === params.callerOwnerId) {
      return true;
    }
    if (params.authorizedWorkerIds) {
      for (const workerId of params.authorizedWorkerIds) {
        if (workerId === params.callerOwnerId) return true;
      }
    }
    return false;
  }
  if (params.capabilityToken !== undefined) {
    return matchesCapabilityToken(params.capabilityToken, params.expectedToken);
  }
  return params.ownerConversationId === undefined;
}

interface IndexedRetainedSession {
  record?: RetainedSessionRecord;
  approxBytes: number;
  updatedAt: number;
  turnBytes: Map<string, number>;
  turnsBytesTotal: number;
  eventsBytes: number;
  recordBytes: number;
}

export interface RoutingStubPayload {
  readonly version: 1;
  readonly sessionId: string;
  readonly driver: string;
  readonly viewToken?: string;
}

const tightenedStubDirs = new Set<string>();
const lastStubDirPruneAt = new Map<string, number>();
const STUB_PRUNE_INTERVAL_MS = 5 * 60_000;

/**
 * Writes a tiny (`<= 256 B`) UUID-keyed routing stub (`session-<uuid>.<driver>-subagent`)
 * for Antigravity `fileView` MCP App activation, embedding a session-scoped `viewToken`
 * inside the private `0600` file. Opportunistically prunes stale `.subagent` stubs older
 * than `RETAINED_TTL_MS` (`7d`). Treated strictly as untrusted input on read.
 */
export function writeSessionRoutingStub(params: {
  readonly baseDir: string;
  readonly sessionId: string;
  readonly driver: string;
  readonly viewToken?: string;
}): { readonly filePath: string; readonly fileUri: string } {
  const safeSessionId = assertSafePathToken(params.sessionId, 'sessionId');
  const safeDriver = assertSafePathToken(params.driver, 'driver');
  const safeViewToken = params.viewToken
    ? assertSafePathToken(params.viewToken, 'viewToken')
    : undefined;
  const sessionsDir = join(resolve(params.baseDir), 'sessions');
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  if (!tightenedStubDirs.has(sessionsDir)) {
    tightenedStubDirs.add(sessionsDir);
    if (process.platform === 'win32') {
      tightenWindowsPrivateDirAcl(sessionsDir);
    } else {
      try {
        chmodSync(sessionsDir, 0o700);
      } catch {}
    }
  }

  const now = Date.now();
  if (now - (lastStubDirPruneAt.get(sessionsDir) ?? 0) > STUB_PRUNE_INTERVAL_MS) {
    lastStubDirPruneAt.set(sessionsDir, now);
    try {
      for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !/-subagent$/i.test(entry.name)) continue;
        const p = join(sessionsDir, entry.name);
        try {
          if (now - statSync(p).mtimeMs > RETAINED_TTL_MS) {
            rmSync(p, { force: true });
          }
        } catch {}
      }
    } catch {}
  }

  const filePath = join(sessionsDir, `session-${safeSessionId}.${safeDriver}-subagent`);
  const payload: RoutingStubPayload = {
    version: 1,
    sessionId: safeSessionId,
    driver: safeDriver,
    ...(safeViewToken ? { viewToken: safeViewToken } : {}),
  };
  const text = `${JSON.stringify(payload)}\n`;
  writeFileSync(filePath, text, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(filePath, 0o600);
    } catch {}
  }
  return {
    filePath,
    fileUri: pathToFileURL(filePath).href,
  };
}

export function unlinkSessionRoutingStub(fileUriOrPath: string | undefined): void {
  if (!fileUriOrPath) return;
  try {
    const filePath = fileUriOrPath.startsWith('file://')
      ? fileURLToPath(fileUriOrPath)
      : fileUriOrPath;
    if (!/-subagent$/i.test(filePath)) return;
    rmSync(filePath, { force: true });
  } catch {}
}

/**
 * Linear `O(N)` event compactor (`<= maxBytes` UTF-8 NDJSON) that pins `turn_started` and
 * `turn_completed` boundaries and inserts `{ type: 'gap' }` markers where middle events are omitted.
 */
export function compactEventsWithGapMarkers(
  events: readonly SessionEvent[],
  maxBytes = MAX_RETAINED_EVENTS_BYTES,
): readonly SessionEvent[] {
  const nonStreaming: SessionEvent[] = [];
  for (const ev of events) {
    if (ev.payload.type !== 'text_delta') {
      nonStreaming.push(ev);
    }
  }
  const n = nonStreaming.length;
  if (n === 0) return [];

  const lineBytes = new Array<number>(n);
  const pinned = new Uint8Array(n);
  let totalBytes = 0;

  for (let i = 0; i < n; i++) {
    const ev = nonStreaming[i]!;
    const bytes = Buffer.byteLength(JSON.stringify(ev), 'utf8') + 1;
    lineBytes[i] = bytes;
    totalBytes += bytes;
    const t = ev.payload.type;
    if (t === 'turn_started' || t === 'turn_completed') {
      pinned[i] = 1;
    }
  }

  if (totalBytes <= maxBytes) {
    return nonStreaming;
  }

  const kept = new Uint8Array(n);
  kept.fill(1);
  let gapRuns = 0;
  let dropIdx = 0;

  while (totalBytes + gapRuns * GAP_MARKER_ESTIMATED_BYTES > maxBytes && dropIdx < n) {
    while (dropIdx < n && pinned[dropIdx] === 1) {
      dropIdx += 1;
    }
    if (dropIdx >= n) break;
    kept[dropIdx] = 0;
    totalBytes -= lineBytes[dropIdx]!;
    const prevKept = dropIdx === 0 || kept[dropIdx - 1] === 1;
    const nextKept = dropIdx + 1 >= n || kept[dropIdx + 1] === 1;
    if (prevKept && nextKept) {
      gapRuns += 1;
    } else if (!prevKept && !nextKept) {
      gapRuns = Math.max(0, gapRuns - 1);
    }
    dropIdx += 1;
  }

  const out: SessionEvent[] = [];
  let omittedRun = 0;
  for (let i = 0; i < n; i++) {
    if (kept[i] === 0) {
      omittedRun += 1;
      continue;
    }
    const ev = nonStreaming[i]!;
    if (omittedRun > 0) {
      if (ev.payload.type === 'gap') {
        out.push({
          ...ev,
          payload: {
            type: 'gap',
            omittedEvents: ev.payload.omittedEvents + omittedRun,
            beforeSeq: ev.payload.beforeSeq,
          },
        });
      } else {
        out.push({
          seq: Math.max(1, ev.seq - 1),
          timestamp: ev.timestamp,
          payload: {
            type: 'gap',
            omittedEvents: omittedRun,
            beforeSeq: ev.seq,
          },
        });
        out.push(ev);
      }
      omittedRun = 0;
    } else {
      out.push(ev);
    }
  }

  let outBytes = 0;
  const outLineBytes = out.map((ev) => {
    const b = Buffer.byteLength(JSON.stringify(ev), 'utf8') + 1;
    outBytes += b;
    return b;
  });

  // Final strict-budget trim if gap markers or huge pinned prompts exceed `maxBytes`
  let head = 0;
  while (outBytes > maxBytes && out.length - head > 1) {
    outBytes -= outLineBytes[head]!;
    head += 1;
  }
  return head === 0 ? out : out.slice(head);
}

function directoryByteSizeSync(dirPath: string): number {
  let total = 0;
  try {
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      const full = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += directoryByteSizeSync(full);
      } else if (entry.isFile()) {
        try {
          total += statSync(full).size;
        } catch {}
      }
    }
  } catch {}
  return total;
}

function buildSummaryFromRecord(rec: RetainedSessionRecord): SessionSummary {
  return {
    sessionId: rec.sessionId,
    ...(rec.name ? { name: rec.name } : {}),
    driver: rec.driver,
    targetId: rec.targetId,
    nativeSessionId: rec.nativeSessionId,
    ...(rec.resolvedRuntime ? { resolvedRuntime: rec.resolvedRuntime } : {}),
    cwd: rec.cwd,
    ...(rec.additionalDirectories && rec.additionalDirectories.length > 0
      ? { additionalDirectories: rec.additionalDirectories }
      : {}),
    permissionTier: rec.permissionTier,
    ...(rec.model ? { model: rec.model } : {}),
    ...(rec.effort ? { effort: rec.effort } : {}),
    ...(rec.label ? { label: rec.label } : {}),
    ...(rec.ownerConversationId ? { ownerConversationId: rec.ownerConversationId } : {}),
    ...(rec.lastTurnId ? { lastTurnId: rec.lastTurnId } : {}),
    ...(rec.transcriptFileUri ? { transcriptFileUri: rec.transcriptFileUri } : {}),
    state: rec.state === 'failed' || rec.lastStopReason === 'error' ? 'failed' : 'closed',
    canSend: false,
    capabilities: { steer: false, resume: false },
    turnCount: rec.turnCount,
    latestSeq: rec.latestSeq,
    pendingRequestCount: 0,
    ...(rec.lastOutputPreview ? { lastOutputPreview: rec.lastOutputPreview } : {}),
    ...(rec.lastStopReason ? { lastStopReason: rec.lastStopReason } : {}),
    ...(rec.lastDiagnostic ? { lastDiagnostic: rec.lastDiagnostic } : {}),
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

export class RetainedTranscriptStore {
  private readonly rootDir: string;
  private readonly evicted = new Map<string, EvictedMeta>();
  private readonly index = new Map<string, IndexedRetainedSession>();
  private indexHydrated = false;
  private dirty = true;
  private lastPruneAt = 0;

  constructor(transcriptsDir: string) {
    this.rootDir = resolve(transcriptsDir);
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    if (process.platform === 'win32') {
      tightenWindowsPrivateDirAcl(this.rootDir);
    } else {
      try {
        chmodSync(this.rootDir, 0o700);
      } catch {}
    }
  }

  private sessionDir(sessionId: string): string {
    return join(this.rootDir, assertSafePathToken(sessionId, 'sessionId'));
  }

  private turnDir(sessionId: string, turnId: string): string {
    return join(this.sessionDir(sessionId), 'turns', assertSafePathToken(turnId, 'turnId'));
  }

  private ensureIndexHydrated(): void {
    if (this.indexHydrated) return;
    this.indexHydrated = true;
    if (!existsSync(this.rootDir)) return;
    try {
      for (const entry of readdirSync(this.rootDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (!SAFE_TOKEN_PATTERN.test(entry.name)) continue;
        if (this.index.has(entry.name)) continue;
        const dirPath = join(this.rootDir, entry.name);
        const record = this.readSessionRecordFromDisk(entry.name);
        let updatedAt = record?.closedAt ?? record?.updatedAt;
        if (updatedAt === undefined) {
          try {
            updatedAt = statSync(dirPath).mtimeMs;
          } catch {
            updatedAt = 0;
          }
        }
        const approxBytes = directoryByteSizeSync(dirPath);
        this.index.set(entry.name, {
          record,
          approxBytes,
          updatedAt,
          turnBytes: new Map(),
          turnsBytesTotal: 0,
          eventsBytes: 0,
          recordBytes: approxBytes,
        });
      }
    } catch {}
  }

  private getOrCreateIndexed(sessionId: string): IndexedRetainedSession {
    this.ensureIndexHydrated();
    let entry = this.index.get(sessionId);
    if (!entry) {
      entry = {
        approxBytes: 0,
        updatedAt: Date.now(),
        turnBytes: new Map(),
        turnsBytesTotal: 0,
        eventsBytes: 0,
        recordBytes: 0,
      };
      this.index.set(sessionId, entry);
    }
    return entry;
  }

  private updateEntryTurnBytes(
    entry: IndexedRetainedSession,
    turnId: string,
    nextTurnBytes: number,
  ): void {
    const prev = entry.turnBytes.get(turnId) ?? 0;
    entry.turnBytes.set(turnId, nextTurnBytes);
    entry.turnsBytesTotal = Math.max(0, entry.turnsBytesTotal - prev) + nextTurnBytes;
    entry.approxBytes = entry.recordBytes + entry.eventsBytes + entry.turnsBytesTotal;
  }

  private refreshEntryApproxBytes(entry: IndexedRetainedSession): void {
    entry.approxBytes = entry.recordBytes + entry.eventsBytes + entry.turnsBytesTotal;
  }

  private isClosedRecordExpired(
    record: RetainedSessionRecord,
    now = Date.now(),
    ttlMs = RETAINED_TTL_MS,
  ): boolean {
    const isClosed =
      record.closedAt !== undefined || record.state === 'closed' || record.state === 'failed';
    if (!isClosed) return false;
    const refTs = record.closedAt ?? record.updatedAt;
    return now - refTs > ttlMs;
  }

  private evictExpiredRecordSync(sessionId: string, record: RetainedSessionRecord, now: number): void {
    this.index.delete(sessionId);
    unlinkSessionRoutingStub(record.transcriptFileUri);
    try {
      rmSync(this.sessionDir(sessionId), { recursive: true, force: true });
    } catch {}
    this.recordEvicted(sessionId, {
      driver: record.driver,
      ...(record.ownerConversationId ? { ownerConversationId: record.ownerConversationId } : {}),
      ...(record.authorizedWorkerIds && record.authorizedWorkerIds.length > 0
        ? { authorizedWorkerIds: record.authorizedWorkerIds }
        : {}),
      ...(record.viewToken ? { viewToken: record.viewToken } : {}),
      ...(record.waitToken ? { waitToken: record.waitToken } : {}),
      evictedAt: now,
    });
  }

  async saveSessionRecord(record: RetainedSessionRecord): Promise<void> {
    const dir = this.sessionDir(record.sessionId);
    const serialized = `${JSON.stringify(record, null, 2)}\n`;
    const byteLen = Buffer.byteLength(serialized, 'utf8');
    const entry = this.getOrCreateIndexed(record.sessionId);
    entry.record = record;
    entry.recordBytes = byteLen;
    entry.updatedAt = record.closedAt ?? record.updatedAt;
    this.refreshEntryApproxBytes(entry);
    this.dirty = true;
    await writeAtomicPrivateJsonFile(join(dir, 'session.json'), serialized);
  }

  async clearConversationWake(sessionId: string): Promise<void> {
    const rec = this.readSessionRecord(sessionId, { enforceTtl: false });
    if (!rec || !rec.needsConversationWake) return;
    const { needsConversationWake: _drop, ...cleared } = rec;
    await this.saveSessionRecord(cleared);
  }

  resolveTurnOutputPath(sessionId: string, turnId: string): string | undefined {
    try {
      const p = join(this.turnDir(sessionId, turnId), 'output.txt');
      return existsSync(p) ? p : undefined;
    } catch {
      return undefined;
    }
  }

  async saveTurnStarted(sessionId: string, turn: PersistedTurnMeta): Promise<void> {
    const dir = this.turnDir(sessionId, turn.turnId);
    const serialized = `${JSON.stringify(turn, null, 2)}\n`;
    const byteLen = Buffer.byteLength(serialized, 'utf8');
    const entry = this.getOrCreateIndexed(sessionId);
    const nextBytes = Math.max(entry.turnBytes.get(turn.turnId) ?? 0, byteLen);
    this.updateEntryTurnBytes(entry, turn.turnId, nextBytes);
    entry.updatedAt = Date.now();
    this.dirty = true;
    await writeAtomicPrivateJsonFile(join(dir, 'meta.json'), serialized);
    await this.enforcePerSessionTurnBudget(sessionId, entry, turn.turnId);
  }

  async saveTurnCompleted(
    sessionId: string,
    turn: PersistedTurnMeta,
    fullOutputText: string,
  ): Promise<void> {
    const dir = this.turnDir(sessionId, turn.turnId);
    await mkdir(dir, { recursive: true, mode: 0o700 });

    const bounded = truncateUtf8Safe(fullOutputText, MAX_RETAINED_TURN_OUTPUT_BYTES);
    const hasStorableOutput = bounded.slice.length > 0 || turn.stopReason === 'completed';
    const outputPath = join(dir, 'output.txt');
    if (hasStorableOutput) {
      await writeAtomicPrivateJsonFile(outputPath, bounded.slice);
    }

    const preview =
      bounded.slice.length > 0
        ? truncateUtf8Safe(bounded.slice.replace(/\s+/g, ' ').trim(), 240).slice
        : undefined;
    const metaWithOutputInfo: PersistedTurnMeta = {
      ...turn,
      ...(preview ? { outputPreview: preview } : {}),
      outputTotalChars: bounded.slice.length,
      ...(bounded.truncated ? { outputTruncated: true } : {}),
    };
    const metaText = `${JSON.stringify(metaWithOutputInfo, null, 2)}\n`;
    const entry = this.getOrCreateIndexed(sessionId);
    this.updateEntryTurnBytes(
      entry,
      turn.turnId,
      bounded.byteLength + Buffer.byteLength(metaText, 'utf8'),
    );
    entry.updatedAt = Date.now();
    this.dirty = true;
    await writeAtomicPrivateJsonFile(join(dir, 'meta.json'), metaText);
    await this.enforcePerSessionTurnBudget(sessionId, entry, turn.turnId);
  }

  private async enforcePerSessionTurnBudget(
    sessionId: string,
    entry: IndexedRetainedSession,
    protectTurnId: string,
  ): Promise<void> {
    while (
      entry.turnBytes.size > MAX_RETAINED_TURNS_PER_SESSION ||
      (entry.turnBytes.size > 1 && entry.turnsBytesTotal > MAX_RETAINED_BYTES_PER_SESSION)
    ) {
      const oldestTurnId = [...entry.turnBytes.keys()].find((id) => id !== protectTurnId);
      if (!oldestTurnId) break;
      const removedBytes = entry.turnBytes.get(oldestTurnId) ?? 0;
      entry.turnBytes.delete(oldestTurnId);
      entry.turnsBytesTotal = Math.max(0, entry.turnsBytesTotal - removedBytes);
      this.refreshEntryApproxBytes(entry);
      await rm(this.turnDir(sessionId, oldestTurnId), { recursive: true, force: true }).catch(
        () => {},
      );
    }
  }

  async saveCompactedEvents(sessionId: string, events: readonly SessionEvent[]): Promise<void> {
    const dir = this.sessionDir(sessionId);
    const compacted = compactEventsWithGapMarkers(events, MAX_RETAINED_EVENTS_BYTES);
    const ndjson =
      compacted.length > 0 ? `${compacted.map((e) => JSON.stringify(e)).join('\n')}\n` : '';
    const entry = this.getOrCreateIndexed(sessionId);
    entry.eventsBytes = Buffer.byteLength(ndjson, 'utf8');
    entry.updatedAt = Date.now();
    this.refreshEntryApproxBytes(entry);
    this.dirty = true;
    await writeAtomicPrivateJsonFile(join(dir, 'events.ndjson'), ndjson);
  }

  hasSessionEvents(sessionId: string): boolean {
    try {
      const file = join(this.sessionDir(sessionId), 'events.ndjson');
      if (!existsSync(file)) return false;
      return statSync(file).size > 0;
    } catch {
      return false;
    }
  }

  async clearSessionTurns(sessionId: string): Promise<void> {
    const entry = this.index.get(sessionId);
    if (entry) {
      entry.turnBytes.clear();
      entry.turnsBytesTotal = 0;
      this.refreshEntryApproxBytes(entry);
      this.dirty = true;
    }
    try {
      await rm(join(this.sessionDir(sessionId), 'turns'), { recursive: true, force: true });
    } catch {}
  }

  async deleteSession(sessionId: string, routingStubUriOrPath?: string): Promise<void> {
    this.ensureIndexHydrated();
    const existing = this.index.get(sessionId);
    const stubTarget = routingStubUriOrPath ?? existing?.record?.transcriptFileUri;
    this.index.delete(sessionId);
    this.evicted.delete(sessionId);
    unlinkSessionRoutingStub(stubTarget);
    try {
      const dir = this.sessionDir(sessionId);
      await rm(dir, { recursive: true, force: true });
    } catch {}
  }

  private readSessionRecordFromDisk(sessionId: string): RetainedSessionRecord | undefined {
    try {
      const file = join(this.sessionDir(sessionId), 'session.json');
      if (!existsSync(file)) return undefined;
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as RetainedSessionRecord;
      return parsed && parsed.version === 1 ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  readSessionRecord(
    sessionId: string,
    options?: { readonly enforceTtl?: boolean; readonly ttlMs?: number },
  ): RetainedSessionRecord | undefined {
    const enforceTtl = options?.enforceTtl !== false;
    const now = Date.now();
    const indexed = this.index.get(sessionId);
    if (indexed?.record) {
      if (existsSync(join(this.sessionDir(sessionId), 'session.json'))) {
        if (enforceTtl && this.isClosedRecordExpired(indexed.record, now, options?.ttlMs)) {
          this.evictExpiredRecordSync(sessionId, indexed.record, now);
          return undefined;
        }
        return indexed.record;
      }
      this.index.delete(sessionId);
      return undefined;
    }
    const disk = this.readSessionRecordFromDisk(sessionId);
    if (disk) {
      if (enforceTtl && this.isClosedRecordExpired(disk, now, options?.ttlMs)) {
        this.evictExpiredRecordSync(sessionId, disk, now);
        return undefined;
      }
      const entry = this.getOrCreateIndexed(sessionId);
      entry.record = disk;
      return disk;
    }
    return undefined;
  }

  readAuthorizedSessionRecord(params: {
    readonly sessionId: string;
    readonly callerOwnerId?: string;
    readonly expectedDriver?: string;
    readonly capabilityToken?: string;
    readonly capabilityKind?: 'view' | 'wait';
  }):
    | {
        readonly status: 'retained';
        readonly record: RetainedSessionRecord;
        readonly session: SessionSummary;
      }
    | { readonly status: 'expired' } {
    const record = this.readSessionRecord(params.sessionId, { enforceTtl: true });
    if (!record) {
      const evictedMeta = this.evicted.get(params.sessionId);
      if (evictedMeta) {
        if (params.expectedDriver && evictedMeta.driver !== params.expectedDriver) {
          throw new Error(
            `Session "${params.sessionId}" belongs to driver "${evictedMeta.driver}", not "${params.expectedDriver}".`,
          );
        }
        const expectedEvictedToken =
          params.capabilityKind === 'wait' ? evictedMeta.waitToken : evictedMeta.viewToken;
        if (
          !isAuthorizedSessionPrincipal({
            ownerConversationId: evictedMeta.ownerConversationId,
            authorizedWorkerIds: evictedMeta.authorizedWorkerIds,
            callerOwnerId: params.callerOwnerId,
            capabilityToken: params.capabilityToken,
            expectedToken: expectedEvictedToken,
          })
        ) {
          throw new Error(
            `Session "${params.sessionId}" belongs to a different host conversation and cannot be accessed here.`,
          );
        }
        return { status: 'expired' };
      }
      throw new Error(
        `Session "${params.sessionId}" not found (it may have expired or been evicted).`,
      );
    }

    if (params.expectedDriver && record.driver !== params.expectedDriver) {
      throw new Error(
        `Session "${params.sessionId}" belongs to driver "${record.driver}", not "${params.expectedDriver}".`,
      );
    }
    const expectedToken =
      params.capabilityKind === 'wait' ? record.waitToken : record.viewToken;
    if (
      !isAuthorizedSessionPrincipal({
        ownerConversationId: record.ownerConversationId,
        authorizedWorkerIds: record.authorizedWorkerIds,
        callerOwnerId: params.callerOwnerId,
        capabilityToken: params.capabilityToken,
        expectedToken,
      })
    ) {
      throw new Error(
        `Session "${params.sessionId}" belongs to a different host conversation and cannot be accessed here.`,
      );
    }

    return {
      status: 'retained',
      record,
      session: buildSummaryFromRecord(record),
    };
  }

  readTurnMeta(sessionId: string, turnId: string): PersistedTurnMeta | undefined {
    try {
      const metaFile = join(this.turnDir(sessionId, turnId), 'meta.json');
      if (!existsSync(metaFile)) return undefined;
      return JSON.parse(readFileSync(metaFile, 'utf8')) as PersistedTurnMeta;
    } catch {
      return undefined;
    }
  }

  readTurnOutput(sessionId: string, turnId: string): string | undefined {
    try {
      const file = join(this.turnDir(sessionId, turnId), 'output.txt');
      if (!existsSync(file)) return undefined;
      return readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  }

  readSingleTurnRecord(
    sessionId: string,
    turnId: string,
    maxInlineBytes = MAX_INLINE_TRANSCRIPT_TURN_OUTPUT_BYTES,
  ): TranscriptTurnRecord | undefined {
    const meta = this.readTurnMeta(sessionId, turnId);
    if (!meta) return undefined;
    const rawOut = this.readTurnOutput(sessionId, turnId);
    if (rawOut === undefined) {
      return { ...meta };
    }
    const bounded = truncateUtf8Safe(rawOut, maxInlineBytes);
    return {
      ...meta,
      outputText: bounded.slice,
      outputTotalChars: rawOut.length,
      ...(meta.outputTruncated || bounded.truncated ? { outputTruncated: true } : {}),
    };
  }

  readTurns(
    sessionId: string,
    options?: {
      readonly includeOutputForTurnIds?: ReadonlySet<string>;
      readonly maxInlineOutputBytes?: number;
      readonly turnsLimit?: number;
      readonly focusTurnId?: string;
    },
  ): {
    readonly turns: TranscriptTurnRecord[];
    readonly totalTurns: number;
    readonly turnsHasMore: boolean;
  } {
    let dir: string;
    try {
      dir = join(this.sessionDir(sessionId), 'turns');
    } catch {
      return { turns: [], totalTurns: 0, turnsHasMore: false };
    }
    if (!existsSync(dir)) {
      return { turns: [], totalTurns: 0, turnsHasMore: false };
    }

    const metas: Array<{ dirName: string; meta: PersistedTurnMeta }> = [];
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const metaFile = join(dir, entry.name, 'meta.json');
        if (!existsSync(metaFile)) continue;
        try {
          const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as PersistedTurnMeta;
          metas.push({ dirName: entry.name, meta });
        } catch {}
      }
    } catch {}

    metas.sort((a, b) => a.meta.turnNumber - b.meta.turnNumber);
    const totalTurns = metas.length;
    const limit = Math.max(1, Math.min(options?.turnsLimit ?? DEFAULT_TRANSCRIPT_TURNS_LIMIT, 64));
    let selected = metas.length > limit ? metas.slice(-limit) : metas;
    if (
      options?.focusTurnId &&
      !selected.some((item) => item.meta.turnId === options.focusTurnId)
    ) {
      const focused = metas.find((item) => item.meta.turnId === options.focusTurnId);
      if (focused) {
        selected = [focused, ...selected.slice(-(limit - 1))];
        selected.sort((a, b) => a.meta.turnNumber - b.meta.turnNumber);
      }
    }

    const latestTurnId = metas[metas.length - 1]?.meta.turnId;
    const inlineIds =
      options?.includeOutputForTurnIds ??
      new Set<string>([
        ...(latestTurnId ? [latestTurnId] : []),
        ...(options?.focusTurnId ? [options.focusTurnId] : []),
      ]);
    const maxOutBytes = options?.maxInlineOutputBytes ?? MAX_INLINE_TRANSCRIPT_TURN_OUTPUT_BYTES;

    const records: TranscriptTurnRecord[] = selected.map(({ dirName, meta }) => {
      if (!inlineIds.has(meta.turnId)) {
        return { ...meta };
      }
      const outputFile = join(dir, dirName, 'output.txt');
      if (!existsSync(outputFile)) {
        return { ...meta };
      }
      try {
        const full = readFileSync(outputFile, 'utf8');
        const bounded = truncateUtf8Safe(full, maxOutBytes);
        return {
          ...meta,
          outputText: bounded.slice,
          outputTotalChars: full.length,
          ...(meta.outputTruncated || bounded.truncated ? { outputTruncated: true } : {}),
        };
      } catch {
        return { ...meta };
      }
    });

    return {
      turns: records,
      totalTurns,
      turnsHasMore: totalTurns > records.length,
    };
  }

  readEvents(
    sessionId: string,
    afterSeq = 0,
  ): {
    readonly events: readonly SessionEvent[];
    readonly cursor: number;
    readonly gapBeforeSeq?: number;
  } {
    let file: string;
    try {
      file = join(this.sessionDir(sessionId), 'events.ndjson');
    } catch {
      return { events: [], cursor: afterSeq };
    }
    if (!existsSync(file)) return { events: [], cursor: afterSeq };

    try {
      const raw = readFileSync(file, 'utf8');
      const all: SessionEvent[] = [];
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          all.push(JSON.parse(trimmed) as SessionEvent);
        } catch {}
      }
      const firstSeq = all[0]?.seq;
      const gapBeforeSeq =
        afterSeq > 0 && firstSeq !== undefined && firstSeq > afterSeq + 1 ? firstSeq : undefined;
      const filtered = all.filter((e) => e.seq > afterSeq);
      const cursor = all.length > 0 ? Math.max(afterSeq, all[all.length - 1]!.seq) : afterSeq;
      return {
        events: filtered,
        cursor,
        ...(gapBeforeSeq !== undefined ? { gapBeforeSeq } : {}),
      };
    } catch {
      return { events: [], cursor: afterSeq };
    }
  }

  readAuthorizedRetainedTranscript(
    params: {
      readonly sessionId: string;
      readonly afterSeq?: number;
      readonly callerOwnerId?: string;
      readonly expectedDriver?: string;
      readonly viewToken?: string;
    } & ReadTranscriptRequestOptions,
  ): ReadTranscriptResult {
    const auth = this.readAuthorizedSessionRecord({
      sessionId: params.sessionId,
      callerOwnerId: params.callerOwnerId,
      expectedDriver: params.expectedDriver,
      ...(params.viewToken ? { capabilityToken: params.viewToken, capabilityKind: 'view' } : {}),
    });
    if (auth.status === 'expired') {
      return {
        status: 'expired',
        cursor: 0,
        events: [],
        turns: [],
        pendingRequests: [],
      };
    }

    const { record, session: summary } = auth;
    const isCardScope = params.scope === 'card';
    const targetTurnId = params.focusTurnId ?? params.includeOutputForTurnId ?? record.lastTurnId;

    if (isCardScope) {
      const turnsVersion = `retained-card:${record.turnCount}:${record.latestSeq}:${record.updatedAt}:${record.historyEpoch ?? 0}:${targetTurnId ?? ''}`;
      const turnsOmitted = params.knownTurnsVersion === turnsVersion;
      const singleTurn =
        !turnsOmitted && targetTurnId
          ? this.readSingleTurnRecord(params.sessionId, targetTurnId)
          : undefined;
      return {
        status: 'retained',
        session: summary,
        cursor: record.latestSeq,
        events: [],
        turns: singleTurn ? [singleTurn] : [],
        totalTurns: record.turnCount,
        turnsVersion,
        ...(turnsOmitted ? { turnsOmitted: true } : {}),
        pendingRequests: [],
        ...(record.needsConversationWake ? { needsConversationWake: true } : {}),
      };
    }

    const { events, cursor, gapBeforeSeq } = this.readEvents(
      params.sessionId,
      params.afterSeq ?? 0,
    );
    const extraOutputIds = params.includeOutputForTurnId ? [params.includeOutputForTurnId] : [];
    const turnsVersion = `retained:${record.turnCount}:${record.latestSeq}:${record.updatedAt}:${record.historyEpoch ?? 0}:${params.turnsLimit ?? DEFAULT_TRANSCRIPT_TURNS_LIMIT}:${extraOutputIds.join(',')}`;
    const turnsOmitted = params.knownTurnsVersion === turnsVersion && !params.includeOutputForTurnId;
    const inlineSet = new Set<string>([
      ...(record.lastTurnId ? [record.lastTurnId] : []),
      ...(params.focusTurnId ? [params.focusTurnId] : []),
      ...extraOutputIds,
    ]);
    const paged = turnsOmitted
      ? { turns: [] as TranscriptTurnRecord[], totalTurns: record.turnCount, turnsHasMore: false }
      : this.readTurns(params.sessionId, {
          includeOutputForTurnIds: inlineSet,
          turnsLimit: params.turnsLimit,
          focusTurnId: params.focusTurnId,
        });
    const pendingRequests: readonly PendingActionRequest[] = [];

    return {
      status: 'retained',
      session: summary,
      cursor: Math.max(cursor, record.latestSeq),
      ...(gapBeforeSeq !== undefined ? { gapBeforeSeq } : {}),
      events,
      turns: paged.turns,
      totalTurns: paged.totalTurns,
      ...(paged.turnsHasMore ? { turnsHasMore: true } : {}),
      turnsVersion,
      ...(turnsOmitted ? { turnsOmitted: true } : {}),
      pendingRequests,
      ...(record.needsConversationWake ? { needsConversationWake: true } : {}),
    };
  }

  resolveAuthorizedSessionIdByName(
    name: string,
    callerOwnerId: string | undefined,
    driverFilter?: string,
  ): string | undefined {
    this.ensureIndexHydrated();
    let bestId: string | undefined;
    let bestUpdatedAt = -1;
    for (const [sessionId] of [...this.index.entries()]) {
      const rec = this.readSessionRecord(sessionId, { enforceTtl: true });
      if (!rec || rec.name !== name) continue;
      if (driverFilter && rec.driver !== driverFilter) continue;
      if (
        !isAuthorizedSessionPrincipal({
          ownerConversationId: rec.ownerConversationId,
          authorizedWorkerIds: rec.authorizedWorkerIds,
          callerOwnerId,
        })
      ) {
        continue;
      }
      if (rec.updatedAt > bestUpdatedAt) {
        bestUpdatedAt = rec.updatedAt;
        bestId = rec.sessionId;
      }
    }
    return bestId;
  }

  listAuthorizedRetainedSummaries(
    callerOwnerId: string | undefined,
    driverFilter?: string,
    excludeIds?: ReadonlySet<string>,
  ): SessionSummary[] {
    this.ensureIndexHydrated();
    const out: SessionSummary[] = [];
    for (const [sessionId] of [...this.index.entries()]) {
      if (excludeIds?.has(sessionId)) continue;
      const rec = this.readSessionRecord(sessionId, { enforceTtl: true });
      if (!rec) continue;
      if (driverFilter && rec.driver !== driverFilter) continue;
      if (
        !isAuthorizedSessionPrincipal({
          ownerConversationId: rec.ownerConversationId,
          authorizedWorkerIds: rec.authorizedWorkerIds,
          callerOwnerId,
        })
      ) {
        continue;
      }
      out.push(buildSummaryFromRecord(rec));
    }
    return out;
  }

  findAnyBoundNativeSession(params: {
    readonly driver: string;
    readonly targetId?: string;
    readonly nativeSessionId: string;
    readonly excludeSessionIds?: ReadonlySet<string>;
  }):
    | {
        readonly sessionId: string;
        readonly name?: string;
        readonly ownerConversationId?: string;
      }
    | undefined {
    const targetNative = params.nativeSessionId.trim();
    if (!targetNative) return undefined;
    this.ensureIndexHydrated();
    let best: RetainedSessionRecord | undefined;
    for (const [sessionId] of [...this.index.entries()]) {
      if (params.excludeSessionIds?.has(sessionId)) continue;
      const rec = this.readSessionRecord(sessionId, { enforceTtl: true });
      if (!rec) continue;
      if (rec.driver !== params.driver || rec.nativeSessionId !== targetNative) continue;
      if (params.targetId && rec.targetId !== params.targetId) continue;
      if (!best || rec.updatedAt > best.updatedAt) {
        best = rec;
      }
    }
    if (!best) return undefined;
    return {
      sessionId: best.sessionId,
      ...(best.name ? { name: best.name } : {}),
      ...(best.ownerConversationId ? { ownerConversationId: best.ownerConversationId } : {}),
    };
  }

  listRetainedNames(ownerConversationId: string | undefined, driver: string): string[] {
    this.ensureIndexHydrated();
    const names: string[] = [];
    for (const [sessionId] of [...this.index.entries()]) {
      const rec = this.readSessionRecord(sessionId, { enforceTtl: true });
      if (!rec || rec.driver !== driver || !rec.name) continue;
      if (rec.ownerConversationId !== ownerConversationId) continue;
      names.push(rec.name);
    }
    return names;
  }

  pruneClosedSessions(
    pinnedSessionIds: ReadonlySet<string>,
    options: {
      readonly maxClosedSessions?: number;
      readonly maxTotalBytes?: number;
      readonly ttlMs?: number;
    } = {},
  ): string[] {
    const maxClosed = options.maxClosedSessions ?? MAX_RETAINED_CLOSED_SESSIONS;
    const maxBytes = options.maxTotalBytes ?? MAX_RETAINED_TOTAL_BYTES;
    const ttlMs = options.ttlMs ?? RETAINED_TTL_MS;
    const hasCustomThresholds =
      options.maxClosedSessions !== undefined ||
      options.maxTotalBytes !== undefined ||
      options.ttlMs !== undefined;
    const now = Date.now();

    if (
      !this.dirty &&
      !hasCustomThresholds &&
      this.indexHydrated &&
      now - this.lastPruneAt < PRUNE_IDLE_RECHECK_MS
    ) {
      return [];
    }

    this.ensureIndexHydrated();
    this.dirty = false;
    this.lastPruneAt = now;

    // Pick up any external session directories created out-of-band in tests
    if (existsSync(this.rootDir)) {
      try {
        for (const entry of readdirSync(this.rootDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || !SAFE_TOKEN_PATTERN.test(entry.name)) continue;
          if (!this.index.has(entry.name)) {
            const dirPath = join(this.rootDir, entry.name);
            const record = this.readSessionRecordFromDisk(entry.name);
            let updatedAt = record?.closedAt ?? record?.updatedAt;
            if (updatedAt === undefined) {
              try {
                updatedAt = statSync(dirPath).mtimeMs;
              } catch {
                updatedAt = 0;
              }
            }
            const approxBytes = directoryByteSizeSync(dirPath);
            this.index.set(entry.name, {
              record,
              approxBytes,
              updatedAt,
              turnBytes: new Map(),
              turnsBytesTotal: 0,
              eventsBytes: 0,
              recordBytes: approxBytes,
            });
          }
        }
      } catch {}
    }

    const removedIds: string[] = [];
    interface Candidate {
      readonly sessionId: string;
      readonly dirPath: string;
      readonly updatedAt: number;
      readonly bytes: number;
      readonly record?: RetainedSessionRecord;
    }

    const candidates: Candidate[] = [];
    for (const [sessionId, entry] of this.index.entries()) {
      if (pinnedSessionIds.has(sessionId)) continue;
      const record = entry.record ?? this.readSessionRecordFromDisk(sessionId);
      const bytes =
        entry.approxBytes > 0 ? entry.approxBytes : directoryByteSizeSync(join(this.rootDir, sessionId));
      entry.approxBytes = bytes;
      candidates.push({
        sessionId,
        dirPath: join(this.rootDir, sessionId),
        updatedAt: record?.closedAt ?? record?.updatedAt ?? entry.updatedAt,
        bytes,
        record,
      });
    }

    candidates.sort((a, b) => a.updatedAt - b.updatedAt);

    const evictOne = (c: Candidate): void => {
      try {
        this.index.delete(c.sessionId);
        unlinkSessionRoutingStub(c.record?.transcriptFileUri);
        rmSync(c.dirPath, { recursive: true, force: true });
        removedIds.push(c.sessionId);
        if (c.record) {
          this.recordEvicted(c.sessionId, {
            driver: c.record.driver,
            ...(c.record.ownerConversationId
              ? { ownerConversationId: c.record.ownerConversationId }
              : {}),
            ...(c.record.authorizedWorkerIds && c.record.authorizedWorkerIds.length > 0
              ? { authorizedWorkerIds: c.record.authorizedWorkerIds }
              : {}),
            ...(c.record.viewToken ? { viewToken: c.record.viewToken } : {}),
            ...(c.record.waitToken ? { waitToken: c.record.waitToken } : {}),
            evictedAt: now,
          });
        }
      } catch {}
    };

    const remaining: Candidate[] = [];
    for (const c of candidates) {
      if (now - c.updatedAt > ttlMs) {
        evictOne(c);
      } else {
        remaining.push(c);
      }
    }

    let totalBytes = remaining.reduce((sum, c) => sum + c.bytes, 0);
    while (remaining.length > maxClosed || (remaining.length > 0 && totalBytes > maxBytes)) {
      const oldest = remaining.shift();
      if (!oldest) break;
      totalBytes = Math.max(0, totalBytes - oldest.bytes);
      evictOne(oldest);
    }

    return removedIds;
  }

  private recordEvicted(sessionId: string, meta: EvictedMeta): void {
    this.evicted.set(sessionId, meta);
    if (this.evicted.size > 256) {
      const firstKey = this.evicted.keys().next().value;
      if (firstKey) this.evicted.delete(firstKey);
    }
  }
}

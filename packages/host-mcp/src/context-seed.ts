import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  resolveCanonicalWslWorkspaceCase,
  truncateUtf8Safe,
  type ContextSeedPreview,
} from '@hagency/extra-core';
import { codexOwner, isReservedOwner, isSafeConversationId } from './hosts.js';

const MAX_MAIN_CONTEXT_MESSAGES = 24;
const MAX_MAIN_CONTEXT_MESSAGE_BYTES = 2_400;
const MAX_MAIN_CONTEXT_TOTAL_BYTES = 20_000;
const TRANSCRIPT_SCAN_CHUNK_BYTES = 512 * 1024;
const TRANSCRIPT_MAX_BACKWARD_SCAN_BYTES = 2 * 1024 * 1024;

function cleanUserTranscriptContent(raw: string): string {
  const reqOpen = raw.lastIndexOf('<USER_REQUEST>');
  if (reqOpen >= 0) {
    const afterOpen = raw.slice(reqOpen + '<USER_REQUEST>'.length);
    const reqClose = afterOpen.indexOf('</USER_REQUEST>');
    const inner = reqClose >= 0 ? afterOpen.slice(0, reqClose) : afterOpen;
    return inner
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
      .trim();
  }
  return raw
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
}

export interface MainConversationSnapshot {
  readonly ownerConversationId: string;
  readonly throughByteOffset: number;
  readonly digest: string;
  readonly messageCount: number;
  readonly byteLength: number;
  readonly text: string;
  readonly preview: ContextSeedPreview;
}

const MAX_BACKWARD_CARRY_LINE_BYTES = 512 * 1024;
export function resolveTranscriptFilePath(
  ownerId: string | undefined,
  brainRoots: readonly string[],
  recordedTranscriptPath?: string,
): string | undefined {
  if (!isSafeConversationId(ownerId)) return undefined;
  if (
    recordedTranscriptPath &&
    isAbsolute(recordedTranscriptPath) &&
    !recordedTranscriptPath.includes('\0') &&
    existsSync(recordedTranscriptPath)
  ) {
    return recordedTranscriptPath;
  }
  for (const root of brainRoots) {
    const candidate = join(root, ownerId, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

interface CodexSource {
  readonly cwd: string;
  readonly draftCwd?: string;
  readonly pluginDataDir?: string;
}

type Message = { role: 'User' | 'Assistant'; text: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function agyMessage(obj: Record<string, unknown>): Message | undefined {
  const content = typeof obj.content === 'string' ? obj.content : '';
  if (obj.source === 'USER_EXPLICIT' && obj.type === 'USER_INPUT') {
    const media = Array.isArray(obj.media) && obj.media.length;
    return { role: 'User', text: cleanUserTranscriptContent(content) || (media ? '[User attached image]' : '') };
  }
  if (obj.source === 'MODEL' && obj.type === 'PLANNER_RESPONSE') {
    return { role: 'Assistant', text: content.trim() };
  }
  return undefined;
}

// The same exchanges also appear in raw response items alongside instructions and tool data.
// Only project the user-visible event stream, once per completed item.
function codexMessage(
  obj: Record<string, unknown>,
  owner: string,
  seen: Set<string>,
): Message | 'boundary' | undefined {
  if (obj.type === 'session_meta') return 'boundary';
  if (obj.type !== 'event_msg') return undefined;
  const event = record(obj.payload);
  if (!event) return undefined;
  if (event.type === 'thread_rolled_back') return 'boundary';
  if (event.type === 'user_message' || event.type === 'agent_message') {
    if (typeof event.message !== 'string' || event.moderation != null) return undefined;
    return { role: event.type === 'user_message' ? 'User' : 'Assistant', text: event.message.trim() };
  }
  if (event.type !== 'item_completed' || codexOwner(event.thread_id) !== owner) return undefined;
  const item = record(event.item);
  if (!item || item.moderation != null || typeof item.id !== 'string' || !Array.isArray(item.content)) return undefined;
  if (item.type !== 'UserMessage' && item.type !== 'AgentMessage') return undefined;
  if (seen.has(item.id)) return undefined;
  seen.add(item.id);
  const user = item.type === 'UserMessage';
  const text = item.content.map((part: unknown) => {
    const block = record(part);
    return block?.type === (user ? 'text' : 'Text') && typeof block.text === 'string' ? block.text : '';
  }).filter(Boolean).join('\n').trim();
  return { role: user ? 'User' : 'Assistant', text };
}

export function codexProfileHome(data?: string): string {
  // Codex may omit CODEX_HOME from the stdio environment even for custom profiles.
  // Derive it only from the host-supplied plugin data directory, never the transcript.
  const profile = data && isAbsolute(data) && /^[a-f0-9]{64}$/.test(basename(data)) &&
    dirname(data) === resolve(data, '../../../..', 'plugins', 'data', 'agent-plugins')
    ? resolve(data, '../../../..') : undefined;
  return profile || process.env.CODEX_HOME || join(homedir(), '.codex');
}

function codexRolloutPath(path: string, home: string): string | undefined {
  if (!isAbsolute(path)) return undefined;
  const root = realpathSync(join(home, 'sessions'));
  const file = realpathSync(path);
  const local = relative(root, file).replaceAll('\\', '/');
  return /^\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl$/.test(local) ? file : undefined;
}

const INITIAL_HEADER_READ_BYTES = 64 * 1024;
const MAX_SNAPSHOT_CACHE_ENTRIES = 64;
const snapshotMemoCache = new Map<
  string,
  {
    readonly stamp: string;
    readonly snapshot: MainConversationSnapshot | undefined;
  }
>();

function codexHeaderCwd(fd: number, owner: string, size: number): string | undefined {
  let head = Buffer.allocUnsafe(Math.min(size, INITIAL_HEADER_READ_BYTES));
  let n = readSync(fd, head, 0, head.length, 0);
  let newline = head.subarray(0, n).indexOf(10);
  if (newline < 0 && size > head.length && head.length < MAX_BACKWARD_CARRY_LINE_BYTES) {
    head = Buffer.allocUnsafe(Math.min(size, MAX_BACKWARD_CARRY_LINE_BYTES));
    n = readSync(fd, head, 0, head.length, 0);
    newline = head.subarray(0, n).indexOf(10);
  }
  if (newline < 0) return undefined;
  const header = JSON.parse(head.toString('utf8', 0, newline));
  const meta = record(header?.payload);
  if (header?.type !== 'session_meta' || !meta || codexOwner(meta.id) !== owner ||
      (meta.session_id !== undefined && codexOwner(meta.session_id) !== owner) ||
      meta.parent_thread_id || typeof meta.cwd !== 'string' || !isAbsolute(meta.cwd)) return undefined;
  return meta.cwd;
}

// UUIDv7 dates narrow the offline lookup to the thread's creation day, including
// either side of a time-zone boundary. Never use a nearby thread or its messages.
export function codexSavedWorkspace(home: string, owner: string): string | undefined {
  if (!isReservedOwner(owner)) return undefined;
  const id = owner.slice('codex-'.length);
  if (id[14] !== '7') return undefined;
  const created = parseInt(id.replaceAll('-', '').slice(0, 12), 16);
  for (const offset of [0, -1, 1]) {
    const day = new Date(created + offset * 86_400_000).toISOString().slice(0, 10);
    const dir = join(home, 'sessions', ...day.split('-'));
    try {
      const name = readdirSync(dir).find(n => n.startsWith('rollout-') && n.endsWith(`-${id}.jsonl`));
      if (!name) continue;
      const path = codexRolloutPath(join(dir, name), home);
      if (!path || basename(path) !== name) return undefined;
      const fd = openSync(path, 'r');
      try {
        const st = fstatSync(fd);
        return st.isFile() ? codexHeaderCwd(fd, owner, st.size) : undefined;
      } finally {
        closeSync(fd);
      }
    } catch { /* A missing day or unreadable header supplies no workspace. */ }
  }
  return undefined;
}

function verifyCodexHeader(fd: number, owner: string, source: CodexSource, size: number): boolean {
  const cwd = codexHeaderCwd(fd, owner, size);
  if (!cwd) return false;
  const workspace = resolveCanonicalWslWorkspaceCase(realpathSync(source.cwd));
  const matches = (path: string) =>
    resolveCanonicalWslWorkspaceCase(realpathSync(path)) === workspace;
  return matches(cwd) && (!source.draftCwd || matches(source.draftCwd));
}

export function extractMainConversationSnapshot(params: {
  readonly codex?: CodexSource;
  readonly ownerId: string | undefined;
  readonly brainRoots: readonly string[];
  readonly recordedTranscriptPath?: string;
  readonly maxByteOffset?: number;
}): MainConversationSnapshot | undefined {
  if (!isSafeConversationId(params.ownerId)) return undefined;
  const transcriptPath = params.codex ? params.recordedTranscriptPath : resolveTranscriptFilePath(
    params.ownerId,
    params.brainRoots,
    params.recordedTranscriptPath,
  );
  if (!transcriptPath) return undefined;

  const hash = createHash('sha256');
  let fd: number;
  let resolvedPath: string;
  try {
    const path = params.codex ? codexRolloutPath(transcriptPath, codexProfileHome(params.codex.pluginDataDir)) : transcriptPath;
    if (!path) return undefined;
    resolvedPath = path;
    if (params.codex) hash.update(path).update('\0');
    fd = openSync(path, 'r');
  } catch {
    return undefined;
  }

  const collectedReversed: Message[] = [];
  const seen = new Set<string>();
  let collectedBytes = 0;
  let throughByteOffset = 0;
  let cacheKey = '';
  let cacheStamp = '';

  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return undefined;

    cacheKey = `${params.ownerId}\0${resolvedPath}`;
    cacheStamp = [
      st.size,
      st.mtimeMs,
      params.maxByteOffset ?? -1,
      params.codex ? `${params.codex.cwd}\0${params.codex.draftCwd ?? ''}` : '',
    ].join(':');
    const cached = snapshotMemoCache.get(cacheKey);
    if (cached && cached.stamp === cacheStamp) {
      return cached.snapshot;
    }

    if (params.codex && !verifyCodexHeader(fd, params.ownerId, params.codex, st.size)) return undefined;
    if (params.maxByteOffset !== undefined) {
      const requestedEnd = Math.floor(params.maxByteOffset);
      if (!Number.isFinite(requestedEnd) || requestedEnd <= 0 || requestedEnd > st.size) {
        return undefined;
      }
      if (requestedEnd < st.size) {
        const boundaryBuf = Buffer.allocUnsafe(1);
        const n = readSync(fd, boundaryBuf, 0, 1, requestedEnd - 1);
        if (n !== 1 || boundaryBuf[0] !== 0x0a) {
          return undefined;
        }
        // A rollback invalidates a previously previewed prefix even though its bytes remain.
        if (params.codex) {
          const added = st.size - requestedEnd;
          if (added > TRANSCRIPT_MAX_BACKWARD_SCAN_BYTES) return undefined;
          const tail = Buffer.allocUnsafe(added);
          if (readSync(fd, tail, 0, added, requestedEnd) !== added) return undefined;
          for (const line of tail.toString('utf8').split('\n')) {
            if (!line.trim()) continue;
            const row = JSON.parse(line);
            if (row?.type === 'session_meta' ||
                (row?.type === 'event_msg' && row.payload?.type === 'thread_rolled_back')) return undefined;
          }
        }
      }
      throughByteOffset = requestedEnd;
    } else {
      throughByteOffset = st.size;
    }

    let cursorEnd = throughByteOffset;
    let scannedBytes = 0;
    let carryBuf: Uint8Array = Buffer.alloc(0);
    let droppingOversizedLine = false;

    while (
      cursorEnd > 0 &&
      scannedBytes < TRANSCRIPT_MAX_BACKWARD_SCAN_BYTES &&
      collectedReversed.length < MAX_MAIN_CONTEXT_MESSAGES &&
      collectedBytes < MAX_MAIN_CONTEXT_TOTAL_BYTES
    ) {
      const chunkLen = Math.min(
        TRANSCRIPT_SCAN_CHUNK_BYTES,
        cursorEnd,
        TRANSCRIPT_MAX_BACKWARD_SCAN_BYTES - scannedBytes,
      );
      const start = cursorEnd - chunkLen;
      const buf = Buffer.allocUnsafe(chunkLen);
      let readOff = 0;
      while (readOff < chunkLen) {
        const n = readSync(fd, buf, readOff, chunkLen - readOff, start + readOff);
        if (n <= 0) break;
        readOff += n;
      }
      cursorEnd = start;
      scannedBytes += readOff;

      const sliceBuf = buf.subarray(0, readOff);
      let decodeBuf: Buffer;

      if (droppingOversizedLine) {
        const lastNl = sliceBuf.lastIndexOf(0x0a);
        if (lastNl === -1) {
          if (cursorEnd === 0) break;
          continue;
        }
        droppingOversizedLine = false;
        carryBuf = Buffer.alloc(0);
        if (cursorEnd > 0) {
          const firstNl = sliceBuf.indexOf(0x0a);
          carryBuf = Buffer.from(sliceBuf.subarray(0, firstNl));
          if (firstNl >= lastNl) continue;
          decodeBuf = sliceBuf.subarray(firstNl + 1, lastNl);
        } else {
          decodeBuf = sliceBuf.subarray(0, lastNl);
        }
      } else {
        const combinedBuf =
          carryBuf.byteLength > 0 ? Buffer.concat([sliceBuf, carryBuf]) : sliceBuf;
        if (cursorEnd > 0) {
          const firstNl = combinedBuf.indexOf(0x0a);
          if (firstNl === -1) {
            if (combinedBuf.byteLength > MAX_BACKWARD_CARRY_LINE_BYTES) {
              carryBuf = Buffer.alloc(0);
              droppingOversizedLine = true;
            } else {
              carryBuf = Buffer.from(combinedBuf);
            }
            continue;
          }
          if (firstNl > MAX_BACKWARD_CARRY_LINE_BYTES) {
            carryBuf = Buffer.alloc(0);
            droppingOversizedLine = true;
          } else {
            carryBuf = Buffer.from(combinedBuf.subarray(0, firstNl));
          }
          decodeBuf = combinedBuf.subarray(firstNl + 1);
        } else {
          carryBuf = Buffer.alloc(0);
          decodeBuf = combinedBuf;
        }
      }

      if (decodeBuf.byteLength === 0) continue;
      const lines = decodeBuf.toString('utf8').split('\n');

      for (let i = lines.length - 1; i >= 0; i--) {
        const trimmed = lines[i]?.trim();
        if (!trimmed) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (!record(obj)) continue;
        const msg = params.codex ? codexMessage(obj, params.ownerId, seen) : agyMessage(obj);
        if (msg === 'boundary') {
          cursorEnd = 0;
          break;
        }
        if (!msg?.text) continue;
        const bounded = truncateUtf8Safe(msg.text, MAX_MAIN_CONTEXT_MESSAGE_BYTES);
        const text = bounded.truncated ? `${bounded.slice}…` : bounded.slice;
        const bytes = Buffer.byteLength(text, 'utf8') + (msg.role === 'User' ? 12 : 16);
        if (collectedBytes + bytes > MAX_MAIN_CONTEXT_TOTAL_BYTES) {
          cursorEnd = 0;
          break;
        }
        collectedReversed.push({ role: msg.role, text });
        collectedBytes += bytes;
        if (collectedReversed.length >= MAX_MAIN_CONTEXT_MESSAGES) {
          cursorEnd = 0;
          break;
        }
      }
    }
  } catch {
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }

  if (collectedReversed.length === 0) {
    if (cacheKey && cacheStamp) {
      if (snapshotMemoCache.size >= MAX_SNAPSHOT_CACHE_ENTRIES && !snapshotMemoCache.has(cacheKey)) {
        const oldest = snapshotMemoCache.keys().next().value;
        if (oldest !== undefined) snapshotMemoCache.delete(oldest);
      }
      snapshotMemoCache.set(cacheKey, { stamp: cacheStamp, snapshot: undefined });
    }
    return undefined;
  }
  const chronological = collectedReversed.reverse();
  const formatted = chronological.map((m) => `[${m.role}]:\n${m.text}`).join('\n\n');
  const byteLength = Buffer.byteLength(formatted, 'utf8');
  const digest = hash.update(formatted, 'utf8').digest('hex');
  const preview: ContextSeedPreview = {
    source: 'main_chat',
    ownerConversationId: params.ownerId,
    throughByteOffset,
    digest,
    messageCount: chronological.length,
    byteLength,
  };
  const snapshot: MainConversationSnapshot = {
    ownerConversationId: params.ownerId,
    throughByteOffset,
    digest,
    messageCount: chronological.length,
    byteLength,
    text: formatted,
    preview,
  };
  if (cacheKey && cacheStamp) {
    if (snapshotMemoCache.size >= MAX_SNAPSHOT_CACHE_ENTRIES && !snapshotMemoCache.has(cacheKey)) {
      const oldest = snapshotMemoCache.keys().next().value;
      if (oldest !== undefined) snapshotMemoCache.delete(oldest);
    }
    snapshotMemoCache.set(cacheKey, { stamp: cacheStamp, snapshot });
  }
  return snapshot;
}

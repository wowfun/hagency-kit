import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  assertCancelScope,
  assertEffortIdentifier,
  assertInspectAction,
  assertOnApprovalRequest,
  assertPermissionTier,
  assertRuntimePreference,
  assertSessionAliasName,
  assertTurnIntent,
  AuthorizationError,
  CANCEL_SCOPES,
  canonicalizeAllowedRoots,
  DaemonClient,
  DEFAULT_HOST_WAIT_MS,
  DEFAULT_UI_FIRST_WAIT_MS,
  extractSessionIdFromRoutingMetadata,
  INSPECT_ACTIONS,
  isExactUuid,
  isPathWithinAllowedRoots,
  MAX_EXCLUSION_RULES,
  MAX_HOST_WAIT_MS,
  MAX_IPC_LINE_BYTES,
  NdjsonLineFramer,
  ON_APPROVAL_REQUEST_MODES,
  parseActionResolutionInput,
  parseRoutingStubInfo,
  parseSessionIdFromStubOrUri,
  PERMISSION_TIERS,
  resolveCallerHomeDir,
  resolveDaemonPaths,
  resolveDefaultAgyPluginDataDir,
  RUNTIME_PREFERENCES,
  SUBAGENT_STUB_EXTENSION,
  truncateUtf8Safe,
  TURN_INTENTS,
  WorkspaceFileError,
  type CallerPrincipalPayload,
  type ContextSeedCommit,
  type ContextSeedPreview,
  type GlobalPreferencesPatch,
  type PromptAttachmentInput,
  type ReadTranscriptResult,
  type ReadWorkspaceFileMode,
  type SessionRole,
  type UpdateSessionMetadataPatch,
  type WaitSnapshot,
} from '@hagency/subagent-core';
import {
  formatAgentsText,
  formatNativeSessionsText,
  formatPeekText,
  formatSessionsText,
  formatSnapshotText,
  renderPendingRequestBlock,
  resolveBundledDaemonEntryScript,
} from './format.js';
import { CARD_HTML, VIEWER_HTML, WORKBENCH_HTML } from './generated/ui-assets.js';
import {
  consumeViewAuthEnvelope,
  injectBootNonceIntoHtml,
  isModelToolCallMeta,
  UiLeaseError,
  UiLeaseRegistry,
  VIEW_AUTH_ARG_KEY,
  type UiLeaseRegistryOptions,
} from './ui-lease-registry.js';
import { DEFAULT_WAIT_CLI_MAX_INLINE_BYTES, runWaitCli } from './wait-cli.js';

export {
  DEFAULT_WAIT_CLI_MAX_INLINE_BYTES,
  formatAgentsText,
  formatNativeSessionsText,
  formatPeekText,
  formatSessionsText,
  formatSnapshotText,
  renderPendingRequestBlock,
  runWaitCli,
};

const __dirname = dirname(fileURLToPath(import.meta.url));
const MAX_PROMPT_FILE_BYTES = 512 * 1024;
const MAX_MCP_TURN_ATTACHMENTS = 12;
const MAX_MCP_SINGLE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_MCP_SINGLE_FILE_BYTES = 20 * 1024 * 1024;
const MAX_MCP_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_MAIN_CONTEXT_MESSAGES = 24;
const MAX_MAIN_CONTEXT_MESSAGE_BYTES = 2_400;
const MAX_MAIN_CONTEXT_TOTAL_BYTES = 20_000;
const TRANSCRIPT_SCAN_CHUNK_BYTES = 512 * 1024;
const TRANSCRIPT_MAX_BACKWARD_SCAN_BYTES = 2 * 1024 * 1024;
const SUPPORTED_MCP_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_MCP_VERSION = '2025-03-26';
const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
const MCP_UI_EXTENSION_ID = 'io.modelcontextprotocol/ui';

export const SERVER_NAME = 'agy-extra-harness';
export const CARD_RESOURCE_URI = 'ui://extra/card.html';
export const WORKBENCH_RESOURCE_URI = 'ui://extra/workbench.html';
export const VIEWER_RESOURCE_URI = 'ui://extra/viewer.html';

export interface McpHostOptions {
  readonly pluginDataDir?: string;
  readonly customStateDir?: string;
  readonly trustedPromptDirs?: readonly string[];
  readonly callerOwnerId?: string;
  readonly sharedTransport?: boolean;
  readonly progressHeartbeatIntervalMs?: number;
  readonly leaseOptions?: UiLeaseRegistryOptions;
  readonly conversationServiceBaseUrl?: string;
  readonly conversationServiceCsrfToken?: string;
  readonly daemonClient?: DaemonClient;
  readonly stdin?: Readable;
  readonly stdout?: Writable;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly inputSchema: {
    readonly type: 'object';
    readonly properties: Record<string, object>;
    readonly required?: readonly string[];
  };
  readonly _meta?: Record<string, unknown>;
}

export interface RunningMcpStdioServer {
  close(): void;
}

interface McpCallToolResult {
  readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>;
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
}

const PROGRESS_HEARTBEAT_TOOL_NAMES = new Set(['run', 'send', 'wait', 'respond']);
const DEFAULT_PROGRESS_HEARTBEAT_MS = 5_000;

const SUBAGENT_TOOL_NAMES = new Set([
  'run',
  'send',
  'steer',
  'wait',
  'respond',
  'inspect',
  'cancel',
]);

export const UI_GATED_TOOL_NAMES = new Set([
  'open_side_chat',
  'open_files',
  'view_transcript',
  'app_activate_view',
  'app_get_workbench_state',
  'app_query_workbench_sessions',
  'app_preview_context_seed',
  'app_list_directory',
  'app_create_directory',
  'app_register_workspace',
  'app_remove_workspace',
  'app_set_global_preferences',
  'app_probe_catalog',
  'app_list_native_sessions',
  'app_import_native_session',
  'app_read_transcript',
  'app_read_turn_output',
  'app_focus_transcript',
  'app_search_workspace_files',
  'app_list_workspace_directory',
  'app_read_workspace_file',
  'app_write_workspace_file',
  'app_create_workspace_file',
  'app_create_workspace_directory',
  'app_rename_workspace_entry',
  'app_reveal_in_file_manager',
  'app_delete_workspace_entry',
  'app_update_pinned_file',
  'app_list_slash_items',
  'app_send_session_message',
  'app_set_session_choices',
  'app_respond_session',
  'app_session_action',
  'app_update_session_metadata',
  'app_delete_session',
]);

function redirectConsoleToStderr(): void {
  const writeStderr = (...args: unknown[]): void => {
    const text = args
      .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ');
    process.stderr.write(`${text}\n`);
  };
  console.log = writeStderr;
  console.info = writeStderr;
  console.debug = writeStderr;
}

function tryReadLocalStubInfo(
  uriOrPath: string | undefined,
  pluginDataDir?: string,
  customStateDir?: string,
): { readonly sessionId: string; readonly agentId?: string; readonly viewToken?: string } | undefined {
  if (!uriOrPath) return undefined;
  let localPath: string;
  try {
    localPath = uriOrPath.startsWith('file://') ? fileURLToPath(uriOrPath) : uriOrPath;
  } catch {
    return undefined;
  }
  if (!isAbsolute(localPath) || !localPath.toLowerCase().endsWith(SUBAGENT_STUB_EXTENSION)) {
    return undefined;
  }
  const resolvedParent = resolve(dirname(localPath));
  const allowedParents = new Set<string>();
  if (pluginDataDir) {
    allowedParents.add(resolve(pluginDataDir, 'sessions'));
  }
  allowedParents.add(resolve(resolveDaemonPaths(customStateDir).stateDir, 'sessions'));
  const matchesAllowedParent =
    process.platform === 'win32'
      ? [...allowedParents].some((p) => p.toLowerCase() === resolvedParent.toLowerCase())
      : allowedParents.has(resolvedParent);
  if (!matchesAllowedParent) return undefined;

  try {
    const st = statSync(localPath);
    if (!st.isFile() || st.size > 2_048) return undefined;
    const raw = readFileSync(localPath, 'utf8');
    return parseRoutingStubInfo(raw);
  } catch {
    return undefined;
  }
}

function buildCardStructuredBootstrap(
  snapshot: WaitSnapshot,
  launchTicket?: string,
): Record<string, unknown> {
  const s = snapshot.session;
  const effectiveStopReason = snapshot.stopReason ?? s.lastStopReason;
  const rawDiag = snapshot.diagnostic ?? s.lastDiagnostic;
  const isSettled = snapshot.status === 'settled';
  const cardStatus =
    snapshot.status === 'running'
      ? s.state === 'starting'
        ? 'starting'
        : 'running'
      : snapshot.status === 'requires_action'
        ? 'requires_action'
        : effectiveStopReason === 'error' || s.state === 'failed'
          ? 'failed'
          : effectiveStopReason === 'cancelled'
            ? 'cancelled'
            : effectiveStopReason === 'completed'
              ? 'completed'
              : s.state;
  return {
    sessionId: s.sessionId,
    ...(snapshot.turnId ? { turnId: snapshot.turnId } : {}),
    ...(launchTicket ? { launchTicket } : {}),
    status: cardStatus,
    driver: s.driver,
    agentId: s.agentId,
    targetId: s.targetId,
    ...(s.name ? { name: s.name } : {}),
    ...(s.label ? { label: s.label } : {}),
    permissionTier: s.permissionTier,
    ...(s.reviewLocked ? { reviewLocked: true } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.effort ? { effort: s.effort } : {}),
    ...(s.resolvedRuntime ? { runtime: s.resolvedRuntime } : {}),
    createdAt: s.createdAt,
    ...(isSettled ? { completedAt: s.updatedAt } : {}),
    ...(effectiveStopReason ? { stopReason: effectiveStopReason } : {}),
    ...(rawDiag ? { diagnostic: truncateUtf8Safe(rawDiag, 384).slice } : {}),
    ...(s.transcriptFileUri ? { transcriptFileUri: s.transcriptFileUri } : {}),
  };
}

function isSafeBrainSubdirId(id: string | undefined): id is string {
  return Boolean(
    id &&
      id.length <= 128 &&
      !id.includes('\0') &&
      id !== '.' &&
      id !== '..' &&
      !/[/\\]/.test(id),
  );
}

function discoverBrainRootDirs(pluginDataDir?: string): string[] {
  const roots = new Set<string>();
  if (pluginDataDir && isAbsolute(pluginDataDir)) {
    roots.add(resolve(pluginDataDir, '..', '..', 'brain'));
  }
  const callerHome = resolveCallerHomeDir(process.env);
  if (callerHome && isAbsolute(callerHome)) {
    roots.add(resolve(callerHome, '.gemini', 'antigravity', 'brain'));
  }
  const osHome = homedir();
  if (osHome && isAbsolute(osHome)) {
    roots.add(resolve(osHome, '.gemini', 'antigravity', 'brain'));
  }
  return [...roots];
}

function isLikelyPluginRootDir(dirPath: string): boolean {
  return /[/\\]plugins[/\\]agy-extra-harness(?:[/\\]|$)/i.test(dirPath);
}

function normalizeCandidateDirectory(rawPathOrUri: unknown): string | undefined {
  if (typeof rawPathOrUri !== 'string') return undefined;
  const trimmed = rawPathOrUri.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;
  let localPath = trimmed;
  if (trimmed.startsWith('file://')) {
    try {
      localPath = fileURLToPath(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!isAbsolute(localPath)) return undefined;
  const resolved = resolve(localPath);
  if (isLikelyPluginRootDir(resolved)) return undefined;
  try {
    if (existsSync(resolved) && statSync(resolved).isDirectory()) {
      return resolved;
    }
  } catch {}
  return undefined;
}

function readTailLinesFromJsonl(filePath: string, maxScanBytes: number): string[] {
  let fd: number;
  try {
    fd = openSync(filePath, 'r');
  } catch {
    return [];
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return [];
    const readLen = Math.min(st.size, maxScanBytes);
    const startOffset = st.size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    let offset = 0;
    while (offset < readLen) {
      const n = readSync(fd, buf, offset, readLen - offset, startOffset + offset);
      if (n <= 0) break;
      offset += n;
    }
    const raw = buf.subarray(0, offset).toString('utf8');
    const lines = raw.split('\n');
    if (startOffset > 0 && lines.length > 0) {
      lines.shift();
    }
    return lines;
  } catch {
    return [];
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

function extractWorkspaceFromMetadata(
  meta: Record<string, unknown> | undefined,
): string | undefined {
  if (!meta) return undefined;
  const pickFromArray = (list: unknown): string | undefined => {
    if (!Array.isArray(list)) return undefined;
    for (const item of list) {
      const direct = normalizeCandidateDirectory(item);
      if (direct) return direct;
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        for (const v of [rec.uri, rec.path, rec.cwd, rec.rootUri]) {
          const dir = normalizeCandidateDirectory(v);
          if (dir) return dir;
        }
      }
    }
    return undefined;
  };
  const pickFromRecord = (rec: Record<string, unknown>): string | undefined => {
    for (const candidate of [
      rec['antigravity.google/cwd'],
      rec['com.google.antigravity/cwd'],
      rec['antigravity.google/workspace_path'],
      rec['com.google.antigravity/workspace_path'],
      rec['antigravity.google/workspace_uri'],
      rec['com.google.antigravity/workspace_uri'],
      rec['antigravity.google/project_path'],
      rec['com.google.antigravity/project_path'],
      rec.cwd,
      rec.workspacePath,
      rec.workspaceUri,
      rec.workspaceRoot,
      rec.projectPath,
      rec.rootUri,
      rec.path,
      rec.uri,
    ]) {
      const dir = normalizeCandidateDirectory(candidate);
      if (dir) return dir;
    }
    for (const listCandidate of [
      rec['antigravity.google/workspace_paths'],
      rec['com.google.antigravity/workspace_paths'],
      rec['antigravity.google/workspace_uris'],
      rec['com.google.antigravity/workspace_uris'],
      rec.workspacePaths,
      rec.workspaceUris,
      rec.workspaceRoots,
      rec.paths,
      rec.uris,
      rec.roots,
    ]) {
      const dir = pickFromArray(listCandidate);
      if (dir) return dir;
    }
    return undefined;
  };

  const direct = pickFromRecord(meta);
  if (direct) return direct;

  for (const nestedKey of [
    'com.google.antigravity/workspace',
    'antigravity.google/workspace',
    'com.google.antigravity/ui',
    'workspace',
    'project',
  ]) {
    const nested = meta[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const dir = pickFromRecord(nested as Record<string, unknown>);
      if (dir) return dir;
    }
  }
  return undefined;
}

function extractProjectIdFromMetadata(
  meta: Record<string, unknown> | undefined,
): string | undefined {
  if (!meta) return undefined;
  for (const candidate of [
    meta['antigravity.google/project_id'],
    meta['com.google.antigravity/project_id'],
    meta.projectId,
    meta.project_id,
  ]) {
    if (typeof candidate === 'string' && isSafeBrainSubdirId(candidate.trim())) {
      return candidate.trim();
    }
  }
  for (const nestedKey of ['project', 'workspace', 'com.google.antigravity/workspace']) {
    const nested = meta[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const rec = nested as Record<string, unknown>;
      for (const candidate of [rec.projectId, rec.project_id, nestedKey === 'project' ? rec.id : undefined]) {
        if (typeof candidate === 'string' && isSafeBrainSubdirId(candidate.trim())) {
          return candidate.trim();
        }
      }
    }
  }
  return undefined;
}

function readHeadLinesFromJsonl(filePath: string, maxScanBytes: number): string[] {
  let fd: number;
  try {
    fd = openSync(filePath, 'r');
  } catch {
    return [];
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return [];
    const readLen = Math.min(st.size, maxScanBytes);
    const buf = Buffer.allocUnsafe(readLen);
    let offset = 0;
    while (offset < readLen) {
      const n = readSync(fd, buf, offset, readLen - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const raw = buf.subarray(0, offset).toString('utf8');
    const lines = raw.split('\n');
    if (readLen < st.size && lines.length > 1) {
      lines.pop();
    }
    return lines;
  } catch {
    return [];
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

function extractWorkspaceFromTranscriptLines(lines: readonly string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const cwdMatch = /Command Working Directory:\s*([^\n\\"]+)/.exec(line);
    if (cwdMatch?.[1]) {
      const dir = normalizeCandidateDirectory(cwdMatch[1]);
      if (dir) return dir;
    }
    const activeWsMatch = /Active Workspaces:\s*(?:\\n|\n)\s*-\s*([^\n\\"]+)/.exec(line);
    if (activeWsMatch?.[1]) {
      const dir = normalizeCandidateDirectory(activeWsMatch[1]);
      if (dir) return dir;
    }
    const pathMatches = line.matchAll(/"Path"\s*:\s*"([^"]+)"/g);
    for (const m of pathMatches) {
      const rawP = m[1];
      if (
        !rawP ||
        !isAbsolute(rawP) ||
        rawP.includes('/.gemini/') ||
        rawP.includes('\\.gemini\\')
      ) {
        continue;
      }
      let cur = resolve(rawP);
      try {
        if (existsSync(cur) && !statSync(cur).isDirectory()) {
          cur = dirname(cur);
        }
      } catch {
        cur = dirname(cur);
      }
      let probe = cur;
      for (let depth = 0; depth < 12; depth++) {
        if (existsSync(join(probe, '.git')) && !isLikelyPluginRootDir(probe)) {
          return probe;
        }
        const parent = dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }
  }
  return undefined;
}

function inferWorkspaceFromConversationTranscript(
  ownerId: string,
  brainRoots: readonly string[],
): string | undefined {
  if (!isSafeBrainSubdirId(ownerId)) return undefined;
  const candidateNames = ['transcript.jsonl', 'transcript_full.jsonl'] as const;
  for (const brainRoot of brainRoots) {
    for (const fileName of candidateNames) {
      const transcriptPath = join(brainRoot, ownerId, '.system_generated', 'logs', fileName);
      if (!existsSync(transcriptPath)) continue;
      const tailLines = readTailLinesFromJsonl(transcriptPath, 256 * 1024);
      const fromTail = extractWorkspaceFromTranscriptLines(tailLines);
      if (fromTail) return fromTail;
      try {
        const st = statSync(transcriptPath);
        if (st.size > 256 * 1024) {
          const headLines = readHeadLinesFromJsonl(transcriptPath, 64 * 1024);
          const fromHead = extractWorkspaceFromTranscriptLines(headLines);
          if (fromHead) return fromHead;
        }
      } catch {}
    }
  }
  return undefined;
}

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

interface MainConversationSnapshot {
  readonly ownerConversationId: string;
  readonly throughByteOffset: number;
  readonly digest: string;
  readonly messageCount: number;
  readonly byteLength: number;
  readonly text: string;
  readonly preview: ContextSeedPreview;
}

const MAX_BACKWARD_CARRY_LINE_BYTES = 512 * 1024;
const HOOK_WORKSPACE_RECORD_TTL_MS = 7 * 24 * 60 * 60_000;

function resolveTranscriptFilePath(
  ownerId: string | undefined,
  brainRoots: readonly string[],
  recordedTranscriptPath?: string,
): string | undefined {
  if (!isSafeBrainSubdirId(ownerId)) return undefined;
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

export function extractMainConversationSnapshot(params: {
  readonly ownerId: string | undefined;
  readonly brainRoots: readonly string[];
  readonly recordedTranscriptPath?: string;
  readonly maxByteOffset?: number;
}): MainConversationSnapshot | undefined {
  if (!isSafeBrainSubdirId(params.ownerId)) return undefined;
  const transcriptPath = resolveTranscriptFilePath(
    params.ownerId,
    params.brainRoots,
    params.recordedTranscriptPath,
  );
  if (!transcriptPath) return undefined;

  let fd: number;
  try {
    fd = openSync(transcriptPath, 'r');
  } catch {
    return undefined;
  }

  const collectedReversed: Array<{ readonly role: 'User' | 'Assistant'; readonly text: string }> =
    [];
  let collectedBytes = 0;
  let throughByteOffset = 0;

  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return undefined;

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
        const source = obj.source;
        const type = obj.type;
        if (source === 'USER_EXPLICIT' && type === 'USER_INPUT') {
          const rawText =
            typeof obj.content === 'string' ? cleanUserTranscriptContent(obj.content) : '';
          const hasMedia = Array.isArray(obj.media) && obj.media.length > 0;
          const display = rawText || (hasMedia ? '[User attached image]' : '');
          if (!display) continue;
          const bounded = truncateUtf8Safe(display, MAX_MAIN_CONTEXT_MESSAGE_BYTES);
          const entryText = bounded.truncated ? `${bounded.slice}…` : bounded.slice;
          const entryBytes = Buffer.byteLength(entryText, 'utf8') + 12;
          if (
            collectedReversed.length > 0 &&
            collectedBytes + entryBytes > MAX_MAIN_CONTEXT_TOTAL_BYTES
          ) {
            cursorEnd = 0;
            break;
          }
          collectedReversed.push({ role: 'User', text: entryText });
          collectedBytes += entryBytes;
        } else if (source === 'MODEL' && type === 'PLANNER_RESPONSE') {
          const rawReply = typeof obj.content === 'string' ? obj.content.trim() : '';
          if (!rawReply) continue;
          const bounded = truncateUtf8Safe(rawReply, MAX_MAIN_CONTEXT_MESSAGE_BYTES);
          const entryText = bounded.truncated ? `${bounded.slice}…` : bounded.slice;
          const entryBytes = Buffer.byteLength(entryText, 'utf8') + 16;
          if (
            collectedReversed.length > 0 &&
            collectedBytes + entryBytes > MAX_MAIN_CONTEXT_TOTAL_BYTES
          ) {
            cursorEnd = 0;
            break;
          }
          collectedReversed.push({ role: 'Assistant', text: entryText });
          collectedBytes += entryBytes;
        }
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

  if (collectedReversed.length === 0) return undefined;
  const chronological = collectedReversed.reverse();
  const formatted = chronological.map((m) => `[${m.role}]:\n${m.text}`).join('\n\n');
  const byteLength = Buffer.byteLength(formatted, 'utf8');
  const digest = createHash('sha256').update(formatted, 'utf8').digest('hex');
  const preview: ContextSeedPreview = {
    source: 'main_chat',
    ownerConversationId: params.ownerId,
    throughByteOffset,
    digest,
    messageCount: chronological.length,
    byteLength,
  };
  return {
    ownerConversationId: params.ownerId,
    throughByteOffset,
    digest,
    messageCount: chronological.length,
    byteLength,
    text: formatted,
    preview,
  };
}

function parseClientContextSeedCommit(raw: unknown): ContextSeedCommit | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.mode === 'none') {
    return { mode: 'none' };
  }
  if (obj.mode === 'main_chat') {
    const ownerConversationId = requireNonEmptyString(
      obj.ownerConversationId,
      'contextSeed.ownerConversationId',
    ).trim();
    const throughByteOffset =
      typeof obj.throughByteOffset === 'number' && Number.isFinite(obj.throughByteOffset)
        ? Math.floor(obj.throughByteOffset)
        : -1;
    if (throughByteOffset <= 0) {
      throw new Error('contextSeed.throughByteOffset must be a positive integer.');
    }
    const digest = requireNonEmptyString(obj.digest, 'contextSeed.digest').trim();
    return {
      mode: 'main_chat',
      ownerConversationId,
      throughByteOffset,
      digest,
    };
  }
  if (obj.mode === 'peer_session') {
    const sourceSessionId = requireNonEmptyString(
      obj.sourceSessionId,
      'contextSeed.sourceSessionId',
    ).trim();
    const throughSeq =
      typeof obj.throughSeq === 'number' && Number.isFinite(obj.throughSeq)
        ? Math.floor(obj.throughSeq)
        : -1;
    if (throughSeq < 0) {
      throw new Error('contextSeed.throughSeq must be a non-negative integer.');
    }
    const digest = requireNonEmptyString(obj.digest, 'contextSeed.digest').trim();
    return {
      mode: 'peer_session',
      sourceSessionId,
      throughSeq,
      digest,
    };
  }
  throw new Error(`Invalid contextSeed.mode: "${String(obj.mode)}".`);
}

interface ResolvedCallIdentity {
  readonly ownerId?: string;
  readonly workerId?: string;
  readonly fromMeta: boolean;
}

function buildConversationPromptDirs(params: {
  readonly explicitTrustedDirs?: readonly string[];
  readonly brainRoots: readonly string[];
  readonly identity: ResolvedCallIdentity;
  readonly explicitFixedOwner?: string;
}): string[] {
  const candidates = new Set<string>();
  if (params.explicitTrustedDirs) {
    for (const d of params.explicitTrustedDirs) {
      if (d && isAbsolute(d)) candidates.add(resolve(d));
    }
  }
  const scopedIds: string[] = [];
  if (params.identity.fromMeta) {
    if (isSafeBrainSubdirId(params.identity.ownerId)) scopedIds.push(params.identity.ownerId);
    if (
      isSafeBrainSubdirId(params.identity.workerId) &&
      params.identity.workerId !== params.identity.ownerId
    ) {
      scopedIds.push(params.identity.workerId);
    }
  } else if (isSafeBrainSubdirId(params.explicitFixedOwner)) {
    scopedIds.push(params.explicitFixedOwner);
  }
  for (const brainRoot of params.brainRoots) {
    if (params.identity.fromMeta || isSafeBrainSubdirId(params.explicitFixedOwner)) {
      for (const sid of scopedIds) {
        candidates.add(resolve(brainRoot, sid));
      }
    } else {
      candidates.add(brainRoot);
    }
  }
  return [...candidates];
}

function isWithinAllowedRoots(realFile: string, rawRoots: readonly string[]): boolean {
  const existing = rawRoots.filter((dir) => {
    try {
      return existsSync(dir);
    } catch {
      return false;
    }
  });
  if (existing.length === 0) return false;
  const canonicalRoots = canonicalizeAllowedRoots(existing[0]!, existing.slice(1));
  return isPathWithinAllowedRoots(realFile, existing[0]!, existing.slice(1), canonicalRoots);
}

function resolveTurnPromptWithOptionalFile(params: {
  readonly rawPrompt: unknown;
  readonly rawPromptFile: unknown;
  readonly baseCwd?: string;
  readonly allowedWorkspaceDirs: readonly string[];
  readonly trustedPromptDirs: readonly string[];
}): string {
  if (params.rawPromptFile !== undefined && typeof params.rawPromptFile !== 'string') {
    throw new Error('promptFile must be a file path string when provided.');
  }
  const rawFile = typeof params.rawPromptFile === 'string' ? params.rawPromptFile.trim() : '';

  if (!rawFile) {
    if (typeof params.rawPrompt !== 'string' || params.rawPrompt.trim().length === 0) {
      throw new Error('prompt is required and must be a non-empty string (or pass promptFile).');
    }
    return params.rawPrompt;
  }

  if (params.rawPrompt !== undefined && typeof params.rawPrompt !== 'string') {
    throw new Error('prompt must be a string when provided.');
  }
  const inlinePrompt = typeof params.rawPrompt === 'string' ? params.rawPrompt.trim() : '';
  if (rawFile.includes('\0') || /^[/\\]{2}/.test(rawFile)) {
    throw new Error(
      `promptFile "${rawFile}" must reside within cwd, additionalDirectories, or a configured prompt artifact directory.`,
    );
  }

  const candidatePath = isAbsolute(rawFile)
    ? rawFile
    : params.baseCwd
      ? resolve(params.baseCwd, rawFile)
      : resolve(rawFile);

  let realFile: string;
  let st: ReturnType<typeof statSync>;
  try {
    realFile = realpathSync(candidatePath);
    st = statSync(realFile);
  } catch {
    throw new Error(`promptFile does not exist or cannot be resolved: "${rawFile}".`);
  }
  if (!st.isFile()) {
    throw new Error(`promptFile "${rawFile}" must point to a regular file.`);
  }
  if (st.size > MAX_PROMPT_FILE_BYTES) {
    throw new Error(
      `promptFile "${rawFile}" exceeds maximum size (${st.size} > ${MAX_PROMPT_FILE_BYTES} bytes).`,
    );
  }

  const allowed =
    isWithinAllowedRoots(realFile, params.allowedWorkspaceDirs) ||
    isWithinAllowedRoots(realFile, params.trustedPromptDirs);
  if (!allowed) {
    throw new Error(
      `promptFile "${rawFile}" must reside within cwd, additionalDirectories, or a configured prompt artifact directory.`,
    );
  }

  const fd = openSync(realFile, 'r');
  let buf: Buffer;
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`promptFile "${rawFile}" must point to a regular file.`);
    }
    if (fst.size > MAX_PROMPT_FILE_BYTES) {
      throw new Error(
        `promptFile "${rawFile}" exceeds maximum size (${fst.size} > ${MAX_PROMPT_FILE_BYTES} bytes).`,
      );
    }
    let chunkBuf = Buffer.allocUnsafe(
      Math.min(MAX_PROMPT_FILE_BYTES + 1, Math.max(fst.size + 1, 4_096)),
    );
    let totalRead = 0;
    while (totalRead <= MAX_PROMPT_FILE_BYTES) {
      if (totalRead === chunkBuf.length) {
        const grow = Math.min(65_536, MAX_PROMPT_FILE_BYTES + 1 - totalRead);
        if (grow <= 0) break;
        chunkBuf = Buffer.concat([chunkBuf, Buffer.allocUnsafe(grow)]);
      }
      const n = readSync(fd, chunkBuf, totalRead, chunkBuf.length - totalRead, null);
      if (n <= 0) break;
      totalRead += n;
    }
    if (totalRead > MAX_PROMPT_FILE_BYTES) {
      throw new Error(
        `promptFile "${rawFile}" exceeds maximum size (>${MAX_PROMPT_FILE_BYTES} bytes).`,
      );
    }
    buf = chunkBuf.subarray(0, totalRead);
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
  if (buf.includes(0)) {
    throw new Error(`promptFile "${rawFile}" appears to be binary; expected a UTF-8 text file.`);
  }
  const fileText = buf.toString('utf8').trim();
  if (!inlinePrompt && !fileText) {
    throw new Error(`promptFile "${rawFile}" is empty and no inline prompt was provided.`);
  }
  if (inlinePrompt && fileText) {
    return `${inlinePrompt}\n\n---\n\n${fileText}`;
  }
  return fileText || (params.rawPrompt as string);
}

function requireNonEmptyString(val: unknown, fieldName: string): string {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new Error(`${fieldName} is required and must be a non-empty string.`);
  }
  return val;
}

function requireValidatedWorkspaceCwd(rawCwd: unknown): string {
  if (typeof rawCwd !== 'string' || rawCwd.trim().length === 0) {
    throw new Error('cwd is required and must be a non-empty absolute workspace path string.');
  }
  const trimmed = rawCwd.trim();
  if (!isAbsolute(trimmed)) {
    throw new Error(
      `cwd must be an absolute workspace path (received relative path "${trimmed}").`,
    );
  }
  return trimmed;
}

function parseOptionalWorkspaceCwd(rawCwd: unknown): string | undefined {
  if (rawCwd === undefined) return undefined;
  if (typeof rawCwd !== 'string' || rawCwd.trim().length === 0) {
    throw new Error('cwd must be a non-empty absolute path string when provided.');
  }
  const trimmed = rawCwd.trim();
  if (!isAbsolute(trimmed)) {
    throw new Error(`cwd must be an absolute path when provided (received "${trimmed}").`);
  }
  return trimmed;
}

function pickFirstNonEmptyString(candidates: readonly unknown[]): string | undefined {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) {
      return c.trim();
    }
  }
  return undefined;
}

function resolveCallConversationIdentity(
  callParams: Record<string, unknown>,
  dedicatedFallbackOwnerId: string,
  isSharedMultiplexedTransport: boolean,
  allowUnscoped: boolean,
): ResolvedCallIdentity {
  const meta =
    callParams._meta && typeof callParams._meta === 'object' && !Array.isArray(callParams._meta)
      ? (callParams._meta as Record<string, unknown>)
      : undefined;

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

  return {
    ownerId: dedicatedFallbackOwnerId,
    fromMeta: false,
  };
}

const CACHED_TOOL_DEFINITIONS = new Map<boolean, readonly McpToolDefinition[]>();

export function buildToolDefinitions(uiNegotiated = false): McpToolDefinition[] {
  const cached = CACHED_TOOL_DEFINITIONS.get(uiNegotiated);
  if (cached) {
    return [...cached];
  }
  const inlineCardMeta = uiNegotiated ? { ui: { resourceUri: CARD_RESOURCE_URI } } : undefined;
  const appOnlyMeta = { ui: { visibility: ['app'] } };

  const delegationTools: McpToolDefinition[] = [
    {
      name: 'run',
      description:
        'Open an extra subagent session in the shared pool and start turn-1 (auto-resolves agent, runtime, model, effort, and permission defaults when omitted).',
      inputSchema: {
        type: 'object',
        properties: {
          agent: {
            type: 'string',
            description:
              'Extra agent ID (e.g. "codex", "dsh", "agy", "opencode", "codex-acp", "gemini", or custom ID). Omit for default.',
          },
          prompt: {
            type: 'string',
            description: 'Task instructions for the extra subagent (optional when promptFile is set).',
          },
          promptFile: {
            type: 'string',
            description:
              'Optional UTF-8 file path (<= 512 KiB inside cwd, additionalDirectories, or Antigravity brain/) sent as or appended to prompt.',
          },
          cwd: {
            type: 'string',
            description: 'Absolute workspace directory for the subagent session.',
          },
          name: {
            type: 'string',
            description: 'Optional lowercase session alias unique per (conversation, role).',
          },
          label: {
            type: 'string',
            description: 'Short 2-5 word session label.',
          },
          intent: {
            type: 'string',
            enum: [...TURN_INTENTS],
            description: '"review" (permanently locks session to "read-only") or "task".',
          },
          additionalDirectories: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional extra directories granted alongside cwd.',
          },
          runtime: {
            type: 'string',
            enum: [...RUNTIME_PREFERENCES],
            description: 'OS runtime preference: "auto" (default), "native", "wsl", or "windows".',
          },
          permissionTier: {
            type: 'string',
            enum: [...PERMISSION_TIERS],
            description:
              'Host permission mirror: "read-only", "workspace-write", "auto-review", or "full-access".',
          },
          onApprovalRequest: {
            type: 'string',
            enum: [...ON_APPROVAL_REQUEST_MODES],
            description:
              'Per-turn escalation policy: "ask" (default, yields requires_action) or "deny" (auto-declines escalations without blocking).',
          },
          keepOpen: {
            type: 'boolean',
            description:
              'Default false (3-min ephemeral linger before auto-cleanup). Pass true to retain full idle TTL for multi-turn send.',
          },
          model: {
            type: 'string',
            description: 'Optional model ID override.',
          },
          effort: {
            type: 'string',
            description: 'Optional reasoning effort (e.g. "low", "medium", "high", "xhigh").',
          },
          resumeNativeSessionId: {
            type: 'string',
            description:
              'Optional native ACP session ID (e.g. "ses_...") to reattach an existing target session in cwd.',
          },
          clientRequestId: {
            type: 'string',
            description: 'Optional idempotency key deduplicating retried run calls.',
          },
          waitMs: {
            type: 'number',
            description: `Wait budget in ms (default ${DEFAULT_UI_FIRST_WAIT_MS}ms on UI hosts / ${DEFAULT_HOST_WAIT_MS}ms on CLI, max ${MAX_HOST_WAIT_MS}; pass 0 for parallel fan-out).`,
          },
        },
        required: ['cwd'],
      },
      ...(inlineCardMeta ? { _meta: inlineCardMeta } : {}),
    },
    {
      name: 'send',
      description:
        'Start the next turn on an idle extra subagent session (or switch agent/model via Portable Context Handoff).',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            description: 'Target subagent sessionId UUID or alias.',
          },
          agent: {
            type: 'string',
            description: 'Optional new extra agent ID (switches cleanly with Portable Context Handoff).',
          },
          prompt: {
            type: 'string',
            description: 'Follow-up prompt (optional when promptFile is set).',
          },
          promptFile: {
            type: 'string',
            description: 'Optional UTF-8 file path (<= 512 KiB) sent as or appended to prompt.',
          },
          permissionTier: {
            type: 'string',
            enum: [...PERMISSION_TIERS],
            description:
              'Optional updated permission tier (locked to read-only if session was created with intent="review").',
          },
          onApprovalRequest: {
            type: 'string',
            enum: [...ON_APPROVAL_REQUEST_MODES],
            description: 'Per-turn escalation policy: "ask" (default) or "deny".',
          },
          keepOpen: {
            type: 'boolean',
            description: 'Default true on send; pass false to switch back to ephemeral linger.',
          },
          model: { type: 'string', description: 'Optional model override.' },
          effort: { type: 'string', description: 'Optional reasoning effort override.' },
          clientRequestId: {
            type: 'string',
            description: 'Optional idempotency key deduplicating retried send calls.',
          },
          waitMs: {
            type: 'number',
            description: `Wait budget in ms (default ${DEFAULT_UI_FIRST_WAIT_MS}ms on UI hosts / ${DEFAULT_HOST_WAIT_MS}ms on CLI, max ${MAX_HOST_WAIT_MS}).`,
          },
        },
        required: ['sessionId'],
      },
      ...(inlineCardMeta ? { _meta: inlineCardMeta } : {}),
    },
    {
      name: 'steer',
      description: 'Inject live mid-turn guidance into a running extra subagent turn.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Running subagent sessionId or alias.' },
          message: { type: 'string', description: 'Mid-turn steering instruction.' },
          expectedTurnId: {
            type: 'string',
            description: 'Optional active turnId fence (e.g. "turn-1").',
          },
        },
        required: ['sessionId', 'message'],
      },
    },
    {
      name: 'wait',
      description: 'Wait up to waitMs for a running subagent turn to reach settled or requires_action.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Target subagent sessionId or alias.' },
          turnId: { type: 'string', description: 'Optional turnId to observe.' },
          waitMs: {
            type: 'number',
            description: `Wait duration in ms (default ${DEFAULT_HOST_WAIT_MS}, max ${MAX_HOST_WAIT_MS}).`,
          },
        },
        required: ['sessionId'],
      },
    },
    {
      name: 'respond',
      description:
        'Idempotently resolve one (requestId) or batch one-shot (requestIds) pending actions on a subagent session in requires_action.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Target subagent sessionId or alias.' },
          requestId: {
            type: 'string',
            description: 'Single pending requestId from requires_action.',
          },
          requestIds: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Batch of one-shot permission requestIds ("approved" | "denied" | "cancelled" only).',
          },
          decision: {
            type: 'string',
            enum: ['approved', 'denied', 'cancelled', 'selected', 'answers'],
            description: 'Resolution kind.',
          },
          optionId: {
            type: 'string',
            description: 'Exact optionId when decision="selected".',
          },
          rememberForSession: {
            type: 'boolean',
            description:
              'When decision="approved" on a single requestId, remember for matching scope and permissionTier.',
          },
          answers: {
            type: 'object',
            additionalProperties: {
              oneOf: [
                { type: 'string' },
                { type: 'number' },
                { type: 'boolean' },
                { type: 'array', items: { type: 'string' } },
              ],
            },
            description: 'Map of field/question ID -> value when decision="answers".',
          },
          waitMs: {
            type: 'number',
            description: `Wait budget in ms after unblocking (default ${DEFAULT_HOST_WAIT_MS}, max ${MAX_HOST_WAIT_MS}).`,
          },
        },
        required: ['sessionId', 'decision'],
      },
    },
    {
      name: 'inspect',
      description:
        'Read-only discovery and paging for extra agents, subagent sessions, native sessions, settled turn outputs, or truncated request details.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [...INSPECT_ACTIONS],
            description: '"agents", "sessions", "native_sessions", "output", or "request".',
          },
          cwd: {
            type: 'string',
            description: 'Optional absolute workspace path when action="agents" or "native_sessions".',
          },
          agent: {
            type: 'string',
            description: 'Optional extra ACP agent ID when action="native_sessions".',
          },
          cursor: {
            type: 'string',
            description: 'Optional pagination cursor when action="native_sessions".',
          },
          includeClosed: {
            type: 'boolean',
            description: 'Include retained closed sessions when action="sessions" (default true).',
          },
          sessionId: {
            type: 'string',
            description: 'Target subagent sessionId or alias when action="output" or "request".',
          },
          turnId: {
            type: 'string',
            description: 'Optional turnId when action="output".',
          },
          requestId: {
            type: 'string',
            description: 'Pending requestId when action="request".',
          },
          offset: {
            type: 'number',
            description: 'Character offset for paging output or request details (default 0).',
          },
          limit: {
            type: 'number',
            description: 'Max characters to return.',
          },
        },
        required: ['action'],
      },
    },
    {
      name: 'cancel',
      description:
        'Stop an active turn (scope="turn") or close a subagent session and reap its subprocess group (scope="session", default).',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Target subagent sessionId or alias.' },
          scope: {
            type: 'string',
            enum: [...CANCEL_SCOPES],
            description:
              '"session" (default: close subprocess, retain transcript) or "turn" (interrupt turn, keep idle).',
          },
        },
        required: ['sessionId'],
      },
    },
  ];

  if (!uiNegotiated) {
    return delegationTools;
  }

  const uiTools: McpToolDefinition[] = [
    {
      name: 'open_side_chat',
      title: 'Extra Side Chat',
      description: 'Open the Extra Harness workbench or Extra Side Chat panel.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
        },
      },
      _meta: {
        ui: { resourceUri: WORKBENCH_RESOURCE_URI, visibility: ['app'] },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Extra Side Chat', hideFloatingComposer: true },
            { type: 'global', title: 'Extra Harness' },
          ],
        },
      },
    },
    {
      name: 'open_files',
      title: 'Extra Files',
      description: 'Open Extra Files in the side pane for the current conversation workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
        },
      },
      _meta: {
        ui: { resourceUri: WORKBENCH_RESOURCE_URI, visibility: ['app'] },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Extra Files', hideFloatingComposer: true },
          ],
        },
      },
    },
    {
      name: 'view_transcript',
      title: 'Extra Subagent Transcript',
      description: 'Open a live or retained extra subagent transcript in the side pane.',
      inputSchema: {
        type: 'object',
        properties: {
          uri: { type: 'string', description: 'Transcript routing stub URI.' },
          sessionId: { type: 'string', description: 'Optional subagent sessionId.' },
          viewToken: { type: 'string', description: 'Optional read-only viewToken.' },
        },
      },
      _meta: {
        ui: { resourceUri: VIEWER_RESOURCE_URI, visibility: ['app'] },
        'com.google.antigravity/ui': {
          entrypoints: [
            {
              type: 'file',
              title: 'Extra Subagent Transcript',
              patterns: [`*${SUBAGENT_STUB_EXTENSION}`],
              extensions: [SUBAGENT_STUB_EXTENSION],
            },
          ],
        },
      },
    },
    {
      name: 'app_activate_view',
      description: 'Complete two-legged MCP App view handshake and acquire a scoped view lease.',
      inputSchema: {
        type: 'object',
        properties: {
          [VIEW_AUTH_ARG_KEY]: {
            type: 'object',
            properties: {
              bootNonce: { type: 'string' },
              launchTicket: { type: 'string' },
              hostSurfaceCaps: { type: 'object' },
            },
          },
        },
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_get_workbench_state',
      description: 'Read workbench preferences, workspace groups, and optional main-chat seed preview.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
          agentId: { type: 'string' },
          includeSubagents: { type: 'boolean' },
          focusSessionId: { type: 'string' },
        },
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_query_workbench_sessions',
      description: 'Query workspace-grouped workbench sessions with keyset cursor pagination and search.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
          cursor: { type: 'string' },
          limit: { type: 'number' },
          includeSubagents: { type: 'boolean' },
          includeArchived: { type: 'boolean' },
          searchQuery: { type: 'string' },
          focusSessionId: { type: 'string' },
        },
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_preview_context_seed',
      description: 'Compute a reference-only context seed digest for main_chat or peer_session.',
      inputSchema: {
        type: 'object',
        properties: {
          source: { type: 'string', enum: ['main_chat', 'peer_session'] },
          sourceSessionId: { type: 'string' },
        },
        required: ['source'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_list_directory',
      description: 'List subdirectories under an existing host directory for the workspace picker.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          showHidden: { type: 'boolean' },
        },
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_create_directory',
      description: 'Create a single-segment child folder inside an existing parent directory.',
      inputSchema: {
        type: 'object',
        properties: {
          parentPath: { type: 'string' },
          name: { type: 'string' },
        },
        required: ['parentPath', 'name'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_register_workspace',
      description: 'Register an existing real directory in the workbench workspace list.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
        },
        required: ['path'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_remove_workspace',
      description: 'Hide a workspace from the workbench list without deleting files or history.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
        },
        required: ['path'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_set_global_preferences',
      description: 'Update global or subagent override defaults in global harness-plugins.json.',
      inputSchema: {
        type: 'object',
        properties: {
          patch: { type: 'object' },
          agentId: { type: 'string' },
          cwd: { type: 'string' },
          includeSubagents: { type: 'boolean' },
        },
        required: ['patch'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_probe_catalog',
      description: 'Probe advertised models and reasoning efforts for an extra agent.',
      inputSchema: {
        type: 'object',
        properties: {
          agentId: { type: 'string' },
          cwd: { type: 'string' },
          force: { type: 'boolean' },
        },
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_list_native_sessions',
      description: 'On-demand ACP session/list query for workspace native sessions.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string' },
          cwd: { type: 'string' },
          cursor: { type: 'string' },
          includeDeleted: { type: 'boolean' },
        },
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_import_native_session',
      description: 'Import an authorized native ACP session into ui_private workbench history.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string' },
          nativeSessionId: { type: 'string' },
          cwd: { type: 'string' },
          title: { type: 'string' },
          includeDeleted: { type: 'boolean' },
        },
        required: ['agent', 'nativeSessionId', 'cwd'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_read_transcript',
      description: 'Read live or retained transcript events and turns for an authorized session.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          afterSeq: { type: 'number' },
          scope: { type: 'string', enum: ['card', 'full'] },
          focusTurnId: { type: 'string' },
          turnsLimit: { type: 'number' },
          includeOutputForTurnId: { type: 'string' },
          knownBaseline: {
            type: 'object',
            properties: {
              epochId: { type: 'string' },
              scopeKey: { type: 'string' },
              turnsRevision: { type: 'number' },
            },
            required: ['epochId', 'scopeKey', 'turnsRevision'],
          },
          knownCommandsRevision: { type: 'number' },
          waitMs: { type: 'number' },
        },
        required: ['sessionId'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_search_workspace_files',
      description:
        'Search authorized workspace directories and files for composer @ references and the Files pane.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          cwd: { type: 'string' },
          query: { type: 'string' },
          limit: { type: 'number' },
          includeHidden: { type: 'boolean' },
          respectGitignore: { type: 'boolean' },
          excludeRules: {
            type: 'array',
            items: { type: 'string' },
          },
        },
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_list_workspace_directory',
      description:
        'List one level of an authorized workspace directory for the right-dock Files tree.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
          relativePath: { type: 'string' },
        },
        required: ['cwd'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_read_workspace_file',
      description:
        'Read a bounded text page or raster image payload from an authorized workspace file.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
          relativePath: { type: 'string' },
          mode: { type: 'string', enum: ['text', 'bytes'] },
          offset: { type: 'number' },
          maxBytes: { type: 'number' },
          expectedVersion: { type: 'string' },
        },
        required: ['cwd', 'relativePath'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_write_workspace_file',
      description:
        'Atomically update an existing regular text file inside an authorized workspace with SHA-256 optimistic concurrency. In-workspace aliases preserve the link and update its target.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
          relativePath: { type: 'string' },
          content: { type: 'string' },
          expectedSha256: { type: 'string' },
          force: { type: 'boolean' },
        },
        required: ['cwd', 'relativePath', 'content'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_create_workspace_file',
      description:
        'Create a new file (and any missing parent directories) inside an authorized workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
          relativePath: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['cwd', 'relativePath'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_create_workspace_directory',
      description:
        'Create a new folder (and any missing parent directories) inside an authorized workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
          relativePath: { type: 'string' },
        },
        required: ['cwd', 'relativePath'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_rename_workspace_entry',
      description:
        'Rename or move an existing file or folder inside an authorized workspace and update pinned-file records.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
          oldRelativePath: { type: 'string' },
          newRelativePath: { type: 'string' },
        },
        required: ['cwd', 'oldRelativePath', 'newRelativePath'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_reveal_in_file_manager',
      description:
        'Reveal a workspace file, folder, or workspace root in the host OS file manager.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
          relativePath: { type: 'string' },
        },
        required: ['cwd'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_delete_workspace_entry',
      description:
        'Delete a file or directory inside an authorized workspace (Windows Recycle Bin when permanent=false on win32, permanent removal when permanent=true).',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
          relativePath: { type: 'string' },
          permanent: { type: 'boolean' },
          linkOnly: { type: 'boolean', description: 'Only unlink a link entry, never its target.' },
        },
        required: ['cwd', 'relativePath', 'permanent'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_update_pinned_file',
      description:
        'Pin or unpin an authorized workspace file in the workbench left-sidebar Pinned section.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceCwd: { type: 'string' },
          relativePath: { type: 'string' },
          pinned: { type: 'boolean' },
        },
        required: ['workspaceCwd', 'relativePath', 'pinned'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_list_slash_items',
      description: 'List authorized live session commands and workspace/user skills for composer / triggers.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          cwd: { type: 'string' },
          agentId: { type: 'string' },
          query: { type: 'string' },
        },
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_read_turn_output',
      description: 'Read a UTF-8 byte-offset slice of a specific turn answer.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          turnId: { type: 'string' },
          byteOffset: { type: 'number' },
          maxBytes: { type: 'number' },
        },
        required: ['sessionId', 'turnId'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_focus_transcript',
      description: 'Record the subagent sessionId requested by an Inline Card before opening fileView.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
        },
        required: ['sessionId'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_send_session_message',
      description:
        'Atomically materialize a Turn-1 side_chat draft, send a follow-up turn, or steer a running turn.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          role: { type: 'string', enum: ['side_chat', 'subagent'] },
          cwd: { type: 'string' },
          agent: { type: 'string' },
          model: { type: 'string' },
          effort: { type: 'string' },
          permissionTier: { type: 'string', enum: [...PERMISSION_TIERS] },
          runtime: { type: 'string', enum: [...RUNTIME_PREFERENCES] },
          contextSeed: { type: 'object' },
          message: { type: 'string' },
          attachments: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: ['image', 'file'] },
                name: { type: 'string' },
                mimeType: { type: 'string' },
                byteLength: { type: 'number' },
                dataBase64: { type: 'string' },
              },
              required: ['name', 'mimeType', 'byteLength', 'dataBase64'],
            },
          },
          mode: { type: 'string', enum: ['send', 'steer'] },
          expectedTurnId: { type: 'string' },
          clientRequestId: { type: 'string' },
          afterSeq: { type: 'number' },
        },
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_set_session_choices',
      description:
        'Update agent, permissionTier, model, or effort on an idle non-reviewLocked side_chat session.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          expectedRevision: { type: 'number' },
          agent: { type: 'string' },
          permissionTier: { type: 'string', enum: [...PERMISSION_TIERS] },
          model: { type: ['string', 'null'] as unknown as 'string' },
          effort: { type: ['string', 'null'] as unknown as 'string' },
          runtime: { type: 'string', enum: [...RUNTIME_PREFERENCES] },
        },
        required: ['sessionId'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_respond_session',
      description: 'Resolve a pending action request from the Inline Card, Viewer, or Workbench.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          requestId: { type: 'string' },
          requestIds: { type: 'array', items: { type: 'string' } },
          resolution: { type: 'object' },
          afterSeq: { type: 'number' },
        },
        required: ['sessionId', 'resolution'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_session_action',
      description: 'Interrupt, close, acknowledge wake, or dismiss stale wake on an authorized session.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          action: {
            type: 'string',
            enum: ['interrupt', 'close', 'ack_wake', 'dismiss_stale_wake'],
          },
          expectedTurnId: { type: 'string' },
          turnId: { type: 'string' },
          lease: { type: 'boolean' },
          release: { type: 'boolean' },
        },
        required: ['sessionId', 'action'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_update_session_metadata',
      description: 'Rename, pin/unpin, archive/restore, or dismiss seeded context on a side_chat session.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          patch: { type: 'object' },
        },
        required: ['sessionId', 'patch'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_delete_session',
      description: 'Permanently delete a side_chat session after writing native privacy tombstones.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
        },
        required: ['sessionId'],
      },
      _meta: appOnlyMeta,
    },
  ];

  const decoratedUiTools: McpToolDefinition[] = uiTools.map((tool) => {
    if (!tool.name.startsWith('app_') || tool.name === 'app_activate_view') {
      return tool;
    }
    return {
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...tool.inputSchema.properties,
          [VIEW_AUTH_ARG_KEY]: {
            type: 'object',
            properties: {
              leaseToken: { type: 'string' },
            },
          },
        },
      },
    };
  });

  const built = [...delegationTools, ...decoratedUiTools];
  CACHED_TOOL_DEFINITIONS.set(uiNegotiated, built);
  return [...built];
}

export async function createAndStartMcpServer(
  options: McpHostOptions = {},
): Promise<RunningMcpStdioServer> {
  redirectConsoleToStderr();

  const explicitFixedOwner =
    options.callerOwnerId ??
    (!options.sharedTransport &&
    typeof process.env.ANTIGRAVITY_CONVERSATION_ID === 'string' &&
    process.env.ANTIGRAVITY_CONVERSATION_ID.trim().length > 0
      ? process.env.ANTIGRAVITY_CONVERSATION_ID.trim()
      : undefined);
  const isSharedMultiplexedTransport =
    Boolean(options.sharedTransport) && options.callerOwnerId === undefined;
  const dedicatedConnectionOwnerId = explicitFixedOwner ?? `mcp-conn-${randomUUID()}`;

  const daemonEntryScript = resolveBundledDaemonEntryScript(__dirname);
  const daemonClient =
    options.daemonClient ??
    new DaemonClient({
      daemonEntryScript,
      customStateDir: options.customStateDir,
      autoStart: true,
    });

  const daemonPaths = resolveDaemonPaths(options.customStateDir);
  const leaseRegistry = new UiLeaseRegistry({
    bootSecretKeyPath: join(daemonPaths.persistDir, 'ui-boot-secret.key'),
    ...options.leaseOptions,
  });
  const effectivePluginDataDir = (): string =>
    options.pluginDataDir ?? resolveDefaultAgyPluginDataDir(process.env);

  const discoveredBrainRoots = discoverBrainRootDirs(options.pluginDataDir);
  const getPromptDirsForCall = (identity: ResolvedCallIdentity): string[] =>
    buildConversationPromptDirs({
      explicitTrustedDirs: options.trustedPromptDirs,
      brainRoots: discoveredBrainRoots,
      identity,
      explicitFixedOwner,
    });
  const cardBootstrap = (snap: WaitSnapshot, mintTicket = false): Record<string, unknown> => {
    const launchTicket = mintTicket
      ? leaseRegistry.mintLaunchTicket({
          ticketClass: 'card',
          boundSessionId: snap.session.sessionId,
          ...(snap.turnId ? { turnId: snap.turnId } : {}),
        })
      : undefined;
    return buildCardStructuredBootstrap(snap, launchTicket);
  };
  const isSnapshotError = (snap: WaitSnapshot): boolean =>
    snap.status === 'settled' &&
    (snap.stopReason === 'error' || snap.session.state === 'failed');
  const formatSnapshotReply = (
    snap: WaitSnapshot,
    opts?: { readonly includeCard?: boolean; readonly compactRunning?: boolean },
  ): McpCallToolResult => ({
    content: [
      { type: 'text', text: formatSnapshotText(snap, { compactRunning: opts?.compactRunning }) },
    ],
    ...(opts?.includeCard ? { structuredContent: cardBootstrap(snap, true) } : {}),
    ...(isSnapshotError(snap) ? { isError: true } : {}),
  });

  let uiNegotiated = false;
  let clientSupportsRoots = false;
  let negotiatedWorkspaceRoots: string[] = [];
  let nextServerRpcId = 1;
  const pendingServerRpcs = new Map<
    string,
    {
      readonly timer: NodeJS.Timeout;
      resolve(result: unknown): void;
      reject(err: Error): void;
    }
  >();
  const inFlightToolCalls = new Map<string, AbortController>();

  const hookWorkspaceRecordCache = new Map<
    string,
    {
      readonly mtimeMs: number;
      readonly size: number;
      readonly checkedAt: number;
      readonly value:
        | { readonly cwd?: string; readonly transcriptPath?: string; readonly projectId?: string }
        | undefined;
    }
  >();
  const projectWorkspaceRecordCache = new Map<
    string,
    {
      readonly mtimeMs: number;
      readonly size: number;
      readonly checkedAt: number;
      readonly cwd: string | undefined;
    }
  >();
  const inferredTranscriptWorkspaceCache = new Map<
    string,
    { readonly stamp: string; readonly cwd: string | undefined; readonly checkedAt: number }
  >();
  const EPHEMERAL_META_WORKSPACE_TTL_MS = 5 * 60_000;
  const ephemeralMetaWorkspaceByOwner = new Map<
    string,
    { readonly cwd: string; readonly expiresAt: number }
  >();
  const conversationServiceLookupCache = new Map<
    string,
    { readonly expiresAt: number; readonly cwd: string | undefined }
  >();
  const inFlightConversationServiceLookup = new Map<string, Promise<string | undefined>>();

  const listCandidatePluginDataDirs = (): string[] => {
    const dataDirs: string[] = [];
    if (options.pluginDataDir && isAbsolute(options.pluginDataDir)) {
      dataDirs.push(options.pluginDataDir);
    }
    const defaultDataDir = resolveDefaultAgyPluginDataDir(process.env);
    if (defaultDataDir && isAbsolute(defaultDataDir) && !dataDirs.includes(defaultDataDir)) {
      dataDirs.push(defaultDataDir);
    }
    return dataDirs;
  };

  const rememberEphemeralMetaWorkspace = (ownerId: string | undefined, cwd: string | undefined): void => {
    if (!ownerId || !cwd) return;
    if (ephemeralMetaWorkspaceByOwner.size >= 64 && !ephemeralMetaWorkspaceByOwner.has(ownerId)) {
      const oldest = ephemeralMetaWorkspaceByOwner.keys().next().value;
      if (oldest) ephemeralMetaWorkspaceByOwner.delete(oldest);
    }
    ephemeralMetaWorkspaceByOwner.set(ownerId, {
      cwd,
      expiresAt: Date.now() + EPHEMERAL_META_WORKSPACE_TTL_MS,
    });
  };

  const readRecordedHookWorkspaceRecord = (
    ownerId: string | undefined,
  ): { readonly cwd?: string; readonly transcriptPath?: string; readonly projectId?: string } | undefined => {
    if (!isSafeBrainSubdirId(ownerId)) return undefined;
    const now = Date.now();
    for (const dir of listCandidatePluginDataDirs()) {
      const recordPath = join(dir, 'workspaces', `${ownerId}.json`);
      const cachedFast = hookWorkspaceRecordCache.get(recordPath);
      if (cachedFast && now - cachedFast.checkedAt < 2_000) {
        if (now - cachedFast.mtimeMs >= HOOK_WORKSPACE_RECORD_TTL_MS) continue;
        if (cachedFast.value) return cachedFast.value;
        continue;
      }
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(recordPath);
      } catch {
        hookWorkspaceRecordCache.delete(recordPath);
        continue;
      }
      if (!st.isFile()) continue;
      const cached = hookWorkspaceRecordCache.get(recordPath);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        if (now - st.mtimeMs >= HOOK_WORKSPACE_RECORD_TTL_MS) continue;
        hookWorkspaceRecordCache.set(recordPath, { ...cached, checkedAt: now });
        if (cached.value) return cached.value;
        continue;
      }
      try {
        const parsed = JSON.parse(readFileSync(recordPath, 'utf8')) as {
          cwd?: unknown;
          workspacePaths?: unknown;
          transcriptPath?: unknown;
          projectId?: unknown;
          updatedAt?: unknown;
        };
        const recordTs =
          typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
            ? parsed.updatedAt
            : st.mtimeMs;
        if (now - recordTs >= HOOK_WORKSPACE_RECORD_TTL_MS) {
          hookWorkspaceRecordCache.delete(recordPath);
          continue;
        }
        let resolvedCwd = normalizeCandidateDirectory(parsed.cwd);
        if (!resolvedCwd && Array.isArray(parsed.workspacePaths)) {
          for (const item of parsed.workspacePaths) {
            const norm = normalizeCandidateDirectory(item);
            if (norm) {
              resolvedCwd = norm;
              break;
            }
          }
        }
        const transcriptPath =
          typeof parsed.transcriptPath === 'string' && isAbsolute(parsed.transcriptPath.trim())
            ? parsed.transcriptPath.trim()
            : undefined;
        const projectId =
          typeof parsed.projectId === 'string' && isSafeBrainSubdirId(parsed.projectId.trim())
            ? parsed.projectId.trim()
            : undefined;
        const value =
          resolvedCwd || transcriptPath || projectId
            ? {
                ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
                ...(transcriptPath ? { transcriptPath } : {}),
                ...(projectId ? { projectId } : {}),
              }
            : undefined;
        if (hookWorkspaceRecordCache.size >= 128 && !hookWorkspaceRecordCache.has(recordPath)) {
          const oldest = hookWorkspaceRecordCache.keys().next().value;
          if (oldest) hookWorkspaceRecordCache.delete(oldest);
        }
        hookWorkspaceRecordCache.set(recordPath, {
          mtimeMs: st.mtimeMs,
          size: st.size,
          checkedAt: now,
          value,
        });
        if (value) return value;
      } catch {}
    }
    return undefined;
  };

  const readRecordedHookWorkspaceCwd = (ownerId: string | undefined): string | undefined =>
    readRecordedHookWorkspaceRecord(ownerId)?.cwd;

  const readRecordedProjectWorkspaceCwd = (projectId: string | undefined): string | undefined => {
    if (!isSafeBrainSubdirId(projectId)) return undefined;
    const now = Date.now();
    for (const dir of listCandidatePluginDataDirs()) {
      const recordPath = join(dir, 'projects', `${projectId}.json`);
      const cachedFast = projectWorkspaceRecordCache.get(recordPath);
      if (cachedFast && now - cachedFast.checkedAt < 2_000) {
        if (now - cachedFast.mtimeMs >= HOOK_WORKSPACE_RECORD_TTL_MS) continue;
        if (cachedFast.cwd) return cachedFast.cwd;
        continue;
      }
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(recordPath);
      } catch {
        projectWorkspaceRecordCache.delete(recordPath);
        continue;
      }
      if (!st.isFile()) continue;
      const cached = projectWorkspaceRecordCache.get(recordPath);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        if (now - st.mtimeMs >= HOOK_WORKSPACE_RECORD_TTL_MS) continue;
        projectWorkspaceRecordCache.set(recordPath, { ...cached, checkedAt: now });
        if (cached.cwd) return cached.cwd;
        continue;
      }
      try {
        const parsed = JSON.parse(readFileSync(recordPath, 'utf8')) as {
          cwd?: unknown;
          updatedAt?: unknown;
        };
        const recordTs =
          typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
            ? parsed.updatedAt
            : st.mtimeMs;
        if (now - recordTs >= HOOK_WORKSPACE_RECORD_TTL_MS) {
          projectWorkspaceRecordCache.delete(recordPath);
          continue;
        }
        const resolvedCwd = normalizeCandidateDirectory(parsed.cwd);
        if (
          projectWorkspaceRecordCache.size >= 128 &&
          !projectWorkspaceRecordCache.has(recordPath)
        ) {
          const oldest = projectWorkspaceRecordCache.keys().next().value;
          if (oldest) projectWorkspaceRecordCache.delete(oldest);
        }
        projectWorkspaceRecordCache.set(recordPath, {
          mtimeMs: st.mtimeMs,
          size: st.size,
          checkedAt: now,
          cwd: resolvedCwd,
        });
        if (resolvedCwd) return resolvedCwd;
      } catch {}
    }
    return undefined;
  };

  const resolveTranscriptWorkspaceCwd = (ownerId: string | undefined): string | undefined => {
    if (!isSafeBrainSubdirId(ownerId)) return undefined;
    const now = Date.now();
    const cachedInferred = inferredTranscriptWorkspaceCache.get(ownerId);
    // Avoid re-stat/re-reading 256 KiB transcript tails on every tool call within a short TTL window.
    if (cachedInferred && now - cachedInferred.checkedAt < 5_000) {
      return cachedInferred.cwd;
    }
    const transcriptPath =
      resolveTranscriptFilePath(ownerId, discoveredBrainRoots) ??
      discoveredBrainRoots
        .map((root) => join(root, ownerId, '.system_generated', 'logs', 'transcript_full.jsonl'))
        .find((p) => existsSync(p));
    let stamp = 'missing';
    if (transcriptPath) {
      try {
        const st = statSync(transcriptPath);
        stamp = `${transcriptPath}:${st.mtimeMs}:${st.size}`;
      } catch {
        stamp = 'missing';
      }
    }
    if (cachedInferred && cachedInferred.stamp === stamp) {
      inferredTranscriptWorkspaceCache.set(ownerId, {
        stamp,
        cwd: cachedInferred.cwd,
        checkedAt: now,
      });
      return cachedInferred.cwd;
    }
    const fromTranscript =
      stamp === 'missing'
        ? undefined
        : inferWorkspaceFromConversationTranscript(ownerId, discoveredBrainRoots);
    if (
      inferredTranscriptWorkspaceCache.size >= 64 &&
      !inferredTranscriptWorkspaceCache.has(ownerId)
    ) {
      const oldest = inferredTranscriptWorkspaceCache.keys().next().value;
      if (oldest) inferredTranscriptWorkspaceCache.delete(oldest);
    }
    inferredTranscriptWorkspaceCache.set(ownerId, {
      stamp,
      cwd: fromTranscript,
      checkedAt: now,
    });
    return fromTranscript;
  };

  const postConversationServiceJson = async (
    method: 'GetConversation' | 'ListConversations',
    body: Record<string, unknown>,
  ): Promise<{ readonly ok: boolean; readonly data?: Record<string, unknown> }> => {
    const rawAddr =
      options.conversationServiceBaseUrl?.trim() ||
      (process.env.ANTIGRAVITY_LS_ADDRESS?.trim()
        ? `http://${process.env.ANTIGRAVITY_LS_ADDRESS.trim()}`
        : '');
    const csrfToken =
      options.conversationServiceCsrfToken?.trim() ||
      process.env.ANTIGRAVITY_CSRF_TOKEN?.trim() ||
      '';
    if (!rawAddr || !csrfToken || typeof fetch !== 'function') {
      return { ok: true };
    }
    const baseUrl = rawAddr.replace(/\/+$/, '');
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 400);
    timer.unref?.();
    try {
      const res = await fetch(`${baseUrl}/product.v1.ConversationService/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      if (!res.ok) return { ok: false };
      const json = (await res.json()) as unknown;
      return {
        ok: true,
        ...(json && typeof json === 'object' && !Array.isArray(json)
          ? { data: json as Record<string, unknown> }
          : {}),
      };
    } catch {
      return { ok: false };
    } finally {
      clearTimeout(timer);
    }
  };

  const raceWithAbortSignal = <T>(
    promise: Promise<T>,
    signal: AbortSignal | undefined,
    fallbackValue: T,
  ): Promise<T> => {
    if (!signal) return promise;
    if (signal.aborted) return Promise.resolve(fallbackValue);
    return new Promise<T>((resolveRace) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        resolveRace(fallbackValue);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolveRace(val);
        },
        () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolveRace(fallbackValue);
        },
      );
    });
  };

  const resolveWorkspaceViaConversationService = async (
    ownerId: string | undefined,
    callMeta: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<string | undefined> => {
    if (signal?.aborted) return undefined;
    const metaProjectId = extractProjectIdFromMetadata(callMeta);
    if (metaProjectId) {
      const fromCache = readRecordedProjectWorkspaceCwd(metaProjectId);
      if (fromCache) return fromCache;
    }
    const lookupKey = ownerId ? `conv:${ownerId}` : metaProjectId ? `proj:${metaProjectId}` : '';
    if (!lookupKey) return undefined;

    const now = Date.now();
    const cached = conversationServiceLookupCache.get(lookupKey);
    if (cached && cached.expiresAt > now) {
      return cached.cwd;
    }
    const existingFlight = inFlightConversationServiceLookup.get(lookupKey);
    if (existingFlight) {
      return raceWithAbortSignal(existingFlight, signal, undefined);
    }

    // Detach the shared in-flight request from any single caller's AbortSignal so one aborted
    // caller never cancels or poisons the lookup for concurrent waiters; only cache definitive
    // (non-error) lookups.
    const flight = (async (): Promise<string | undefined> => {
      let hadTransientError = false;
      let projectId = metaProjectId;
      if (!projectId && ownerId && isSafeBrainSubdirId(ownerId)) {
        const convRes = await postConversationServiceJson('GetConversation', {
          conversationId: ownerId,
        });
        if (!convRes.ok) hadTransientError = true;
        const convObj = convRes.data;
        const convMeta =
          convObj?.metadata && typeof convObj.metadata === 'object' && !Array.isArray(convObj.metadata)
            ? (convObj.metadata as Record<string, unknown>)
            : undefined;
        if (
          typeof convMeta?.projectId === 'string' &&
          isSafeBrainSubdirId(convMeta.projectId.trim())
        ) {
          projectId = convMeta.projectId.trim();
        }
      }

      let resolved: string | undefined;
      if (projectId) {
        resolved = readRecordedProjectWorkspaceCwd(projectId);
        if (!resolved) {
          const listRes = await postConversationServiceJson('ListConversations', {
            projectId,
            pageSize: 10,
            includeArchived: true,
          });
          if (!listRes.ok) hadTransientError = true;
          const listed = listRes.data;
          const convs = Array.isArray(listed?.conversations) ? listed.conversations : [];
          // Only adopt a sibling-derived workspace if all discovered siblings agree on a single
          // workspace; never persist a sibling guess to disk as an authoritative project mapping.
          let candidate: string | undefined;
          let candidateKey: string | undefined;
          let ambiguous = false;
          for (const item of convs) {
            if (!item || typeof item !== 'object') continue;
            const siblingId =
              typeof (item as { id?: unknown }).id === 'string'
                ? (item as { id: string }).id.trim()
                : '';
            if (!siblingId || !isSafeBrainSubdirId(siblingId)) continue;
            const siblingCwd =
              readRecordedHookWorkspaceCwd(siblingId) ?? resolveTranscriptWorkspaceCwd(siblingId);
            if (!siblingCwd) continue;
            const normKey =
              process.platform === 'win32' ? siblingCwd.toLowerCase() : siblingCwd;
            if (!candidateKey) {
              candidate = siblingCwd;
              candidateKey = normKey;
            } else if (normKey !== candidateKey) {
              ambiguous = true;
              break;
            }
          }
          if (!ambiguous && candidate) {
            resolved = candidate;
          }
        }
      }

      if (resolved || !hadTransientError) {
        const doneAt = Date.now();
        if (
          conversationServiceLookupCache.size >= 64 &&
          !conversationServiceLookupCache.has(lookupKey)
        ) {
          const oldest = conversationServiceLookupCache.keys().next().value;
          if (oldest) conversationServiceLookupCache.delete(oldest);
        }
        conversationServiceLookupCache.set(lookupKey, {
          expiresAt: doneAt + (resolved ? 30_000 : 10_000),
          cwd: resolved,
        });
      }
      return resolved;
    })().finally(() => {
      if (inFlightConversationServiceLookup.get(lookupKey) === flight) {
        inFlightConversationServiceLookup.delete(lookupKey);
      }
    });

    inFlightConversationServiceLookup.set(lookupKey, flight);
    return raceWithAbortSignal(flight, signal, undefined);
  };

  type ResolvedWorkspaceResult = {
    readonly cwd?: string;
    readonly confidence: 'explicit' | 'conversation' | 'roots' | 'fallback' | 'none';
  };

  const resolveProcessCwdFallback = (identity: ResolvedCallIdentity): string | undefined => {
    // In shared multiplexed transport serving multiple Antigravity conversations,
    // process.cwd() reflects where the server launched, not the active conversation's workspace.
    if (isSharedMultiplexedTransport && identity.ownerId) {
      return undefined;
    }
    const procCwd = process.cwd();
    if (isLikelyPluginRootDir(procCwd)) {
      return undefined;
    }
    const home = homedir();
    if (home && resolve(procCwd) === resolve(home)) {
      return undefined;
    }
    return procCwd;
  };

  const resolvePerConversationWorkspaceSync = (
    rawCwd: unknown,
    identity: ResolvedCallIdentity,
    callMeta?: Record<string, unknown>,
  ): ResolvedWorkspaceResult => {
    const explicit = parseOptionalWorkspaceCwd(rawCwd);
    if (explicit) return { cwd: explicit, confidence: 'explicit' };

    const fromMeta = extractWorkspaceFromMetadata(callMeta);
    if (fromMeta) {
      rememberEphemeralMetaWorkspace(identity.ownerId, fromMeta);
      return { cwd: fromMeta, confidence: 'conversation' };
    }

    const hookRecord = readRecordedHookWorkspaceRecord(identity.ownerId);
    if (hookRecord?.cwd) {
      return { cwd: hookRecord.cwd, confidence: 'conversation' };
    }

    if (identity.ownerId) {
      const ephemeralEntry = ephemeralMetaWorkspaceByOwner.get(identity.ownerId);
      if (ephemeralEntry) {
        if (ephemeralEntry.expiresAt > Date.now()) {
          const fromEphemeralMeta = normalizeCandidateDirectory(ephemeralEntry.cwd);
          if (fromEphemeralMeta) {
            return { cwd: fromEphemeralMeta, confidence: 'conversation' };
          }
        } else {
          ephemeralMetaWorkspaceByOwner.delete(identity.ownerId);
        }
      }
    }

    const fromTranscript = resolveTranscriptWorkspaceCwd(identity.ownerId);
    if (fromTranscript) {
      return { cwd: fromTranscript, confidence: 'conversation' };
    }

    const projectId = extractProjectIdFromMetadata(callMeta) ?? hookRecord?.projectId;
    if (projectId) {
      const fromProject = readRecordedProjectWorkspaceCwd(projectId);
      if (fromProject) {
        return { cwd: fromProject, confidence: 'conversation' };
      }
    }

    return { confidence: 'none' };
  };

  const resolveConversationWorkspaceCwdDetailedSync = (
    rawCwd: unknown,
    identity: ResolvedCallIdentity,
    callMeta?: Record<string, unknown>,
  ): ResolvedWorkspaceResult => {
    const perConv = resolvePerConversationWorkspaceSync(rawCwd, identity, callMeta);
    if (perConv.cwd) return perConv;

    if (negotiatedWorkspaceRoots.length > 0) {
      return { cwd: negotiatedWorkspaceRoots[0], confidence: 'roots' };
    }

    const procFallback = resolveProcessCwdFallback(identity);
    if (procFallback) {
      return { cwd: procFallback, confidence: 'fallback' };
    }
    return { confidence: 'none' };
  };

  const resolveConversationWorkspaceCwd = (
    rawCwd: unknown,
    identity: ResolvedCallIdentity,
    callMeta?: Record<string, unknown>,
  ): string | undefined =>
    resolveConversationWorkspaceCwdDetailedSync(rawCwd, identity, callMeta).cwd;

  const resolveConversationWorkspaceCwdAsync = async (
    rawCwd: unknown,
    identity: ResolvedCallIdentity,
    callMeta: Record<string, unknown> | undefined,
    signal?: AbortSignal,
    opts?: { readonly refreshRoots?: boolean },
  ): Promise<ResolvedWorkspaceResult> => {
    const perConv = resolvePerConversationWorkspaceSync(rawCwd, identity, callMeta);
    if (perConv.cwd) return perConv;

    const fromConvService = await resolveWorkspaceViaConversationService(
      identity.ownerId,
      callMeta,
      signal,
    );
    if (fromConvService) {
      return { cwd: fromConvService, confidence: 'conversation' };
    }

    if (opts?.refreshRoots !== false && clientSupportsRoots) {
      await refreshClientRoots(300);
    }
    if (negotiatedWorkspaceRoots.length > 0) {
      return { cwd: negotiatedWorkspaceRoots[0], confidence: 'roots' };
    }

    const procFallback = resolveProcessCwdFallback(identity);
    if (procFallback) {
      return { cwd: procFallback, confidence: 'fallback' };
    }
    return { confidence: 'none' };
  };

  const resolveDefaultWorkspaceForAppCall = async (
    authDefaultWorkspaceCwd: string | undefined,
    identity: ResolvedCallIdentity,
    callMeta: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<string | undefined> => {
    if (authDefaultWorkspaceCwd) return authDefaultWorkspaceCwd;
    const resolved = await resolveConversationWorkspaceCwdAsync(
      undefined,
      identity,
      callMeta,
      signal,
      { refreshRoots: false },
    );
    return resolved.cwd;
  };

  const normalizeIncomingTurnAttachments = (
    rawAttachments: readonly unknown[],
  ): PromptAttachmentInput[] => {
    if (rawAttachments.length > MAX_MCP_TURN_ATTACHMENTS) {
      throw new Error(
        `Too many attachments (${rawAttachments.length}; max ${MAX_MCP_TURN_ATTACHMENTS} per turn).`,
      );
    }

    const attachments: PromptAttachmentInput[] = [];
    let totalBytes = 0;

    for (let i = 0; i < rawAttachments.length; i++) {
      const raw = rawAttachments[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error(`attachments[${i}] must be an object.`);
      }
      const obj = raw as Record<string, unknown>;
      const name = requireNonEmptyString(obj.name, `attachments[${i}].name`).trim();
      const mimeType =
        typeof obj.mimeType === 'string' && obj.mimeType.trim()
          ? obj.mimeType.trim().toLowerCase()
          : 'application/octet-stream';
      const kind: 'image' | 'file' =
        obj.kind === 'file'
          ? 'file'
          : obj.kind === 'image'
            ? 'image'
            : /^image\/(?:png|jpeg|webp|gif)$/i.test(mimeType)
              ? 'image'
              : 'file';
      const rawBase64 = requireNonEmptyString(obj.dataBase64, `attachments[${i}].dataBase64`).trim();
      const cleanBase64 = rawBase64.replace(/\s+/g, '');
      const buf = Buffer.from(cleanBase64, 'base64');
      const maxSingle =
        kind === 'image' ? MAX_MCP_SINGLE_IMAGE_BYTES : MAX_MCP_SINGLE_FILE_BYTES;
      if (buf.byteLength <= 0 || buf.byteLength > maxSingle) {
        throw new Error(
          `Attachment "${name}" size (${buf.byteLength} B) exceeds limit (${maxSingle} B).`,
        );
      }
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_MCP_TOTAL_ATTACHMENT_BYTES) {
        throw new Error(
          `Attachments exceed ${Math.round(MAX_MCP_TOTAL_ATTACHMENT_BYTES / (1024 * 1024))} MiB per-turn limit.`,
        );
      }
      const sha256 = createHash('sha256').update(buf).digest('hex');
      attachments.push({
        kind,
        name,
        mimeType,
        byteLength: buf.byteLength,
        sha256,
        dataBase64: cleanBase64,
      });
    }
    return attachments;
  };

  const requireVerifiedConversationOwner = (
    identity: ResolvedCallIdentity,
    toolName: string,
  ): string => {
    if (!identity.ownerId) {
      throw new Error(
        `${toolName} requires a verified conversation identity in MCP _meta (unavailable in unscoped global views).`,
      );
    }
    return identity.ownerId;
  };

  const mintModelPrincipal = (
    identity: ResolvedCallIdentity,
    toolName: string,
  ): CallerPrincipalPayload => {
    const ownerConversationId = requireVerifiedConversationOwner(identity, toolName);
    return {
      kind: 'mcp_model',
      ownerConversationId,
      ...(identity.workerId ? { workerConversationId: identity.workerId } : {}),
      uiNegotiated,
    };
  };

  const previewMainConversationSeed = (
    ownerId: string | undefined,
  ): ContextSeedPreview | undefined => {
    if (!ownerId) return undefined;
    return extractMainConversationSnapshot({
      ownerId,
      brainRoots: discoveredBrainRoots,
      recordedTranscriptPath: readRecordedHookWorkspaceRecord(ownerId)?.transcriptPath,
    })?.preview;
  };

  const parseOptionalTrimmedString = (raw: unknown): string | undefined =>
    typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;

  const parseRequestIdTargets = (
    rawArgs: Record<string, unknown>,
  ): { readonly requestId?: string; readonly requestIds?: readonly string[] } => {
    const requestId =
      typeof rawArgs.requestId === 'string' && rawArgs.requestId.trim().length > 0
        ? rawArgs.requestId.trim()
        : undefined;
    const requestIds = Array.isArray(rawArgs.requestIds)
      ? rawArgs.requestIds
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x) => x.trim())
      : undefined;
    return {
      ...(requestId ? { requestId } : {}),
      ...(requestIds && requestIds.length > 0 ? { requestIds } : {}),
    };
  };

  const handleCallTool = async (
    toolName: string,
    rawArgs: Record<string, unknown>,
    identity: ResolvedCallIdentity,
    callSignal: AbortSignal,
    callMeta?: Record<string, unknown>,
  ): Promise<McpCallToolResult> => {
    const { cleanArgs: args, viewAuth } = consumeViewAuthEnvelope(rawArgs);
    try {
      switch (toolName) {
        case 'run': {
          const principal = mintModelPrincipal(identity, toolName);
          const cwd = requireValidatedWorkspaceCwd(args.cwd);
          let additionalDirectories: string[] | undefined;
          if (args.additionalDirectories !== undefined) {
            if (!Array.isArray(args.additionalDirectories)) {
              throw new Error('additionalDirectories must be an array of path strings.');
            }
            additionalDirectories = args.additionalDirectories.map((x, idx) => {
              if (typeof x !== 'string' || x.trim().length === 0) {
                throw new Error(`additionalDirectories[${idx}] must be a non-empty string`);
              }
              const trimmed = x.trim();
              return isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
            });
          }
          const runtime =
            args.runtime !== undefined
              ? assertRuntimePreference(args.runtime, 'runtime')
              : undefined;
          const permissionTier =
            args.permissionTier !== undefined
              ? assertPermissionTier(args.permissionTier, 'permissionTier')
              : undefined;
          const intent =
            args.intent !== undefined ? assertTurnIntent(args.intent, 'intent') : undefined;
          const onApprovalRequest =
            args.onApprovalRequest !== undefined
              ? assertOnApprovalRequest(args.onApprovalRequest, 'onApprovalRequest')
              : undefined;
          if (args.keepOpen !== undefined && typeof args.keepOpen !== 'boolean') {
            throw new Error('keepOpen must be a boolean when provided.');
          }
          const effort =
            args.effort !== undefined && args.effort !== ''
              ? assertEffortIdentifier(args.effort, 'effort')
              : undefined;
          const name =
            args.name !== undefined && args.name !== ''
              ? assertSessionAliasName(args.name, 'name')
              : undefined;
          if (args.agent !== undefined && typeof args.agent !== 'string') {
            throw new Error('agent must be a string when provided.');
          }
          if (
            args.resumeNativeSessionId !== undefined &&
            typeof args.resumeNativeSessionId !== 'string'
          ) {
            throw new Error('resumeNativeSessionId must be a string when provided.');
          }
          if (args.model !== undefined && typeof args.model !== 'string') {
            throw new Error('model must be a string when provided.');
          }
          if (args.label !== undefined && typeof args.label !== 'string') {
            throw new Error('label must be a string when provided.');
          }
          if (args.clientRequestId !== undefined && typeof args.clientRequestId !== 'string') {
            throw new Error('clientRequestId must be a string when provided.');
          }
          const prompt = resolveTurnPromptWithOptionalFile({
            rawPrompt: args.prompt,
            rawPromptFile: args.promptFile,
            baseCwd: cwd,
            allowedWorkspaceDirs: [cwd, ...(additionalDirectories ?? [])],
            trustedPromptDirs: getPromptDirsForCall(identity),
          });

          const effectiveWaitMs =
            typeof args.waitMs === 'number' && Number.isFinite(args.waitMs)
              ? args.waitMs
              : uiNegotiated
                ? DEFAULT_UI_FIRST_WAIT_MS
                : DEFAULT_HOST_WAIT_MS;

          const snapshot = await daemonClient.runSubagent(
            {
              prompt,
              cwd,
              waitSignal: callSignal,
              ...(additionalDirectories ? { additionalDirectories } : {}),
              ...(typeof args.agent === 'string' && args.agent.trim().length > 0
                ? { agent: args.agent.trim() }
                : {}),
              ...(typeof args.resumeNativeSessionId === 'string' &&
              args.resumeNativeSessionId.trim().length > 0
                ? { resumeNativeSessionId: args.resumeNativeSessionId.trim() }
                : {}),
              ...(runtime ? { runtime } : {}),
              ...(permissionTier ? { permissionTier } : {}),
              ...(intent ? { intent } : {}),
              ...(onApprovalRequest ? { onApprovalRequest } : {}),
              ...(typeof args.keepOpen === 'boolean' ? { keepOpen: args.keepOpen } : {}),
              ...(typeof args.model === 'string' && args.model.trim().length > 0
                ? { model: args.model.trim() }
                : {}),
              ...(effort ? { effort } : {}),
              ...(name ? { name } : {}),
              ...(typeof args.label === 'string' && args.label.trim().length > 0
                ? { label: args.label.trim() }
                : {}),
              ...(typeof args.clientRequestId === 'string' && args.clientRequestId.trim().length > 0
                ? { clientRequestId: args.clientRequestId.trim() }
                : {}),
              ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
              waitMs: effectiveWaitMs,
            },
            { principal, signal: callSignal },
          );

          return formatSnapshotReply(snapshot, {
            includeCard: uiNegotiated,
            compactRunning: uiNegotiated,
          });
        }

        case 'send': {
          const principal = mintModelPrincipal(identity, toolName);
          if (args.intent !== undefined) {
            throw new Error(
              'intent is accepted only on run (sessions created with intent="review" remain permanently locked to read-only).',
            );
          }
          const requestedSessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const permissionTier =
            args.permissionTier !== undefined
              ? assertPermissionTier(args.permissionTier, 'permissionTier')
              : undefined;
          const onApprovalRequest =
            args.onApprovalRequest !== undefined
              ? assertOnApprovalRequest(args.onApprovalRequest, 'onApprovalRequest')
              : undefined;
          if (args.keepOpen !== undefined && typeof args.keepOpen !== 'boolean') {
            throw new Error('keepOpen must be a boolean when provided.');
          }
          const effort =
            args.effort !== undefined && args.effort !== ''
              ? assertEffortIdentifier(args.effort, 'effort')
              : undefined;
          if (args.agent !== undefined && typeof args.agent !== 'string') {
            throw new Error('agent must be a string when provided.');
          }
          if (args.model !== undefined && typeof args.model !== 'string') {
            throw new Error('model must be a string when provided.');
          }
          if (args.clientRequestId !== undefined && typeof args.clientRequestId !== 'string') {
            throw new Error('clientRequestId must be a string when provided.');
          }

          const callTrustedPromptDirs = getPromptDirsForCall(identity);
          let targetSessionId = requestedSessionId;
          let sendAllowedDirs: string[] = [];
          const rawPromptFileStr =
            typeof args.promptFile === 'string' ? args.promptFile.trim() : '';
          if (rawPromptFileStr.length > 0) {
            let alreadyInConfigured = false;
            if (isAbsolute(rawPromptFileStr) && !/^[/\\]{2}/.test(rawPromptFileStr)) {
              try {
                alreadyInConfigured = isWithinAllowedRoots(
                  realpathSync(rawPromptFileStr),
                  callTrustedPromptDirs,
                );
              } catch {
                alreadyInConfigured = false;
              }
            }
            if (!alreadyInConfigured) {
              const roots = await daemonClient.resolvePromptRoots(requestedSessionId, {
                principal,
                expectedRole: 'subagent',
                signal: callSignal,
              });
              targetSessionId = roots.sessionId;
              sendAllowedDirs = [roots.cwd, ...roots.additionalDirectories];
            }
          }
          const prompt = resolveTurnPromptWithOptionalFile({
            rawPrompt: args.prompt,
            rawPromptFile: args.promptFile,
            baseCwd: sendAllowedDirs[0],
            allowedWorkspaceDirs: sendAllowedDirs,
            trustedPromptDirs: callTrustedPromptDirs,
          });
          const effectiveSendWaitMs =
            typeof args.waitMs === 'number' && Number.isFinite(args.waitMs)
              ? args.waitMs
              : uiNegotiated
                ? DEFAULT_UI_FIRST_WAIT_MS
                : DEFAULT_HOST_WAIT_MS;

          const snapshot = await daemonClient.sendSubagent(
            {
              sessionId: targetSessionId,
              prompt,
              waitSignal: callSignal,
              ...(typeof args.agent === 'string' && args.agent.trim().length > 0
                ? { agent: args.agent.trim() }
                : {}),
              ...(permissionTier ? { permissionTier } : {}),
              ...(onApprovalRequest ? { onApprovalRequest } : {}),
              ...(typeof args.keepOpen === 'boolean' ? { keepOpen: args.keepOpen } : {}),
              ...(typeof args.model === 'string' && args.model.trim().length > 0
                ? { model: args.model.trim() }
                : {}),
              ...(effort ? { effort } : {}),
              ...(typeof args.clientRequestId === 'string' && args.clientRequestId.trim().length > 0
                ? { clientRequestId: args.clientRequestId.trim() }
                : {}),
              ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
              waitMs: effectiveSendWaitMs,
            },
            { principal, signal: callSignal },
          );
          return formatSnapshotReply(snapshot, {
            includeCard: uiNegotiated,
            compactRunning: uiNegotiated,
          });
        }

        case 'steer': {
          const principal = mintModelPrincipal(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const message = requireNonEmptyString(args.message, 'message');
          const result = await daemonClient.steer(sessionId, message, {
            principal,
            signal: callSignal,
            ...(typeof args.expectedTurnId === 'string' && args.expectedTurnId.trim()
              ? { expectedTurnId: args.expectedTurnId.trim() }
              : {}),
          });
          const pendingSuffix =
            result.pendingRequestIds && result.pendingRequestIds.length > 0
              ? ` [pendingRequestIds: ${result.pendingRequestIds.join(', ')}]`
              : '';
          const summaryText = result.accepted
            ? `Steer accepted on session ${result.session.sessionId} (state=${result.session.state}).`
            : `Steer not accepted on session ${result.session.sessionId}: ${
                result.reason ?? 'unsupported'
              }${pendingSuffix}`;
          return {
            content: [{ type: 'text', text: summaryText }],
            ...(!result.accepted ? { isError: true } : {}),
          };
        }

        case 'wait': {
          const principal = mintModelPrincipal(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const snapshot = await daemonClient.wait(
            sessionId,
            typeof args.waitMs === 'number' && Number.isFinite(args.waitMs)
              ? args.waitMs
              : undefined,
            {
              principal,
              signal: callSignal,
              ...(typeof args.turnId === 'string' && args.turnId.trim()
                ? { turnId: args.turnId.trim() }
                : {}),
            },
          );
          return formatSnapshotReply(snapshot, { compactRunning: true });
        }

        case 'respond': {
          const principal = mintModelPrincipal(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const idTargets = parseRequestIdTargets(args);
          if (!idTargets.requestId && !idTargets.requestIds) {
            throw new Error('respond requires requestId or a non-empty requestIds array.');
          }
          const resolution = parseActionResolutionInput(args, 'decision');
          const snapshot = await daemonClient.respond(
            {
              sessionId,
              ...idTargets,
              resolution,
              waitSignal: callSignal,
              ...(typeof args.waitMs === 'number' && Number.isFinite(args.waitMs)
                ? { waitMs: args.waitMs }
                : {}),
            },
            { principal, signal: callSignal },
          );
          return formatSnapshotReply(snapshot);
        }

        case 'inspect': {
          const principal = mintModelPrincipal(identity, toolName);
          const action = assertInspectAction(args.action, 'action');
          if (action === 'agents') {
            const cwd = parseOptionalWorkspaceCwd(args.cwd);
            const agents = await daemonClient.listAgents({
              principal,
              ...(cwd ? { cwd } : {}),
              ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
              signal: callSignal,
            });
            return {
              content: [{ type: 'text', text: formatAgentsText(agents) }],
            };
          }
          if (action === 'sessions') {
            const includeClosed = args.includeClosed !== false;
            const sessions = await daemonClient.listSessions({
              principal,
              role: 'subagent',
              includeClosed,
              signal: callSignal,
            });
            return {
              content: [{ type: 'text', text: formatSessionsText(sessions) }],
            };
          }
          if (action === 'native_sessions') {
            const cwd = parseOptionalWorkspaceCwd(args.cwd);
            const agent = parseOptionalTrimmedString(args.agent);
            const cursor = parseOptionalTrimmedString(args.cursor);
            const page = await daemonClient.listNativeSessions({
              principal,
              ...(agent ? { agent } : {}),
              ...(cwd ? { cwd } : {}),
              ...(cursor ? { cursor } : {}),
              ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
              signal: callSignal,
            });
            return {
              content: [{ type: 'text', text: formatNativeSessionsText(page) }],
            };
          }
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const offset =
            typeof args.offset === 'number' && Number.isFinite(args.offset) ? args.offset : 0;
          const limit =
            typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined;

          if (action === 'request') {
            const requestId = requireNonEmptyString(args.requestId, 'requestId').trim();
            const peeked = await daemonClient.peek(sessionId, {
              principal,
              signal: callSignal,
              requestId,
              detailsOffset: offset,
              ...(limit !== undefined ? { detailsLimit: limit } : {}),
            });
            return {
              content: [{ type: 'text', text: formatPeekText(peeked, requestId) }],
            };
          }

          const peeked = await daemonClient.peek(sessionId, {
            principal,
            signal: callSignal,
            ...(typeof args.turnId === 'string' && args.turnId.trim()
              ? { turnId: args.turnId.trim() }
              : {}),
            outputOffset: offset,
            ...(limit !== undefined ? { outputLimit: limit } : {}),
          });
          return {
            content: [{ type: 'text', text: formatPeekText(peeked) }],
          };
        }

        case 'cancel': {
          const principal = mintModelPrincipal(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const scope =
            args.scope !== undefined ? assertCancelScope(args.scope, 'scope') : 'session';
          const summary = await daemonClient.cancelSession(sessionId, scope, {
            principal,
            signal: callSignal,
          });
          if (scope === 'turn') {
            const settled = summary.state !== 'running' && summary.state !== 'starting';
            return {
              content: [
                {
                  type: 'text',
                  text: settled
                    ? `Cancelled active turn on session ${summary.sessionId} (state=${summary.state}, canSend=${summary.canSend}).`
                    : `Session ${summary.sessionId} did not settle within turn-cancel grace (state=${summary.state}); call cancel(sessionId="${summary.sessionId}", scope="session") to terminate it.`,
                },
              ],
              ...(!settled ? { isError: true } : {}),
            };
          }
          return {
            content: [
              {
                type: 'text',
                text: `Cancelled session ${summary.sessionId} (state=${summary.state}${
                  summary.transcriptFileUri
                    ? `, transcriptFileUri=${summary.transcriptFileUri}`
                    : ''
                }).`,
              },
            ],
          };
        }

        // --- UI-gated MCP App entrypoints & two-legged lease tools ---
        case 'open_side_chat':
        case 'open_files': {
          const isFilesEntrypoint = toolName === 'open_files';
          const resolvedWs = await resolveConversationWorkspaceCwdAsync(
            args.cwd,
            identity,
            callMeta,
            callSignal,
            { refreshRoots: true },
          );
          const ticketWorkspaceCwd =
            resolvedWs.confidence === 'explicit' || resolvedWs.confidence === 'conversation'
              ? resolvedWs.cwd
              : undefined;
          const launchTicket = leaseRegistry.mintLaunchTicket(
            {
              ticketClass: 'workbench',
              ...(ticketWorkspaceCwd ? { defaultWorkspaceCwd: ticketWorkspaceCwd } : {}),
            },
            callMeta,
          );
          return {
            content: [
              { type: 'text', text: isFilesEntrypoint ? 'Opened Extra Files.' : 'Opened Extra Harness.' },
            ],
            structuredContent: {
              mode: 'boot',
              protocolVersion: 2,
              launchTicket,
              ...(isFilesEntrypoint ? { initialView: 'files' } : {}),
            },
          };
        }

        case 'view_transcript': {
          if (isModelToolCallMeta(callMeta)) {
            throw new AuthorizationError(
              'AUTH_DENIED',
              'Model tool calls cannot invoke UI entrypoint tools.',
            );
          }
          const rawUri = parseOptionalTrimmedString(args.uri);
          const isOpaqueHostFileUri = Boolean(rawUri?.startsWith('antigravity-file:'));
          const localStub =
            rawUri && !isOpaqueHostFileUri
              ? tryReadLocalStubInfo(rawUri, options.pluginDataDir, options.customStateDir)
              : undefined;
          let focusedSessionId: string | undefined;
          if (identity.ownerId && !args.sessionId && !localStub?.sessionId) {
            const focused = await daemonClient
              .getFocusedSession({
                principal: {
                  kind: 'mcp_app',
                  appScope: 'workbench',
                  verifiedOwnerConversationId: identity.ownerId,
                },
                signal: callSignal,
              })
              .catch(() => ({ sessionId: undefined }));
            focusedSessionId = focused.sessionId;
          }
          const explicitSessionId =
            parseOptionalTrimmedString(args.sessionId) ??
            localStub?.sessionId ??
            (rawUri && !isOpaqueHostFileUri
              ? parseSessionIdFromStubOrUri(rawUri)
              : extractSessionIdFromRoutingMetadata(callMeta)) ??
            focusedSessionId;
          const explicitViewToken =
            parseOptionalTrimmedString(args.viewToken) ?? localStub?.viewToken;

          const launchTicket = leaseRegistry.mintLaunchTicket(
            {
              ticketClass: 'viewer',
              ...(explicitSessionId ? { boundSessionId: explicitSessionId } : {}),
              ...(explicitViewToken ? { viewToken: explicitViewToken } : {}),
              ...(rawUri ? { rawUri } : {}),
            },
            callMeta,
          );

          return {
            content: [{ type: 'text', text: 'Opened Extra Subagent Transcript viewer.' }],
            structuredContent: {
              mode: 'transcript_boot',
              protocolVersion: 2,
              launchTicket,
              ...(explicitSessionId ? { sessionId: explicitSessionId } : {}),
              ...(rawUri ? { uri: rawUri } : {}),
            },
          };
        }

        case 'app_activate_view': {
          let cachedViewerTranscript: ReadTranscriptResult | undefined;
          const activated = await leaseRegistry.activateView({
            callMeta,
            toolArgs: args,
            viewAuth,
            currentCallOwnerId: identity.ownerId,
            resolveViewerAccess: async ({
              boundSessionId,
              viewToken,
              currentCallOwnerId,
            }) => {
              if (!isExactUuid(boundSessionId)) {
                throw new AuthorizationError(
                  'AUTH_TOKEN_INVALID',
                  'Transcript viewer requires a valid session UUID.',
                );
              }
              if (viewToken) {
                if (currentCallOwnerId) {
                  try {
                    const scopedTranscript = await daemonClient.readTranscript(boundSessionId, 0, {
                      principal: {
                        kind: 'mcp_app',
                        appScope: 'session_scoped',
                        verifiedOwnerConversationId: currentCallOwnerId,
                        boundSessionId,
                      },
                      scope: 'full',
                      signal: callSignal,
                    });
                    const delegationOwner =
                      scopedTranscript.session?.delegationOwnerId ??
                      scopedTranscript.session?.originConversationId;
                    if (scopedTranscript.session && delegationOwner === currentCallOwnerId) {
                      cachedViewerTranscript = scopedTranscript;
                      return { leaseScope: 'session_scoped' };
                    }
                  } catch (err: unknown) {
                    const msg = err instanceof Error ? err.message : String(err);
                    if (!msg.includes('AUTH_OWNER_MISMATCH') && !msg.includes('AUTH_DENIED')) {
                      throw err;
                    }
                  }
                }
                cachedViewerTranscript = await daemonClient.readTranscript(boundSessionId, 0, {
                  principal: {
                    kind: 'file_token_readonly',
                    boundSessionId,
                    viewToken,
                  },
                  scope: 'full',
                  signal: callSignal,
                });
                return { leaseScope: 'readonly_viewer', viewToken };
              }

              if (!currentCallOwnerId) {
                throw new AuthorizationError(
                  'AUTH_TOKEN_INVALID',
                  'Transcript viewer requires a valid file viewToken in global views.',
                );
              }
              const scopedTranscript = await daemonClient.readTranscript(boundSessionId, 0, {
                principal: {
                  kind: 'mcp_app',
                  appScope: 'session_scoped',
                  verifiedOwnerConversationId: currentCallOwnerId,
                  boundSessionId,
                },
                scope: 'full',
                signal: callSignal,
              });
              const delegationOwner =
                scopedTranscript.session?.delegationOwnerId ??
                scopedTranscript.session?.originConversationId;
              if (!scopedTranscript.session || delegationOwner !== currentCallOwnerId) {
                throw new AuthorizationError(
                  'AUTH_OWNER_MISMATCH',
                  'Cross-conversation transcript viewing requires a valid file viewToken.',
                );
              }
              cachedViewerTranscript = scopedTranscript;
              return { leaseScope: 'session_scoped' };
            },
          });

          if (activated.viewClass === 'workbench') {
            const wbEntrypoint = activated.entrypoint === 'aux_pane' ? 'aux_pane' : 'global';
            const liveResolved = await resolveConversationWorkspaceCwdAsync(
              undefined,
              identity,
              callMeta,
              callSignal,
              { refreshRoots: true },
            );
            const defaultWorkspaceCwd =
              liveResolved.confidence === 'conversation'
                ? liveResolved.cwd
                : (activated.defaultWorkspaceCwd ?? liveResolved.cwd);
            const conversationWorkspaceCwd =
              liveResolved.confidence === 'conversation'
                ? liveResolved.cwd
                : activated.defaultWorkspaceCwd
                  ? activated.defaultWorkspaceCwd
                  : liveResolved.confidence === 'roots'
                    ? liveResolved.cwd
                    : undefined;
            const mainContextPreview =
              wbEntrypoint === 'aux_pane'
                ? previewMainConversationSeed(identity.ownerId)
                : undefined;
            const snapshot = await daemonClient.getWorkbenchState(
              {
                entrypoint: wbEntrypoint,
                ...(defaultWorkspaceCwd ? { defaultWorkspaceCwd } : {}),
                ...(conversationWorkspaceCwd ? { conversationWorkspaceCwd } : {}),
                ...(mainContextPreview ? { mainContextPreview } : {}),
                ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
              },
              { principal: activated.principal, signal: callSignal },
            );
            return {
              content: [{ type: 'text', text: 'Activated Extra Harness workbench.' }],
              structuredContent: {
                viewClass: 'workbench',
                leaseScope: activated.leaseScope,
                entrypoint: wbEntrypoint,
                leaseToken: activated.leaseToken,
                snapshot,
              },
            };
          }

          if (activated.viewClass === 'viewer') {
            const transcript =
              cachedViewerTranscript ??
              (await daemonClient.readTranscript(activated.boundSessionId!, 0, {
                principal: activated.principal,
                scope: 'full',
                signal: callSignal,
              }));
            return {
              content: [{ type: 'text', text: 'Activated Extra Subagent Transcript viewer.' }],
              structuredContent: {
                viewClass: 'viewer',
                leaseScope: activated.leaseScope,
                entrypoint: 'viewer',
                boundSessionId: activated.boundSessionId,
                ...(activated.rawUri ? { uri: activated.rawUri } : {}),
                leaseToken: activated.leaseToken,
                transcript,
              },
            };
          }

          const cardTranscript = await daemonClient.readTranscript(
            activated.boundSessionId!,
            0,
            {
              principal: activated.principal,
              scope: 'card',
              ...(activated.turnId ? { focusTurnId: activated.turnId } : {}),
              signal: callSignal,
            },
          );
          return {
            content: [{ type: 'text', text: 'Activated inline session card.' }],
            structuredContent: {
              viewClass: 'card',
              leaseScope: 'card_scoped',
              entrypoint: 'card',
              boundSessionId: activated.boundSessionId,
              ...(activated.turnId ? { turnId: activated.turnId } : {}),
              leaseToken: activated.leaseToken,
              transcript: cardTranscript,
            },
          };
        }

        case 'app_get_workbench_state': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const wbEntrypoint = auth.entrypoint === 'aux_pane' ? 'aux_pane' : 'global';
          const resolvedWs = await resolveConversationWorkspaceCwdAsync(
            args.cwd,
            identity,
            callMeta,
            callSignal,
            { refreshRoots: !args.cwd },
          );
          const defaultWorkspaceCwd = resolvedWs.cwd ?? auth.defaultWorkspaceCwd;
          const conversationWorkspaceCwd =
            resolvedWs.confidence === 'conversation' || resolvedWs.confidence === 'roots'
              ? resolvedWs.cwd
              : auth.defaultWorkspaceCwd;
          const agentId = parseOptionalTrimmedString(args.agentId);
          const focusSessionId = parseOptionalTrimmedString(args.focusSessionId);
          const mainContextPreview =
            wbEntrypoint === 'aux_pane'
              ? previewMainConversationSeed(identity.ownerId)
              : undefined;
          const snap = await daemonClient.getWorkbenchState(
            {
              entrypoint: wbEntrypoint,
              ...(defaultWorkspaceCwd ? { defaultWorkspaceCwd } : {}),
              ...(conversationWorkspaceCwd ? { conversationWorkspaceCwd } : {}),
              ...(agentId ? { agentId } : {}),
              ...(typeof args.includeSubagents === 'boolean'
                ? { includeSubagents: args.includeSubagents }
                : {}),
              ...(focusSessionId ? { focusSessionId } : {}),
              ...(mainContextPreview ? { mainContextPreview } : {}),
              ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [{ type: 'text', text: 'Workbench state loaded.' }],
            structuredContent: snap as unknown as Record<string, unknown>,
          };
        }

        case 'app_query_workbench_sessions': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const cwd = parseOptionalWorkspaceCwd(args.cwd);
          const cursor = parseOptionalTrimmedString(args.cursor);
          const focusSessionId = parseOptionalTrimmedString(args.focusSessionId);
          const resolvedWs = await resolveConversationWorkspaceCwdAsync(
            undefined,
            identity,
            callMeta,
            callSignal,
            { refreshRoots: false },
          );
          const defaultWorkspaceCwd =
            resolvedWs.confidence === 'conversation'
              ? resolvedWs.cwd
              : (auth.defaultWorkspaceCwd ?? resolvedWs.cwd);
          const conversationWorkspaceCwd =
            resolvedWs.confidence === 'conversation'
              ? resolvedWs.cwd
              : (auth.defaultWorkspaceCwd ??
                (resolvedWs.confidence === 'roots' ? resolvedWs.cwd : undefined));
          const result = await daemonClient.queryWorkbenchSessions(
            {
              ...(cwd ? { cwd } : {}),
              ...(cursor ? { cursor } : {}),
              ...(typeof args.limit === 'number' && Number.isFinite(args.limit)
                ? { limit: args.limit }
                : {}),
              ...(typeof args.includeSubagents === 'boolean'
                ? { includeSubagents: args.includeSubagents }
                : {}),
              ...(typeof args.includeArchived === 'boolean'
                ? { includeArchived: args.includeArchived }
                : {}),
              ...(typeof args.searchQuery === 'string' ? { searchQuery: args.searchQuery } : {}),
              ...(focusSessionId ? { focusSessionId } : {}),
              ...(defaultWorkspaceCwd ? { defaultWorkspaceCwd } : {}),
              ...(conversationWorkspaceCwd ? { conversationWorkspaceCwd } : {}),
              ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [
              {
                type: 'text',
                text: `Loaded ${result.workspaceGroups.length} workspace group(s).`,
              },
            ],
            structuredContent: result as unknown as Record<string, unknown>,
          };
        }

        case 'app_preview_context_seed': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const source = requireNonEmptyString(args.source, 'source').trim();
          if (source === 'main_chat') {
            if (!auth.hasConversationSurface || !identity.ownerId) {
              return {
                content: [{ type: 'text', text: 'No active main conversation context.' }],
                structuredContent: { preview: null },
              };
            }
            const preview = previewMainConversationSeed(identity.ownerId) ?? null;
            return {
              content: [{ type: 'text', text: 'Previewed main chat context seed.' }],
              structuredContent: { preview } as unknown as Record<string, unknown>,
            };
          }
          if (source === 'peer_session') {
            const sourceSessionId = requireNonEmptyString(
              args.sourceSessionId,
              'sourceSessionId',
            ).trim();
            const preview = await daemonClient.previewPeerSessionContext(sourceSessionId, {
              principal: auth.principal,
              signal: callSignal,
            });
            return {
              content: [{ type: 'text', text: 'Previewed peer session context seed.' }],
              structuredContent: { preview } as unknown as Record<string, unknown>,
            };
          }
          throw new Error(`Unsupported context seed source: "${source}".`);
        }

        case 'app_list_directory': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const path = parseOptionalTrimmedString(args.path);
          const listing = await daemonClient.listDirectory(
            {
              ...(path ? { path } : {}),
              ...(typeof args.showHidden === 'boolean' ? { showHidden: args.showHidden } : {}),
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [{ type: 'text', text: `Listed ${listing.entries.length} folder(s).` }],
            structuredContent: listing as unknown as Record<string, unknown>,
          };
        }

        case 'app_create_directory': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const parentPath = requireValidatedWorkspaceCwd(args.parentPath);
          const name = requireNonEmptyString(args.name, 'name');
          const created = await daemonClient.createDirectory(
            { parentPath, name },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [{ type: 'text', text: `Created folder "${created.name}".` }],
            structuredContent: created as unknown as Record<string, unknown>,
          };
        }

        case 'app_register_workspace': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const path = requireValidatedWorkspaceCwd(args.path);
          const registered = await daemonClient.registerWorkspace(
            { path, pluginDataDir: effectivePluginDataDir() },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [{ type: 'text', text: `Registered workspace ${registered.workspace.path}.` }],
            structuredContent: registered as unknown as Record<string, unknown>,
          };
        }

        case 'app_remove_workspace': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const path = requireValidatedWorkspaceCwd(args.path);
          const hidden = await daemonClient.hideWorkspace(
            { path, pluginDataDir: effectivePluginDataDir() },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [{ type: 'text', text: `Hidden workspace ${hidden.workspace.path}.` }],
            structuredContent: hidden as unknown as Record<string, unknown>,
          };
        }

        case 'app_set_global_preferences': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch)) {
            throw new Error('patch must be a plain object.');
          }
          const agentId = parseOptionalTrimmedString(args.agentId);
          const cwd = resolveConversationWorkspaceCwd(args.cwd, identity, callMeta);
          const wbEntrypoint = auth.entrypoint === 'aux_pane' ? 'aux_pane' : 'global';
          const mainContextPreview =
            wbEntrypoint === 'aux_pane'
              ? previewMainConversationSeed(identity.ownerId)
              : undefined;
          const snap = await daemonClient.setGlobalPreferences(
            args.patch as GlobalPreferencesPatch,
            {
              principal: auth.principal,
              entrypoint: wbEntrypoint,
              ...(agentId ? { agentId } : {}),
              ...(cwd ? { cwd } : {}),
              ...(typeof args.includeSubagents === 'boolean'
                ? { includeSubagents: args.includeSubagents }
                : {}),
              ...(mainContextPreview ? { mainContextPreview } : {}),
              ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
              signal: callSignal,
            },
          );
          return {
            content: [{ type: 'text', text: 'Global preferences saved.' }],
            structuredContent: snap as unknown as Record<string, unknown>,
          };
        }

        case 'app_probe_catalog': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const agentId = parseOptionalTrimmedString(args.agentId) ?? 'codex';
          const cwd = resolveConversationWorkspaceCwd(args.cwd, identity, callMeta);
          const catalog = await daemonClient.probeCatalog(agentId, {
            principal: auth.principal,
            ...(cwd ? { cwd } : {}),
            ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
            ...(typeof args.force === 'boolean' ? { force: args.force } : {}),
            signal: callSignal,
          });
          return {
            content: [
              {
                type: 'text',
                text: catalog.diagnostic
                  ? `Probe diagnostic: ${catalog.diagnostic}`
                  : `Probed ${catalog.models.length} model(s).`,
              },
            ],
            structuredContent: catalog as unknown as Record<string, unknown>,
          };
        }

        case 'app_list_native_sessions': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const cwd = resolveConversationWorkspaceCwd(args.cwd, identity, callMeta);
          const agent = parseOptionalTrimmedString(args.agent);
          const cursor = parseOptionalTrimmedString(args.cursor);
          const page = await daemonClient.listNativeSessions({
            principal: auth.principal,
            ...(agent ? { agent } : {}),
            ...(cwd ? { cwd } : {}),
            ...(cursor ? { cursor } : {}),
            ...(args.includeDeleted === true ? { includeDeleted: true } : {}),
            ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
            signal: callSignal,
          });
          return {
            content: [
              {
                type: 'text',
                text: `Listed ${page.sessions.length} native session(s) from ${page.targetId}.`,
              },
            ],
            structuredContent: page as unknown as Record<string, unknown>,
          };
        }

        case 'app_import_native_session': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          if (args.role !== undefined && args.role !== 'side_chat') {
            throw new AuthorizationError(
              'AUTH_ROLE_MISMATCH',
              'Workbench can only import native ACP sessions into ui_private side_chat history.',
            );
          }
          const agent = requireNonEmptyString(args.agent, 'agent').trim();
          const nativeSessionId = requireNonEmptyString(
            args.nativeSessionId,
            'nativeSessionId',
          ).trim();
          const cwd = requireValidatedWorkspaceCwd(args.cwd);
          const title = parseOptionalTrimmedString(args.title);
          const imported = await daemonClient.importNativeSession(
            {
              role: 'side_chat',
              agent,
              nativeSessionId,
              cwd,
              ...(title ? { title, label: title } : {}),
              ...(args.includeDeleted === true ? { includeDeleted: true } : {}),
              ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [{ type: 'text', text: `Imported native session ${nativeSessionId}.` }],
            structuredContent: { session: imported } as unknown as Record<string, unknown>,
          };
        }

        case 'app_set_session_choices': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const expectedRevision =
            typeof args.expectedRevision === 'number' && Number.isFinite(args.expectedRevision)
              ? Math.floor(args.expectedRevision)
              : undefined;
          const agent = parseOptionalTrimmedString(args.agent);
          const permissionTier =
            args.permissionTier !== undefined
              ? assertPermissionTier(args.permissionTier, 'permissionTier')
              : undefined;
          const runtime =
            args.runtime !== undefined
              ? assertRuntimePreference(args.runtime, 'runtime')
              : undefined;
          const model =
            args.model === null
              ? null
              : typeof args.model === 'string'
                ? args.model.trim() || null
                : undefined;
          const effort =
            args.effort === null
              ? null
              : typeof args.effort === 'string'
                ? args.effort.trim()
                  ? assertEffortIdentifier(args.effort.trim(), 'effort')
                  : null
                : undefined;
          const updated = await daemonClient.updateSessionChoices(
            {
              sessionId,
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
              ...(agent ? { agent } : {}),
              ...(permissionTier ? { permissionTier } : {}),
              ...(runtime ? { runtime } : {}),
              ...(model !== undefined ? { model } : {}),
              ...(effort !== undefined ? { effort } : {}),
              ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [{ type: 'text', text: `Updated choices on ${updated.sessionId}.` }],
            structuredContent: { session: updated } as unknown as Record<string, unknown>,
          };
        }

        case 'app_update_session_metadata': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch)) {
            throw new Error('patch must be a plain object.');
          }
          const updated = await daemonClient.updateSessionMetadata(
            sessionId,
            args.patch as UpdateSessionMetadataPatch,
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [{ type: 'text', text: `Updated metadata on ${updated.sessionId}.` }],
            structuredContent: { session: updated } as unknown as Record<string, unknown>,
          };
        }

        case 'app_delete_session': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const deleted = await daemonClient.deleteSession(sessionId, {
            principal: auth.principal,
            signal: callSignal,
          });
          return {
            content: [{ type: 'text', text: `Deleted session ${deleted.sessionId}.` }],
            structuredContent: deleted as unknown as Record<string, unknown>,
          };
        }

        case 'app_focus_transcript': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const focused = await daemonClient.focusTranscriptSession(sessionId, {
            principal: auth.principal,
            signal: callSignal,
          });
          return {
            content: [{ type: 'text', text: `Focused transcript ${focused.sessionId}.` }],
            structuredContent: focused as unknown as Record<string, unknown>,
          };
        }

        case 'app_read_transcript': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const afterSeq =
            typeof args.afterSeq === 'number' && Number.isFinite(args.afterSeq)
              ? args.afterSeq
              : 0;
          const requestedScope =
            args.scope === 'card' || args.scope === 'full' ? args.scope : undefined;
          if (
            auth.leaseScope === 'card_scoped' &&
            requestedScope !== undefined &&
            requestedScope !== 'card'
          ) {
            throw new AuthorizationError(
              'AUTH_ROLE_MISMATCH',
              'Inline card lease is restricted to scope="card".',
            );
          }
          const scope = auth.leaseScope === 'card_scoped' ? 'card' : requestedScope;
          const focusTurnId = parseOptionalTrimmedString(args.focusTurnId);
          const turnsLimit =
            typeof args.turnsLimit === 'number' && Number.isFinite(args.turnsLimit)
              ? args.turnsLimit
              : undefined;
          const includeOutputForTurnId = parseOptionalTrimmedString(args.includeOutputForTurnId);
          const rawBaseline =
            args.knownBaseline &&
            typeof args.knownBaseline === 'object' &&
            !Array.isArray(args.knownBaseline)
              ? (args.knownBaseline as Record<string, unknown>)
              : undefined;
          const knownBaseline =
            rawBaseline &&
            typeof rawBaseline.epochId === 'string' &&
            rawBaseline.epochId.length > 0 &&
            typeof rawBaseline.scopeKey === 'string' &&
            typeof rawBaseline.turnsRevision === 'number' &&
            Number.isFinite(rawBaseline.turnsRevision)
              ? {
                  epochId: rawBaseline.epochId,
                  scopeKey: rawBaseline.scopeKey,
                  turnsRevision: rawBaseline.turnsRevision,
                }
              : undefined;
          const knownCommandsRevision =
            typeof args.knownCommandsRevision === 'number' &&
            Number.isFinite(args.knownCommandsRevision)
              ? args.knownCommandsRevision
              : undefined;
          const waitMs =
            typeof args.waitMs === 'number' && Number.isFinite(args.waitMs)
              ? Math.max(0, Math.min(2_500, Math.floor(args.waitMs)))
              : undefined;
          // Cancelling a read-only long-poll RPC unregisters ONLY the isolated `transcriptReadWaiter` — never cancels a daemon turn.
          const transcript = await daemonClient.readTranscript(sessionId, afterSeq, {
            principal: auth.principal,
            signal: callSignal,
            ...(scope ? { scope } : {}),
            ...(focusTurnId ? { focusTurnId } : {}),
            ...(turnsLimit !== undefined ? { turnsLimit } : {}),
            ...(includeOutputForTurnId ? { includeOutputForTurnId } : {}),
            ...(knownBaseline ? { knownBaseline } : {}),
            ...(knownCommandsRevision !== undefined ? { knownCommandsRevision } : {}),
            ...(waitMs !== undefined ? { waitMs } : {}),
          });
          return {
            content: [{ type: 'text', text: `Transcript status=${transcript.status}` }],
            structuredContent: transcript as unknown as Record<string, unknown>,
          };
        }

        case 'app_search_workspace_files': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const sessionId =
            auth.leaseScope === 'session_scoped'
              ? auth.boundSessionId
              : parseOptionalTrimmedString(args.sessionId);
          const cwd =
            auth.leaseScope === 'session_scoped'
              ? undefined
              : parseOptionalTrimmedString(args.cwd);
          const query = typeof args.query === 'string' ? args.query : '';
          const includeHidden =
            typeof args.includeHidden === 'boolean' ? args.includeHidden : undefined;
          const respectGitignore =
            typeof args.respectGitignore === 'boolean' ? args.respectGitignore : undefined;
          const excludeRules = Array.isArray(args.excludeRules)
            ? args.excludeRules
                .filter((item): item is string => typeof item === 'string')
                .slice(0, MAX_EXCLUSION_RULES)
            : undefined;
          const limit =
            typeof args.limit === 'number' && Number.isFinite(args.limit)
              ? Math.floor(args.limit)
              : undefined;
          const defaultWorkspaceCwd = await resolveDefaultWorkspaceForAppCall(
            auth.defaultWorkspaceCwd,
            identity,
            callMeta,
            callSignal,
          );
          const pluginDataDir = effectivePluginDataDir();
          const found = await daemonClient.searchWorkspaceFiles(
            {
              ...(sessionId ? { sessionId } : {}),
              ...(cwd ? { cwd } : {}),
              query,
              ...(limit !== undefined ? { limit } : {}),
              ...(includeHidden !== undefined ? { includeHidden } : {}),
              ...(respectGitignore !== undefined ? { respectGitignore } : {}),
              ...(excludeRules !== undefined ? { excludeRules } : {}),
              ...(defaultWorkspaceCwd ? { defaultWorkspaceCwd } : {}),
              ...(pluginDataDir ? { pluginDataDir } : {}),
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [{ type: 'text', text: `Found ${found.items.length} workspace entries.` }],
            structuredContent: found as unknown as Record<string, unknown>,
          };
        }

        case 'app_list_workspace_directory': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const cwd = parseOptionalTrimmedString(args.cwd);
          if (!cwd) {
            throw new Error('app_list_workspace_directory requires cwd.');
          }
          const relativePath =
            typeof args.relativePath === 'string' ? args.relativePath : undefined;
          const defaultWorkspaceCwd = await resolveDefaultWorkspaceForAppCall(
            auth.defaultWorkspaceCwd,
            identity,
            callMeta,
            callSignal,
          );
          const pluginDataDir = effectivePluginDataDir();
          const listed = await daemonClient.listWorkspaceDirectory(
            {
              cwd,
              ...(relativePath !== undefined ? { relativePath } : {}),
              ...(defaultWorkspaceCwd ? { defaultWorkspaceCwd } : {}),
              ...(pluginDataDir ? { pluginDataDir } : {}),
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [
              {
                type: 'text',
                text: `Listed ${listed.entries.length} entries in ${listed.relativePath || '.'}.`,
              },
            ],
            structuredContent: listed as unknown as Record<string, unknown>,
          };
        }

        case 'app_read_workspace_file': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const cwd = parseOptionalTrimmedString(args.cwd);
          const relativePath = parseOptionalTrimmedString(args.relativePath);
          if (!cwd || !relativePath) {
            throw new Error('app_read_workspace_file requires cwd and relativePath.');
          }
          if (args.mode !== undefined && args.mode !== 'text' && args.mode !== 'bytes') {
            throw new Error('app_read_workspace_file mode must be "text" or "bytes".');
          }
          const mode: ReadWorkspaceFileMode | undefined =
            args.mode === 'text' || args.mode === 'bytes' ? args.mode : undefined;
          let offset: number | undefined;
          if (args.offset !== undefined) {
            if (typeof args.offset !== 'number' || !Number.isFinite(args.offset) || args.offset < 0) {
              throw new Error('app_read_workspace_file offset must be a non-negative finite number.');
            }
            offset = Math.floor(args.offset);
          }
          let maxBytes: number | undefined;
          if (args.maxBytes !== undefined) {
            if (
              typeof args.maxBytes !== 'number' ||
              !Number.isFinite(args.maxBytes) ||
              args.maxBytes < 1
            ) {
              throw new Error('app_read_workspace_file maxBytes must be a positive finite number.');
            }
            maxBytes = Math.floor(args.maxBytes);
          }
          const expectedVersion = parseOptionalTrimmedString(args.expectedVersion);
          const defaultWorkspaceCwd = await resolveDefaultWorkspaceForAppCall(
            auth.defaultWorkspaceCwd,
            identity,
            callMeta,
            callSignal,
          );
          const pluginDataDir = effectivePluginDataDir();
          const fileData = await daemonClient.readWorkspaceFile(
            {
              cwd,
              relativePath,
              ...(mode ? { mode } : {}),
              ...(offset !== undefined ? { offset } : {}),
              ...(maxBytes !== undefined ? { maxBytes } : {}),
              ...(expectedVersion ? { expectedVersion } : {}),
              ...(defaultWorkspaceCwd ? { defaultWorkspaceCwd } : {}),
              ...(pluginDataDir ? { pluginDataDir } : {}),
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [
              {
                type: 'text',
                text: `Read ${fileData.relativePath} (${fileData.size} bytes, eof=${fileData.eof}).`,
              },
            ],
            structuredContent: fileData as unknown as Record<string, unknown>,
          };
        }

        case 'app_write_workspace_file': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const cwd = parseOptionalTrimmedString(args.cwd);
          const relativePath = parseOptionalTrimmedString(args.relativePath);
          if (!cwd || !relativePath || typeof args.content !== 'string') {
            throw new Error('app_write_workspace_file requires cwd, relativePath, and string content.');
          }
          const expectedSha256 = parseOptionalTrimmedString(args.expectedSha256);
          const force = typeof args.force === 'boolean' ? args.force : undefined;
          const defaultWorkspaceCwd = await resolveDefaultWorkspaceForAppCall(
            auth.defaultWorkspaceCwd,
            identity,
            callMeta,
            callSignal,
          );
          const pluginDataDir = effectivePluginDataDir();
          const written = await daemonClient.writeWorkspaceFile(
            {
              cwd,
              relativePath,
              content: args.content,
              ...(expectedSha256 ? { expectedSha256 } : {}),
              ...(force !== undefined ? { force } : {}),
              ...(defaultWorkspaceCwd ? { defaultWorkspaceCwd } : {}),
              ...(pluginDataDir ? { pluginDataDir } : {}),
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [
              {
                type: 'text',
                text: `Saved ${written.relativePath} (${written.size} bytes).`,
              },
            ],
            structuredContent: written as unknown as Record<string, unknown>,
          };
        }

        case 'app_create_workspace_file': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const cwd = parseOptionalTrimmedString(args.cwd);
          const relativePath = parseOptionalTrimmedString(args.relativePath);
          if (!cwd || !relativePath) {
            throw new Error('app_create_workspace_file requires cwd and relativePath.');
          }
          if (args.content !== undefined && typeof args.content !== 'string') {
            throw new Error('app_create_workspace_file content must be a string when provided.');
          }
          const content = typeof args.content === 'string' ? args.content : undefined;
          const defaultWorkspaceCwd = await resolveDefaultWorkspaceForAppCall(
            auth.defaultWorkspaceCwd,
            identity,
            callMeta,
            callSignal,
          );
          const pluginDataDir = effectivePluginDataDir();
          const created = await daemonClient.createWorkspaceFile(
            {
              cwd,
              relativePath,
              ...(content !== undefined ? { content } : {}),
              ...(defaultWorkspaceCwd ? { defaultWorkspaceCwd } : {}),
              ...(pluginDataDir ? { pluginDataDir } : {}),
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [{ type: 'text', text: `Created file ${created.relativePath}.` }],
            structuredContent: created as unknown as Record<string, unknown>,
          };
        }

        case 'app_create_workspace_directory': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const cwd = parseOptionalTrimmedString(args.cwd);
          const relativePath = parseOptionalTrimmedString(args.relativePath);
          if (!cwd || !relativePath) {
            throw new Error('app_create_workspace_directory requires cwd and relativePath.');
          }
          const defaultWorkspaceCwd = await resolveDefaultWorkspaceForAppCall(
            auth.defaultWorkspaceCwd,
            identity,
            callMeta,
            callSignal,
          );
          const pluginDataDir = effectivePluginDataDir();
          const created = await daemonClient.createWorkspaceDirectory(
            {
              cwd,
              relativePath,
              ...(defaultWorkspaceCwd ? { defaultWorkspaceCwd } : {}),
              ...(pluginDataDir ? { pluginDataDir } : {}),
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [{ type: 'text', text: `Created folder ${created.relativePath}.` }],
            structuredContent: created as unknown as Record<string, unknown>,
          };
        }

        case 'app_rename_workspace_entry': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const cwd = parseOptionalTrimmedString(args.cwd);
          const oldRelativePath = parseOptionalTrimmedString(args.oldRelativePath);
          const newRelativePath = parseOptionalTrimmedString(args.newRelativePath);
          if (!cwd || !oldRelativePath || !newRelativePath) {
            throw new Error(
              'app_rename_workspace_entry requires cwd, oldRelativePath, and newRelativePath.',
            );
          }
          const defaultWorkspaceCwd = await resolveDefaultWorkspaceForAppCall(
            auth.defaultWorkspaceCwd,
            identity,
            callMeta,
            callSignal,
          );
          const pluginDataDir = effectivePluginDataDir();
          const renamed = await daemonClient.renameWorkspaceEntry(
            {
              cwd,
              oldRelativePath,
              newRelativePath,
              ...(defaultWorkspaceCwd ? { defaultWorkspaceCwd } : {}),
              ...(pluginDataDir ? { pluginDataDir } : {}),
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [
              {
                type: 'text',
                text: `Renamed ${renamed.oldRelativePath} to ${renamed.newRelativePath}.`,
              },
            ],
            structuredContent: renamed as unknown as Record<string, unknown>,
          };
        }

        case 'app_reveal_in_file_manager': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const cwd = parseOptionalTrimmedString(args.cwd);
          if (!cwd) {
            throw new Error('app_reveal_in_file_manager requires cwd.');
          }
          const relativePath =
            typeof args.relativePath === 'string' ? args.relativePath : undefined;
          const defaultWorkspaceCwd = await resolveDefaultWorkspaceForAppCall(
            auth.defaultWorkspaceCwd,
            identity,
            callMeta,
            callSignal,
          );
          const pluginDataDir = effectivePluginDataDir();
          const revealed = await daemonClient.revealWorkspaceEntryInFileManager(
            {
              cwd,
              ...(relativePath !== undefined ? { relativePath } : {}),
              ...(defaultWorkspaceCwd ? { defaultWorkspaceCwd } : {}),
              ...(pluginDataDir ? { pluginDataDir } : {}),
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [{ type: 'text', text: `Revealed ${revealed.revealedPath}.` }],
            structuredContent: revealed as unknown as Record<string, unknown>,
          };
        }

        case 'app_delete_workspace_entry': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const cwd = parseOptionalTrimmedString(args.cwd);
          const relativePath = parseOptionalTrimmedString(args.relativePath);
          if (
            !cwd ||
            !relativePath ||
            typeof args.permanent !== 'boolean' ||
            (args.linkOnly !== undefined && typeof args.linkOnly !== 'boolean')
          ) {
            throw new Error(
              'app_delete_workspace_entry requires cwd, relativePath, and boolean permanent.',
            );
          }
          const defaultWorkspaceCwd = await resolveDefaultWorkspaceForAppCall(
            auth.defaultWorkspaceCwd,
            identity,
            callMeta,
            callSignal,
          );
          const pluginDataDir = effectivePluginDataDir();
          const deleted = await daemonClient.deleteWorkspaceEntry(
            {
              cwd,
              relativePath,
              permanent: args.permanent,
              ...(args.linkOnly === true ? { linkOnly: true } : {}),
              ...(defaultWorkspaceCwd ? { defaultWorkspaceCwd } : {}),
              ...(pluginDataDir ? { pluginDataDir } : {}),
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [
              {
                type: 'text',
                text: `${deleted.permanent ? 'Permanently deleted' : 'Moved to Recycle Bin'}: ${deleted.relativePath}.`,
              },
            ],
            structuredContent: deleted as unknown as Record<string, unknown>,
          };
        }

        case 'app_update_pinned_file': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const workspaceCwd = parseOptionalTrimmedString(args.workspaceCwd);
          const relativePath = parseOptionalTrimmedString(args.relativePath);
          if (!workspaceCwd || !relativePath || typeof args.pinned !== 'boolean') {
            throw new Error(
              'app_update_pinned_file requires workspaceCwd, relativePath, and boolean pinned.',
            );
          }
          const pluginDataDir = effectivePluginDataDir();
          if (!pluginDataDir) {
            throw new Error('app_update_pinned_file requires pluginDataDir.');
          }
          const defaultWorkspaceCwd = await resolveDefaultWorkspaceForAppCall(
            auth.defaultWorkspaceCwd,
            identity,
            callMeta,
            callSignal,
          );
          const updated = await daemonClient.updatePinnedFile(
            {
              workspaceCwd,
              relativePath,
              pinned: args.pinned,
              ...(defaultWorkspaceCwd ? { defaultWorkspaceCwd } : {}),
              pluginDataDir,
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [
              {
                type: 'text',
                text: `${args.pinned ? 'Pinned' : 'Unpinned'} ${relativePath}.`,
              },
            ],
            structuredContent: updated as unknown as Record<string, unknown>,
          };
        }

        case 'app_list_slash_items': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const sessionId =
            auth.leaseScope === 'session_scoped'
              ? auth.boundSessionId
              : parseOptionalTrimmedString(args.sessionId);
          const cwd =
            auth.leaseScope === 'session_scoped'
              ? undefined
              : parseOptionalTrimmedString(args.cwd);
          const agentId = parseOptionalTrimmedString(args.agentId);
          const query = typeof args.query === 'string' ? args.query : '';
          const defaultWorkspaceCwd = await resolveDefaultWorkspaceForAppCall(
            auth.defaultWorkspaceCwd,
            identity,
            callMeta,
            callSignal,
          );
          const pluginDataDir = effectivePluginDataDir();
          const found = await daemonClient.listSlashItems(
            {
              ...(sessionId ? { sessionId } : {}),
              ...(cwd ? { cwd } : {}),
              ...(agentId ? { agentId } : {}),
              query,
              ...(defaultWorkspaceCwd ? { defaultWorkspaceCwd } : {}),
              ...(pluginDataDir ? { pluginDataDir } : {}),
            },
            { principal: auth.principal, signal: callSignal },
          );
          return {
            content: [
              {
                type: 'text',
                text: `Listed ${found.commands.length} commands and ${found.skills.length} skills.`,
              },
            ],
            structuredContent: found as unknown as Record<string, unknown>,
          };
        }

        case 'app_read_turn_output': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const turnId = requireNonEmptyString(args.turnId, 'turnId').trim();
          const byteOffset =
            typeof args.byteOffset === 'number' && Number.isFinite(args.byteOffset)
              ? Math.max(0, Math.floor(args.byteOffset))
              : 0;
          const maxBytes =
            typeof args.maxBytes === 'number' && Number.isFinite(args.maxBytes)
              ? Math.min(Math.max(1, Math.floor(args.maxBytes)), 65_536)
              : 32_768;
          const slice = await daemonClient.readTurnOutput(sessionId, turnId, byteOffset, maxBytes, {
            principal: auth.principal,
            signal: callSignal,
          });
          return {
            content: [{ type: 'text', text: `Loaded turn ${turnId} output slice.` }],
            structuredContent: slice as unknown as Record<string, unknown>,
          };
        }

        case 'app_send_session_message': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const sessionId = parseOptionalTrimmedString(args.sessionId);
          const afterSeq =
            typeof args.afterSeq === 'number' && Number.isFinite(args.afterSeq)
              ? Math.max(0, Math.floor(args.afterSeq))
              : 0;
          const mode = args.mode === 'steer' ? 'steer' : 'send';
          if (mode === 'steer') {
            if (!sessionId) {
              throw new Error('sessionId is required when mode="steer".');
            }
            const message = requireNonEmptyString(args.message, 'message');
            const steerRes = await daemonClient.steer(sessionId, message, {
              principal: auth.principal,
              ...(parseOptionalTrimmedString(args.expectedTurnId)
                ? { expectedTurnId: parseOptionalTrimmedString(args.expectedTurnId) }
                : {}),
              includeTranscriptAfterSeq: afterSeq,
              signal: callSignal,
            });
            return {
              content: [
                {
                  type: 'text',
                  text: steerRes.accepted
                    ? 'Steer accepted.'
                    : `Steer rejected: ${steerRes.reason ?? 'not running'}`,
                },
              ],
              structuredContent: steerRes as unknown as Record<string, unknown>,
              ...(!steerRes.accepted ? { isError: true } : {}),
            };
          }

          const rawAttachments = Array.isArray(args.attachments) ? args.attachments : [];
          const message = typeof args.message === 'string' ? args.message : '';
          if (message.trim().length === 0 && rawAttachments.length === 0) {
            throw new Error('message or at least one attachment is required.');
          }
          const clientRequestId = parseOptionalTrimmedString(args.clientRequestId);
          const role: SessionRole = args.role === 'subagent' ? 'subagent' : 'side_chat';
          if (role === 'subagent') {
            if (!sessionId) {
              throw new Error('sessionId is required for subagent follow-up turns.');
            }
            const nonEmptyMsg = requireNonEmptyString(args.message, 'message');
            const snap = await daemonClient.sendSubagent(
              {
                sessionId,
                prompt: nonEmptyMsg,
                ...(clientRequestId ? { clientRequestId } : {}),
                ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
                includeTranscriptAfterSeq: afterSeq,
                waitMs: 0,
              },
              { principal: auth.principal },
            );
            return {
              content: [{ type: 'text', text: 'Started turn.' }],
              structuredContent: {
                ...cardBootstrap(snap, false),
                session: snap.session,
                ...(snap.transcript ? { transcript: snap.transcript } : {}),
              },
            };
          }

          const contextSeed = parseClientContextSeedCommit(args.contextSeed);
          let verifiedMainContextSeed:
            | {
                readonly text: string;
                readonly messageCount: number;
                readonly byteLength: number;
              }
            | undefined;

          if (contextSeed?.mode === 'main_chat') {
            if (!auth.hasConversationSurface || !identity.ownerId) {
              throw new AuthorizationError(
                'AUTH_OWNER_MISMATCH',
                'Main chat context seed requires an active conversation surface.',
              );
            }
            if (contextSeed.ownerConversationId !== identity.ownerId) {
              throw new AuthorizationError(
                'AUTH_OWNER_MISMATCH',
                'Main chat context ownerConversationId does not match active conversation.',
              );
            }
            const verified = extractMainConversationSnapshot({
              ownerId: identity.ownerId,
              brainRoots: discoveredBrainRoots,
              recordedTranscriptPath: readRecordedHookWorkspaceRecord(identity.ownerId)
                ?.transcriptPath,
              maxByteOffset: contextSeed.throughByteOffset,
            });
            if (
              !verified ||
              verified.throughByteOffset !== contextSeed.throughByteOffset ||
              verified.digest !== contextSeed.digest
            ) {
              throw new Error(
                'STALE_CONTEXT_SEED: Main chat context changed since preview; refresh or remove the context pill before sending.',
              );
            }
            verifiedMainContextSeed = {
              text: verified.text,
              messageCount: verified.messageCount,
              byteLength: verified.byteLength,
            };
          }

          const draftCwd = !sessionId
            ? (resolveConversationWorkspaceCwd(args.cwd, identity, callMeta) ??
              resolveCallerHomeDir(process.env) ??
              homedir())
            : undefined;
          const draftAgent = parseOptionalTrimmedString(args.agent);
          const draftModel = parseOptionalTrimmedString(args.model);
          const draftEffort =
            args.effort !== undefined && args.effort !== ''
              ? assertEffortIdentifier(args.effort, 'effort')
              : undefined;
          const draftTier =
            args.permissionTier !== undefined
              ? assertPermissionTier(args.permissionTier, 'permissionTier')
              : undefined;
          const draftRuntime =
            args.runtime !== undefined
              ? assertRuntimePreference(args.runtime, 'runtime')
              : undefined;

          const normalizedAttachments =
            rawAttachments.length > 0
              ? normalizeIncomingTurnAttachments(rawAttachments)
              : undefined;
          const snap = await daemonClient.sendSideChat(
            {
              ...(sessionId ? { sessionId } : {}),
              ...(draftCwd ? { cwd: draftCwd } : {}),
              ...(draftAgent ? { agent: draftAgent } : {}),
              ...(draftModel ? { model: draftModel } : {}),
              ...(draftEffort ? { effort: draftEffort } : {}),
              ...(draftTier ? { permissionTier: draftTier } : {}),
              ...(draftRuntime ? { runtime: draftRuntime } : {}),
              ...(contextSeed ? { contextSeed } : {}),
              ...(verifiedMainContextSeed ? { verifiedMainContextSeed } : {}),
              prompt: message,
              ...(normalizedAttachments ? { attachments: normalizedAttachments } : {}),
              ...(clientRequestId ? { clientRequestId } : {}),
              ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
              includeTranscriptAfterSeq: sessionId ? afterSeq : 0,
              waitMs: 0,
            },
            { principal: auth.principal },
          );
          return {
            content: [{ type: 'text', text: 'Started turn.' }],
            structuredContent: {
              ...cardBootstrap(snap, false),
              session: snap.session,
              ...(snap.transcript ? { transcript: snap.transcript } : {}),
            },
          };
        }

        case 'app_respond_session': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const idTargets = parseRequestIdTargets(args);
          const resolution = parseActionResolutionInput(args.resolution, 'outcome');
          const afterSeq =
            typeof args.afterSeq === 'number' && Number.isFinite(args.afterSeq)
              ? Math.max(0, Math.floor(args.afterSeq))
              : undefined;
          const snap = await daemonClient.respond(
            {
              sessionId,
              ...idTargets,
              resolution,
              ...(afterSeq !== undefined ? { includeTranscriptAfterSeq: afterSeq } : {}),
              waitMs: 0,
            },
            { principal: auth.principal },
          );
          return {
            content: [{ type: 'text', text: 'Action resolved.' }],
            structuredContent: {
              ...cardBootstrap(snap, false),
              alreadyResolved: snap.alreadyResolved,
              session: snap.session,
              ...(snap.transcript ? { transcript: snap.transcript } : {}),
            },
          };
        }

        case 'app_session_action': {
          const auth = leaseRegistry.authenticateAppCall(
            toolName,
            args,
            callMeta,
            identity.ownerId,
            viewAuth,
          );
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const action = String(args.action ?? '');
          if (action === 'interrupt') {
            const expectedTurnId = parseOptionalTrimmedString(args.expectedTurnId);
            const s = await daemonClient.cancelSession(sessionId, 'turn', {
              principal: auth.principal,
              ...(expectedTurnId ? { expectedTurnId } : {}),
              promoteKeepOpen: true,
            });
            return {
              content: [{ type: 'text', text: `Interrupted ${s.sessionId}` }],
              structuredContent: s as unknown as Record<string, unknown>,
            };
          }
          if (action === 'close') {
            const s = await daemonClient.cancelSession(sessionId, 'session', {
              principal: auth.principal,
            });
            return {
              content: [{ type: 'text', text: `Closed ${s.sessionId}` }],
              structuredContent: s as unknown as Record<string, unknown>,
            };
          }
          if (action === 'ack_wake') {
            const ackTurnId = parseOptionalTrimmedString(args.turnId);
            const ack = await daemonClient.acknowledgeWake(
              sessionId,
              args.lease === true ? 'claim' : 'confirm',
              {
                principal: auth.principal,
                ...(ackTurnId ? { turnId: ackTurnId } : {}),
              },
            );
            return {
              content: [{ type: 'text', text: 'Acknowledged wake.' }],
              structuredContent: ack,
            };
          }
          if (action === 'dismiss_stale_wake') {
            const res = await daemonClient.dismissStaleWake(sessionId, {
              principal: auth.principal,
              signal: callSignal,
            });
            return {
              content: [{ type: 'text', text: 'Dismissed stale wake.' }],
              structuredContent: res as unknown as Record<string, unknown>,
            };
          }
          throw new Error(`Unsupported app_session_action: "${action}"`);
        }

        default:
          return {
            content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
            isError: true,
          };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const errorCode =
        err instanceof UiLeaseError ||
        err instanceof AuthorizationError ||
        err instanceof WorkspaceFileError
          ? err.code
          : msg.startsWith('STALE_CONTEXT_SEED:')
            ? 'STALE_CONTEXT_SEED'
            : msg.startsWith('CONFLICT_STALE_REVISION:')
              ? 'CONFLICT_STALE_REVISION'
              : msg.startsWith('CONFLICT_IDEMPOTENCY_PAYLOAD_MISMATCH:')
                ? 'CONFLICT_IDEMPOTENCY_PAYLOAD_MISMATCH'
                : undefined;
      const errorDetails = err instanceof WorkspaceFileError ? err.details : undefined;
      return {
        content: [{ type: 'text', text: `Error in ${toolName}: ${msg}` }],
        ...(errorCode
          ? {
              structuredContent: {
                errorCode,
                error: msg,
                ...(errorDetails ? { details: errorDetails } : {}),
              },
            }
          : {}),
        isError: true,
      };
    }
  };

  const input = options.stdin ?? process.stdin;
  const output = options.stdout ?? process.stdout;
  let closed = false;
  let stdinPaused = false;
  let stdoutBackpressured = false;

  const writeRpc = (payload: Record<string, unknown>): void => {
    if (closed || output.destroyed || !output.writable) return;
    const flushed = output.write(`${JSON.stringify(payload)}\n`);
    if (!flushed && !stdoutBackpressured) {
      stdoutBackpressured = true;
      if (!stdinPaused) {
        stdinPaused = true;
        input.pause?.();
      }
      output.once('drain', () => {
        stdoutBackpressured = false;
        if (!closed && stdinPaused) {
          stdinPaused = false;
          input.resume?.();
        }
      });
    }
  };

  const makeReqKey = (reqId: unknown): string | undefined => {
    if (typeof reqId === 'number' || typeof reqId === 'string') {
      return `${typeof reqId}:${String(reqId)}`;
    }
    return undefined;
  };

  let inFlightRootsRefresh: Promise<readonly string[]> | undefined;

  const refreshClientRoots = (timeoutMs = 300): Promise<readonly string[]> => {
    if (!clientSupportsRoots || closed) return Promise.resolve(negotiatedWorkspaceRoots);
    if (inFlightRootsRefresh) {
      const shared = inFlightRootsRefresh;
      return new Promise<readonly string[]>((resolveWaiter) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          resolveWaiter(negotiatedWorkspaceRoots);
        }, timeoutMs);
        timer.unref?.();
        shared.then(
          (roots) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolveWaiter(roots);
          },
          () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolveWaiter(negotiatedWorkspaceRoots);
          },
        );
      });
    }
    const rpcId = `srv-roots-${nextServerRpcId++}`;
    const pendingPromise = new Promise<readonly string[]>((resolveRefresh) => {
      const timer = setTimeout(() => {
        pendingServerRpcs.delete(rpcId);
        resolveRefresh(negotiatedWorkspaceRoots);
      }, timeoutMs);
      timer.unref?.();
      pendingServerRpcs.set(rpcId, {
        timer,
        resolve(res) {
          const obj = res && typeof res === 'object' ? (res as { roots?: unknown }) : undefined;
          if (Array.isArray(obj?.roots)) {
            const dirs: string[] = [];
            for (const r of obj.roots) {
              if (!r || typeof r !== 'object') continue;
              const uri = (r as { uri?: unknown }).uri;
              const dir = normalizeCandidateDirectory(uri);
              if (dir && !dirs.includes(dir)) dirs.push(dir);
            }
            if (dirs.length > 0) {
              negotiatedWorkspaceRoots = dirs;
            }
          }
          resolveRefresh(negotiatedWorkspaceRoots);
        },
        reject() {
          resolveRefresh(negotiatedWorkspaceRoots);
        },
      });
      try {
        writeRpc({ jsonrpc: '2.0', id: rpcId, method: 'roots/list', params: {} });
      } catch {
        clearTimeout(timer);
        pendingServerRpcs.delete(rpcId);
        resolveRefresh(negotiatedWorkspaceRoots);
      }
    }).finally(() => {
      if (inFlightRootsRefresh === pendingPromise) {
        inFlightRootsRefresh = undefined;
      }
    });
    inFlightRootsRefresh = pendingPromise;
    return pendingPromise;
  };

  const requestClientRoots = (): void => {
    void refreshClientRoots(3_000);
  };

  const dispatchMcpRequest = async (msg: Record<string, unknown>): Promise<void> => {
    const hasId = 'id' in msg && msg.id !== undefined;
    const id = msg.id as string | number | null;
    const method = typeof msg.method === 'string' ? msg.method : '';
    const params =
      msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};

    if (hasId && !method && typeof id === 'string') {
      const pending = pendingServerRpcs.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        pendingServerRpcs.delete(id);
        if (msg.error) {
          pending.reject(new Error('Client RPC error'));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    if (!hasId) {
      if (method === 'notifications/cancelled') {
        const targetKey = makeReqKey(params.requestId);
        if (targetKey) {
          inFlightToolCalls.get(targetKey)?.abort();
          inFlightToolCalls.delete(targetKey);
        }
      } else if (
        method === 'notifications/initialized' ||
        method === 'notifications/roots/list_changed'
      ) {
        requestClientRoots();
      }
      return;
    }

    try {
      switch (method) {
        case 'initialize': {
          const requestedVer =
            typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
          const negotiatedVer = SUPPORTED_MCP_VERSIONS.has(requestedVer)
            ? requestedVer
            : DEFAULT_MCP_VERSION;
          const clientCaps =
            params.capabilities && typeof params.capabilities === 'object'
              ? (params.capabilities as Record<string, unknown>)
              : undefined;
          const extensions =
            clientCaps?.extensions && typeof clientCaps.extensions === 'object'
              ? (clientCaps.extensions as Record<string, unknown>)
              : undefined;
          uiNegotiated = Boolean(extensions?.[MCP_UI_EXTENSION_ID]);
          clientSupportsRoots = Boolean(clientCaps?.roots);

          writeRpc({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: negotiatedVer,
              capabilities: uiNegotiated
                ? {
                    tools: {},
                    resources: {},
                    extensions: {
                      [MCP_UI_EXTENSION_ID]: {
                        mimeTypes: [MCP_APP_MIME_TYPE],
                      },
                    },
                  }
                : { tools: {} },
              serverInfo: { name: SERVER_NAME, version: '0.1.0' },
            },
          });
          return;
        }

        case 'ping':
          writeRpc({ jsonrpc: '2.0', id, result: {} });
          return;

        case 'tools/list':
          writeRpc({
            jsonrpc: '2.0',
            id,
            result: { tools: buildToolDefinitions(uiNegotiated) },
          });
          return;

        case 'resources/list': {
          if (!uiNegotiated) {
            writeRpc({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32601,
                message: 'Resources require negotiated io.modelcontextprotocol/ui capability',
              },
            });
            return;
          }
          writeRpc({
            jsonrpc: '2.0',
            id,
            result: {
              resources: [
                {
                  uri: CARD_RESOURCE_URI,
                  name: `${SERVER_NAME}-card`,
                  description: 'Inline Extra Subagent Status Card',
                  mimeType: MCP_APP_MIME_TYPE,
                  _meta: { ui: { prefersBorder: false } },
                },
                {
                  uri: WORKBENCH_RESOURCE_URI,
                  name: `${SERVER_NAME}-workbench`,
                  description: 'Extra Harness & Extra Side Chat Workbench',
                  mimeType: MCP_APP_MIME_TYPE,
                  _meta: { ui: { prefersBorder: false } },
                },
                {
                  uri: VIEWER_RESOURCE_URI,
                  name: `${SERVER_NAME}-viewer`,
                  description: 'Extra Subagent Transcript Viewer',
                  mimeType: MCP_APP_MIME_TYPE,
                  _meta: { ui: { prefersBorder: false } },
                },
              ],
            },
          });
          return;
        }

        case 'resources/read': {
          if (!uiNegotiated) {
            writeRpc({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32601,
                message: 'Resources require negotiated io.modelcontextprotocol/ui capability',
              },
            });
            return;
          }
          const readMeta =
            params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta)
              ? (params._meta as Record<string, unknown>)
              : undefined;
          if (readMeta && !isSharedMultiplexedTransport) {
            const readOwnerId = pickFirstNonEmptyString([
              readMeta['antigravity.google/root_conversation_id'],
              readMeta.rootConversationId,
              readMeta['antigravity.google/conversation_id'],
              readMeta.conversationId,
            ]);
            const readWs = extractWorkspaceFromMetadata(readMeta);
            if (readOwnerId && isSafeBrainSubdirId(readOwnerId) && readWs) {
              rememberEphemeralMetaWorkspace(readOwnerId, readWs);
            }
          }
          const uri = typeof params.uri === 'string' ? params.uri : '';
          if (
            uri === CARD_RESOURCE_URI ||
            uri === WORKBENCH_RESOURCE_URI ||
            uri === VIEWER_RESOURCE_URI
          ) {
            let bootNonce: string;
            try {
              const viewClass =
                uri === CARD_RESOURCE_URI
                  ? 'card'
                  : uri === VIEWER_RESOURCE_URI
                    ? 'viewer'
                    : 'workbench';
              bootNonce = leaseRegistry.mintBootNonce(viewClass, readMeta);
            } catch (err: unknown) {
              writeRpc({
                jsonrpc: '2.0',
                id,
                error: {
                  code: -32001,
                  message: err instanceof Error ? err.message : String(err),
                },
              });
              return;
            }
            const baseHtml =
              uri === CARD_RESOURCE_URI
                ? CARD_HTML
                : uri === VIEWER_RESOURCE_URI
                  ? VIEWER_HTML
                  : WORKBENCH_HTML;
            writeRpc({
              jsonrpc: '2.0',
              id,
              result: {
                contents: [
                  {
                    uri,
                    mimeType: MCP_APP_MIME_TYPE,
                    text: injectBootNonceIntoHtml(baseHtml, bootNonce),
                    _meta: { ui: { prefersBorder: false } },
                  },
                ],
              },
            });
            return;
          }
          writeRpc({
            jsonrpc: '2.0',
            id,
            error: { code: -32002, message: `Resource not found: ${uri}` },
          });
          return;
        }

        case 'tools/call': {
          const name = typeof params.name === 'string' ? params.name : '';
          if (!SUBAGENT_TOOL_NAMES.has(name) && !UI_GATED_TOOL_NAMES.has(name)) {
            writeRpc({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32601,
                message: `Unknown tool "${name}"`,
              },
            });
            return;
          }
          if (UI_GATED_TOOL_NAMES.has(name) && !uiNegotiated) {
            writeRpc({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32601,
                message: `Tool "${name}" requires negotiated io.modelcontextprotocol/ui capability`,
              },
            });
            return;
          }

          const toolArgs =
            params.arguments &&
            typeof params.arguments === 'object' &&
            !Array.isArray(params.arguments)
              ? (params.arguments as Record<string, unknown>)
              : {};

          let identity: ResolvedCallIdentity;
          try {
            identity = resolveCallConversationIdentity(
              params,
              dedicatedConnectionOwnerId,
              isSharedMultiplexedTransport,
              UI_GATED_TOOL_NAMES.has(name),
            );
          } catch (err: unknown) {
            writeRpc({
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: `Error in ${name}: ${err instanceof Error ? err.message : String(err)}`,
                  },
                ],
                isError: true,
              },
            });
            return;
          }

          const callAbort = new AbortController();
          const reqKey = makeReqKey(id);
          if (reqKey) {
            inFlightToolCalls.set(reqKey, callAbort);
          }

          const rawMeta =
            params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta)
              ? (params._meta as Record<string, unknown>)
              : undefined;
          const progressToken =
            typeof rawMeta?.progressToken === 'string' || typeof rawMeta?.progressToken === 'number'
              ? rawMeta.progressToken
              : undefined;
          const heartbeatIntervalMs =
            options.progressHeartbeatIntervalMs ?? DEFAULT_PROGRESS_HEARTBEAT_MS;
          let progressStep = 0;
          let progressTimer: NodeJS.Timeout | undefined;
          const stopProgressHeartbeat = (): void => {
            if (progressTimer !== undefined) {
              clearInterval(progressTimer);
              progressTimer = undefined;
            }
          };
          if (
            progressToken !== undefined &&
            PROGRESS_HEARTBEAT_TOOL_NAMES.has(name) &&
            heartbeatIntervalMs > 0
          ) {
            callAbort.signal.addEventListener('abort', stopProgressHeartbeat, { once: true });
            progressTimer = setInterval(() => {
              if (stdoutBackpressured || callAbort.signal.aborted) {
                return;
              }
              progressStep += 1;
              const elapsedSec = Math.round((progressStep * heartbeatIntervalMs) / 1_000);
              writeRpc({
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: {
                  progressToken,
                  progress: progressStep,
                  message: `Waiting on ${name} (${elapsedSec}s)...`,
                },
              });
            }, heartbeatIntervalMs);
            progressTimer.unref?.();
          }

          try {
            const toolRes = await handleCallTool(
              name,
              toolArgs,
              identity,
              callAbort.signal,
              rawMeta,
            );
            stopProgressHeartbeat();
            if (callAbort.signal.aborted) {
              return;
            }
            writeRpc({
              jsonrpc: '2.0',
              id,
              result: toolRes,
            });
          } finally {
            stopProgressHeartbeat();
            callAbort.signal.removeEventListener('abort', stopProgressHeartbeat);
            if (reqKey) {
              inFlightToolCalls.delete(reqKey);
            }
          }
          return;
        }

        default:
          writeRpc({
            jsonrpc: '2.0',
            id,
            error: {
              code: -32601,
              message: `Method not found: ${method}`,
            },
          });
      }
    } catch (err: unknown) {
      writeRpc({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  };

  const framer = new NdjsonLineFramer(
    MAX_IPC_LINE_BYTES,
    (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        writeRpc({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        writeRpc({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return;
      }
      void dispatchMcpRequest(parsed as Record<string, unknown>);
    },
    (err) => {
      writeRpc({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: err.message },
      });
    },
  );

  const onData = (chunk: Buffer | string): void => {
    framer.push(chunk);
  };
  const onEnd = (): void => {
    framer.flush();
    close();
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    framer.clear();
    for (const ctrl of inFlightToolCalls.values()) {
      ctrl.abort();
    }
    inFlightToolCalls.clear();
    for (const pending of pendingServerRpcs.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('MCP server closed'));
    }
    pendingServerRpcs.clear();
    input.off('data', onData);
    input.off('end', onEnd);
    daemonClient.disconnect();
  };

  input.on('data', onData);
  input.once('end', onEnd);
  input.resume?.();

  return { close };
}

export async function runMcpCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      'data-dir': { type: 'string' },
      'state-dir': { type: 'string' },
      shared: { type: 'boolean' },
    },
    strict: false,
  });

  const discoveredDefaultDataDir = resolveDefaultAgyPluginDataDir(process.env);
  const pluginDataDir =
    typeof values['data-dir'] === 'string' && values['data-dir'].trim()
      ? values['data-dir'].trim()
      : typeof process.env.PLUGIN_DATA === 'string' && process.env.PLUGIN_DATA.trim()
        ? process.env.PLUGIN_DATA.trim()
        : existsSync(discoveredDefaultDataDir)
          ? discoveredDefaultDataDir
          : undefined;
  const customStateDir =
    typeof values['state-dir'] === 'string' && values['state-dir'].trim()
      ? values['state-dir'].trim()
      : undefined;

  await createAndStartMcpServer({
    ...(pluginDataDir ? { pluginDataDir } : {}),
    ...(customStateDir ? { customStateDir } : {}),
    ...(values.shared === true ? { sharedTransport: true } : {}),
  });
}

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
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
  CANCEL_SCOPES,
  canonicalizeAllowedRoots,
  DaemonClient,
  DEFAULT_HOST_WAIT_MS,
  DEFAULT_UI_FIRST_WAIT_MS,
  extractSessionIdFromRoutingMetadata,
  INSPECT_ACTIONS,
  isExactUuid,
  isPathWithinAllowedRoots,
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
  RUNTIME_PREFERENCES,
  truncateUtf8Safe,
  TURN_INTENTS,
  type ConversationDefaultsPatch,
  type GlobalPreferencesPatch,
  type NativeSessionListPage,
  type SessionSummary,
  type WaitSnapshot,
} from '@hagency/subagent-core';
import {
  formatPeekText,
  formatSnapshotText,
  formatTargetsText,
  renderPendingRequestBlock,
  type McpDriverMode,
} from './format.js';
import { CARD_HTML, PANEL_HTML } from './generated/ui-assets.js';
import { DEFAULT_WAIT_CLI_MAX_INLINE_BYTES, runWaitCli } from './wait-cli.js';

export {
  DEFAULT_WAIT_CLI_MAX_INLINE_BYTES,
  formatPeekText,
  formatSnapshotText,
  formatTargetsText,
  renderPendingRequestBlock,
  runWaitCli,
  type McpDriverMode,
};

const __dirname = dirname(fileURLToPath(import.meta.url));
const MAX_PROMPT_FILE_BYTES = 512 * 1024;
const SUPPORTED_MCP_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_MCP_VERSION = '2025-03-26';
const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
const MCP_UI_EXTENSION_ID = 'io.modelcontextprotocol/ui';

export interface McpHostOptions {
  readonly driver: McpDriverMode;
  readonly pluginDataDir?: string;
  readonly customStateDir?: string;
  readonly trustedPromptDirs?: readonly string[];
  readonly callerOwnerId?: string;
  readonly sharedTransport?: boolean;
  readonly progressHeartbeatIntervalMs?: number;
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

export const UI_GATED_TOOL_NAMES = new Set([
  'panel',
  'view_transcript',
  'app_get_global_state',
  'app_set_global_preferences',
  'app_get_conversation_state',
  'app_list_conversation_sessions',
  'app_list_native_sessions',
  'app_import_native_session',
  'app_set_conversation_defaults',
  'app_probe_catalog',
  'app_focus_transcript',
  'app_read_transcript',
  'app_read_turn_output',
  'app_send_session_message',
  'app_respond_session',
  'app_session_action',
]);

const UNSCOPED_ALLOWED_TOOL_NAMES = new Set([
  'panel',
  'view_transcript',
  'app_get_global_state',
  'app_set_global_preferences',
  'app_probe_catalog',
  'app_read_transcript',
  'app_read_turn_output',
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
): { readonly sessionId: string; readonly viewToken?: string } | undefined {
  if (!uriOrPath) return undefined;
  let localPath: string;
  try {
    localPath = uriOrPath.startsWith('file://') ? fileURLToPath(uriOrPath) : uriOrPath;
  } catch {
    return undefined;
  }
  if (!isAbsolute(localPath) || !/-subagent$/i.test(localPath)) return undefined;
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
  pluginDataDir?: string,
  customStateDir?: string,
): Record<string, unknown> {
  const s = snapshot.session;
  const stubInfo = tryReadLocalStubInfo(s.transcriptFileUri, pluginDataDir, customStateDir);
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
    status: cardStatus,
    driver: s.driver,
    targetId: s.targetId,
    ...(s.name ? { name: s.name } : {}),
    ...(s.label ? { label: s.label } : {}),
    permissionTier: s.permissionTier,
    ...(s.model ? { model: s.model } : {}),
    ...(s.effort ? { effort: s.effort } : {}),
    ...(s.resolvedRuntime ? { runtime: s.resolvedRuntime } : {}),
    createdAt: s.createdAt,
    ...(isSettled ? { completedAt: s.updatedAt } : {}),
    ...(effectiveStopReason ? { stopReason: effectiveStopReason } : {}),
    ...(rawDiag ? { diagnostic: truncateUtf8Safe(rawDiag, 384).slice } : {}),
    ...(s.transcriptFileUri ? { transcriptFileUri: s.transcriptFileUri } : {}),
    ...(stubInfo?.viewToken ? { viewToken: stubInfo.viewToken } : {}),
  };
}

function formatSessionsText(sessions: readonly SessionSummary[]): string {
  if (sessions.length === 0) return 'No sessions found for this conversation.';
  return sessions
    .map((s) => {
      const aliasPart = s.name ? ` [${s.name}]` : '';
      const labelPart = s.label ? ` "${s.label}"` : '';
      const runtimePart = s.resolvedRuntime ?? 'pending';
      const nativePart = s.nativeSessionId ? `, nativeId=${s.nativeSessionId}` : '';
      const turnPart = s.activeTurnId
        ? `, activeTurn=${s.activeTurnId}`
        : s.lastTurnId
          ? `, lastTurn=${s.lastTurnId}`
          : '';
      const stopPart = s.lastStopReason ? `, stop=${s.lastStopReason}` : '';
      const pendingPart = s.pendingRequestCount > 0 ? `, pending=${s.pendingRequestCount}` : '';
      return `- ${s.sessionId}${aliasPart}${labelPart}: state=${s.state}, canSend=${s.canSend}, target=${s.targetId}, runtime=${runtimePart}, tier=${s.permissionTier}, turns=${s.turnCount}${turnPart}${stopPart}, seq=${s.latestSeq}${nativePart}${pendingPart}`;
    })
    .join('\n');
}

function formatNativeSessionsText(page: NativeSessionListPage): string {
  if (page.sessions.length === 0) {
    return `No native sessions reported by target "${page.targetId}"${
      page.cwd ? ` for cwd=${page.cwd}` : ''
    }.`;
  }
  const lines = page.sessions.map((s) => {
    const titlePart = s.title ? ` "${s.title}"` : '';
    const updatedPart = s.updatedAt ? `, updatedAt=${s.updatedAt}` : '';
    const boundPart = s.boundSessionId
      ? `, boundSession=${s.boundSessionId}${
          s.boundSessionName ? ` [${s.boundSessionName}]` : ''
        } (historyHydrated=${Boolean(s.historyHydrated)})`
      : s.boundElsewhere
        ? ', boundElsewhere=true'
        : '';
    return `- ${s.nativeSessionId}${titlePart}: target=${s.targetId}, cwd=${s.cwd}${updatedPart}${boundPart}`;
  });
  if (page.nextCursor) {
    lines.push(
      `\nnextCursor: ${page.nextCursor} (pass cursor=${JSON.stringify(page.nextCursor)} to inspect(action="native_sessions") for the next page)`,
    );
  }
  lines.push(
    `\nHint: For unbound sessions, pass resumeNativeSessionId="<nativeSessionId>" to run (or import from the ACP Subagents panel). For sessions already showing boundSession=<id>, call send(sessionId="<id>") instead; boundElsewhere=true sessions belong to another conversation and cannot be attached.`,
  );
  return lines.join('\n');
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
    // Antigravity sets `PLUGIN_DATA = <appDataDir>/plugin_data/<pluginId>`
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

function parseOptionalTargetsCwd(rawCwd: unknown): string | undefined {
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

interface ResolvedCallIdentity {
  readonly ownerId?: string;
  readonly workerId?: string;
  readonly fromMeta: boolean;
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
      const workerId =
        activeId && rootId && activeId !== rootId ? activeId : undefined;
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

export function buildToolDefinitions(
  driver: McpDriverMode,
  uiNegotiated = false,
): McpToolDefinition[] {
  const isAcp = driver === 'acp';
  const label = isAcp ? 'ACP' : 'Codex';
  const cardUri = `ui://${driver}/card.html`;
  const panelUri = `ui://${driver}/panel.html`;
  const inlineCardMeta = uiNegotiated ? { ui: { resourceUri: cardUri } } : undefined;
  const appOnlyMeta = { ui: { visibility: ['app'] } };

  const runProperties: Record<string, object> = {
    prompt: {
      type: 'string',
      description: `Task instructions for the ${label} subagent (optional when promptFile is set).`,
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
      description: 'Optional lowercase session alias unique in this conversation.',
    },
    label: {
      type: 'string',
      description: 'Short 2-5 word session label.',
    },
    intent: {
      type: 'string',
      enum: [...TURN_INTENTS],
      description: '"review" (pins permissionTier="read-only") or "task".',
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
        'Host permission mirror: "read-only", "workspace-write", "auto-review", or "full-access" (clamped by maxPermissionTier).',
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
    waitMs: {
      type: 'number',
      description: `Wait budget in ms (default ${DEFAULT_UI_FIRST_WAIT_MS}ms on UI hosts / ${DEFAULT_HOST_WAIT_MS}ms on CLI, max ${MAX_HOST_WAIT_MS}; pass 0 for parallel fan-out).`,
    },
  };

  if (isAcp) {
    runProperties.target = {
      type: 'string',
      description:
        'ACP target ID (e.g. "agy", "dsh", "opencode", "codex-acp", "gemini", or custom ID). Omit for default.',
    };
    runProperties.resumeNativeSessionId = {
      type: 'string',
      description:
        'Optional native ACP session ID (e.g. "ses_...") to reattach an existing target session in cwd instead of creating a new one.',
    };
  }

  const coreTools: McpToolDefinition[] = [
    {
      name: 'run',
      description: `Open a ${label} subagent session in the shared pool and start turn-1 (auto-resolves defaults when omitted).`,
      inputSchema: {
        type: 'object',
        properties: runProperties,
        required: ['cwd'],
      },
      ...(inlineCardMeta ? { _meta: inlineCardMeta } : {}),
    },
    {
      name: 'send',
      description: `Start the next turn on an idle ${label} session, preserving full context.`,
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            description: 'Target sessionId UUID or alias.',
          },
          prompt: {
            type: 'string',
            description: 'Follow-up prompt (optional when promptFile is set).',
          },
          promptFile: {
            type: 'string',
            description: 'Optional UTF-8 file path (<= 512 KiB) sent as or appended to prompt.',
          },
          intent: {
            type: 'string',
            enum: [...TURN_INTENTS],
            description: 'Optional turn intent ("review" enforces read-only).',
          },
          permissionTier: {
            type: 'string',
            enum: [...PERMISSION_TIERS],
            description: 'Optional updated permission tier (clamped by maxPermissionTier).',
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
      description: `Inject live mid-turn guidance into a running ${label} turn without mounting a card.`,
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Running sessionId or alias.' },
          message: { type: 'string', description: 'Mid-turn steering instruction.' },
          expectedTurnId: {
            type: 'string',
            description: 'Optional active turnId guard (e.g. "turn-1").',
          },
        },
        required: ['sessionId', 'message'],
      },
    },
    {
      name: 'wait',
      description: `Wait up to waitMs for a running ${label} turn to reach settled or requires_action.`,
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Target sessionId or alias.' },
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
      description: `Idempotently resolve one (requestId) or batch one-shot (requestIds) pending actions on a ${label} session in requires_action.`,
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Target sessionId or alias.' },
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
      description: `Read-only discovery and paging for ${label} targets, sessions, settled turn outputs, or truncated request details.`,
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [...INSPECT_ACTIONS],
            description: '"targets", "sessions", "native_sessions", "output", or "request".',
          },
          cwd: {
            type: 'string',
            description:
              'Optional absolute workspace path when action="targets" or "native_sessions".',
          },
          target: {
            type: 'string',
            description: 'Optional ACP target ID when action="native_sessions".',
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
            description: 'Target sessionId or alias when action="output" or "request".',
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
      description: `Stop an active turn (scope="turn") or close a ${label} session and reap its subprocess group (scope="session", default).`,
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Target sessionId or alias.' },
          scope: {
            type: 'string',
            enum: [...CANCEL_SCOPES],
            description: '"session" (default: close subprocess, retain transcript) or "turn" (interrupt turn, keep idle).',
          },
        },
        required: ['sessionId'],
      },
    },
  ];

  if (!uiNegotiated) {
    return coreTools;
  }

  const panelTitle = isAcp ? 'ACP Subagents' : 'Codex Subagents';
  const stubExt = isAcp ? '.acp-subagent' : '.codex-subagent';

  const uiTools: McpToolDefinition[] = [
    {
      name: 'panel',
      title: panelTitle,
      description: `Open the interactive ${panelTitle} control panel (model, effort, default permission tier, and live conversation subagents).`,
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', description: 'Optional absolute workspace directory.' },
          sessionId: {
            type: 'string',
            description: 'Optional sessionId to focus immediately in the panel.',
          },
          targetId: { type: 'string', description: 'Optional target harness ID.' },
        },
      },
      _meta: {
        ui: { resourceUri: panelUri },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: panelTitle },
            { type: 'global', title: panelTitle },
          ],
        },
      },
    },
    {
      name: 'view_transcript',
      title: `${label} Subagent Transcript`,
      description: `Open a live or retained ${label} subagent transcript in the side pane.`,
      inputSchema: {
        type: 'object',
        properties: {
          uri: { type: 'string', description: 'Transcript routing stub URI.' },
          sessionId: { type: 'string', description: 'Optional sessionId.' },
        },
      },
      _meta: {
        ui: { resourceUri: panelUri, visibility: ['app'] },
        'com.google.antigravity/ui': {
          entrypoints: [
            {
              type: 'file',
              title: `${label} Subagent Transcript`,
              patterns: [`*${stubExt}`],
              extensions: [stubExt],
            },
          ],
        },
      },
    },
    {
      name: 'app_get_global_state',
      description: 'Read unscoped global preferences and safety ceiling for the MCP App panel.',
      inputSchema: {
        type: 'object',
        properties: {
          targetId: { type: 'string' },
        },
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_set_global_preferences',
      description:
        'Update global defaults and permission ceiling in harness-plugins.json with expectedRevision CAS.',
      inputSchema: {
        type: 'object',
        properties: {
          expectedRevision: { type: 'string' },
          patch: { type: 'object' },
          targetId: { type: 'string' },
        },
        required: ['expectedRevision', 'patch'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_get_conversation_state',
      description: 'Read owner-authorized conversation overrides and active sessions.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
          targetId: { type: 'string' },
        },
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_list_conversation_sessions',
      description: 'Lightweight poll of owner-authorized session summaries without target or config scans.',
      inputSchema: {
        type: 'object',
        properties: {
          includeClosed: { type: 'boolean' },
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
          cwd: { type: 'string' },
          targetId: { type: 'string' },
          cursor: { type: 'string' },
        },
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_import_native_session',
      description:
        'Attach or repair a native ACP session into this conversation and hydrate its history via session/load.',
      inputSchema: {
        type: 'object',
        properties: {
          nativeSessionId: { type: 'string' },
          cwd: { type: 'string' },
          targetId: { type: 'string' },
          title: { type: 'string' },
        },
        required: ['nativeSessionId', 'cwd'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_set_conversation_defaults',
      description: 'Update owner-authorized conversation overrides.',
      inputSchema: {
        type: 'object',
        properties: {
          patch: { type: 'object' },
          cwd: { type: 'string' },
          targetId: { type: 'string' },
          changingModel: { type: 'boolean' },
        },
        required: ['patch'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_probe_catalog',
      description: 'Explicitly probe advertised models and reasoning efforts for a target.',
      inputSchema: {
        type: 'object',
        properties: {
          targetId: { type: 'string' },
          cwd: { type: 'string' },
          force: { type: 'boolean' },
        },
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_focus_transcript',
      description:
        'Record the sessionId requested by an Inline Card right before opening the Side-Panel fileView.',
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
          knownTurnsVersion: { type: 'string' },
          viewToken: { type: 'string' },
        },
        required: ['sessionId'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_read_turn_output',
      description: 'Read an on-demand character slice of a specific turn answer.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          turnId: { type: 'string' },
          outputOffset: { type: 'number' },
          outputLimit: { type: 'number' },
          viewToken: { type: 'string' },
        },
        required: ['sessionId', 'turnId'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_send_session_message',
      description: 'Steer a running session or resume an idle session from the Side Panel.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          message: { type: 'string' },
          mode: { type: 'string', enum: ['steer', 'resume'] },
          expectedTurnId: { type: 'string' },
        },
        required: ['sessionId', 'message'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_respond_session',
      description: 'Resolve a pending action request from the Inline Card or Side Panel.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          requestId: { type: 'string' },
          requestIds: { type: 'array', items: { type: 'string' } },
          resolution: { type: 'object' },
        },
        required: ['sessionId', 'resolution'],
      },
      _meta: appOnlyMeta,
    },
    {
      name: 'app_session_action',
      description: 'Interrupt, close, or acknowledge wake state on an authorized session.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          action: { type: 'string', enum: ['interrupt', 'close', 'ack_wake'] },
          turnId: { type: 'string' },
          lease: { type: 'boolean' },
          release: { type: 'boolean' },
        },
        required: ['sessionId', 'action'],
      },
      _meta: appOnlyMeta,
    },
  ];

  return [...coreTools, ...uiTools];
}

export async function createAndStartMcpServer(
  options: McpHostOptions,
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

  const daemonClient =
    options.daemonClient ??
    new DaemonClient({
      daemonEntryScript: join(__dirname, 'daemon-main.js'),
      customStateDir: options.customStateDir,
      expectedDriver: options.driver,
      autoStart: true,
    });

  const serverName = options.driver === 'acp' ? 'agy-subagent-acp' : 'agy-subagent-codex';
  const cardResourceUri = `ui://${options.driver}/card.html`;
  const panelResourceUri = `ui://${options.driver}/panel.html`;
  const discoveredBrainRoots = discoverBrainRootDirs(options.pluginDataDir);
  const getPromptDirsForCall = (identity: ResolvedCallIdentity): string[] =>
    buildConversationPromptDirs({
      explicitTrustedDirs: options.trustedPromptDirs,
      brainRoots: discoveredBrainRoots,
      identity,
      explicitFixedOwner,
    });
  const cardBootstrap = (snap: WaitSnapshot): Record<string, unknown> =>
    buildCardStructuredBootstrap(snap, options.pluginDataDir, options.customStateDir);
  const isSnapshotError = (snap: WaitSnapshot): boolean =>
    snap.status === 'settled' &&
    (snap.stopReason === 'error' || snap.session.state === 'failed');
  const formatSnapshotReply = (
    snap: WaitSnapshot,
    opts?: { readonly includeCard?: boolean; readonly compactRunning?: boolean },
  ): McpCallToolResult => ({
    content: [{ type: 'text', text: formatSnapshotText(snap, { compactRunning: opts?.compactRunning }) }],
    ...(opts?.includeCard ? { structuredContent: cardBootstrap(snap) } : {}),
    ...(isSnapshotError(snap) ? { isError: true } : {}),
  });

  let uiNegotiated = false;
  const inFlightToolCalls = new Map<string, AbortController>();

  const requireVerifiedConversationOwner = (identity: ResolvedCallIdentity, toolName: string): string => {
    if (!identity.ownerId) {
      throw new Error(
        `${toolName} requires a verified conversation identity in MCP _meta (unavailable in unscoped global views).`,
      );
    }
    return identity.ownerId;
  };

  const parseOptionalTargetId = (raw: unknown): string | undefined =>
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
    args: Record<string, unknown>,
    identity: ResolvedCallIdentity,
    callSignal: AbortSignal,
    callMeta?: Record<string, unknown>,
  ): Promise<McpCallToolResult> => {
    try {
      switch (toolName) {
        case 'run': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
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
          if (args.target !== undefined && typeof args.target !== 'string') {
            throw new Error('target must be a string when provided.');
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

          const snapshot = await daemonClient.run({
            driver: options.driver,
            prompt,
            cwd,
            callerOwnerId,
            ...(identity.workerId ? { workerConversationId: identity.workerId } : {}),
            waitSignal: callSignal,
            ...(additionalDirectories ? { additionalDirectories } : {}),
            ...(typeof args.target === 'string' && args.target.length > 0
              ? { target: args.target }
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
            ...(typeof args.model === 'string' && args.model.length > 0
              ? { model: args.model }
              : {}),
            ...(effort ? { effort } : {}),
            ...(name ? { name } : {}),
            ...(typeof args.label === 'string' && args.label.length > 0
              ? { label: args.label }
              : {}),
            ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
            waitMs: effectiveWaitMs,
          });

          return formatSnapshotReply(snapshot, {
            includeCard: uiNegotiated,
            compactRunning: uiNegotiated,
          });
        }

        case 'send': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const requestedSessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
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
          if (args.model !== undefined && typeof args.model !== 'string') {
            throw new Error('model must be a string when provided.');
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
                callerOwnerId,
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

          const snapshot = await daemonClient.resume({
            sessionId: targetSessionId,
            prompt,
            callerOwnerId,
            ...(identity.workerId ? { workerConversationId: identity.workerId } : {}),
            waitSignal: callSignal,
            ...(permissionTier ? { permissionTier } : {}),
            ...(intent ? { intent } : {}),
            ...(onApprovalRequest ? { onApprovalRequest } : {}),
            ...(typeof args.keepOpen === 'boolean' ? { keepOpen: args.keepOpen } : {}),
            ...(typeof args.model === 'string' && args.model.length > 0
              ? { model: args.model }
              : {}),
            ...(effort ? { effort } : {}),
            ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
            expectedDriver: options.driver,
            waitMs: effectiveSendWaitMs,
          });
          return formatSnapshotReply(snapshot, {
            includeCard: uiNegotiated,
            compactRunning: uiNegotiated,
          });
        }

        case 'steer': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const message = requireNonEmptyString(args.message, 'message');
          const result = await daemonClient.steer(sessionId, message, {
            callerOwnerId,
            signal: callSignal,
            ...(typeof args.expectedTurnId === 'string' && args.expectedTurnId.trim()
              ? { expectedTurnId: args.expectedTurnId.trim() }
              : {}),
            origin: 'parent',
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
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const snapshot = await daemonClient.wait(
            sessionId,
            typeof args.waitMs === 'number' && Number.isFinite(args.waitMs)
              ? args.waitMs
              : undefined,
            undefined,
            {
              callerOwnerId,
              signal: callSignal,
              ...(typeof args.turnId === 'string' && args.turnId.trim()
                ? { turnId: args.turnId.trim() }
                : {}),
              origin: 'mcp',
            },
          );
          return formatSnapshotReply(snapshot, { compactRunning: true });
        }

        case 'respond': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const idTargets = parseRequestIdTargets(args);
          if (!idTargets.requestId && !idTargets.requestIds) {
            throw new Error('respond requires requestId or a non-empty requestIds array.');
          }
          const resolution = parseActionResolutionInput(args, 'decision');
          const snapshot = await daemonClient.respond({
            sessionId,
            ...idTargets,
            resolution,
            origin: 'mcp',
            callerOwnerId,
            waitSignal: callSignal,
            expectedDriver: options.driver,
            ...(typeof args.waitMs === 'number' && Number.isFinite(args.waitMs)
              ? { waitMs: args.waitMs }
              : {}),
          });
          return formatSnapshotReply(snapshot);
        }

        case 'inspect': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const action = assertInspectAction(args.action, 'action');
          if (action === 'targets') {
            const cwd = parseOptionalTargetsCwd(args.cwd);
            const targets = await daemonClient.listTargets(
              options.driver,
              cwd,
              options.pluginDataDir,
              { callerOwnerId, signal: callSignal },
            );
            return {
              content: [{ type: 'text', text: formatTargetsText(targets) }],
            };
          }
          if (action === 'sessions') {
            const includeClosed = args.includeClosed !== false;
            const sessions = await daemonClient.listSessions(includeClosed, options.driver, {
              callerOwnerId,
              signal: callSignal,
            });
            return {
              content: [{ type: 'text', text: formatSessionsText(sessions) }],
            };
          }
          if (action === 'native_sessions') {
            const cwd = parseOptionalTargetsCwd(args.cwd);
            const target = parseOptionalTargetId(args.target);
            const cursor =
              typeof args.cursor === 'string' && args.cursor.trim().length > 0
                ? args.cursor.trim()
                : undefined;
            const page = await daemonClient.listNativeSessions(options.driver, {
              callerOwnerId,
              ...(target ? { target } : {}),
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
            const peeked = await daemonClient.peek(sessionId, 0, 0, {
              callerOwnerId,
              signal: callSignal,
              requestId,
              detailsOffset: offset,
              ...(limit !== undefined ? { detailsLimit: limit } : {}),
            });
            return {
              content: [{ type: 'text', text: formatPeekText(peeked, requestId) }],
            };
          }

          const peeked = await daemonClient.peek(sessionId, 0, 0, {
            callerOwnerId,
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
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const scope =
            args.scope !== undefined ? assertCancelScope(args.scope, 'scope') : 'session';
          const summary = await daemonClient.cancelSession(sessionId, scope, {
            callerOwnerId,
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

        // --- UI-gated MCP App entrypoints & app-only tools ---
        case 'panel': {
          const cwd = parseOptionalTargetsCwd(args.cwd);
          const targetId =
            typeof args.targetId === 'string' && args.targetId.trim()
              ? args.targetId.trim()
              : undefined;
          if (identity.ownerId) {
            const snap = await daemonClient.getConversationPanelState(options.driver, {
              callerOwnerId: identity.ownerId,
              ...(cwd ? { cwd } : {}),
              ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
              ...(targetId ? { targetId } : {}),
              signal: callSignal,
            });
            return {
              content: [
                {
                  type: 'text',
                  text: `Opened ${options.driver} subagent control panel (conversation scope, ${snap.sessions.length} session(s)).`,
                },
              ],
              structuredContent: snap as unknown as Record<string, unknown>,
            };
          }
          const globalSnap = await daemonClient.getGlobalPanelState(options.driver, {
            ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
            ...(targetId ? { targetId } : {}),
            signal: callSignal,
          });
          return {
            content: [
              {
                type: 'text',
                text: `Opened ${options.driver} subagent global settings panel.`,
              },
            ],
            structuredContent: globalSnap as unknown as Record<string, unknown>,
          };
        }

        case 'view_transcript': {
          const rawUri = typeof args.uri === 'string' ? args.uri.trim() : undefined;
          const isOpaqueHostFileUri = Boolean(rawUri?.startsWith('antigravity-file:'));
          const localStub =
            rawUri && !isOpaqueHostFileUri
              ? tryReadLocalStubInfo(rawUri, options.pluginDataDir, options.customStateDir)
              : undefined;
          const explicitSessionId =
            typeof args.sessionId === 'string' && args.sessionId.trim()
              ? args.sessionId.trim()
              : localStub?.sessionId ??
                (rawUri && !isOpaqueHostFileUri
                  ? parseSessionIdFromStubOrUri(rawUri)
                  : extractSessionIdFromRoutingMetadata(callMeta));
          const explicitViewToken =
            typeof args.viewToken === 'string' && args.viewToken.trim()
              ? args.viewToken.trim()
              : localStub?.viewToken;
          const hasOpaqueFileUri = Boolean(rawUri && !explicitSessionId);
          const viewerBoot = await daemonClient
            .getTranscriptViewerBootstrap(options.driver, {
              ...(identity.ownerId ? { callerOwnerId: identity.ownerId } : {}),
              ...(explicitSessionId ? { requestedSessionId: explicitSessionId } : {}),
              ...(explicitViewToken ? { viewToken: explicitViewToken } : {}),
              signal: callSignal,
            })
            .catch(() => ({
              sessionId: explicitSessionId,
              viewToken: explicitViewToken,
              recentSessions: [] as readonly SessionSummary[],
            }));
          const effectiveBootSessionId = hasOpaqueFileUri ? undefined : viewerBoot.sessionId;
          const effectiveBootViewToken = hasOpaqueFileUri
            ? undefined
            : (viewerBoot.viewToken ?? explicitViewToken);
          return {
            content: [
              {
                type: 'text',
                text: `Opened ${options.driver} subagent transcript viewer.`,
              },
            ],
            structuredContent: {
              mode: 'transcript',
              driver: options.driver,
              ...(effectiveBootSessionId ? { sessionId: effectiveBootSessionId } : {}),
              ...(effectiveBootViewToken ? { viewToken: effectiveBootViewToken } : {}),
              ...(rawUri ? { uri: rawUri } : {}),
              recentSessions: viewerBoot.recentSessions,
            },
          };
        }

        case 'app_get_global_state': {
          const targetId = parseOptionalTargetId(args.targetId);
          const snap = await daemonClient.getGlobalPanelState(options.driver, {
            ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
            ...(targetId ? { targetId } : {}),
            signal: callSignal,
          });
          return {
            content: [{ type: 'text', text: 'Global state loaded.' }],
            structuredContent: snap as unknown as Record<string, unknown>,
          };
        }

        case 'app_set_global_preferences': {
          const expectedRevision = requireNonEmptyString(
            args.expectedRevision,
            'expectedRevision',
          ).trim();
          if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch)) {
            throw new Error('patch must be a plain object.');
          }
          const targetId = parseOptionalTargetId(args.targetId);
          const snap = await daemonClient.setGlobalPreferences(
            options.driver,
            expectedRevision,
            args.patch as GlobalPreferencesPatch,
            {
              ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
              ...(targetId ? { targetId } : {}),
              signal: callSignal,
            },
          );
          return {
            content: [{ type: 'text', text: 'Global preferences saved.' }],
            structuredContent: snap as unknown as Record<string, unknown>,
          };
        }

        case 'app_get_conversation_state': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const cwd = parseOptionalTargetsCwd(args.cwd);
          const targetId = parseOptionalTargetId(args.targetId);
          const snap = await daemonClient.getConversationPanelState(options.driver, {
            callerOwnerId,
            ...(cwd ? { cwd } : {}),
            ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
            ...(targetId ? { targetId } : {}),
            signal: callSignal,
          });
          return {
            content: [{ type: 'text', text: 'Conversation state loaded.' }],
            structuredContent: snap as unknown as Record<string, unknown>,
          };
        }

        case 'app_list_conversation_sessions': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const includeClosed = args.includeClosed !== false;
          const sessions = await daemonClient.listSessions(includeClosed, options.driver, {
            callerOwnerId,
            signal: callSignal,
          });
          return {
            content: [{ type: 'text', text: `Loaded ${sessions.length} session(s).` }],
            structuredContent: { sessions },
          };
        }

        case 'app_list_native_sessions': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const cwd = parseOptionalTargetsCwd(args.cwd);
          const targetId = parseOptionalTargetId(args.targetId);
          const cursor =
            typeof args.cursor === 'string' && args.cursor.length > 0
              ? args.cursor
              : undefined;
          const page = await daemonClient.listNativeSessions(options.driver, {
            callerOwnerId,
            ...(targetId ? { target: targetId } : {}),
            ...(cwd ? { cwd } : {}),
            ...(cursor ? { cursor } : {}),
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
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const nativeSessionId = requireNonEmptyString(
            args.nativeSessionId,
            'nativeSessionId',
          ).trim();
          const cwd = requireValidatedWorkspaceCwd(args.cwd);
          const targetId = parseOptionalTargetId(args.targetId);
          const title =
            typeof args.title === 'string' && args.title.trim().length > 0
              ? args.title.trim()
              : undefined;
          const imported = await daemonClient.importNativeSession(
            {
              driver: options.driver,
              nativeSessionId,
              cwd,
              ...(targetId ? { target: targetId } : {}),
              ...(title ? { label: title } : {}),
              ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
            },
            {
              callerOwnerId,
              signal: callSignal,
            },
          );
          return {
            content: [{ type: 'text', text: `Imported native session ${nativeSessionId}.` }],
            structuredContent: { session: imported } as unknown as Record<string, unknown>,
          };
        }

        case 'app_set_conversation_defaults': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch)) {
            throw new Error('patch must be a plain object.');
          }
          const cwd = parseOptionalTargetsCwd(args.cwd);
          const targetId = parseOptionalTargetId(args.targetId);
          const snap = await daemonClient.setConversationDefaults(
            options.driver,
            args.patch as ConversationDefaultsPatch,
            {
              callerOwnerId,
              ...(cwd ? { cwd } : {}),
              ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
              ...(targetId ? { targetId } : {}),
              ...(args.changingModel === true ? { changingModel: true } : {}),
              signal: callSignal,
            },
          );
          return {
            content: [{ type: 'text', text: 'Conversation defaults updated.' }],
            structuredContent: snap as unknown as Record<string, unknown>,
          };
        }

        case 'app_probe_catalog': {
          const cwd = parseOptionalTargetsCwd(args.cwd);
          const targetId = parseOptionalTargetId(args.targetId);
          const catalog = await daemonClient.probeCatalog(options.driver, {
            ...(targetId ? { targetId } : {}),
            ...(cwd ? { cwd } : {}),
            ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
            force: args.force === true,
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

        case 'app_focus_transcript': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const focused = await daemonClient.focusTranscriptSession(options.driver, sessionId, {
            callerOwnerId,
            signal: callSignal,
          });
          return {
            content: [{ type: 'text', text: `Focused transcript ${focused.sessionId}.` }],
            structuredContent: focused as unknown as Record<string, unknown>,
          };
        }

        case 'app_read_transcript': {
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const viewToken =
            typeof args.viewToken === 'string' && args.viewToken.trim().length > 0
              ? args.viewToken.trim()
              : undefined;
          if (!identity.ownerId) {
            if (!isExactUuid(sessionId) || !viewToken) {
              throw new Error(
                'app_read_transcript requires an exact session UUID and valid viewToken when MCP _meta conversation identity is absent.',
              );
            }
          }
          const afterSeq =
            typeof args.afterSeq === 'number' && Number.isFinite(args.afterSeq)
              ? args.afterSeq
              : 0;
          const scope = args.scope === 'card' || args.scope === 'full' ? args.scope : undefined;
          const focusTurnId =
            typeof args.focusTurnId === 'string' && args.focusTurnId.trim().length > 0
              ? args.focusTurnId.trim()
              : undefined;
          const turnsLimit =
            typeof args.turnsLimit === 'number' && Number.isFinite(args.turnsLimit)
              ? args.turnsLimit
              : undefined;
          const includeOutputForTurnId =
            typeof args.includeOutputForTurnId === 'string' &&
            args.includeOutputForTurnId.trim().length > 0
              ? args.includeOutputForTurnId.trim()
              : undefined;
          const knownTurnsVersion =
            typeof args.knownTurnsVersion === 'string' && args.knownTurnsVersion.length > 0
              ? args.knownTurnsVersion
              : undefined;
          const readAuth =
            identity.fromMeta && identity.ownerId
              ? { callerOwnerId: identity.ownerId }
              : viewToken
                ? { viewToken }
                : identity.ownerId
                  ? { callerOwnerId: identity.ownerId }
                  : {};
          // Detach background view polls from iframe close cancellation: closing a view never cancels a daemon turn.
          const transcript = await daemonClient.readTranscript(sessionId, afterSeq, {
            ...readAuth,
            ...(scope ? { scope } : {}),
            ...(focusTurnId ? { focusTurnId } : {}),
            ...(turnsLimit !== undefined ? { turnsLimit } : {}),
            ...(includeOutputForTurnId ? { includeOutputForTurnId } : {}),
            ...(knownTurnsVersion ? { knownTurnsVersion } : {}),
          });
          return {
            content: [{ type: 'text', text: `Transcript status=${transcript.status}` }],
            structuredContent: transcript as unknown as Record<string, unknown>,
          };
        }

        case 'app_read_turn_output': {
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const viewToken =
            typeof args.viewToken === 'string' && args.viewToken.trim().length > 0
              ? args.viewToken.trim()
              : undefined;
          if (!identity.ownerId) {
            if (!isExactUuid(sessionId) || !viewToken) {
              throw new Error(
                'app_read_turn_output requires an exact session UUID and valid viewToken when MCP _meta conversation identity is absent.',
              );
            }
          }
          const turnId = requireNonEmptyString(args.turnId, 'turnId').trim();
          const outputOffset =
            typeof args.outputOffset === 'number' && Number.isFinite(args.outputOffset)
              ? Math.max(0, Math.floor(args.outputOffset))
              : 0;
          const outputLimit =
            typeof args.outputLimit === 'number' && Number.isFinite(args.outputLimit)
              ? Math.min(Math.max(1, Math.floor(args.outputLimit)), 65_536)
              : 65_536;
          const sliceAuth =
            identity.fromMeta && identity.ownerId
              ? { callerOwnerId: identity.ownerId }
              : viewToken
                ? { viewToken }
                : identity.ownerId
                  ? { callerOwnerId: identity.ownerId }
                  : {};
          const peeked = await daemonClient.peek(sessionId, 0, 0, {
            ...sliceAuth,
            origin: 'ui',
            turnId,
            outputOffset,
            outputLimit,
            signal: callSignal,
          });
          return {
            content: [{ type: 'text', text: `Loaded turn ${turnId} output slice.` }],
            structuredContent: {
              turnId: peeked.turnId ?? turnId,
              outputSlice: peeked.outputSlice ?? '',
              outputOffset: peeked.outputOffset ?? outputOffset,
              outputTotalChars: peeked.outputTotalChars ?? 0,
              outputHasMore: Boolean(peeked.outputHasMore),
            },
          };
        }

        case 'app_send_session_message': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const message = requireNonEmptyString(args.message, 'message');
          const mode = args.mode === 'steer' ? 'steer' : 'resume';
          if (mode === 'steer') {
            const steerRes = await daemonClient.steer(sessionId, message, {
              callerOwnerId,
              origin: 'ui',
              ...(typeof args.expectedTurnId === 'string' && args.expectedTurnId.trim()
                ? { expectedTurnId: args.expectedTurnId.trim() }
                : {}),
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
          // `waitMs: 0` so UI follow-up returns immediately while Side Panel streams live events!
          const resumeSnap = await daemonClient.resume({
            sessionId,
            prompt: message,
            origin: 'user_resume',
            callerOwnerId,
            ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
            expectedDriver: options.driver,
            waitMs: 0,
          });
          return {
            content: [{ type: 'text', text: 'Started follow-up turn.' }],
            structuredContent: cardBootstrap(resumeSnap),
          };
        }

        case 'app_respond_session': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const idTargets = parseRequestIdTargets(args);
          const resolution = parseActionResolutionInput(args.resolution, 'outcome');
          const snap = await daemonClient.respond({
            sessionId,
            ...idTargets,
            resolution,
            origin: 'ui',
            callerOwnerId,
            expectedDriver: options.driver,
            waitMs: 0,
          });
          return {
            content: [{ type: 'text', text: 'Action resolved.' }],
            structuredContent: cardBootstrap(snap),
          };
        }

        case 'app_session_action': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const action = String(args.action ?? '');
          if (action === 'interrupt') {
            const s = await daemonClient.interrupt(sessionId, { callerOwnerId });
            return {
              content: [{ type: 'text', text: `Interrupted ${s.sessionId}` }],
              structuredContent: s as unknown as Record<string, unknown>,
            };
          }
          if (action === 'close') {
            const s = await daemonClient.closeSession(sessionId, { callerOwnerId });
            return {
              content: [{ type: 'text', text: `Closed ${s.sessionId}` }],
              structuredContent: s as unknown as Record<string, unknown>,
            };
          }
          if (action === 'ack_wake') {
            const ackTurnId =
              typeof args.turnId === 'string' && args.turnId.trim()
                ? args.turnId.trim()
                : undefined;
            const ack = await daemonClient.acknowledgeWake(sessionId, {
              callerOwnerId,
              ...(ackTurnId ? { turnId: ackTurnId } : {}),
              ...(args.lease === true ? { lease: true } : {}),
              ...(args.release === true ? { release: true } : {}),
            });
            return {
              content: [{ type: 'text', text: 'Acknowledged wake.' }],
              structuredContent: ack,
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
      return {
        content: [{ type: 'text', text: `Error in ${toolName}: ${msg}` }],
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

  const dispatchMcpRequest = async (msg: Record<string, unknown>): Promise<void> => {
    const hasId = 'id' in msg && msg.id !== undefined;
    const id = msg.id as string | number | null;
    const method = typeof msg.method === 'string' ? msg.method : '';
    const params =
      msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};

    if (!hasId) {
      if (method === 'notifications/cancelled') {
        const targetKey = makeReqKey(params.requestId);
        if (targetKey) {
          inFlightToolCalls.get(targetKey)?.abort();
          inFlightToolCalls.delete(targetKey);
        }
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
              serverInfo: { name: serverName, version: '0.1.0' },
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
            result: { tools: buildToolDefinitions(options.driver, uiNegotiated) },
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
                  uri: cardResourceUri,
                  name: `${serverName}-card`,
                  description: 'Inline Subagent Status Card',
                  mimeType: MCP_APP_MIME_TYPE,
                  _meta: { ui: { prefersBorder: false } },
                },
                {
                  uri: panelResourceUri,
                  name: `${serverName}-panel`,
                  description: 'Side-Panel Live Transcript & Subagent Control Panel',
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
          const uri = typeof params.uri === 'string' ? params.uri : '';
          if (uri === cardResourceUri) {
            writeRpc({
              jsonrpc: '2.0',
              id,
              result: {
                contents: [
                  {
                    uri: cardResourceUri,
                    mimeType: MCP_APP_MIME_TYPE,
                    text: CARD_HTML,
                    _meta: { ui: { prefersBorder: false } },
                  },
                ],
              },
            });
            return;
          }
          if (uri === panelResourceUri) {
            writeRpc({
              jsonrpc: '2.0',
              id,
              result: {
                contents: [
                  {
                    uri: panelResourceUri,
                    mimeType: MCP_APP_MIME_TYPE,
                    text: PANEL_HTML,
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
              UNSCOPED_ALLOWED_TOOL_NAMES.has(name),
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

          // Keep Antigravity's stdio MCP client timeout alive across up-to-150s blocking calls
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
      driver: { type: 'string' },
      'data-dir': { type: 'string' },
      'state-dir': { type: 'string' },
      shared: { type: 'boolean' },
    },
    strict: false,
  });

  const rawDriver = values.driver === 'codex' ? 'codex' : 'acp';
  const pluginDataDir =
    typeof values['data-dir'] === 'string' ? values['data-dir'] : process.env.PLUGIN_DATA;
  const customStateDir =
    typeof values['state-dir'] === 'string' ? values['state-dir'] : undefined;

  await createAndStartMcpServer({
    driver: rawDriver,
    ...(pluginDataDir ? { pluginDataDir } : {}),
    ...(customStateDir ? { customStateDir } : {}),
    ...(values.shared === true ? { sharedTransport: true } : {}),
  });
}

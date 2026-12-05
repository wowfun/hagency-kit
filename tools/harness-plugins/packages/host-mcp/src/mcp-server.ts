import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  assertEffortIdentifier,
  assertPermissionTier,
  assertRuntimePreference,
  assertSessionAliasName,
  assertTurnIntent,
  DaemonClient,
  DEFAULT_HOST_WAIT_MS,
  DEFAULT_UI_FIRST_WAIT_MS,
  extractElicitationSchemaLines,
  isChooserGuardRequest,
  MAX_HOST_WAIT_MS,
  MAX_IPC_LINE_BYTES,
  NdjsonLineFramer,
  parseActionResolutionInput,
  parseSessionIdFromStubOrUri,
  PERMISSION_TIERS,
  RUNTIME_PREFERENCES,
  TURN_INTENTS,
  type ConversationDefaultsPatch,
  type GlobalPreferencesPatch,
  type PeekSessionResult,
  type PendingActionRequest,
  type SessionSummary,
  type TargetDescriptor,
  type WaitSnapshot,
} from '@hagency/subagent-core';
import { CARD_HTML, PANEL_HTML } from './generated/ui-assets.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MAX_DETAILS_RENDER_CHARS = 4_096;
const SUPPORTED_MCP_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_MCP_VERSION = '2025-03-26';
const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
const MCP_UI_EXTENSION_ID = 'io.modelcontextprotocol/ui';

export type McpDriverMode = 'acp' | 'codex';

export interface McpHostOptions {
  readonly driver: McpDriverMode;
  readonly pluginDataDir?: string;
  readonly customStateDir?: string;
  readonly callerOwnerId?: string;
  readonly sharedTransport?: boolean;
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

const UI_GATED_TOOL_NAMES = new Set([
  'panel',
  'view_transcript',
  'app_get_global_state',
  'app_set_global_preferences',
  'app_get_conversation_state',
  'app_list_conversation_sessions',
  'app_set_conversation_defaults',
  'app_probe_catalog',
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

function respondHintForKind(req: PendingActionRequest): string {
  if (req.kind === 'permission') {
    if (isChooserGuardRequest(req)) {
      return 'respond hint: pass decision="selected" with an explicit optionId, or decision="denied".';
    }
    if (req.options && req.options.length > 0) {
      const hasAllowOnce = req.options.some((o) => o.kind === 'allow_once');
      return hasAllowOnce
        ? 'respond hint: pass decision="selected" with optionId, or decision="approved" / "denied".'
        : 'respond hint: pass decision="selected" with an explicit optionId (no allow_once option is offered), or decision="denied".';
    }
    return 'respond hint: pass decision="approved" (optional rememberForSession=true) or decision="denied".';
  }
  return 'respond hint: pass decision="answers" with answers={ "<id>": value }, decision="denied", or decision="cancelled".';
}

export function renderPendingRequestBlock(req: PendingActionRequest): string[] {
  const lines: string[] = [
    `requestId: ${req.requestId}`,
    `kind: ${req.kind}`,
    `title: ${req.title}`,
  ];
  if (req.toolKind) {
    lines.push(`toolKind: ${req.toolKind}`);
  }
  if (req.requiresExplicitSelection) {
    lines.push('requiresExplicitSelection: true');
  }
  if (req.locations && req.locations.length > 0) {
    lines.push(`locations: ${req.locations.join(', ')}`);
  }
  if (req.options && req.options.length > 0) {
    lines.push(
      `options: ${req.options
        .map((o) => `${o.optionId} (${o.label} [${o.kind}])`)
        .join(' | ')}`,
    );
  }
  if (req.questions && req.questions.length > 0) {
    for (const q of req.questions) {
      const secretBadge = q.isSecret ? ' [SECRET - DO NOT SEND SECRET VALUES IN CHAT]' : '';
      lines.push(`question [${q.id}]${secretBadge}: ${q.question}`);
      if (q.options && q.options.length > 0) {
        lines.push(`  choices: ${q.options.map((c) => c.label).join(', ')}`);
      }
    }
  }

  const schemaFieldLines =
    req.schemaSummary && req.schemaSummary.length > 0
      ? req.schemaSummary
      : extractElicitationSchemaLines(req.details);
  if (schemaFieldLines.length > 0) {
    lines.push(...schemaFieldLines);
  }

  if (req.detailsPreview !== undefined && req.detailsPreview.length > 0) {
    const truncSuffix = req.detailsTruncated
      ? `\n... (truncated at ${req.detailsPreview.length}/${req.detailsTotalChars ?? req.detailsPreview.length} chars — call peek(sessionId="${req.sessionId}", requestId="${req.requestId}", detailsOffset=${req.detailsPreview.length}, detailsLimit=16384) to inspect more)`
      : '';
    lines.push(`details: ${req.detailsPreview}${truncSuffix}`);
  } else if (req.details && Object.keys(req.details).length > 0) {
    try {
      const json = JSON.stringify(req.details, null, 2);
      const bounded =
        json.length <= MAX_DETAILS_RENDER_CHARS
          ? json
          : `${json.slice(0, MAX_DETAILS_RENDER_CHARS)}\n... (truncated)`;
      lines.push(`details: ${bounded}`);
    } catch {}
  }
  lines.push(respondHintForKind(req));
  return lines;
}

export function formatSnapshotText(snapshot: WaitSnapshot): string {
  const runtimeLabel = snapshot.session.resolvedRuntime ?? 'pending';
  const lines: string[] = [
    `status: ${snapshot.status}`,
    `sessionId: ${snapshot.session.sessionId}`,
    ...(snapshot.session.name ? [`name: ${snapshot.session.name}`] : []),
    ...(snapshot.turnId ? [`turnId: ${snapshot.turnId}`] : []),
    ...(snapshot.session.nativeSessionId
      ? [`nativeSessionId: ${snapshot.session.nativeSessionId}`]
      : []),
    ...(snapshot.session.label ? [`label: ${snapshot.session.label}`] : []),
    ...(snapshot.session.transcriptFileUri
      ? [`transcriptFileUri: ${snapshot.session.transcriptFileUri}`]
      : []),
    `target: ${snapshot.session.targetId} (runtime: ${runtimeLabel}, permissionTier: ${snapshot.session.permissionTier}${
      snapshot.session.model ? `, model: ${snapshot.session.model}` : ''
    }${snapshot.session.effort ? `, effort: ${snapshot.session.effort}` : ''})`,
    `cursor: ${snapshot.cursor}`,
  ];

  if (snapshot.alreadyResolved) {
    lines.push('alreadyResolved: true');
  }
  if (snapshot.stopReason) {
    lines.push(`stopReason: ${snapshot.stopReason}`);
  }
  if (snapshot.diagnostic) {
    lines.push(`diagnostic: ${snapshot.diagnostic}`);
  }

  const pendingList = snapshot.pendingRequests ?? [];
  const omittedPending = snapshot.omittedPendingRequests ?? [];
  const totalOmitted = snapshot.omittedPendingTotalCount ?? omittedPending.length;
  const totalPendingCount = pendingList.length + totalOmitted;

  if (snapshot.status === 'requires_action' && totalPendingCount > 0) {
    lines.push('');
    lines.push(
      `=== ACTION REQUIRED FROM PARENT (${totalPendingCount} pending request${
        totalPendingCount > 1 ? 's' : ''
      }) ===`,
    );
    for (let i = 0; i < pendingList.length; i++) {
      if (i > 0) lines.push('---');
      lines.push(...renderPendingRequestBlock(pendingList[i]!));
    }
    if (omittedPending.length > 0 || totalOmitted > 0) {
      lines.push('---');
      lines.push(`Additional pending requests (${totalOmitted}):`);
      for (const om of omittedPending) {
        lines.push(`- ${om.requestId} [${om.kind}]: ${om.title}`);
      }
      if (totalOmitted > omittedPending.length) {
        lines.push(`... and ${totalOmitted - omittedPending.length} more pending request(s).`);
      }
    }
    if (totalPendingCount > 1) {
      lines.push(
        'batch hint: pass requestIds=["<id1>", "<id2>", ...] with decision="approved" | "denied" | "cancelled" for compatible one-shot permission prompts.',
      );
    }
  }

  if (snapshot.status === 'running') {
    lines.push('');
    lines.push(
      'Turn is actively running in the session pool. Call `wait` to continue waiting for completion or `requires_action`, or `steer` to inject mid-turn guidance.',
    );
  } else if (snapshot.output !== undefined && snapshot.output.length > 0) {
    lines.push('');
    lines.push('=== SUBAGENT OUTPUT ===');
    lines.push(snapshot.output);
    if (snapshot.outputTruncated) {
      const turnParam = snapshot.turnId ? `, turnId="${snapshot.turnId}"` : '';
      lines.push('');
      lines.push(
        `[Output paged at ${snapshot.outputReturnedChars}/${snapshot.outputTotalChars} chars — call peek(sessionId="${snapshot.session.sessionId}"${turnParam}, outputOffset=${snapshot.outputReturnedChars}, outputLimit=200000) to read the next page.]`,
      );
    }
  }

  return lines.join('\n');
}

function buildCardStructuredBootstrap(snapshot: WaitSnapshot): Record<string, unknown> {
  const s = snapshot.session;
  return {
    sessionId: s.sessionId,
    ...(snapshot.turnId ? { turnId: snapshot.turnId } : {}),
    status: s.state,
    driver: s.driver,
    targetId: s.targetId,
    ...(s.name ? { name: s.name } : {}),
    ...(s.label ? { label: s.label } : {}),
    permissionTier: s.permissionTier,
    ...(s.model ? { model: s.model } : {}),
    ...(s.effort ? { effort: s.effort } : {}),
    ...(s.resolvedRuntime ? { runtime: s.resolvedRuntime } : {}),
    createdAt: s.createdAt,
    ...(s.transcriptFileUri ? { transcriptFileUri: s.transcriptFileUri } : {}),
  };
}

export function formatTargetsText(targets: readonly TargetDescriptor[]): string {
  if (targets.length === 0) return 'No targets discovered.';
  return targets
    .map((t) => {
      const flags = [
        t.available ? 'available' : 'unavailable',
        `runtime=${t.runtime}`,
        ...(t.isDefault ? ['default'] : []),
      ].join(', ');
      const ver = t.version ? ` (${t.version})` : '';
      const bin = t.binaryPath ? ` -> ${t.binaryPath}` : '';
      const home = t.homeDir ? ` [home=${t.homeDir}]` : '';
      const notes = t.notes ? ` — ${t.notes}` : '';
      return `- ${t.id} [${flags}]${ver}${bin}${home}${notes}`;
    })
    .join('\n');
}

function formatSessionsText(sessions: readonly SessionSummary[]): string {
  if (sessions.length === 0) return 'No active sessions for this conversation.';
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
      const pendingPart = s.pendingRequestCount > 0 ? `, pending=${s.pendingRequestCount}` : '';
      return `- ${s.sessionId}${aliasPart}${labelPart}: state=${s.state}, target=${s.targetId}, runtime=${runtimePart}, tier=${s.permissionTier}, turns=${s.turnCount}${turnPart}, seq=${s.latestSeq}${nativePart}${pendingPart}`;
    })
    .join('\n');
}

export function formatPeekText(peeked: PeekSessionResult): string {
  const lines = [
    `sessionId: ${peeked.session.sessionId}${peeked.session.name ? ` [${peeked.session.name}]` : ''}${
      peeked.session.label ? ` ("${peeked.session.label}")` : ''
    } (state: ${peeked.session.state}, runtime: ${peeked.session.resolvedRuntime ?? 'pending'}${
      peeked.turnId ? `, turnId: ${peeked.turnId}` : ''
    }, cursor: ${peeked.cursor})`,
  ];

  if (peeked.outputSlice !== undefined) {
    const start = peeked.outputOffset ?? 0;
    const end = start + peeked.outputSlice.length;
    const turnArg = peeked.turnId ? `, turnId="${peeked.turnId}"` : '';
    lines.push('');
    lines.push(
      `=== OUTPUT PAGE [${start}..${end} of ${peeked.outputTotalChars ?? end}, hasMore=${Boolean(peeked.outputHasMore)}] ===`,
    );
    lines.push(peeked.outputSlice);
    if (peeked.outputHasMore) {
      lines.push('');
      lines.push(
        `[Next page: peek(sessionId="${peeked.session.sessionId}"${turnArg}, outputOffset=${end}, outputLimit=200000)]`,
      );
    }
  }
  if (peeked.detailsSlice !== undefined) {
    const start = peeked.detailsOffset ?? 0;
    const end = start + peeked.detailsSlice.length;
    lines.push('');
    lines.push(
      `=== REQUEST DETAILS PAGE [${start}..${end} of ${peeked.detailsTotalChars ?? end}, hasMore=${Boolean(peeked.detailsHasMore)}] ===`,
    );
    lines.push(peeked.detailsSlice);
    if (peeked.detailsHasMore) {
      lines.push('');
      lines.push(`[Next details page: pass detailsOffset=${end} with the same requestId]`);
    }
  }
  return lines.join('\n');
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
      return {
        ownerId,
        workerId: activeId ?? rootId,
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
      description: `Task instructions to send to the ${label} subagent.`,
    },
    cwd: {
      type: 'string',
      description:
        'Absolute working directory of the target workspace for the subagent session.',
    },
    name: {
      type: 'string',
      description:
        'Optional lowercase session alias (e.g. "plan-reviewer", "codex-1") unique within this conversation.',
    },
    intent: {
      type: 'string',
      enum: [...TURN_INTENTS],
      description:
        'Pass "review" for code/plan reviews and read-only research (enforces permissionTier="read-only" regardless of defaults), or "task" for general work.',
    },
    additionalDirectories: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional extra directories granted alongside cwd.',
    },
    runtime: {
      type: 'string',
      enum: [...RUNTIME_PREFERENCES],
      description:
        'Target OS environment preference: "auto" (default: prefer same environment; on WSL falls back to Windows installations), "native" (same environment only), "wsl", or "windows".',
    },
    permissionTier: {
      type: 'string',
      enum: [...PERMISSION_TIERS],
      description:
        'Mirror your current host agent permission mode: "read-only" (required during /plan or research), "workspace-write" (standard coding), "auto-review", or "full-access" (clamped by user maxPermissionTier).',
    },
    model: {
      type: 'string',
      description: 'Optional native model identifier override.',
    },
    effort: {
      type: 'string',
      description: 'Optional reasoning/thought effort level (e.g. "low", "medium", "high", "xhigh").',
    },
    label: {
      type: 'string',
      description: 'Short 2-5 word human-readable session label.',
    },
    waitMs: {
      type: 'number',
      description: `Bounded wait in milliseconds before yielding status="running" (default ${DEFAULT_UI_FIRST_WAIT_MS}ms on UI hosts / ${DEFAULT_HOST_WAIT_MS}ms on CLI, max ${MAX_HOST_WAIT_MS}; pass 0 for immediate pollable return). Early-returns immediately on completion or requires_action.`,
    },
  };

  if (isAcp) {
    runProperties.target = {
      type: 'string',
      description:
        'Named ACP target preset or profile ID (e.g. "agy", "dsh", "opencode", "codex-acp", "gemini", or custom ID from ~/.config/hagency/harness-plugins.json). Omit for default.',
    };
  }

  const coreTools: McpToolDefinition[] = [
    {
      name: 'list_targets',
      description: isAcp
        ? 'List available ACP harness presets and custom configured targets (native OS + WSL->Windows discovery).'
        : 'List detected OpenAI Codex installations (native OS + WSL->Windows fallback), versions, CODEX_HOME paths, and active priority.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: {
            type: 'string',
            description:
              'Optional absolute workspace directory to include workspace-level target preferences.',
          },
        },
      },
    },
    {
      name: 'list_sessions',
      description: `List active (and optionally retained closed) ${label} subagent sessions owned by this conversation.`,
      inputSchema: {
        type: 'object',
        properties: {
          includeClosed: {
            type: 'boolean',
            description: 'Include closed sessions retained in RetainedTranscriptStore.',
          },
        },
      },
    },
    {
      name: 'run',
      description: `Open a persistent ${label} subagent session in the shared pool and start turn-1.`,
      inputSchema: {
        type: 'object',
        properties: runProperties,
        required: ['prompt', 'cwd'],
      },
      ...(inlineCardMeta ? { _meta: inlineCardMeta } : {}),
    },
    {
      name: 'resume',
      description: `Send a follow-up prompt turn to an existing idle ${label} session, preserving full conversation context.`,
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            description: 'Target sessionId UUID or conversation alias name.',
          },
          prompt: { type: 'string', description: 'Follow-up prompt for the next turn.' },
          intent: {
            type: 'string',
            enum: [...TURN_INTENTS],
            description: 'Optional turn intent ("review" enforces read-only).',
          },
          permissionTier: {
            type: 'string',
            enum: [...PERMISSION_TIERS],
            description:
              'Optional updated permission tier for this turn (clamped by maxPermissionTier).',
          },
          model: { type: 'string', description: 'Optional model override for this turn.' },
          effort: { type: 'string', description: 'Optional reasoning effort override.' },
          waitMs: {
            type: 'number',
            description: `Bounded wait in milliseconds (default ${DEFAULT_HOST_WAIT_MS}, max ${MAX_HOST_WAIT_MS}).`,
          },
        },
        required: ['sessionId', 'prompt'],
      },
      ...(inlineCardMeta ? { _meta: inlineCardMeta } : {}),
    },
    {
      name: 'steer',
      description: `Inject live mid-turn guidance into an actively running ${label} session when supported by the target.`,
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
      description: `Wait up to waitMs for a running ${label} session to settle or surface a requires_action request.`,
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Target sessionId or alias.' },
          turnId: { type: 'string', description: 'Optional turnId to observe.' },
          waitMs: {
            type: 'number',
            description: `Wait duration in milliseconds (default ${DEFAULT_HOST_WAIT_MS}, max ${MAX_HOST_WAIT_MS}).`,
          },
        },
        required: ['sessionId'],
      },
      ...(inlineCardMeta ? { _meta: inlineCardMeta } : {}),
    },
    {
      name: 'peek',
      description: `Model-safe non-blocking paging of settled per-turn ${label} outputs (retained across close()) or truncated pending request details.`,
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Target sessionId or alias.' },
          turnId: {
            type: 'string',
            description: 'Optional immutable turnId (e.g. "turn-1") when paging settled output.',
          },
          outputOffset: {
            type: 'number',
            description: 'Optional character offset to read paged settled output.',
          },
          outputLimit: {
            type: 'number',
            description: 'Optional maximum characters to read from settled output.',
          },
          requestId: {
            type: 'string',
            description:
              'Optional pending requestId to page through truncated approval or elicitation details.',
          },
          detailsOffset: {
            type: 'number',
            description:
              'Optional character offset when paging pending request details via requestId.',
          },
          detailsLimit: {
            type: 'number',
            description:
              'Optional maximum characters to read from pending request details (default 16384).',
          },
        },
        required: ['sessionId'],
      },
    },
    {
      name: 'respond',
      description: `Idempotently respond to one (requestId) or multiple compatible one-shot (requestIds) pending actions on a ${label} session in state="requires_action".`,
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
              'Batch of compatible one-shot permission requestIds (decision="approved" | "denied" | "cancelled" only).',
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
              'When decision="approved" on a single requestId, remember approval in the bridge strictly for the same directional resource/command and permissionTier.',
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
            description:
              'Map of field/question ID -> value (string, number, boolean, or string[]) when decision="answers".',
          },
          waitMs: {
            type: 'number',
            description: `Bounded wait in milliseconds after unblocking the turn (default ${DEFAULT_HOST_WAIT_MS}, max ${MAX_HOST_WAIT_MS}).`,
          },
        },
        required: ['sessionId', 'decision'],
      },
      ...(inlineCardMeta ? { _meta: inlineCardMeta } : {}),
    },
    {
      name: 'interrupt',
      description: `Interrupt the active turn of a ${label} session (retiring unresponsive handles so split-brain turns never survive).`,
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Target sessionId or alias.' },
        },
        required: ['sessionId'],
      },
    },
    {
      name: 'close',
      description: `Close a ${label} session and terminate its subprocess group immediately while retaining turn outputs in RetainedTranscriptStore.`,
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Target sessionId or alias.' },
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

  const daemonClient = new DaemonClient({
    daemonEntryScript: join(__dirname, 'daemon-main.js'),
    customStateDir: options.customStateDir,
    expectedDriver: options.driver,
    autoStart: true,
  });

  const serverName = options.driver === 'acp' ? 'agy-subagent-acp' : 'agy-subagent-codex';
  const cardResourceUri = `ui://${options.driver}/card.html`;
  const panelResourceUri = `ui://${options.driver}/panel.html`;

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
  ): Promise<McpCallToolResult> => {
    try {
      switch (toolName) {
        case 'list_targets': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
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

        case 'list_sessions': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const sessions = await daemonClient.listSessions(
            Boolean(args.includeClosed),
            options.driver,
            { callerOwnerId, signal: callSignal },
          );
          return {
            content: [{ type: 'text', text: formatSessionsText(sessions) }],
          };
        }

        case 'run': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const prompt = requireNonEmptyString(args.prompt, 'prompt');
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
          if (args.model !== undefined && typeof args.model !== 'string') {
            throw new Error('model must be a string when provided.');
          }
          if (args.label !== undefined && typeof args.label !== 'string') {
            throw new Error('label must be a string when provided.');
          }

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
            ...(runtime ? { runtime } : {}),
            ...(permissionTier ? { permissionTier } : {}),
            ...(intent ? { intent } : {}),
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

          return {
            content: [{ type: 'text', text: formatSnapshotText(snapshot) }],
            ...(uiNegotiated
              ? { structuredContent: buildCardStructuredBootstrap(snapshot) }
              : {}),
            ...(snapshot.status === 'failed' ? { isError: true } : {}),
          };
        }

        case 'resume': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const prompt = requireNonEmptyString(args.prompt, 'prompt');
          const permissionTier =
            args.permissionTier !== undefined
              ? assertPermissionTier(args.permissionTier, 'permissionTier')
              : undefined;
          const intent =
            args.intent !== undefined ? assertTurnIntent(args.intent, 'intent') : undefined;
          const effort =
            args.effort !== undefined && args.effort !== ''
              ? assertEffortIdentifier(args.effort, 'effort')
              : undefined;
          const snapshot = await daemonClient.resume({
            sessionId,
            prompt,
            callerOwnerId,
            ...(identity.workerId ? { workerConversationId: identity.workerId } : {}),
            waitSignal: callSignal,
            ...(permissionTier ? { permissionTier } : {}),
            ...(intent ? { intent } : {}),
            ...(typeof args.model === 'string' && args.model.length > 0
              ? { model: args.model }
              : {}),
            ...(effort ? { effort } : {}),
            expectedDriver: options.driver,
            ...(typeof args.waitMs === 'number' && Number.isFinite(args.waitMs)
              ? { waitMs: args.waitMs }
              : {}),
          });
          return {
            content: [{ type: 'text', text: formatSnapshotText(snapshot) }],
            ...(uiNegotiated
              ? { structuredContent: buildCardStructuredBootstrap(snapshot) }
              : {}),
            ...(snapshot.status === 'failed' ? { isError: true } : {}),
          };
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
          return {
            content: [{ type: 'text', text: formatSnapshotText(snapshot) }],
            ...(uiNegotiated
              ? { structuredContent: buildCardStructuredBootstrap(snapshot) }
              : {}),
            ...(snapshot.status === 'failed' ? { isError: true } : {}),
          };
        }

        case 'peek': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const peeked = await daemonClient.peek(sessionId, 0, 0, {
            callerOwnerId,
            signal: callSignal,
            ...(typeof args.turnId === 'string' && args.turnId.trim()
              ? { turnId: args.turnId.trim() }
              : {}),
            ...(typeof args.outputOffset === 'number' && Number.isFinite(args.outputOffset)
              ? { outputOffset: args.outputOffset }
              : {}),
            ...(typeof args.outputLimit === 'number' && Number.isFinite(args.outputLimit)
              ? { outputLimit: args.outputLimit }
              : {}),
            ...(typeof args.requestId === 'string' && args.requestId.trim().length > 0
              ? { requestId: args.requestId.trim() }
              : {}),
            ...(typeof args.detailsOffset === 'number' && Number.isFinite(args.detailsOffset)
              ? { detailsOffset: args.detailsOffset }
              : {}),
            ...(typeof args.detailsLimit === 'number' && Number.isFinite(args.detailsLimit)
              ? { detailsLimit: args.detailsLimit }
              : {}),
          });
          return {
            content: [{ type: 'text', text: formatPeekText(peeked) }],
          };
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
          return {
            content: [{ type: 'text', text: formatSnapshotText(snapshot) }],
            ...(uiNegotiated
              ? { structuredContent: buildCardStructuredBootstrap(snapshot) }
              : {}),
            ...(snapshot.status === 'failed' ? { isError: true } : {}),
          };
        }

        case 'interrupt': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const summary = await daemonClient.interrupt(sessionId, {
            callerOwnerId,
            signal: callSignal,
          });
          const interrupted = summary.state !== 'running' && summary.state !== 'starting';
          return {
            content: [
              {
                type: 'text',
                text: interrupted
                  ? `Interrupted session ${summary.sessionId} (state=${summary.state}).`
                  : `Session ${summary.sessionId} did not settle within interrupt timeout (state=${summary.state}); call close to terminate it forcefully.`,
              },
            ],
            ...(!interrupted ? { isError: true } : {}),
          };
        }

        case 'close': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const summary = await daemonClient.closeSession(sessionId, {
            callerOwnerId,
            signal: callSignal,
          });
          return {
            content: [
              {
                type: 'text',
                text: `Closed session ${summary.sessionId} (state=${summary.state}).`,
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
          // Bootstrap only: zero session data is returned here; `app_read_transcript` enforces `_meta` owner!
          const rawUri = typeof args.uri === 'string' ? args.uri.trim() : undefined;
          const rawSessionId =
            typeof args.sessionId === 'string' && args.sessionId.trim()
              ? args.sessionId.trim()
              : rawUri && !rawUri.startsWith('antigravity-file:')
                ? parseSessionIdFromStubOrUri(rawUri)
                : undefined;
          return {
            content: [{ type: 'text', text: 'Opened subagent transcript viewer.' }],
            structuredContent: {
              mode: 'transcript',
              ...(rawSessionId ? { sessionId: rawSessionId } : {}),
              ...(rawUri ? { uri: rawUri } : {}),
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

        case 'app_read_transcript': {
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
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
          // Detach background view polls from iframe close cancellation: closing a view never cancels a daemon turn.
          const transcript = await daemonClient.readTranscript(sessionId, afterSeq, {
            callerOwnerId,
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
          const callerOwnerId = requireVerifiedConversationOwner(identity, toolName);
          const sessionId = requireNonEmptyString(args.sessionId, 'sessionId').trim();
          const turnId = requireNonEmptyString(args.turnId, 'turnId').trim();
          const outputOffset =
            typeof args.outputOffset === 'number' && Number.isFinite(args.outputOffset)
              ? Math.max(0, Math.floor(args.outputOffset))
              : 0;
          const outputLimit =
            typeof args.outputLimit === 'number' && Number.isFinite(args.outputLimit)
              ? Math.min(Math.max(1, Math.floor(args.outputLimit)), 65_536)
              : 65_536;
          const peeked = await daemonClient.peek(sessionId, 0, 0, {
            callerOwnerId,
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
            expectedDriver: options.driver,
            waitMs: 0,
          });
          return {
            content: [{ type: 'text', text: 'Started follow-up turn.' }],
            structuredContent: buildCardStructuredBootstrap(resumeSnap),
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
            structuredContent: buildCardStructuredBootstrap(snap),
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
            const ack = await daemonClient.acknowledgeWake(sessionId, { callerOwnerId });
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

  const writeRpc = (payload: Record<string, unknown>): void => {
    if (closed || output.destroyed || !output.writable) return;
    const flushed = output.write(`${JSON.stringify(payload)}\n`);
    if (!flushed && !stdinPaused) {
      stdinPaused = true;
      input.pause?.();
      output.once('drain', () => {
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

          try {
            const toolRes = await handleCallTool(name, toolArgs, identity, callAbort.signal);
            if (callAbort.signal.aborted) {
              return;
            }
            writeRpc({
              jsonrpc: '2.0',
              id,
              result: toolRes,
            });
          } finally {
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

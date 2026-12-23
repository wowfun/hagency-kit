import { homedir } from 'node:os';
import {
  client as createAcpClientApp,
  methods,
  PROTOCOL_VERSION,
  type StopReason as AcpStopReason,
} from '@agentclientprotocol/sdk';
import {
  appendCappedSurrogateSafe,
  awaitCancelSettleOrDispose,
  buildChildEnvironment,
  detectHostEnvironment,
  ensureDaemonStateDir,
  getEnvCaseInsensitive,
  isWindowsPathMountInWsl,
  raceStartupHandshake,
  resolveDaemonPaths,
  resolveWindowsUserDirsAsync,
  spawnSupervisedProcess,
  TIER_RANK,
  translatePathForTargetAsync,
  translatePathFromTarget,
  translatePathFromTargetChecked,
  type DriverOpenSpec,
  type DriverSessionHandle,
  type DriverSessionSink,
  type DriverTurnOptions,
  type DriverTurnResult,
  type EffortOptionDescriptor,
  type ElicitationAnswerValue,
  type HostEnvironment,
  type HydratedNativeTurn,
  type ModelOptionDescriptor,
  type NativeSessionSummary,
  type ObservedAgentSkill,
  type PendingActionOption,
  type PermissionTier,
  type ResolvedRuntime,
  type RuntimePreference,
  type SessionCommandDescriptor,
  type SessionEventPayload,
  type StopReason,
  type SubagentDriver,
  type SubagentGlobalConfig,
  type TargetDescriptor,
  type TargetModelCatalog,
  type ToolCallPresentation,
} from '@hagency/subagent-core';
import { createTolerantAcpStream } from './ndjson-stream.js';
import {
  listAvailableAcpTargetsAsync,
  resolveAcpTargetSpecAsync,
} from './presets.js';

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const CANCEL_SETTLE_GRACE_MS = 1_500;
const SESSION_CLOSE_TIMEOUT_MS = 1_500;
const STDOUT_EOF_DRAIN_MS = 250;
const CONTROL_RPC_TIMEOUT_MS = 10_000;
const AGY_DEFERRED_TOOL_QUIET_CAP_MS = 15_000;
const MAX_TOOL_CALL_CACHE_ENTRIES = 32;
const MAX_CACHED_PATH_CHARS = 1_024;
const MAX_CAPTURED_TURN_TEXT_CHARS = 16 * 1024 * 1024;
const MAX_REPLAYED_TURNS = 64;
const MAX_REPLAYED_TURN_EVENTS = 256;
const SESSION_STEERING_METHOD = '_session/steering';
const SESSION_CLOSE_METHOD = 'session/close';
const SESSION_SET_MODEL_METHOD = 'session/set_model';
const OPENCODE_CHILD_UPDATE_METHOD = 'opencode/session/child_update';
const OPENCODE_CHILD_UPDATES_CAP = 'opencode/child-session-updates';
const OPENCODE_CHILD_META_KEY = 'opencode/child-session';
const DEFAULT_DEFERRED_FINALIZE_QUIET_MS = 2_500;
const DEFAULT_DEFERRED_FINALIZE_WAKE_TIMEOUT_MS = 45_000;
const SUBAGENT_SESSION_ID_RE = /\(\s*sessionID:\s*(ses_[A-Za-z0-9_-]+)\s*\)/;

function stringifyToolObjectBounded(obj: Record<string, unknown>, maxChars: number): string {
  const valueCap = Math.max(4_096, maxChars);
  const raw = JSON.stringify(
    obj,
    (_key, val: unknown) =>
      typeof val === 'string' && val.length > valueCap ? `${val.slice(0, valueCap)}…` : val,
    2,
  );
  return appendCappedSurrogateSafe('', raw, maxChars).next;
}

function isSubagentLaunchTool(
  rawNameOrTitle: string | undefined,
  rawKind: string | undefined,
  inputObj: Record<string, unknown> | undefined,
  rawOutMeta: Record<string, unknown> | undefined,
  outputSnapshot: string | undefined,
): boolean {
  if (rawKind === 'agent') return true;
  if (
    rawNameOrTitle &&
    /^(?:subagent|task|agent|invoke_subagent|spawn_agent|delegate)$/i.test(rawNameOrTitle.trim())
  ) {
    return true;
  }
  if (inputObj) {
    if (typeof inputObj.subagent_type === 'string' && inputObj.subagent_type.trim()) {
      return true;
    }
    if (
      typeof inputObj.agent === 'string' &&
      inputObj.agent.trim() &&
      (typeof inputObj.prompt === 'string' || typeof inputObj.description === 'string')
    ) {
      return true;
    }
  }
  if (typeof rawOutMeta?.sessionID === 'string' && rawOutMeta.sessionID.startsWith('ses_')) {
    return true;
  }
  if (outputSnapshot && SUBAGENT_SESSION_ID_RE.test(outputSnapshot)) {
    return true;
  }
  return false;
}

function formatSubagentDisplayTitle(
  inputObj: Record<string, unknown> | undefined,
  fallbackTitle: string | undefined,
): { readonly displayTitle: string; readonly description?: string } {
  const agentName =
    typeof inputObj?.agent === 'string' && inputObj.agent.trim()
      ? inputObj.agent.trim()
      : typeof inputObj?.subagent_type === 'string' && inputObj.subagent_type.trim()
        ? inputObj.subagent_type.trim()
        : typeof inputObj?.role === 'string' && inputObj.role.trim()
          ? inputObj.role.trim()
          : undefined;
  const description =
    typeof inputObj?.description === 'string' && inputObj.description.trim()
      ? inputObj.description.trim()
      : typeof inputObj?.title === 'string' && inputObj.title.trim()
        ? inputObj.title.trim()
        : typeof inputObj?.task === 'string' && inputObj.task.trim()
          ? inputObj.task.trim()
          : undefined;
  if (agentName && description) {
    return { displayTitle: `${agentName} · ${description}`, description };
  }
  if (description) {
    return { displayTitle: description, description };
  }
  if (agentName) {
    return { displayTitle: `subagent · ${agentName}` };
  }
  return {
    displayTitle:
      fallbackTitle && fallbackTitle !== 'tool' ? fallbackTitle : 'subagent',
  };
}

function extractSubagentChildSessionId(
  update: Record<string, unknown>,
  rawOutObj: Record<string, unknown> | undefined,
  rawOutMeta: Record<string, unknown> | undefined,
  outputSnapshot: string | undefined,
): string | undefined {
  for (const cand of [
    rawOutMeta?.sessionID,
    rawOutMeta?.childSessionId,
    rawOutObj?.sessionID,
    rawOutObj?.childSessionId,
    (update._meta as Record<string, unknown> | undefined)?.childSessionId,
  ]) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  if (outputSnapshot) {
    const m = SUBAGENT_SESSION_ID_RE.exec(outputSnapshot);
    if (m?.[1]) return m[1];
  }
  return undefined;
}

function isSubagentBackgroundLaunchOutput(
  rawOutMeta: Record<string, unknown> | undefined,
  outputSnapshot: string | undefined,
): boolean {
  if (rawOutMeta?.status === 'running' || rawOutMeta?.background === true) {
    return true;
  }
  if (outputSnapshot && /\bworking in the background\b/i.test(outputSnapshot)) {
    return true;
  }
  return false;
}

const AMBIGUOUS_INPUT_KEYS = [
  'command',
  'cmd',
  'script',
  'patch',
  'diff',
  'edits',
  'files',
  'changes',
] as const;

const PATH_INPUT_KEYS = [
  'path',
  'file_path',
  'filePath',
  'notebook_path',
  'source',
  'from',
  'oldPath',
  'destination',
  'to',
  'newPath',
] as const;

const AGY_TRAILING_EXECUTOR_ERROR_RE =
  /^(?:Error:\s+)?(?:Execution failed|Agent execution error|Fatal error executing turn|API Error:\s+\d{3})\b/i;

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function mapAcpStopReason(reason: AcpStopReason | string | undefined): StopReason {
  switch (reason) {
    case 'end_turn':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    case 'max_tokens':
      return 'max_tokens';
    case 'max_turn_requests':
      return 'max_turn_requests';
    case 'refusal':
      return 'refusal';
    default:
      return 'error';
  }
}

function mapToolKindToOperation(
  kind: string | null | undefined,
): {
  readonly operation: 'read' | 'write' | 'delete' | 'execute' | 'other';
  readonly allowEmptyPaths: boolean;
} {
  switch (kind) {
    case 'think':
      return { operation: 'read', allowEmptyPaths: true };
    case 'read':
    case 'search':
      return { operation: 'read', allowEmptyPaths: false };
    case 'edit':
    case 'move':
      return { operation: 'write', allowEmptyPaths: false };
    case 'delete':
      return { operation: 'delete', allowEmptyPaths: false };
    case 'execute':
      return { operation: 'execute', allowEmptyPaths: false };
    default:
      return { operation: 'other', allowEmptyPaths: false };
  }
}

function extractAcpContentText(rawContent: unknown): string {
  if (typeof rawContent === 'string') return rawContent;
  if (Array.isArray(rawContent)) {
    return rawContent.map(extractAcpContentText).join('');
  }
  if (!rawContent || typeof rawContent !== 'object') return '';
  const b = rawContent as Record<string, unknown>;
  if (typeof b.text === 'string') return b.text;
  if (b.type === 'resource_link' && typeof b.uri === 'string') {
    const label = typeof b.name === 'string' && b.name ? b.name : b.uri;
    return `[${label}](${b.uri})`;
  }
  if (b.resource && typeof b.resource === 'object') {
    const r = b.resource as Record<string, unknown>;
    if (typeof r.text === 'string' && r.text) return r.text;
    if (typeof r.uri === 'string' && r.uri) return `[Resource](${r.uri})`;
  }
  return '';
}

export function normalizeAcpCommands(raw: unknown): {
  readonly commands: SessionCommandDescriptor[];
  readonly skills: ObservedAgentSkill[];
} {
  if (!Array.isArray(raw)) return { commands: [], skills: [] };
  const commands: SessionCommandDescriptor[] = [];
  const skills: ObservedAgentSkill[] = [];
  const seenCommands = new Set<string>();
  const seenSkills = new Set<string>();
  for (const item of raw.slice(0, 256)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawTrimmed = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!rawTrimmed) continue;
    const meta =
      rec._meta && typeof rec._meta === 'object' && !Array.isArray(rec._meta)
        ? (rec._meta as Record<string, unknown>)
        : undefined;
    const isDollarSkill = rawTrimmed.startsWith('$');
    const isCategorizedSkill = meta?.['cognition.ai/category'] === 'Skills';
    const desc =
      typeof rec.description === 'string' && rec.description.trim()
        ? rec.description.trim()
        : undefined;

    if (isDollarSkill || isCategorizedSkill) {
      const skillName = rawTrimmed.replace(/^[$\/]+/, '').trim();
      if (!skillName) continue;
      const skKey = skillName.toLowerCase();
      if (seenSkills.has(skKey)) continue;
      seenSkills.add(skKey);
      const rawPath =
        typeof meta?.path === 'string' && meta.path.trim() ? meta.path.trim() : undefined;
      skills.push({
        name: skillName,
        ...(desc !== undefined ? { description: desc } : {}),
        ...(rawPath !== undefined ? { path: rawPath } : {}),
        scope: 'agent',
        invokeSigil: isDollarSkill ? '$' : '/',
      });
      continue;
    }

    const cmdName = rawTrimmed.replace(/^\/+/, '');
    if (!cmdName) continue;
    const key = cmdName.toLowerCase();
    if (seenCommands.has(key)) continue;
    seenCommands.add(key);
    const inputObj =
      rec.input && typeof rec.input === 'object' && !Array.isArray(rec.input)
        ? (rec.input as Record<string, unknown>)
        : undefined;
    const hint =
      typeof inputObj?.hint === 'string' && inputObj.hint.trim()
        ? inputObj.hint.trim()
        : undefined;
    commands.push({
      name: cmdName,
      ...(desc !== undefined ? { description: desc } : {}),
      ...(hint !== undefined ? { inputHint: hint } : {}),
    });
  }
  return { commands, skills };
}

function extractReplayContentBlockText(block: unknown): string {
  if (!block || typeof block !== 'object') return '';
  const b = block as Record<string, unknown>;
  if (b.type === 'text' && typeof b.text === 'string') return b.text;
  if (b.type === 'resource_link' && typeof b.uri === 'string') {
    const label = typeof b.name === 'string' && b.name ? b.name : b.uri;
    return `[${label}](${b.uri})`;
  }
  if (b.type === 'resource' && b.resource && typeof b.resource === 'object') {
    const r = b.resource as Record<string, unknown>;
    if (typeof r.text === 'string' && r.text) return r.text;
    if (typeof r.uri === 'string' && r.uri) return `[Resource](${r.uri})`;
  }
  return '';
}

function extractReplayUpdateText(content: unknown): {
  readonly text: string;
  readonly isNonTextAttachment: boolean;
} {
  if (Array.isArray(content)) {
    const parts = content.map(extractReplayContentBlockText).filter(Boolean);
    return { text: parts.join('\n'), isNonTextAttachment: false };
  }
  const text = extractReplayContentBlockText(content);
  const isNonTextAttachment =
    Boolean(text) &&
    Boolean(content && typeof content === 'object' && (content as { type?: unknown }).type !== 'text');
  return { text, isNonTextAttachment };
}

const MAX_ACP_TOOL_OUTPUT_CHARS = 65_536;
const MAX_ACP_TOOL_INPUT_CHARS = 32_768;

function mergeAcpToolPresentations(
  prev: ToolCallPresentation | undefined,
  next: ToolCallPresentation | undefined,
): ToolCallPresentation | undefined {
  if (!next) return prev;
  if (!prev || prev.kind !== next.kind) return next;
  if (prev.kind === 'terminal' && next.kind === 'terminal') {
    const command = next.command ?? prev.command;
    const cwd = next.cwd ?? prev.cwd;
    const exitCode = next.exitCode !== undefined ? next.exitCode : prev.exitCode;
    const signal = next.signal ?? prev.signal;
    const background = next.background !== undefined ? next.background : prev.background;
    return {
      kind: 'terminal',
      ...(command !== undefined ? { command } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(background !== undefined ? { background } : {}),
    };
  }
  if (prev.kind === 'read' && next.kind === 'read') {
    const startLine = next.startLine !== undefined ? next.startLine : prev.startLine;
    const endLine = next.endLine !== undefined ? next.endLine : prev.endLine;
    const totalLines = next.totalLines !== undefined ? next.totalLines : prev.totalLines;
    return {
      kind: 'read',
      path: next.path || prev.path,
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      ...(totalLines !== undefined ? { totalLines } : {}),
    };
  }
  return next;
}

function extractAcpToolCallDetails(
  update: Record<string, unknown>,
  options: {
    readonly effectiveTitle: string | undefined;
    readonly effectiveKind: string | undefined;
    readonly displayLocations: readonly string[];
    readonly prevInputText: string | undefined;
    readonly prevPresentation: ToolCallPresentation | undefined;
    readonly status: string;
    readonly runtime: ResolvedRuntime;
    readonly hostEnv: HostEnvironment;
  },
): {
  readonly inputText?: string;
  readonly outputSnapshot?: string;
  readonly presentation?: ToolCallPresentation;
} {
  const {
    effectiveTitle,
    effectiveKind,
    displayLocations,
    prevInputText,
    prevPresentation,
    status,
    runtime,
    hostEnv,
  } = options;

  const inputObj =
    update.rawInput && typeof update.rawInput === 'object' && !Array.isArray(update.rawInput)
      ? (update.rawInput as Record<string, unknown>)
      : undefined;

  let rawInputText: string | undefined;
  if (update.rawInput !== undefined) {
    if (typeof update.rawInput === 'string' && update.rawInput.trim()) {
      rawInputText = appendCappedSurrogateSafe('', update.rawInput, MAX_ACP_TOOL_INPUT_CHARS).next;
    } else if (inputObj && Object.keys(inputObj).length > 0) {
      rawInputText = stringifyToolObjectBounded(inputObj, MAX_ACP_TOOL_INPUT_CHARS);
    }
  }
  const inputText = rawInputText ?? prevInputText;

  const parts: string[] = [];
  const diffs: Array<{
    readonly path: string;
    readonly oldText?: string;
    readonly newText: string;
  }> = [];
  let contentExitCode: number | null | undefined;

  if (Array.isArray(update.content)) {
    for (const rawItem of update.content) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Record<string, unknown>;
      if (item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
        parts.push(item.text);
      } else if (
        (item.type === 'content' || item.type === 'text') &&
        item.content &&
        typeof item.content === 'object' &&
        (item.content as { type?: unknown }).type === 'text' &&
        typeof (item.content as { text?: unknown }).text === 'string'
      ) {
        const txt = (item.content as { text: string }).text;
        if (txt.trim()) parts.push(txt);
      } else if (item.type === 'terminal') {
        if (typeof item.output === 'string' && item.output.trim()) {
          parts.push(item.output);
        }
        if (typeof item.exitCode === 'number' || item.exitCode === null) {
          contentExitCode = item.exitCode;
        }
      } else if (item.type === 'diff' && typeof item.path === 'string') {
        const displayPath = translatePathFromTarget(item.path, runtime, hostEnv);
        const oldText = typeof item.oldText === 'string' ? item.oldText : undefined;
        const newText = typeof item.newText === 'string' ? item.newText : '';
        diffs.push({
          path: displayPath,
          ...(oldText !== undefined ? { oldText } : {}),
          newText,
        });
      }
    }
  }

  const rawOutObj =
    update.rawOutput && typeof update.rawOutput === 'object' && !Array.isArray(update.rawOutput)
      ? (update.rawOutput as Record<string, unknown>)
      : undefined;
  const rawOutMeta =
    rawOutObj?.metadata &&
    typeof rawOutObj.metadata === 'object' &&
    !Array.isArray(rawOutObj.metadata)
      ? (rawOutObj.metadata as Record<string, unknown>)
      : undefined;

  const exitCode: number | null | undefined =
    contentExitCode !== undefined
      ? contentExitCode
      : typeof rawOutObj?.exitCode === 'number' || rawOutObj?.exitCode === null
        ? (rawOutObj.exitCode as number | null)
        : typeof rawOutObj?.exit_code === 'number'
          ? rawOutObj.exit_code
          : typeof rawOutMeta?.exit === 'number'
            ? rawOutMeta.exit
            : typeof rawOutMeta?.exitCode === 'number'
              ? rawOutMeta.exitCode
              : undefined;
  const signal =
    typeof rawOutObj?.signal === 'string' && rawOutObj.signal ? rawOutObj.signal : undefined;

  const isTerminalLike =
    effectiveKind === 'execute' ||
    effectiveKind === 'terminal' ||
    /^(?:bash|shell|terminal|execute|run_command|exec_command)$/i.test(effectiveTitle ?? '') ||
    prevPresentation?.kind === 'terminal';

  if (parts.length === 0 && diffs.length === 0) {
    if (typeof update.rawOutput === 'string' && update.rawOutput.trim()) {
      parts.push(update.rawOutput);
    } else if (rawOutObj) {
      if (typeof rawOutObj.output === 'string' && rawOutObj.output.trim()) {
        parts.push(rawOutObj.output);
      } else if (typeof rawOutObj.stdout === 'string' || typeof rawOutObj.stderr === 'string') {
        if (typeof rawOutObj.stdout === 'string' && rawOutObj.stdout.length > 0) {
          parts.push(rawOutObj.stdout);
        }
        if (typeof rawOutObj.stderr === 'string' && rawOutObj.stderr.length > 0) {
          parts.push(rawOutObj.stderr);
        }
      } else if (typeof rawOutMeta?.output === 'string' && rawOutMeta.output.trim()) {
        parts.push(rawOutMeta.output);
      } else if (
        status === 'failed' &&
        typeof rawOutObj.error === 'string' &&
        rawOutObj.error.trim()
      ) {
        parts.push(rawOutObj.error.trim());
      } else if (
        !isTerminalLike &&
        (status === 'completed' || status === 'failed') &&
        Object.keys(rawOutObj).length > 0
      ) {
        parts.push(stringifyToolObjectBounded(rawOutObj, MAX_ACP_TOOL_OUTPUT_CHARS));
      }
    }
  }

  if (diffs.length > 1 && parts.length === 0) {
    parts.push(diffs.map((d) => `=== ${d.path} ===\n${d.newText}`).join('\n\n'));
  }

  const joined = parts.join('\n').replace(/(?:\r?\n)+$/, '');
  const outputSnapshot =
    joined.trim().length > 0
      ? appendCappedSurrogateSafe('', joined, MAX_ACP_TOOL_OUTPUT_CHARS).next
      : undefined;

  let nextPresentation: ToolCallPresentation | undefined;
  if (diffs.length === 1) {
    nextPresentation = { kind: 'diff', ...diffs[0]! };
  } else if (diffs.length > 1) {
    nextPresentation = {
      kind: 'code',
      language: 'diff',
      code: outputSnapshot ?? diffs.map((d) => d.path).join('\n'),
    };
  } else if (isTerminalLike) {
    const rawCmd =
      typeof inputObj?.command === 'string'
        ? inputObj.command
        : typeof inputObj?.cmd === 'string'
          ? inputObj.cmd
          : typeof inputObj?.CommandLine === 'string'
            ? inputObj.CommandLine
            : Array.isArray(inputObj?.command)
              ? inputObj.command.map(String).join(' ')
              : typeof update.rawInput === 'string'
                ? update.rawInput
                : undefined;
    const command = rawCmd
      ? appendCappedSurrogateSafe('', rawCmd, MAX_ACP_TOOL_INPUT_CHARS).next
      : undefined;
    const rawCwd =
      typeof inputObj?.cwd === 'string'
        ? inputObj.cwd
        : typeof inputObj?.workdir === 'string'
          ? inputObj.workdir
          : undefined;
    const cwd = rawCwd ? translatePathFromTarget(rawCwd, runtime, hostEnv) : undefined;
    const background =
      inputObj?.background === true ||
      inputObj?.run_in_background === true ||
      inputObj?.IsDaemon === true
        ? true
        : undefined;
    nextPresentation = {
      kind: 'terminal',
      ...(command !== undefined ? { command } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(background ? { background: true } : {}),
    };
  } else if (effectiveKind === 'read' || prevPresentation?.kind === 'read') {
    const rawReadPath =
      typeof inputObj?.filePath === 'string'
        ? inputObj.filePath
        : typeof inputObj?.file_path === 'string'
          ? inputObj.file_path
          : typeof inputObj?.path === 'string'
            ? inputObj.path
            : typeof inputObj?.Path === 'string'
              ? inputObj.Path
              : undefined;
    const readPath =
      displayLocations[0] ??
      (rawReadPath ? translatePathFromTarget(rawReadPath, runtime, hostEnv) : undefined);
    const startLine =
      typeof inputObj?.startLine === 'number'
        ? inputObj.startLine
        : typeof inputObj?.StartLine === 'number'
          ? inputObj.StartLine
          : typeof inputObj?.offset === 'number'
            ? inputObj.offset
            : undefined;
    const endLine =
      typeof inputObj?.endLine === 'number'
        ? inputObj.endLine
        : typeof inputObj?.EndLine === 'number'
          ? inputObj.EndLine
          : startLine !== undefined && typeof inputObj?.limit === 'number'
            ? startLine + inputObj.limit - 1
            : undefined;
    if (readPath) {
      nextPresentation = {
        kind: 'read',
        path: readPath,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
      };
    }
  } else if (effectiveKind === 'search') {
    const query =
      typeof inputObj?.pattern === 'string'
        ? inputObj.pattern
        : typeof inputObj?.query === 'string'
          ? inputObj.query
          : undefined;
    const glob =
      typeof inputObj?.include === 'string'
        ? inputObj.include
        : typeof inputObj?.glob === 'string'
          ? inputObj.glob
          : undefined;
    if (query) {
      nextPresentation = {
        kind: 'search',
        query,
        ...(glob !== undefined ? { glob } : {}),
      };
    }
  } else if (effectiveKind === 'fetch' || effectiveKind === 'web') {
    const url =
      typeof inputObj?.url === 'string'
        ? inputObj.url
        : typeof inputObj?.uri === 'string'
          ? inputObj.uri
          : undefined;
    const query = typeof inputObj?.query === 'string' ? inputObj.query : undefined;
    if (url || query) {
      nextPresentation = {
        kind: 'web',
        mode: url ? 'fetch' : 'search',
        queryOrUrl: (url ?? query)!,
      };
    }
  }

  const presentation = mergeAcpToolPresentations(prevPresentation, nextPresentation);
  return {
    ...(inputText !== undefined ? { inputText } : {}),
    ...(outputSnapshot !== undefined ? { outputSnapshot } : {}),
    ...(presentation !== undefined ? { presentation } : {}),
  };
}

function formatOpenCodeRetryNote(meta: Record<string, unknown> | undefined): string | undefined {
  const rawRetry = meta?.['opencode/retry'];
  if (!rawRetry || typeof rawRetry !== 'object' || Array.isArray(rawRetry)) return undefined;
  const retry = rawRetry as Record<string, unknown>;
  const attempt = typeof retry.attempt === 'number' ? retry.attempt : undefined;
  let errDetail = '';
  if (typeof retry.error === 'string') {
    errDetail = retry.error;
  } else if (retry.error && typeof retry.error === 'object') {
    const errObj = retry.error as Record<string, unknown>;
    const dataObj =
      errObj.data && typeof errObj.data === 'object'
        ? (errObj.data as Record<string, unknown>)
        : undefined;
    errDetail =
      (typeof dataObj?.message === 'string' && dataObj.message) ||
      (typeof errObj.message === 'string' && errObj.message) ||
      (typeof errObj.name === 'string' && errObj.name) ||
      '';
  }
  const prefix = attempt !== undefined ? `Retrying upstream request (attempt #${attempt})` : 'Retrying upstream request';
  return errDetail ? `${prefix}: ${errDetail}` : prefix;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_res, rej) => {
      timer = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function detectPeerSteeringSupport(initRes: Record<string, unknown> | undefined): boolean {
  const checkMeta = (meta: unknown): boolean => {
    if (!meta || typeof meta !== 'object') return false;
    const m = meta as Record<string, unknown>;
    if (m.steering === true || m[SESSION_STEERING_METHOD] === true) return true;
    if (m.steering && typeof m.steering === 'object') {
      return (m.steering as Record<string, unknown>).supported === true;
    }
    return false;
  };
  if (checkMeta(initRes?._meta)) return true;
  const agentCaps =
    initRes?.agentCapabilities && typeof initRes.agentCapabilities === 'object'
      ? (initRes.agentCapabilities as Record<string, unknown>)
      : undefined;
  return checkMeta(agentCaps?._meta);
}

function detectSessionCloseSupport(initRes: Record<string, unknown> | undefined): boolean {
  const agentCaps =
    initRes?.agentCapabilities && typeof initRes.agentCapabilities === 'object'
      ? (initRes.agentCapabilities as Record<string, unknown>)
      : undefined;
  if (!agentCaps) return false;
  if (agentCaps.sessionClose === true) return true;
  const sessionCaps =
    agentCaps.sessionCapabilities && typeof agentCaps.sessionCapabilities === 'object'
      ? (agentCaps.sessionCapabilities as Record<string, unknown>)
      : undefined;
  return Boolean(sessionCaps?.close);
}

function detectSessionResumeSupport(initRes: Record<string, unknown> | undefined): boolean {
  const agentCaps =
    initRes?.agentCapabilities && typeof initRes.agentCapabilities === 'object'
      ? (initRes.agentCapabilities as Record<string, unknown>)
      : undefined;
  const sessionCaps =
    agentCaps?.sessionCapabilities && typeof agentCaps.sessionCapabilities === 'object'
      ? (agentCaps.sessionCapabilities as Record<string, unknown>)
      : undefined;
  return (
    sessionCaps?.resume !== undefined &&
    sessionCaps.resume !== null &&
    sessionCaps.resume !== false
  );
}

function detectLoadSessionSupport(initRes: Record<string, unknown> | undefined): boolean {
  const agentCaps =
    initRes?.agentCapabilities && typeof initRes.agentCapabilities === 'object'
      ? (initRes.agentCapabilities as Record<string, unknown>)
      : undefined;
  return agentCaps?.loadSession === true;
}

function detectSessionListSupport(initRes: Record<string, unknown> | undefined): boolean {
  const agentCaps =
    initRes?.agentCapabilities && typeof initRes.agentCapabilities === 'object'
      ? (initRes.agentCapabilities as Record<string, unknown>)
      : undefined;
  const sessionCaps =
    agentCaps?.sessionCapabilities && typeof agentCaps.sessionCapabilities === 'object'
      ? (agentCaps.sessionCapabilities as Record<string, unknown>)
      : undefined;
  return (
    sessionCaps?.list !== undefined &&
    sessionCaps.list !== null &&
    sessionCaps.list !== false
  );
}

function detectAdditionalDirectoriesSupport(initRes: Record<string, unknown> | undefined): boolean {
  const agentCaps =
    initRes?.agentCapabilities && typeof initRes.agentCapabilities === 'object'
      ? (initRes.agentCapabilities as Record<string, unknown>)
      : undefined;
  if (!agentCaps) return false;
  if (
    agentCaps.additionalDirectories !== undefined &&
    agentCaps.additionalDirectories !== null &&
    agentCaps.additionalDirectories !== false
  ) {
    return true;
  }
  const sessionCaps =
    agentCaps.sessionCapabilities && typeof agentCaps.sessionCapabilities === 'object'
      ? (agentCaps.sessionCapabilities as Record<string, unknown>)
      : undefined;
  return (
    sessionCaps?.additionalDirectories !== undefined &&
    sessionCaps.additionalDirectories !== null &&
    sessionCaps.additionalDirectories !== false
  );
}

function compactRawInputForCache(rawInput: unknown): Record<string, unknown> | undefined {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return undefined;
  }
  const src = rawInput as Record<string, unknown>;
  const slim: Record<string, unknown> = {};
  for (const key of AMBIGUOUS_INPUT_KEYS) {
    if (key in src && src[key] !== undefined) {
      slim[key] = typeof src[key] === 'string' ? src[key].slice(0, 256) : true;
    }
  }
  for (const key of PATH_INPUT_KEYS) {
    const val = src[key];
    if (typeof val === 'string' && val.length <= MAX_CACHED_PATH_CHARS) {
      slim[key] = val;
    }
  }
  return Object.keys(slim).length > 0 ? slim : undefined;
}

export function extractVerifiedTargetScope(
  kind: string | undefined,
  rawInput: unknown,
  rawLocationPaths: readonly string[],
  targetRuntime: ResolvedRuntime,
  hostEnv: HostEnvironment,
):
  | { readonly verified: true; readonly paths: readonly string[]; readonly scopeKey?: string }
  | { readonly verified: false } {
  for (const rawLoc of rawLocationPaths) {
    if (translatePathFromTargetChecked(rawLoc, targetRuntime, hostEnv) === undefined) {
      return { verified: false };
    }
  }

  const inputObj =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : undefined;

  if (inputObj) {
    for (const k of AMBIGUOUS_INPUT_KEYS) {
      if (k in inputObj && inputObj[k] !== undefined) {
        return { verified: false };
      }
    }
  }

  if (kind === 'think' && rawLocationPaths.length === 0) {
    if (inputObj) {
      for (const k of PATH_INPUT_KEYS) {
        if (k in inputObj && inputObj[k] !== undefined) {
          return { verified: false };
        }
      }
    }
    return { verified: true, paths: [] };
  }

  if (!inputObj) {
    return { verified: false };
  }

  const collectChecked = (rawPaths: readonly string[]): string[] | undefined => {
    const out: string[] = [];
    for (const p of rawPaths) {
      const checked = translatePathFromTargetChecked(p, targetRuntime, hostEnv);
      if (!checked) return undefined;
      out.push(checked);
    }
    return out;
  };

  if (kind === 'move') {
    const src =
      typeof inputObj.source === 'string'
        ? inputObj.source
        : typeof inputObj.from === 'string'
          ? inputObj.from
          : typeof inputObj.oldPath === 'string'
            ? inputObj.oldPath
            : undefined;
    const dst =
      typeof inputObj.destination === 'string'
        ? inputObj.destination
        : typeof inputObj.to === 'string'
          ? inputObj.to
          : typeof inputObj.newPath === 'string'
            ? inputObj.newPath
            : undefined;
    if (!src || !dst) return { verified: false };
    const checkedSrc = translatePathFromTargetChecked(src, targetRuntime, hostEnv);
    const checkedDst = translatePathFromTargetChecked(dst, targetRuntime, hostEnv);
    const checkedLocs = collectChecked(rawLocationPaths);
    if (!checkedSrc || !checkedDst || !checkedLocs) return { verified: false };

    for (const loc of checkedLocs) {
      if (loc !== checkedSrc && loc !== checkedDst) {
        return { verified: false };
      }
    }
    const uniquePaths = [...new Set([checkedSrc, checkedDst])];
    return {
      verified: true,
      paths: uniquePaths,
      scopeKey: `move:${JSON.stringify([checkedSrc, checkedDst])}`,
    };
  }

  if (kind === 'read' || kind === 'edit') {
    if ('destination' in inputObj || 'to' in inputObj || 'newPath' in inputObj) {
      return { verified: false };
    }
    const singlePath =
      typeof inputObj.path === 'string'
        ? inputObj.path
        : typeof inputObj.file_path === 'string'
          ? inputObj.file_path
          : typeof inputObj.filePath === 'string'
            ? inputObj.filePath
            : typeof inputObj.notebook_path === 'string'
              ? inputObj.notebook_path
              : undefined;
    if (!singlePath || singlePath.trim().length === 0) {
      return { verified: false };
    }
    const checkedSingle = translatePathFromTargetChecked(singlePath, targetRuntime, hostEnv);
    const checkedLocs = collectChecked(rawLocationPaths);
    if (!checkedSingle || !checkedLocs) return { verified: false };
    for (const loc of checkedLocs) {
      if (loc !== checkedSingle) {
        return { verified: false };
      }
    }
    return {
      verified: true,
      paths: [checkedSingle],
      scopeKey: `${kind}:${JSON.stringify(checkedSingle)}`,
    };
  }

  return { verified: false };
}

interface CachedToolCallContext {
  readonly title?: string;
  readonly kind?: string;
  readonly rawPaths?: readonly string[];
  readonly slimInput?: Record<string, unknown>;
  readonly inputText?: string;
  readonly presentation?: ToolCallPresentation;
}

interface AdvertisedModelChoice {
  readonly value: string;
  readonly name: string;
  readonly group?: string;
  readonly groupLabel?: string;
  readonly description?: string;
}

export interface DiscoveredSessionControls {
  readonly modeConfigId?: string;
  readonly currentModeId?: string;
  readonly availableModeIds: ReadonlySet<string>;
  readonly modelConfigId?: string;
  readonly supportsLegacySetModel?: boolean;
  readonly currentModelValue?: string;
  readonly modelChoices: readonly AdvertisedModelChoice[];
  readonly effortConfigId?: string;
  readonly currentEffortValue?: string;
  readonly effortChoices: readonly EffortOptionDescriptor[];
}

export function inspectSessionControls(
  responseOrUpdate: Record<string, unknown>,
  previous?: DiscoveredSessionControls,
): DiscoveredSessionControls {
  const hasModesField = responseOrUpdate.modes !== undefined;
  const hasConfigOptions = Array.isArray(responseOrUpdate.configOptions);
  const metaObj =
    responseOrUpdate._meta && typeof responseOrUpdate._meta === 'object'
      ? (responseOrUpdate._meta as Record<string, unknown>)
      : undefined;
  const rawModelsObj =
    responseOrUpdate.models && typeof responseOrUpdate.models === 'object'
      ? (responseOrUpdate.models as Record<string, unknown>)
      : metaObj?.__acpRawModels && typeof metaObj.__acpRawModels === 'object'
        ? (metaObj.__acpRawModels as Record<string, unknown>)
        : undefined;

  const modeIds = new Set<string>(
    !hasModesField && !hasConfigOptions && previous ? previous.availableModeIds : [],
  );
  let modeConfigId = previous?.modeConfigId;
  let currentModeId = previous?.currentModeId;
  let modelConfigId = previous?.modelConfigId;
  let supportsLegacySetModel = previous?.supportsLegacySetModel;
  let currentModelValue = previous?.currentModelValue;
  let modelChoices: AdvertisedModelChoice[] = previous ? [...previous.modelChoices] : [];
  let effortConfigId = previous?.effortConfigId;
  let currentEffortValue = previous?.currentEffortValue;
  let effortChoices: EffortOptionDescriptor[] = previous ? [...previous.effortChoices] : [];

  const modesObj =
    responseOrUpdate.modes && typeof responseOrUpdate.modes === 'object'
      ? (responseOrUpdate.modes as Record<string, unknown>)
      : undefined;
  if (modesObj) {
    if (typeof modesObj.currentModeId === 'string') {
      currentModeId = modesObj.currentModeId;
    }
    if (Array.isArray(modesObj.availableModes)) {
      for (const m of modesObj.availableModes) {
        if (m && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string') {
          modeIds.add((m as { id: string }).id);
        }
      }
    }
  }

  if (hasConfigOptions) {
    const parsedModes = new Set<string>();
    const parsedModels: AdvertisedModelChoice[] = [];
    const parsedEfforts: EffortOptionDescriptor[] = [];
    let sawModeOpt = false;
    let sawModelOpt = false;
    let sawEffortOpt = false;

    for (const rawOpt of responseOrUpdate.configOptions as unknown[]) {
      if (!rawOpt || typeof rawOpt !== 'object') continue;
      const opt = rawOpt as Record<string, unknown>;
      const id = typeof opt.id === 'string' ? opt.id : undefined;
      const category = typeof opt.category === 'string' ? opt.category : undefined;
      const curVal = typeof opt.currentValue === 'string' ? opt.currentValue : undefined;
      if (!id) continue;

      if (category === 'mode' || id === 'mode') {
        sawModeOpt = true;
        modeConfigId = id;
        if (curVal) currentModeId = curVal;
        if (Array.isArray(opt.options)) {
          for (const choice of opt.options) {
            if (!choice || typeof choice !== 'object') continue;
            const c = choice as Record<string, unknown>;
            if (typeof c.value === 'string') {
              parsedModes.add(c.value);
            } else if (Array.isArray(c.options)) {
              for (const nested of c.options) {
                if (
                  nested &&
                  typeof nested === 'object' &&
                  typeof (nested as { value?: unknown }).value === 'string'
                ) {
                  parsedModes.add((nested as { value: string }).value);
                }
              }
            }
          }
        }
      } else if (category === 'model' || id === 'model') {
        sawModelOpt = true;
        modelConfigId = id;
        if (curVal) currentModelValue = curVal;
        if (Array.isArray(opt.options)) {
          for (const choice of opt.options) {
            if (!choice || typeof choice !== 'object') continue;
            const c = choice as Record<string, unknown>;
            if (typeof c.value === 'string') {
              parsedModels.push({
                value: c.value,
                name: typeof c.name === 'string' ? c.name : c.value,
                ...(typeof c.description === 'string' ? { description: c.description } : {}),
              });
            } else if (Array.isArray(c.options)) {
              const groupId =
                typeof c.group === 'string'
                  ? c.group
                  : typeof c.name === 'string'
                    ? c.name
                    : undefined;
              const groupLabel =
                typeof c.name === 'string' && c.name.trim() ? c.name.trim() : groupId;
              for (const nested of c.options) {
                if (!nested || typeof nested !== 'object') continue;
                const n = nested as Record<string, unknown>;
                if (typeof n.value === 'string') {
                  parsedModels.push({
                    value: n.value,
                    name: typeof n.name === 'string' ? n.name : n.value,
                    ...(groupId ? { group: groupId } : {}),
                    ...(groupLabel ? { groupLabel } : {}),
                    ...(typeof n.description === 'string' ? { description: n.description } : {}),
                  });
                }
              }
            }
          }
        }
      } else if (
        category === 'thought_level' ||
        id === 'thought_level' ||
        id === 'reasoning_effort' ||
        id === 'effort'
      ) {
        sawEffortOpt = true;
        effortConfigId = id;
        if (curVal) currentEffortValue = curVal;
        if (Array.isArray(opt.options)) {
          for (const choice of opt.options) {
            if (!choice || typeof choice !== 'object') continue;
            const c = choice as Record<string, unknown>;
            const visit = (item: Record<string, unknown>): void => {
              if (typeof item.value !== 'string') return;
              parsedEfforts.push({
                id: item.value,
                label: typeof item.name === 'string' ? item.name : item.value,
                ...(typeof item.description === 'string'
                  ? { description: item.description }
                  : {}),
                ...(curVal === item.value ? { isDefault: true } : {}),
              });
            };
            if (typeof c.value === 'string') {
              visit(c);
            } else if (Array.isArray(c.options)) {
              for (const nested of c.options) {
                if (nested && typeof nested === 'object') {
                  visit(nested as Record<string, unknown>);
                }
              }
            }
          }
        }
      }
    }

    if (sawModeOpt) {
      for (const m of parsedModes) modeIds.add(m);
    } else if (previous && !hasModesField) {
      for (const m of previous.availableModeIds) modeIds.add(m);
    }
    if (sawModelOpt) {
      modelChoices = parsedModels;
    }
    if (sawEffortOpt) {
      effortChoices = parsedEfforts;
    } else if (sawModelOpt && !sawEffortOpt) {
      // If a model switch dropped `thought_level` completely from `configOptions`, clear stale efforts!
      effortConfigId = undefined;
      currentEffortValue = undefined;
      effortChoices = [];
    }
  }

  if (rawModelsObj && !modelConfigId) {
    if (typeof rawModelsObj.currentModelId === 'string' && rawModelsObj.currentModelId) {
      currentModelValue = rawModelsObj.currentModelId;
    }
    if (Array.isArray(rawModelsObj.availableModels)) {
      const legacyChoices: AdvertisedModelChoice[] = [];
      for (const rawM of rawModelsObj.availableModels) {
        if (!rawM || typeof rawM !== 'object') continue;
        const m = rawM as Record<string, unknown>;
        const mId =
          typeof m.modelId === 'string'
            ? m.modelId
            : typeof m.id === 'string'
              ? m.id
              : undefined;
        if (!mId) continue;
        legacyChoices.push({
          value: mId,
          name: typeof m.name === 'string' ? m.name : mId,
          ...(typeof m.description === 'string' ? { description: m.description } : {}),
        });
      }
      if (legacyChoices.length > 0) {
        modelChoices = legacyChoices;
        supportsLegacySetModel = true;
      }
    }
  }

  return {
    ...(modeConfigId ? { modeConfigId } : {}),
    ...(currentModeId ? { currentModeId } : {}),
    availableModeIds: modeIds,
    ...(modelConfigId ? { modelConfigId } : {}),
    ...(supportsLegacySetModel ? { supportsLegacySetModel: true } : {}),
    ...(currentModelValue ? { currentModelValue } : {}),
    modelChoices,
    ...(effortConfigId ? { effortConfigId } : {}),
    ...(currentEffortValue ? { currentEffortValue } : {}),
    effortChoices,
  };
}

function parseJsonTuplePair(rawValue: string): [string, string] | undefined {
  if (!rawValue.startsWith('[')) return undefined;
  try {
    const parsed: unknown = JSON.parse(rawValue);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string'
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {}
  return undefined;
}

function formatChoiceDisplay(c: AdvertisedModelChoice): string {
  const tuple = parseJsonTuplePair(c.value);
  if (tuple) return `${tuple[0]}/${tuple[1]}`;
  return c.group ? `${c.group}/${c.name}` : c.name;
}

export function buildAcpCatalogFromControls(
  targetId: string,
  controls: DiscoveredSessionControls,
  origin: 'live-session' | 'probed',
): TargetModelCatalog {
  const status = origin === 'live-session' ? 'active' : 'advertised';
  const models: ModelOptionDescriptor[] = controls.modelChoices.map((c) => {
    const tuple = parseJsonTuplePair(c.value);
    const group = c.groupLabel ?? c.group ?? (tuple ? tuple[0] : undefined);
    const trimmedName = c.name.trim();
    const label =
      trimmedName && trimmedName !== c.value ? trimmedName : tuple ? tuple[1] : c.name;
    return {
      id: c.value,
      label,
      ...(group ? { group } : {}),
      ...(c.description ? { description: c.description } : {}),
      ...(controls.currentModelValue === c.value ? { isDefault: true } : {}),
      status,
      ...(controls.currentEffortValue ? { defaultEffort: controls.currentEffortValue } : {}),
      efforts: controls.effortChoices,
    };
  });

  return {
    driver: 'acp',
    targetId,
    origin,
    fetchedAt: Date.now(),
    ...(controls.currentModelValue ? { defaultModel: controls.currentModelValue } : {}),
    ...(controls.currentEffortValue ? { defaultEffort: controls.currentEffortValue } : {}),
    supportsModelSelection:
      (Boolean(controls.modelConfigId) || Boolean(controls.supportsLegacySetModel)) &&
      models.length > 0,
    supportsEffortSelection:
      Boolean(controls.effortConfigId) && controls.effortChoices.length > 0,
    models,
    ...(controls.effortChoices.length > 0 ? { standaloneEfforts: controls.effortChoices } : {}),
  };
}

export function resolveAdvertisedModelValue(
  requested: string,
  controls: DiscoveredSessionControls,
  targetId: string,
): string {
  const trimmed = requested.trim();
  if (controls.modelChoices.length === 0) {
    return trimmed;
  }

  const exactVal = controls.modelChoices.find((c) => c.value === trimmed);
  if (exactVal) return exactVal.value;

  const qualifiedMatches = controls.modelChoices.filter((c) => {
    const tuple = parseJsonTuplePair(c.value);
    if (tuple && `${tuple[0]}/${tuple[1]}` === trimmed) return true;
    if (c.group && `${c.group}/${c.name}` === trimmed) return true;
    return false;
  });
  const uniqueQualified = [...new Set(qualifiedMatches.map((m) => m.value))];
  if (uniqueQualified.length === 1) return uniqueQualified[0]!;

  const bareMatches = controls.modelChoices.filter((c) => {
    if (c.name === trimmed) return true;
    const tuple = parseJsonTuplePair(c.value);
    return tuple !== undefined && tuple[1] === trimmed;
  });
  const uniqueBare = [...new Set(bareMatches.map((m) => m.value))];
  if (uniqueBare.length === 1) return uniqueBare[0]!;
  if (uniqueBare.length > 1) {
    const disambiguated = bareMatches.map(formatChoiceDisplay).join(', ');
    throw new Error(
      `Model "${trimmed}" is ambiguous on ACP target "${targetId}" across multiple providers; pass one of: ${disambiguated}.`,
    );
  }

  const availableLabels = controls.modelChoices.slice(0, 20).map(formatChoiceDisplay).join(', ');
  throw new Error(
    `Model "${trimmed}" is not advertised by ACP target "${targetId}". Available models: ${availableLabels}.`,
  );
}

/**
 * Lossless OpenCode `qN` + `qN_custom` pairing (scoped strictly to `launch.id === 'opencode'`).
 */
export function normalizeOpenCodeCustomElicitationAnswers(
  rawSchemaContainer: Record<string, unknown> | undefined,
  answers: Readonly<Record<string, ElicitationAnswerValue>>,
): Record<string, ElicitationAnswerValue> {
  const out: Record<string, ElicitationAnswerValue> = { ...answers };
  const schema =
    rawSchemaContainer?.requestedSchema && typeof rawSchemaContainer.requestedSchema === 'object'
      ? (rawSchemaContainer.requestedSchema as Record<string, unknown>)
      : rawSchemaContainer?.schema && typeof rawSchemaContainer.schema === 'object'
        ? (rawSchemaContainer.schema as Record<string, unknown>)
        : undefined;
  const props =
    schema?.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : undefined;
  if (!props) return out;

  for (const [fieldKey, val] of Object.entries(answers)) {
    if (typeof val !== 'string' || fieldKey.endsWith('_custom')) continue;
    const customFieldKey = `${fieldKey}_custom`;
    if (!(customFieldKey in props) || out[customFieldKey] !== undefined) continue;
    const propDef = props[fieldKey];
    if (!propDef || typeof propDef !== 'object') continue;
    const enumVals = Array.isArray((propDef as { enum?: unknown }).enum)
      ? ((propDef as { enum: unknown[] }).enum.filter((x): x is string => typeof x === 'string'))
      : undefined;
    if (!enumVals || enumVals.length === 0 || enumVals.includes(val)) continue;
    const otherSentinel = enumVals.find((e) => /^(?:other|custom)\b/i.test(e));
    if (otherSentinel) {
      out[fieldKey] = otherSentinel;
      out[customFieldKey] = val;
    }
  }
  return out;
}

/**
 * Checks whether `agy` emitted an unquoted terminal executor diagnostic outside fenced code blocks
 * or blockquotes at the end of an otherwise `end_turn` response.
 */
export function detectAgyTrailingExecutorError(turnText: string): string | undefined {
  if (!turnText) return undefined;
  let end = turnText.length;
  while (end > 0) {
    const ch = turnText.charCodeAt(end - 1);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) end -= 1;
    else break;
  }
  if (end === 0) return undefined;

  const lineStart = turnText.lastIndexOf('\n', end - 1) + 1;
  const lastLine = turnText.slice(lineStart, end).trim();
  if (
    !lastLine ||
    lastLine.startsWith('```') ||
    lastLine.startsWith('~~~') ||
    lastLine.startsWith('>') ||
    lastLine.startsWith('`') ||
    !AGY_TRAILING_EXECUTOR_ERROR_RE.test(lastLine)
  ) {
    return undefined;
  }

  let fenceCount = 0;
  let cursor = 0;
  while (cursor < lineStart) {
    const nextNl = turnText.indexOf('\n', cursor);
    const segEnd = nextNl === -1 ? lineStart : Math.min(nextNl, lineStart);
    const trimmed = turnText.slice(cursor, segEnd).trimStart();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      fenceCount += 1;
    }
    if (nextNl === -1) break;
    cursor = nextNl + 1;
  }
  return fenceCount % 2 === 0 ? lastLine : undefined;
}

function isDaemonBackgroundToolCall(titleOrName: string | undefined, rawInput: unknown): boolean {
  if (titleOrName && /\bschedule\b/i.test(titleOrName)) return true;
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const obj = rawInput as Record<string, unknown>;
    if (obj.IsDaemon === true || obj.isDaemon === true) return true;
  }
  return false;
}

const GENERIC_MODE_CANDIDATES: Readonly<Record<PermissionTier, readonly string[]>> = {
  'read-only': ['read-only', 'plan', 'readonly', 'ask'],
  'workspace-write': ['workspace-write', 'auto', 'build', 'code', 'default'],
  'auto-review': ['agent', 'accept-edits', 'auto_edit', 'auto', 'build'],
  'full-access': ['agent-full-access', 'danger-full-access', 'full-access', 'yolo'],
};

function selectMatchingModeId(
  tier: PermissionTier,
  controls: DiscoveredSessionControls,
  presetModes?: Readonly<Record<PermissionTier, readonly string[]>>,
): string | undefined {
  if (controls.availableModeIds.size === 0) return undefined;
  const candidates = [...(presetModes?.[tier] ?? []), ...GENERIC_MODE_CANDIDATES[tier]];
  return candidates.find((id) => controls.availableModeIds.has(id));
}

export interface AcpDriverOptions {
  readonly hostEnv?: HostEnvironment;
  readonly customStateDir?: string;
  readonly cancelSettleGraceMs?: number;
  readonly deferredFinalizeQuietMs?: number;
  readonly deferredFinalizeWakeTimeoutMs?: number;
}

export class AcpSubagentDriver implements SubagentDriver {
  readonly driverId = 'acp';
  readonly supportsColdResume = true;
  private readonly hostEnv: HostEnvironment;

  constructor(private readonly options: AcpDriverOptions = {}) {
    this.hostEnv = options.hostEnv ?? detectHostEnvironment();
  }

  async listTargets(
    cwd?: string,
    pluginDataDir?: string,
    callerEnv?: Readonly<Record<string, string>>,
    config?: SubagentGlobalConfig,
  ): Promise<readonly TargetDescriptor[]> {
    return listAvailableAcpTargetsAsync({
      cwd,
      pluginDataDir,
      ...(callerEnv ? { callerEnv } : {}),
      ...(config ? { config } : {}),
      hostEnv: this.hostEnv,
    });
  }

  /**
   * ACP catalog discovery:
   * - Passive (`force !== true`): returns `origin: 'unknown'` without spawning subprocesses.
   * - Explicit (`force === true`): launches a short-lived `read-only` session, captures `session/new`
   *   `configOptions`, and runs bounded `session/close` + `proc.dispose()` in `finally`.
   */
  async probeCatalog(options: {
    readonly targetId?: string;
    readonly cwd?: string;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly force?: boolean;
  }): Promise<TargetModelCatalog> {
    if (!options.force) {
      return {
        driver: 'acp',
        targetId: options.targetId ?? 'acp',
        origin: 'unknown',
        supportsModelSelection: true,
        supportsEffortSelection: true,
        models: [],
      };
    }

    const callerPath = getEnvCaseInsensitive(options.callerEnv, 'PATH');
    const launch = await resolveAcpTargetSpecAsync({
      targetId: options.targetId,
      runtimePreference: 'auto',
      permissionTier: 'read-only',
      cwd: options.cwd,
      pluginDataDir: options.pluginDataDir,
      ...(options.callerEnv ? { callerEnv: options.callerEnv } : {}),
      ...(callerPath !== undefined ? { envPath: callerPath } : {}),
      hostEnv: this.hostEnv,
    });

    const childEnv = buildChildEnvironment({
      baseEnv: options.callerEnv,
      explicitEnv: launch.env,
      targetRuntime: launch.runtime,
      hostEnv: this.hostEnv,
    });

    const effectiveCwd = options.cwd ?? process.cwd();
    const targetCwd = await translatePathForTargetAsync(effectiveCwd, launch.runtime, this.hostEnv);
    let spawnCwd = effectiveCwd;
    if (
      this.hostEnv.isWsl &&
      launch.runtime === 'windows' &&
      !isWindowsPathMountInWsl(effectiveCwd, this.hostEnv.windowsMountRoot)
    ) {
      const winUserDirs = await resolveWindowsUserDirsAsync(this.hostEnv);
      spawnCwd = winUserDirs[0] ?? homedir();
    }

    const daemonPaths = ensureDaemonStateDir(resolveDaemonPaths(this.options.customStateDir));
    const proc = spawnSupervisedProcess({
      command: launch.command,
      args: launch.args,
      cwd: spawnCwd,
      env: childEnv,
      targetRuntime: launch.runtime,
      ledgerDir: daemonPaths.ledgerDir,
      hostEnv: this.hostEnv,
    });

    let controls = inspectSessionControls({});
    let resolveAsyncControls: (() => void) | undefined;
    const clientApp = createAcpClientApp({ name: 'hagency-subagent-acp-probe' }).onNotification(
      methods.client.session.update,
      async ({ params }) => {
        try {
          const update = params.update as Record<string, unknown>;
          const kind = update?.sessionUpdate;
          if (kind === 'config_option_update' || kind === 'config_options_update') {
            controls = inspectSessionControls(update, controls);
            if (controls.modelChoices.length > 0) {
              resolveAsyncControls?.();
            }
          }
        } catch {
          // Ignore malformed probe notifications
        }
      },
    );
    const stream = createTolerantAcpStream(proc.stdin, proc.stdout);
    const connection = clientApp.connect(stream);
    const agent = connection.agent;
    let probeSessionId: string | undefined;
    let supportsClose = false;

    try {
      const initRes = (await withTimeout(
        agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {} as never,
          clientInfo: { name: 'hagency-subagent-acp-probe', version: '0.1.0' },
        }),
        15_000,
        `ACP "${launch.id}" initialize`,
      )) as unknown as Record<string, unknown>;
      supportsClose = detectSessionCloseSupport(initRes);

      const created = (await withTimeout(
        agent.request(
          methods.agent.session.new,
          { cwd: targetCwd, mcpServers: [] } as never,
        ),
        15_000,
        `ACP "${launch.id}" session/new`,
      )) as unknown as Record<string, unknown>;
      if (typeof created?.sessionId === 'string') {
        probeSessionId = created.sessionId;
      }
      controls = inspectSessionControls(created ?? {}, controls);
      if (controls.modelChoices.length === 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 120);
          resolveAsyncControls = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      return buildAcpCatalogFromControls(launch.id, controls, 'probed');
    } finally {
      if (supportsClose && probeSessionId) {
        await withTimeout(
          (
            agent as unknown as { request(method: string, params: unknown): Promise<unknown> }
          ).request(SESSION_CLOSE_METHOD, { sessionId: probeSessionId }),
          SESSION_CLOSE_TIMEOUT_MS,
          'ACP session/close',
        ).catch(() => {});
      }
      connection.close();
      await proc.dispose({ fast: true });
    }
  }

  async listNativeSessions(options: {
    readonly targetId?: string;
    readonly cwd?: string;
    readonly cursor?: string;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly config?: SubagentGlobalConfig;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly targetId: string;
    readonly cwd?: string;
    readonly sessions: readonly NativeSessionSummary[];
    readonly nextCursor?: string;
  }> {
    if (options.signal?.aborted) {
      throw new Error('Native session listing aborted before launching ACP target');
    }

    const callerPath = getEnvCaseInsensitive(options.callerEnv, 'PATH');
    const launch = await resolveAcpTargetSpecAsync({
      targetId: options.targetId,
      runtimePreference: 'auto',
      permissionTier: 'read-only',
      cwd: options.cwd,
      pluginDataDir: options.pluginDataDir,
      ...(options.callerEnv ? { callerEnv: options.callerEnv } : {}),
      ...(options.config ? { config: options.config } : {}),
      ...(callerPath !== undefined ? { envPath: callerPath } : {}),
      hostEnv: this.hostEnv,
    });

    const childEnv = buildChildEnvironment({
      baseEnv: options.callerEnv,
      explicitEnv: launch.env,
      targetRuntime: launch.runtime,
      hostEnv: this.hostEnv,
    });

    const explicitCwd = options.cwd?.trim() ? options.cwd.trim() : undefined;
    const effectiveSpawnBase = explicitCwd ?? process.cwd();
    const targetCwd = explicitCwd
      ? await translatePathForTargetAsync(explicitCwd, launch.runtime, this.hostEnv)
      : undefined;

    let spawnCwd = effectiveSpawnBase;
    if (
      this.hostEnv.isWsl &&
      launch.runtime === 'windows' &&
      !isWindowsPathMountInWsl(effectiveSpawnBase, this.hostEnv.windowsMountRoot)
    ) {
      const winUserDirs = await resolveWindowsUserDirsAsync(this.hostEnv);
      spawnCwd = winUserDirs[0] ?? homedir();
    }

    if (options.signal?.aborted) {
      throw new Error('Native session listing aborted before launching ACP target');
    }

    const daemonPaths = ensureDaemonStateDir(resolveDaemonPaths(this.options.customStateDir));
    const proc = spawnSupervisedProcess({
      command: launch.command,
      args: launch.args,
      cwd: spawnCwd,
      env: childEnv,
      targetRuntime: launch.runtime,
      ledgerDir: daemonPaths.ledgerDir,
      hostEnv: this.hostEnv,
    });

    const clientApp = createAcpClientApp({ name: 'hagency-subagent-acp-list' });
    const stream = createTolerantAcpStream(proc.stdin, proc.stdout);
    const connection = clientApp.connect(stream);
    const agent = connection.agent;

    const onAbort = () => {
      connection.close();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
    }

    try {
      const procExitedReject = proc.exited.then((outcome) => {
        throw new Error(
          `ACP target "${launch.id}" exited during session/list (code=${outcome.exitCode}, signal=${outcome.signal})${
            outcome.stderrTail ? `: ${outcome.stderrTail}` : ''
          }`,
        );
      });
      procExitedReject.catch(() => {});

      const initRes = (await withTimeout(
        Promise.race([
          agent.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {} as never,
            clientInfo: { name: 'hagency-subagent-acp-list', version: '0.1.0' },
          }),
          procExitedReject,
        ]),
        15_000,
        `ACP "${launch.id}" initialize`,
      )) as unknown as Record<string, unknown>;

      if (!detectSessionListSupport(initRes)) {
        throw new Error(`ACP target "${launch.id}" does not advertise sessionCapabilities.list.`);
      }

      const listReq: Record<string, unknown> = {
        ...(targetCwd ? { cwd: targetCwd } : {}),
        ...(options.cursor !== undefined && options.cursor.length > 0
          ? { cursor: options.cursor }
          : {}),
      };
      const listed = (await withTimeout(
        Promise.race([
          agent.request(methods.agent.session.list, listReq as never),
          procExitedReject,
        ]),
        15_000,
        `ACP "${launch.id}" session/list`,
      )) as unknown as Record<string, unknown>;

      const rawSessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
      const sessions: NativeSessionSummary[] = [];
      for (const raw of rawSessions) {
        if (!raw || typeof raw !== 'object') continue;
        const item = raw as Record<string, unknown>;
        const sid = typeof item.sessionId === 'string' ? item.sessionId.trim() : '';
        if (!sid) continue;
        const rawItemCwd = typeof item.cwd === 'string' ? item.cwd.trim() : '';
        const hostItemCwd = rawItemCwd
          ? translatePathFromTargetChecked(rawItemCwd, launch.runtime, this.hostEnv)
          : explicitCwd;
        if (!hostItemCwd) continue;
        if (
          this.hostEnv.platform === 'win32'
            ? !/^[a-zA-Z]:[\\/]/.test(hostItemCwd) && !hostItemCwd.startsWith('\\\\')
            : !hostItemCwd.startsWith('/')
        ) {
          continue;
        }
        const title =
          typeof item.title === 'string' && item.title.trim() ? item.title.trim() : undefined;
        const updatedAt =
          typeof item.updatedAt === 'string' && item.updatedAt.trim()
            ? item.updatedAt.trim()
            : undefined;
        const meta =
          item._meta && typeof item._meta === 'object'
            ? (item._meta as Record<string, unknown>)
            : undefined;
        const opencodeChild =
          meta?.['opencode.ai/child'] && typeof meta['opencode.ai/child'] === 'object'
            ? (meta['opencode.ai/child'] as Record<string, unknown>)
            : undefined;
        const parentSessionId =
          typeof opencodeChild?.parentID === 'string' && opencodeChild.parentID.trim()
            ? opencodeChild.parentID.trim()
            : typeof meta?.parentSessionId === 'string' && meta.parentSessionId.trim()
              ? meta.parentSessionId.trim()
              : undefined;

        sessions.push({
          nativeSessionId: sid,
          targetId: launch.id,
          cwd: hostItemCwd,
          ...(title ? { title } : {}),
          ...(updatedAt ? { updatedAt } : {}),
          ...(parentSessionId ? { parentSessionId } : {}),
        });
      }

      const nextCursor =
        typeof listed?.nextCursor === 'string' && listed.nextCursor.length > 0
          ? listed.nextCursor
          : undefined;

      return {
        targetId: launch.id,
        ...(explicitCwd ? { cwd: explicitCwd } : {}),
        sessions,
        ...(nextCursor ? { nextCursor } : {}),
      };
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      connection.close();
      await proc.dispose({ fast: true });
    }
  }

  async openSession(
    spec: DriverOpenSpec,
    sink: DriverSessionSink,
    startupSignal?: AbortSignal,
  ): Promise<DriverSessionHandle> {
    if (startupSignal?.aborted) {
      throw new Error('Session startup aborted before launching ACP target');
    }

    const callerPath = getEnvCaseInsensitive(spec.callerEnv, 'PATH');
    const launch = await resolveAcpTargetSpecAsync({
      targetId: spec.target,
      runtimePreference: spec.runtimePreference,
      permissionTier: spec.permissionTier,
      cwd: spec.cwd,
      pluginDataDir: spec.pluginDataDir,
      ...(spec.callerEnv ? { callerEnv: spec.callerEnv } : {}),
      ...(spec.config ? { config: spec.config } : {}),
      ...(callerPath !== undefined ? { envPath: callerPath } : {}),
      hostEnv: this.hostEnv,
    });

    const childEnv = buildChildEnvironment({
      baseEnv: spec.callerEnv,
      explicitEnv: launch.env,
      targetRuntime: launch.runtime,
      hostEnv: this.hostEnv,
    });

    const targetCwd = await translatePathForTargetAsync(spec.cwd, launch.runtime, this.hostEnv);
    const targetExtraDirs = await Promise.all(
      spec.additionalDirectories.map((d) =>
        translatePathForTargetAsync(d, launch.runtime, this.hostEnv),
      ),
    );

    if (startupSignal?.aborted) {
      throw new Error('ACP session startup aborted by caller');
    }

    const daemonPaths = ensureDaemonStateDir(resolveDaemonPaths(this.options.customStateDir));
    let spawnCwd = spec.cwd;
    if (
      this.hostEnv.isWsl &&
      launch.runtime === 'windows' &&
      !isWindowsPathMountInWsl(spec.cwd, this.hostEnv.windowsMountRoot)
    ) {
      const winUserDirs = await resolveWindowsUserDirsAsync(this.hostEnv);
      spawnCwd = winUserDirs[0] ?? homedir();
    }

    const proc = spawnSupervisedProcess({
      command: launch.command,
      args: launch.args,
      cwd: spawnCwd,
      env: childEnv,
      targetRuntime: launch.runtime,
      ledgerDir: daemonPaths.ledgerDir,
      hostEnv: this.hostEnv,
    });

    let resolveStdoutEnded!: () => void;
    const stdoutEnded = new Promise<void>((resolve) => {
      resolveStdoutEnded = resolve;
    });
    proc.stdout.once('end', resolveStdoutEnded);
    proc.stdout.once('close', resolveStdoutEnded);
    proc.stdout.once('error', () => resolveStdoutEnded());

    let totalTurnTextChars = 0;
    let turnCaptureTruncated = false;
    let turnNoRejectOptionCancelled = false;
    let acpSegSeq = 0;
    let currentAssistantSegId: string | undefined;
    let currentThoughtSegId: string | undefined;
    const assistantTextBySegId = new Map<string, string>();
    const computeActiveTurnText = (): string =>
      [...assistantTextBySegId.values()].filter((s) => s.length > 0).join('\n\n');
    let currentTier: PermissionTier = spec.permissionTier;
    let currentModel: string | undefined = spec.model;
    let currentEffort: string | undefined = spec.effort;
    let hasAgentSidePersistentGrant = false;
    let isClosingHandle = false;
    let startupCompleted = false;
    let isReplayingHistory = false;
    let collectReplayHistory = false;
    let activeTurnExitRejecter: ((err: Error) => void) | undefined;
    let controls: DiscoveredSessionControls = {
      availableModeIds: new Set(),
      modelChoices: [],
      effortChoices: [],
    };
    const toolCallCache = new Map<string, CachedToolCallContext>();
    const replayToolCache = new Map<string, CachedToolCallContext>();
    interface MutableReplayTurn {
      promptText: string;
      outputText: string;
      events: SessionEventPayload[];
      toolIndexByCallId: Map<string, number>;
      userMessageId?: string;
    }
    const replayedTurns: MutableReplayTurn[] = [];
    let totalReplayedTurns = 0;
    let currentReplayTurn: MutableReplayTurn | undefined;
    let lastReplayPhase: 'user' | 'assistant' | 'tool' | 'plan' | undefined;
    let lastReplayUserWasAttachment = false;

    const finalizeReplayTurnTools = (turn: MutableReplayTurn): void => {
      for (let i = 0; i < turn.events.length; i++) {
        const ev = turn.events[i]!;
        if (
          ev.type === 'tool_call' &&
          (ev.status === 'pending' || ev.status === 'in_progress')
        ) {
          turn.events[i] = { ...ev, status: 'completed' };
        }
      }
    };

    const pushReplayTurn = (turn: MutableReplayTurn): MutableReplayTurn => {
      if (currentReplayTurn) {
        finalizeReplayTurnTools(currentReplayTurn);
      }
      totalReplayedTurns += 1;
      currentReplayTurn = turn;
      replayedTurns.push(turn);
      if (replayedTurns.length > MAX_REPLAYED_TURNS) {
        replayedTurns.shift();
      }
      replayToolCache.clear();
      lastReplayUserWasAttachment = false;
      return turn;
    };

    const pushReplayEvent = (
      turn: MutableReplayTurn,
      ev: SessionEventPayload,
    ): number | undefined => {
      if (turn.events.length >= MAX_REPLAYED_TURN_EVENTS) {
        return undefined;
      }
      const idx = turn.events.length;
      turn.events.push(ev);
      return idx;
    };

    const ensureReplayTurn = (defaultPrompt = '(Imported native session)'): MutableReplayTurn => {
      if (!currentReplayTurn) {
        return pushReplayTurn({
          promptText: defaultPrompt,
          outputText: '',
          events: [],
          toolIndexByCallId: new Map(),
        });
      }
      return currentReplayTurn;
    };
    const openNonDaemonToolIds = new Set<string>();
    const daemonToolIds = new Set<string>();
    const openParentToolIds = new Set<string>();
    const openBackgroundChildren = new Set<string>();
    let sawBackgroundChildInTurn = false;
    let inPostPromptBackgroundPhase = false;
    let awaitingParentWake = false;
    let lastPostHoldActivityAt = Date.now();
    let activeClientRpcCount = 0;
    let activeRetryUntilMs = 0;
    interface ChildSubagentRuntimeState {
      childSessionId: string;
      parentSessionId?: string;
      title?: string;
      subagentCallId?: string;
      displayTitle?: string;
      inputText?: string;
      status: 'created' | 'running' | 'completed' | 'interrupted' | 'failed';
      outputText: string;
      error?: string;
    }
    const childStates = new Map<string, ChildSubagentRuntimeState>();
    const subagentCalls = new Map<
      string,
      {
        childSessionId?: string;
        displayTitle: string;
        description?: string;
        inputText?: string;
      }
    >();
    const pendingSubagentLaunches: string[] = [];
    const deferredTurnWaiters = new Set<() => void>();
    let lastStreamActivityAt = Date.now();

    const notifyDeferredToolWaiters = (): void => {
      for (const w of [...deferredTurnWaiters]) {
        w();
      }
    };

    const ensureChildState = (
      childSessionId: string,
      patch?: {
        readonly parentSessionId?: string;
        readonly title?: string;
      },
    ): ChildSubagentRuntimeState => {
      let state = childStates.get(childSessionId);
      if (!state) {
        state = {
          childSessionId,
          status: 'created',
          outputText: '',
        };
        childStates.set(childSessionId, state);
      }
      if (patch?.parentSessionId) state.parentSessionId = patch.parentSessionId;
      if (patch?.title) state.title = patch.title;
      if (!state.subagentCallId && pendingSubagentLaunches.length > 0) {
        const matchedCallId =
          (state.title
            ? pendingSubagentLaunches.find(
                (cid) => subagentCalls.get(cid)?.description === state!.title,
              )
            : undefined) ??
          (pendingSubagentLaunches.length === 1 ? pendingSubagentLaunches[0] : undefined);
        if (matchedCallId) {
          const entry = subagentCalls.get(matchedCallId);
          state.subagentCallId = matchedCallId;
          if (entry) {
            entry.childSessionId = childSessionId;
            state.displayTitle = entry.displayTitle;
            state.inputText = entry.inputText;
          }
          const idx = pendingSubagentLaunches.indexOf(matchedCallId);
          if (idx !== -1) pendingSubagentLaunches.splice(idx, 1);
        }
      }
      return state;
    };

    const resolveOwningSubagentCallId = (childSessionId: string): string | undefined => {
      let cursor: string | undefined = childSessionId;
      for (let depth = 0; depth < 8 && cursor; depth += 1) {
        const st = childStates.get(cursor);
        if (!st) break;
        if (st.subagentCallId) return st.subagentCallId;
        cursor = st.parentSessionId;
      }
      return undefined;
    };

    const processChildToolUpdate = (
      childState: ChildSubagentRuntimeState,
      update: Record<string, unknown>,
    ): void => {
      const toolCallId = String(update.toolCallId ?? 'unknown');
      const rawLocations = Array.isArray(update.locations) ? update.locations : undefined;
      const rawPaths = rawLocations
        ?.map((loc: unknown) =>
          loc &&
          typeof loc === 'object' &&
          typeof (loc as { path?: unknown }).path === 'string'
            ? (loc as { path: string }).path
            : undefined,
        )
        .filter((x): x is string => Boolean(x));
      let rawTitle =
        typeof update.title === 'string'
          ? update.title
          : typeof update.name === 'string'
            ? update.name
            : undefined;
      if (rawTitle && childState.title && rawTitle.startsWith(`${childState.title}: `)) {
        rawTitle = rawTitle.slice(childState.title.length + 2);
      }
      const rawKind = typeof update.kind === 'string' ? update.kind : undefined;
      const statusRaw = typeof update.status === 'string' ? update.status : 'in_progress';
      const status =
        statusRaw === 'pending' ||
        statusRaw === 'in_progress' ||
        statusRaw === 'completed' ||
        statusRaw === 'failed'
          ? statusRaw
          : 'in_progress';

      const prevCached = toolCallCache.get(toolCallId);
      const displayLocations = (rawPaths ?? prevCached?.rawPaths ?? []).map((p) =>
        translatePathFromTarget(p, launch.runtime, this.hostEnv),
      );
      const effectiveTitle = rawTitle ?? prevCached?.title;
      const effectiveKind = rawKind ?? prevCached?.kind;
      const details = extractAcpToolCallDetails(update, {
        effectiveTitle,
        effectiveKind,
        displayLocations,
        prevInputText: prevCached?.inputText,
        prevPresentation: prevCached?.presentation,
        status,
        runtime: launch.runtime,
        hostEnv: this.hostEnv,
      });
      const parentCallId = resolveOwningSubagentCallId(childState.childSessionId);

      if (status === 'completed' || status === 'failed') {
        toolCallCache.delete(toolCallId);
      } else {
        const slimInput = prevCached?.inputText ? undefined : compactRawInputForCache(update.rawInput);
        rememberToolCallContext(toolCallId, {
          ...(effectiveTitle ? { title: effectiveTitle } : {}),
          ...(effectiveKind ? { kind: effectiveKind } : {}),
          ...(rawPaths && rawPaths.length > 0 ? { rawPaths } : {}),
          ...(slimInput ? { slimInput } : {}),
          ...(details.inputText !== undefined ? { inputText: details.inputText } : {}),
          ...(details.presentation !== undefined ? { presentation: details.presentation } : {}),
        });
      }

      sink.emit({
        type: 'tool_call',
        toolCallId,
        ...(parentCallId ? { parentCallId } : {}),
        title: effectiveTitle ?? 'tool',
        ...(effectiveKind ? { kind: effectiveKind } : {}),
        status,
        ...(displayLocations.length > 0 ? { locations: displayLocations } : {}),
        ...(details.inputText !== undefined ? { inputText: details.inputText } : {}),
        ...(details.presentation !== undefined ? { presentation: details.presentation } : {}),
        ...(details.outputSnapshot !== undefined ? { outputSnapshot: details.outputSnapshot } : {}),
      });
    };

    const handleChildSessionExtension = (rawParams: Record<string, unknown>): void => {
      if (isReplayingHistory) return;
      const childSessionId =
        typeof rawParams.childSessionId === 'string' ? rawParams.childSessionId.trim() : '';
      if (!childSessionId) return;
      lastStreamActivityAt = Date.now();
      lastPostHoldActivityAt = lastStreamActivityAt;

      const parentSessionId =
        typeof rawParams.parentSessionId === 'string' && rawParams.parentSessionId.trim()
          ? rawParams.parentSessionId.trim()
          : undefined;
      const title =
        typeof rawParams.title === 'string' && rawParams.title.trim()
          ? rawParams.title.trim()
          : undefined;
      const childState = ensureChildState(childSessionId, {
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(title ? { title } : {}),
      });

      const eventType = rawParams.type;
      if (eventType === 'status') {
        const nextStatus = rawParams.status;
        if (nextStatus === 'created' || nextStatus === 'running') {
          childState.status = nextStatus;
          sawBackgroundChildInTurn = true;
          openBackgroundChildren.add(childSessionId);
          notifyDeferredToolWaiters();
          return;
        }
        if (
          nextStatus === 'completed' ||
          nextStatus === 'interrupted' ||
          nextStatus === 'failed'
        ) {
          childState.status = nextStatus;
          if (typeof rawParams.error === 'string' && rawParams.error.trim()) {
            childState.error = rawParams.error.trim();
          }
          openBackgroundChildren.delete(childSessionId);
          awaitingParentWake = true;
          lastPostHoldActivityAt = Date.now();
          if (childState.subagentCallId) {
            const finalOut =
              childState.outputText.trim() ||
              (nextStatus === 'failed' && childState.error
                ? childState.error
                : nextStatus === 'interrupted'
                  ? 'Subagent interrupted.'
                  : undefined);
            sink.emit({
              type: 'tool_call',
              toolCallId: childState.subagentCallId,
              title: childState.displayTitle ?? childState.title ?? 'subagent',
              kind: 'agent',
              status: nextStatus === 'completed' ? 'completed' : 'failed',
              ...(childState.inputText !== undefined ? { inputText: childState.inputText } : {}),
              ...(finalOut !== undefined ? { outputSnapshot: finalOut } : {}),
            });
          }
          notifyDeferredToolWaiters();
        }
        return;
      }

      if (eventType === 'update' && rawParams.update && typeof rawParams.update === 'object') {
        const inner = rawParams.update as Record<string, unknown>;
        const innerKind = inner.sessionUpdate;
        if (innerKind === 'tool_call' || innerKind === 'tool_call_update') {
          processChildToolUpdate(childState, inner);
          notifyDeferredToolWaiters();
          return;
        }
        if (
          innerKind === 'agent_message_chunk' ||
          innerKind === 'session_message_chunk' ||
          innerKind === 'agent_message' ||
          innerKind === 'session_message'
        ) {
          const txt = extractAcpContentText(inner.content ?? inner.text);
          if (txt.length > 0) {
            const isReplace = innerKind === 'agent_message' || innerKind === 'session_message';
            childState.outputText = appendCappedSurrogateSafe(
              isReplace ? '' : childState.outputText,
              txt,
              MAX_ACP_TOOL_OUTPUT_CHARS,
            ).next;
            if (childState.subagentCallId) {
              const isStillActive =
                childState.status === 'created' || childState.status === 'running';
              sink.emit({
                type: 'tool_call',
                toolCallId: childState.subagentCallId,
                title: childState.displayTitle ?? childState.title ?? 'subagent',
                kind: 'agent',
                status: isStillActive
                  ? 'in_progress'
                  : childState.status === 'completed'
                    ? 'completed'
                    : 'failed',
                ...(childState.inputText !== undefined ? { inputText: childState.inputText } : {}),
                outputSnapshot: childState.outputText,
              });
            }
          }
        }
      }
    };

    const syncControlsFromPayload = (payload: unknown): void => {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
      const obj = payload as Record<string, unknown>;
      controls = inspectSessionControls(obj, controls);
      if (controls.currentModelValue) {
        currentModel = controls.currentModelValue;
      }
      if (controls.currentEffortValue) {
        currentEffort = controls.currentEffortValue;
      }
      if (Array.isArray(obj.availableCommands) || Array.isArray(obj.commands)) {
        const parsed = normalizeAcpCommands(obj.availableCommands ?? obj.commands);
        sink.onCommandsObserved?.(parsed.commands);
        sink.onSkillsObserved?.(parsed.skills);
      }
      spec.onCatalogObserved?.(buildAcpCatalogFromControls(launch.id, controls, 'live-session'));
    };

    // Await stdout EOF (`250 ms` bounded post-exit drain) before failing active turn!
    proc.exited
      .then(async (outcome) => {
        if (isClosingHandle || !startupCompleted) return;
        await Promise.race([stdoutEnded, sleepMs(STDOUT_EOF_DRAIN_MS)]);
        if (isClosingHandle) return;
        const msg = `ACP process "${launch.id}" exited (code=${outcome.exitCode}, signal=${outcome.signal})${
          outcome.stderrTail ? `: ${outcome.stderrTail}` : ''
        }`;
        if (activeTurnExitRejecter) {
          const rej = activeTurnExitRejecter;
          activeTurnExitRejecter = undefined;
          rej(new Error(msg));
        } else {
          sink.onClosed?.(outcome.exitCode === 0 && !outcome.signal ? undefined : msg);
        }
      })
      .catch(() => {});

    const rememberToolCallContext = (toolCallId: string, patch: CachedToolCallContext): void => {
      if (!toolCallId || toolCallId === 'unknown') return;
      const prev = toolCallCache.get(toolCallId);
      if (!prev && toolCallCache.size >= MAX_TOOL_CALL_CACHE_ENTRIES) {
        const oldest = toolCallCache.keys().next().value;
        if (oldest !== undefined) toolCallCache.delete(oldest);
      }
      const nextTitle = patch.title ?? prev?.title;
      const nextKind = patch.kind ?? prev?.kind;
      const nextRawPaths = patch.rawPaths ?? prev?.rawPaths;
      const nextSlimInput = patch.slimInput ?? prev?.slimInput;
      const nextInputText = patch.inputText ?? prev?.inputText;
      const nextPresentation = mergeAcpToolPresentations(
        prev?.presentation,
        patch.presentation,
      );
      toolCallCache.set(toolCallId, {
        ...(nextTitle !== undefined ? { title: nextTitle } : {}),
        ...(nextKind !== undefined ? { kind: nextKind } : {}),
        ...(nextRawPaths !== undefined ? { rawPaths: nextRawPaths } : {}),
        ...(nextSlimInput !== undefined ? { slimInput: nextSlimInput } : {}),
        ...(nextInputText !== undefined ? { inputText: nextInputText } : {}),
        ...(nextPresentation !== undefined ? { presentation: nextPresentation } : {}),
      });
    };

    const clientApp = createAcpClientApp({ name: 'hagency-subagent-acp' })
      .onNotification(methods.client.session.update, async ({ params }) => {
        try {
          lastStreamActivityAt = Date.now();
          const update = params.update as Record<string, unknown>;
          const kind = update.sessionUpdate;

          if (kind === 'config_option_update' || kind === 'config_options_update') {
            syncControlsFromPayload(update);
            return;
          }
          if (kind === 'available_commands_update') {
            const parsed = normalizeAcpCommands(update.availableCommands ?? update.commands);
            sink.onCommandsObserved?.(parsed.commands);
            sink.onSkillsObserved?.(parsed.skills);
            return;
          }
          if (kind === 'current_mode_update') {
            if (typeof update.currentModeId === 'string' && update.currentModeId) {
              controls = { ...controls, currentModeId: update.currentModeId };
            }
            return;
          }
          if (isReplayingHistory) {
            if (!collectReplayHistory) {
              return;
            }
            if (kind === 'user_message_chunk' || kind === 'user_message') {
              const { text, isNonTextAttachment } = extractReplayUpdateText(update.content);
              const msgId =
                typeof update.messageId === 'string' && update.messageId
                  ? update.messageId
                  : undefined;
              const startsNewTurn =
                !currentReplayTurn ||
                lastReplayPhase !== 'user' ||
                (kind === 'user_message' && !msgId) ||
                (Boolean(msgId) &&
                  Boolean(currentReplayTurn.userMessageId) &&
                  msgId !== currentReplayTurn.userMessageId);
              if (startsNewTurn) {
                pushReplayTurn({
                  promptText: '',
                  outputText: '',
                  events: [],
                  toolIndexByCallId: new Map(),
                  ...(msgId ? { userMessageId: msgId } : {}),
                });
              } else if (msgId && !currentReplayTurn!.userMessageId) {
                currentReplayTurn!.userMessageId = msgId;
              }
              if (text) {
                const sep =
                  currentReplayTurn!.promptText.length > 0 &&
                  (kind === 'user_message' ||
                    isNonTextAttachment ||
                    lastReplayUserWasAttachment)
                    ? '\n'
                    : '';
                currentReplayTurn!.promptText = appendCappedSurrogateSafe(
                  currentReplayTurn!.promptText,
                  `${sep}${text}`,
                  65_536,
                ).next;
                lastReplayUserWasAttachment = isNonTextAttachment;
              }
              lastReplayPhase = 'user';
              return;
            }
            if (kind === 'agent_thought_chunk' || kind === 'agent_thought') {
              const { text } = extractReplayUpdateText(update.content);
              if (text) {
                const turn = ensureReplayTurn();
                lastReplayPhase = 'assistant';
                const prev = turn.events[turn.events.length - 1];
                if (
                  kind === 'agent_thought_chunk' &&
                  prev?.type === 'message_segment' &&
                  prev.role === 'thought'
                ) {
                  turn.events[turn.events.length - 1] = {
                    ...prev,
                    mode: 'replace',
                    text: appendCappedSurrogateSafe(prev.text, text, 32_768).next,
                    final: true,
                  };
                } else {
                  pushReplayEvent(turn, {
                    type: 'message_segment',
                    segmentId: `replay-thought-${turn.events.length + 1}`,
                    role: 'thought',
                    mode: 'replace',
                    text: appendCappedSurrogateSafe('', text, 32_768).next,
                    final: true,
                  });
                }
              }
              return;
            }
            if (kind === 'agent_message_chunk' || kind === 'agent_message') {
              const { text } = extractReplayUpdateText(update.content);
              if (text) {
                const turn = ensureReplayTurn();
                lastReplayPhase = 'assistant';
                const sep =
                  turn.outputText.length > 0 && kind === 'agent_message' ? '\n' : '';
                turn.outputText = appendCappedSurrogateSafe(
                  turn.outputText,
                  `${sep}${text}`,
                  MAX_CAPTURED_TURN_TEXT_CHARS,
                ).next;
              }
              return;
            }
            if (kind === 'tool_call' || kind === 'tool_call_update') {
              const turn = ensureReplayTurn();
              lastReplayPhase = 'tool';
              const toolCallId = String(update.toolCallId ?? 'unknown');
              const rawLocations = Array.isArray(update.locations) ? update.locations : undefined;
              const rawPaths = rawLocations
                ?.map((loc: unknown) =>
                  loc &&
                  typeof loc === 'object' &&
                  typeof (loc as { path?: unknown }).path === 'string'
                    ? (loc as { path: string }).path
                    : undefined,
                )
                .filter((x): x is string => Boolean(x));
              const rawTitle =
                typeof update.title === 'string'
                  ? update.title
                  : typeof update.name === 'string'
                    ? update.name
                    : undefined;
              const rawKind = typeof update.kind === 'string' ? update.kind : undefined;
              const statusRaw = typeof update.status === 'string' ? update.status : 'in_progress';
              const status =
                statusRaw === 'pending' ||
                statusRaw === 'in_progress' ||
                statusRaw === 'completed' ||
                statusRaw === 'failed'
                  ? statusRaw
                  : 'in_progress';
              const prevCached = replayToolCache.get(toolCallId);
              const mergedPaths =
                rawPaths && rawPaths.length > 0 ? rawPaths : (prevCached?.rawPaths ?? []);
              const displayLocations = mergedPaths.map((p) =>
                translatePathFromTarget(p, launch.runtime, this.hostEnv),
              );
              const effectiveTitle = rawTitle ?? prevCached?.title;
              const effectiveKind = rawKind ?? prevCached?.kind;
              const details = extractAcpToolCallDetails(update, {
                effectiveTitle,
                effectiveKind,
                displayLocations,
                prevInputText: prevCached?.inputText,
                prevPresentation: prevCached?.presentation,
                status,
                runtime: launch.runtime,
                hostEnv: this.hostEnv,
              });
              if (status === 'completed' || status === 'failed') {
                replayToolCache.delete(toolCallId);
              } else if (toolCallId !== 'unknown') {
                replayToolCache.set(toolCallId, {
                  ...(effectiveTitle !== undefined ? { title: effectiveTitle } : {}),
                  ...(effectiveKind !== undefined ? { kind: effectiveKind } : {}),
                  ...(mergedPaths.length > 0 ? { rawPaths: mergedPaths } : {}),
                  ...(details.inputText !== undefined ? { inputText: details.inputText } : {}),
                  ...(details.presentation !== undefined
                    ? { presentation: details.presentation }
                    : {}),
                });
              }
              const nextPayload: SessionEventPayload = {
                type: 'tool_call',
                toolCallId,
                title: effectiveTitle ?? 'tool',
                ...(effectiveKind ? { kind: effectiveKind } : {}),
                status,
                ...(displayLocations.length > 0 ? { locations: displayLocations } : {}),
                ...(details.inputText !== undefined ? { inputText: details.inputText } : {}),
                ...(details.presentation !== undefined
                  ? { presentation: details.presentation }
                  : {}),
                ...(details.outputSnapshot !== undefined
                  ? { outputSnapshot: details.outputSnapshot }
                  : {}),
              };
              const existingIdx =
                toolCallId !== 'unknown' ? turn.toolIndexByCallId.get(toolCallId) : undefined;
              const existingEv =
                existingIdx !== undefined ? turn.events[existingIdx] : undefined;
              if (existingIdx !== undefined && existingEv?.type === 'tool_call') {
                const mergedPres = mergeAcpToolPresentations(
                  existingEv.presentation,
                  details.presentation,
                );
                const mergedIn = details.inputText ?? existingEv.inputText;
                turn.events[existingIdx] = {
                  ...existingEv,
                  ...nextPayload,
                  title:
                    nextPayload.title !== 'tool' ? nextPayload.title : existingEv.title,
                  ...(nextPayload.locations?.length
                    ? { locations: nextPayload.locations }
                    : existingEv.locations
                      ? { locations: existingEv.locations }
                      : {}),
                  ...(mergedIn !== undefined ? { inputText: mergedIn } : {}),
                  ...(mergedPres !== undefined ? { presentation: mergedPres } : {}),
                  ...(details.outputSnapshot !== undefined
                    ? { outputSnapshot: details.outputSnapshot }
                    : existingEv.outputSnapshot !== undefined
                      ? { outputSnapshot: existingEv.outputSnapshot }
                      : {}),
                };
              } else {
                const insertedIdx = pushReplayEvent(turn, nextPayload);
                if (insertedIdx !== undefined && toolCallId !== 'unknown') {
                  turn.toolIndexByCallId.set(toolCallId, insertedIdx);
                }
              }
              return;
            }
            if (kind === 'plan' && Array.isArray(update.entries)) {
              const turn = ensureReplayTurn();
              lastReplayPhase = 'plan';
              const entries = update.entries
                .map((e: unknown) => {
                  if (!e || typeof e !== 'object') return undefined;
                  const rec = e as Record<string, unknown>;
                  return {
                    content: String(rec.content ?? ''),
                    status: String(rec.status ?? 'pending'),
                  };
                })
                .filter((x): x is { content: string; status: string } => Boolean(x));
              pushReplayEvent(turn, { type: 'plan_updated', entries });
            }
            return;
          }

          if (kind === 'session_info_update') {
            const meta =
              update._meta && typeof update._meta === 'object'
                ? (update._meta as Record<string, unknown>)
                : undefined;
            const retryObj =
              meta?.['opencode/retry'] && typeof meta['opencode/retry'] === 'object'
                ? (meta['opencode/retry'] as Record<string, unknown>)
                : undefined;
            if (typeof retryObj?.next === 'number' && Number.isFinite(retryObj.next)) {
              activeRetryUntilMs = Math.max(activeRetryUntilMs, retryObj.next);
            } else {
              activeRetryUntilMs = 0;
            }
            const retryNote = formatOpenCodeRetryNote(meta);
            if (retryNote) {
              currentAssistantSegId = undefined;
              currentThoughtSegId = undefined;
              sink.emit({ type: 'status_note', tone: 'warn', text: retryNote });
            }
            notifyDeferredToolWaiters();
            return;
          }

          // Fallback isolation when an ACP server attaches `_meta["opencode/child-session"]` on `session/update`
          const childMeta =
            update._meta &&
            typeof update._meta === 'object' &&
            (update._meta as Record<string, unknown>)[OPENCODE_CHILD_META_KEY] &&
            typeof (update._meta as Record<string, unknown>)[OPENCODE_CHILD_META_KEY] === 'object'
              ? ((update._meta as Record<string, unknown>)[OPENCODE_CHILD_META_KEY] as Record<
                  string,
                  unknown
                >)
              : undefined;
          if (childMeta && typeof childMeta.id === 'string' && childMeta.id.trim()) {
            handleChildSessionExtension({
              childSessionId: childMeta.id.trim(),
              ...(typeof childMeta.parentID === 'string'
                ? { parentSessionId: childMeta.parentID }
                : {}),
              ...(typeof childMeta.title === 'string' ? { title: childMeta.title } : {}),
              type: 'update',
              update,
            });
            return;
          }

          if (kind === 'subagent_update') {
            const subId =
              typeof update.subagentId === 'string' && update.subagentId.trim()
                ? update.subagentId.trim()
                : typeof update.sessionId === 'string' && update.sessionId.trim()
                  ? update.sessionId.trim()
                  : 'subagent';
            const subTitle =
              typeof update.title === 'string' && update.title.trim()
                ? update.title.trim()
                : typeof update.name === 'string' && update.name.trim()
                  ? update.name.trim()
                  : subId;
            const rawSt = typeof update.status === 'string' ? update.status : 'in_progress';
            const st =
              rawSt === 'completed'
                ? 'completed'
                : rawSt === 'failed' || rawSt === 'interrupted' || rawSt === 'cancelled'
                  ? 'failed'
                  : rawSt === 'pending'
                    ? 'pending'
                    : 'in_progress';
            if (st === 'pending' || st === 'in_progress') {
              sawBackgroundChildInTurn = true;
              openBackgroundChildren.add(subId);
            } else {
              openBackgroundChildren.delete(subId);
              awaitingParentWake = true;
            }
            currentAssistantSegId = undefined;
            currentThoughtSegId = undefined;
            lastPostHoldActivityAt = Date.now();
            sink.emit({
              type: 'tool_call',
              toolCallId: `subagent:${subId}`,
              title: subTitle,
              kind: 'agent',
              status: st,
              ...(typeof update.summary === 'string' && update.summary.trim()
                ? { outputSnapshot: update.summary.trim() }
                : {}),
            });
            notifyDeferredToolWaiters();
            return;
          }

          if (kind === 'compaction_update') {
            if (update.status === 'in_progress') {
              currentAssistantSegId = undefined;
              currentThoughtSegId = undefined;
              sink.emit({
                type: 'status_note',
                tone: 'info',
                text: 'Compacting session context...',
              });
            } else if (update.status === 'failed' && typeof update.error === 'string' && update.error.trim()) {
              currentAssistantSegId = undefined;
              currentThoughtSegId = undefined;
              sink.emit({
                type: 'status_note',
                tone: 'warn',
                text: `Context compaction failed: ${update.error.trim()}`,
              });
            }
            return;
          }

          if (kind === 'compaction_summary_chunk') {
            return;
          }

          if (
            kind === 'agent_message_chunk' ||
            kind === 'session_message_chunk' ||
            kind === 'agent_message' ||
            kind === 'session_message' ||
            (kind === 'message' && update.role !== 'user' && update.role !== 'thought')
          ) {
            const isChunk = kind === 'agent_message_chunk' || kind === 'session_message_chunk';
            const text = extractAcpContentText(update.content ?? update.text);
            const rawMsgId =
              typeof update.messageId === 'string' && update.messageId.trim()
                ? update.messageId.trim()
                : undefined;
            currentThoughtSegId = undefined;
            if (isChunk) {
              if (text.length > 0) {
                const segId = rawMsgId ?? (currentAssistantSegId ??= `acp-msg-${++acpSegSeq}`);
                totalTurnTextChars += text.length;
                const prevSeg = assistantTextBySegId.get(segId) ?? '';
                if (prevSeg || assistantTextBySegId.size < 64) {
                  const nextSeg = appendCappedSurrogateSafe(
                    prevSeg,
                    text,
                    MAX_CAPTURED_TURN_TEXT_CHARS,
                  );
                  assistantTextBySegId.set(segId, nextSeg.next);
                  if (nextSeg.truncated) turnCaptureTruncated = true;
                }
                if (
                  inPostPromptBackgroundPhase ||
                  (awaitingParentWake && openBackgroundChildren.size === 0)
                ) {
                  awaitingParentWake = false;
                  lastPostHoldActivityAt = Date.now();
                  notifyDeferredToolWaiters();
                }
                sink.emit({
                  type: 'message_segment',
                  segmentId: segId,
                  role: 'assistant',
                  mode: 'append',
                  text,
                });
              }
            } else if (text.length > 0 || rawMsgId !== undefined || currentAssistantSegId !== undefined) {
              const segId = rawMsgId ?? currentAssistantSegId ?? `acp-msg-${++acpSegSeq}`;
              currentAssistantSegId = undefined;
              const capped = appendCappedSurrogateSafe('', text, MAX_CAPTURED_TURN_TEXT_CHARS);
              if (assistantTextBySegId.has(segId) || assistantTextBySegId.size < 64) {
                assistantTextBySegId.set(segId, capped.next);
              }
              if (capped.truncated) {
                totalTurnTextChars = Math.max(totalTurnTextChars, text.length);
                turnCaptureTruncated = true;
              }
              if (
                text.length > 0 &&
                (inPostPromptBackgroundPhase ||
                  (awaitingParentWake && openBackgroundChildren.size === 0))
              ) {
                awaitingParentWake = false;
                lastPostHoldActivityAt = Date.now();
                notifyDeferredToolWaiters();
              }
              sink.emit({
                type: 'message_segment',
                segmentId: segId,
                role: 'assistant',
                mode: 'replace',
                text,
                final: update.streaming !== true,
              });
            }
          } else if (
            kind === 'agent_thought_chunk' ||
            kind === 'agent_thought' ||
            (kind === 'message' && update.role === 'thought')
          ) {
            const isChunk = kind === 'agent_thought_chunk';
            const text = extractAcpContentText(update.content ?? update.text);
            const rawMsgId =
              typeof update.messageId === 'string' && update.messageId.trim()
                ? update.messageId.trim()
                : undefined;
            currentAssistantSegId = undefined;
            if (inPostPromptBackgroundPhase && text.length > 0) {
              awaitingParentWake = true;
              lastPostHoldActivityAt = Date.now();
              notifyDeferredToolWaiters();
            }
            if (isChunk) {
              if (text.length > 0) {
                const segId = rawMsgId ?? (currentThoughtSegId ??= `acp-thought-${++acpSegSeq}`);
                sink.emit({
                  type: 'message_segment',
                  segmentId: segId,
                  role: 'thought',
                  mode: 'append',
                  text,
                });
              }
            } else if (text.length > 0 || rawMsgId !== undefined || currentThoughtSegId !== undefined) {
              const segId = rawMsgId ?? currentThoughtSegId ?? `acp-thought-${++acpSegSeq}`;
              currentThoughtSegId = undefined;
              sink.emit({
                type: 'message_segment',
                segmentId: segId,
                role: 'thought',
                mode: 'replace',
                text,
                final: update.streaming !== true,
              });
            }
          } else if (kind === 'tool_call' || kind === 'tool_call_update') {
            currentAssistantSegId = undefined;
            currentThoughtSegId = undefined;
            const toolCallId = String(update.toolCallId ?? 'unknown');
            const rawLocations = Array.isArray(update.locations) ? update.locations : undefined;
            const rawPaths = rawLocations
              ?.map((loc: unknown) =>
                loc &&
                typeof loc === 'object' &&
                typeof (loc as { path?: unknown }).path === 'string'
                  ? (loc as { path: string }).path
                  : undefined,
              )
              .filter((x): x is string => Boolean(x));

            const rawTitle =
              typeof update.title === 'string'
                ? update.title
                : typeof update.name === 'string'
                  ? update.name
                  : undefined;
            const rawKind = typeof update.kind === 'string' ? update.kind : undefined;
            const statusRaw = typeof update.status === 'string' ? update.status : 'in_progress';
            const status =
              statusRaw === 'pending' ||
              statusRaw === 'in_progress' ||
              statusRaw === 'completed' ||
              statusRaw === 'failed'
                ? statusRaw
                : 'in_progress';

            if (launch.id === 'agy' && toolCallId !== 'unknown') {
              const cachedTitle = toolCallCache.get(toolCallId)?.title;
              if (status === 'completed' || status === 'failed') {
                daemonToolIds.delete(toolCallId);
                if (openNonDaemonToolIds.delete(toolCallId)) {
                  notifyDeferredToolWaiters();
                }
              } else if (
                isDaemonBackgroundToolCall(rawTitle ?? cachedTitle, update.rawInput)
              ) {
                daemonToolIds.add(toolCallId);
                if (openNonDaemonToolIds.delete(toolCallId)) {
                  notifyDeferredToolWaiters();
                }
              } else if (!daemonToolIds.has(toolCallId)) {
                openNonDaemonToolIds.add(toolCallId);
              }
            }

            const prevCached = toolCallCache.get(toolCallId);
            const displayLocations = (rawPaths ?? prevCached?.rawPaths ?? []).map((p) =>
              translatePathFromTarget(p, launch.runtime, this.hostEnv),
            );
            const rawName = typeof update.name === 'string' ? update.name : undefined;
            const inputObj =
              update.rawInput &&
              typeof update.rawInput === 'object' &&
              !Array.isArray(update.rawInput)
                ? (update.rawInput as Record<string, unknown>)
                : undefined;
            const rawOutObj =
              update.rawOutput &&
              typeof update.rawOutput === 'object' &&
              !Array.isArray(update.rawOutput)
                ? (update.rawOutput as Record<string, unknown>)
                : undefined;
            const rawOutMeta =
              rawOutObj?.metadata &&
              typeof rawOutObj.metadata === 'object' &&
              !Array.isArray(rawOutObj.metadata)
                ? (rawOutObj.metadata as Record<string, unknown>)
                : undefined;

            const preEffectiveTitle = rawTitle ?? prevCached?.title;
            const preEffectiveKind = rawKind ?? prevCached?.kind;
            const details = extractAcpToolCallDetails(update, {
              effectiveTitle: preEffectiveTitle,
              effectiveKind: preEffectiveKind,
              displayLocations,
              prevInputText: prevCached?.inputText,
              prevPresentation: prevCached?.presentation,
              status,
              runtime: launch.runtime,
              hostEnv: this.hostEnv,
            });

            const existingSubCall = subagentCalls.get(toolCallId);
            const isSubagent =
              Boolean(existingSubCall) ||
              prevCached?.kind === 'agent' ||
              isSubagentLaunchTool(
                rawName ?? preEffectiveTitle,
                preEffectiveKind,
                inputObj,
                rawOutMeta,
                details.outputSnapshot,
              );

            let effectiveTitle = preEffectiveTitle;
            let effectiveKind = preEffectiveKind;
            let effectiveStatus: 'pending' | 'in_progress' | 'completed' | 'failed' = status;
            let effectiveOutputSnapshot = details.outputSnapshot;

            if (isSubagent) {
              effectiveKind = 'agent';
              const formatted = inputObj
                ? formatSubagentDisplayTitle(inputObj, preEffectiveTitle)
                : undefined;
              const subDisplayTitle =
                formatted?.displayTitle ??
                existingSubCall?.displayTitle ??
                preEffectiveTitle ??
                'subagent';
              const subDesc = formatted?.description ?? existingSubCall?.description;
              const subInputText = details.inputText ?? existingSubCall?.inputText;
              effectiveTitle = subDisplayTitle;

              const childSid =
                extractSubagentChildSessionId(
                  update,
                  rawOutObj,
                  rawOutMeta,
                  details.outputSnapshot,
                ) ?? existingSubCall?.childSessionId;

              const subMetaEntry = {
                ...(childSid ? { childSessionId: childSid } : {}),
                displayTitle: subDisplayTitle,
                ...(subDesc ? { description: subDesc } : {}),
                ...(subInputText !== undefined ? { inputText: subInputText } : {}),
              };
              subagentCalls.set(toolCallId, subMetaEntry);

              if (childSid) {
                const idx = pendingSubagentLaunches.indexOf(toolCallId);
                if (idx !== -1) pendingSubagentLaunches.splice(idx, 1);
                const cState = ensureChildState(childSid, {
                  ...(subDesc ? { title: subDesc } : {}),
                });
                cState.subagentCallId = toolCallId;
                cState.displayTitle = subDisplayTitle;
                if (subInputText !== undefined) cState.inputText = subInputText;
                const childTerminal =
                  cState.status === 'completed' ||
                  cState.status === 'interrupted' ||
                  cState.status === 'failed';
                if (
                  !childTerminal &&
                  (cState.status === 'created' ||
                    cState.status === 'running' ||
                    isSubagentBackgroundLaunchOutput(rawOutMeta, details.outputSnapshot))
                ) {
                  sawBackgroundChildInTurn = true;
                  openBackgroundChildren.add(childSid);
                  effectiveStatus = 'in_progress';
                  if (cState.outputText.trim()) {
                    effectiveOutputSnapshot = cState.outputText;
                  }
                } else if (childTerminal) {
                  effectiveStatus = cState.status === 'completed' ? 'completed' : 'failed';
                  if (cState.outputText.trim()) {
                    effectiveOutputSnapshot = cState.outputText;
                  }
                }
              } else if (
                status === 'pending' ||
                status === 'in_progress'
              ) {
                if (!pendingSubagentLaunches.includes(toolCallId)) {
                  pendingSubagentLaunches.push(toolCallId);
                }
              }
            }

            if (toolCallId !== 'unknown' && !isSubagent) {
              if (effectiveStatus === 'completed' || effectiveStatus === 'failed') {
                openParentToolIds.delete(toolCallId);
                if (inPostPromptBackgroundPhase) {
                  awaitingParentWake = true;
                  lastPostHoldActivityAt = Date.now();
                }
              } else if (!isDaemonBackgroundToolCall(effectiveTitle, update.rawInput)) {
                openParentToolIds.add(toolCallId);
                lastPostHoldActivityAt = Date.now();
              }
            } else {
              lastPostHoldActivityAt = Date.now();
            }
            notifyDeferredToolWaiters();

            if (effectiveStatus === 'completed' || effectiveStatus === 'failed') {
              toolCallCache.delete(toolCallId);
              sink.emit({
                type: 'tool_call',
                toolCallId,
                title: effectiveTitle ?? 'tool',
                ...(effectiveKind ? { kind: effectiveKind } : {}),
                status: effectiveStatus,
                ...(displayLocations.length > 0 ? { locations: displayLocations } : {}),
                ...(details.inputText !== undefined ? { inputText: details.inputText } : {}),
                ...(details.presentation !== undefined
                  ? { presentation: details.presentation }
                  : {}),
                ...(effectiveOutputSnapshot !== undefined
                  ? { outputSnapshot: effectiveOutputSnapshot }
                  : {}),
              });
              return;
            }

            const slimInput = prevCached?.inputText ? undefined : compactRawInputForCache(update.rawInput);
            rememberToolCallContext(toolCallId, {
              ...(effectiveTitle ? { title: effectiveTitle } : {}),
              ...(effectiveKind ? { kind: effectiveKind } : {}),
              ...(rawPaths && rawPaths.length > 0 ? { rawPaths } : {}),
              ...(slimInput ? { slimInput } : {}),
              ...(details.inputText !== undefined ? { inputText: details.inputText } : {}),
              ...(details.presentation !== undefined ? { presentation: details.presentation } : {}),
            });

            const cached = toolCallCache.get(toolCallId);
            sink.emit({
              type: 'tool_call',
              toolCallId,
              title: effectiveTitle ?? cached?.title ?? 'tool',
              ...(effectiveKind ?? cached?.kind ? { kind: effectiveKind ?? cached?.kind } : {}),
              status: effectiveStatus,
              ...(displayLocations.length > 0 ? { locations: displayLocations } : {}),
              ...(details.inputText !== undefined ? { inputText: details.inputText } : {}),
              ...(details.presentation !== undefined ? { presentation: details.presentation } : {}),
              ...(effectiveOutputSnapshot !== undefined
                ? { outputSnapshot: effectiveOutputSnapshot }
                : {}),
            });
          } else if (kind === 'plan' && Array.isArray(update.entries)) {
            currentAssistantSegId = undefined;
            currentThoughtSegId = undefined;
            const entries = update.entries
              .map((e: unknown) => {
                if (!e || typeof e !== 'object') return undefined;
                const rec = e as Record<string, unknown>;
                return {
                  content: String(rec.content ?? ''),
                  status: String(rec.status ?? 'pending'),
                };
              })
              .filter((x): x is { content: string; status: string } => Boolean(x));
            sink.emit({ type: 'plan_updated', entries });
          }
        } catch {
          // Never allow malformed notification payloads to crash the shared daemon
        }
      })
      .onNotification(
        OPENCODE_CHILD_UPDATE_METHOD as never,
        ((raw: unknown) => raw) as never,
        async ({ params }) => {
          try {
            if (params && typeof params === 'object') {
              handleChildSessionExtension(params as Record<string, unknown>);
            }
          } catch {
            // Ignore malformed extension notifications
          }
        },
      )
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        activeClientRpcCount += 1;
        try {
        const rawOptions = Array.isArray(params.options) ? params.options : [];
        const mappedOptions: PendingActionOption[] = rawOptions.map((opt) => ({
          optionId: opt.optionId,
          label: opt.name,
          kind:
            opt.kind === 'allow_once' ||
            opt.kind === 'allow_always' ||
            opt.kind === 'reject_once' ||
            opt.kind === 'reject_always'
              ? opt.kind
              : 'choice',
        }));

        const toolCallId = String(params.toolCall?.toolCallId ?? '');
        const cached = toolCallId ? toolCallCache.get(toolCallId) : undefined;

        const effectiveTitle =
          params.toolCall?.title ?? cached?.title ?? 'ACP subagent requested permission';
        const effectiveKind =
          typeof params.toolCall?.kind === 'string' ? params.toolCall.kind : cached?.kind;
        const effectiveRawInput =
          params.toolCall?.rawInput !== undefined ? params.toolCall.rawInput : cached?.slimInput;

        const explicitRawLocPaths = Array.isArray(params.toolCall?.locations)
          ? params.toolCall.locations
              .map((loc) => (typeof loc?.path === 'string' ? loc.path : undefined))
              .filter((x): x is string => Boolean(x))
          : undefined;
        const effectiveRawLocPaths =
          explicitRawLocPaths && explicitRawLocPaths.length > 0
            ? explicitRawLocPaths
            : (cached?.rawPaths ?? []);

        const displayLocations = effectiveRawLocPaths.map((p) =>
          translatePathFromTarget(p, launch.runtime, this.hostEnv),
        );

        const allowOnceCount = mappedOptions.filter((o) => o.kind === 'allow_once').length;
        const hasChoiceOptions = mappedOptions.some((o) => o.kind === 'choice');
        // Full-Bridge Chooser Guard: multiple `allow_once` or `choice` options represent
        // a human choice and MUST NOT be auto-approved or satisfied by generic `approved`!
        const requiresExplicitSelection =
          allowOnceCount > 1 || hasChoiceOptions || toolCallId.startsWith('interaction_');
        const { operation, allowEmptyPaths } = mapToolKindToOperation(effectiveKind);

        const verifiedScope = extractVerifiedTargetScope(
          effectiveKind,
          effectiveRawInput,
          effectiveRawLocPaths,
          launch.runtime,
          this.hostEnv,
        );

        const exactRememberScopeKey =
          !requiresExplicitSelection && verifiedScope.verified && verifiedScope.scopeKey
            ? `${spec.cwd}::${verifiedScope.scopeKey}`
            : undefined;

        if (!requiresExplicitSelection) {
          const allowOnceOpt = mappedOptions.find((o) => o.kind === 'allow_once');
          if (allowOnceOpt) {
            if (currentTier === 'full-access') {
              return { outcome: { outcome: 'selected', optionId: allowOnceOpt.optionId } };
            }
            if (verifiedScope.verified) {
              const decision = sink.evaluateAccess({
                operation,
                paths: verifiedScope.paths,
                allowEmptyPaths,
                scopeKey: exactRememberScopeKey,
              });
              if (decision === 'allow') {
                return { outcome: { outcome: 'selected', optionId: allowOnceOpt.optionId } };
              }
            }
          }
        }

        const slimDetailsInput = compactRawInputForCache(effectiveRawInput);
        const resolution = await sink.requestAction({
          kind: 'permission',
          title: effectiveTitle,
          ...(effectiveKind ? { toolKind: effectiveKind } : {}),
          operation,
          ...(requiresExplicitSelection ? { requiresExplicitSelection: true } : {}),
          ...(exactRememberScopeKey ? { scopeKey: exactRememberScopeKey } : {}),
          ...(verifiedScope.verified && verifiedScope.paths.length > 0
            ? { paths: verifiedScope.paths }
            : {}),
          ...(displayLocations.length > 0 ? { locations: displayLocations } : {}),
          options: mappedOptions,
          details: {
            ...(toolCallId ? { toolCallId } : {}),
            ...(slimDetailsInput ? { rawInput: slimDetailsInput } : {}),
          },
        });

        if (resolution.outcome === 'selected') {
          const chosenOpt = mappedOptions.find((o) => o.optionId === resolution.optionId);
          if (chosenOpt?.kind === 'allow_always') {
            hasAgentSidePersistentGrant = true;
          }
          return { outcome: { outcome: 'selected', optionId: resolution.optionId } };
        }
        if (resolution.outcome === 'approved' && !requiresExplicitSelection) {
          const allowOnceOpt = mappedOptions.find((o) => o.kind === 'allow_once');
          if (allowOnceOpt) {
            return { outcome: { outcome: 'selected', optionId: allowOnceOpt.optionId } };
          }
        }
        if (resolution.outcome === 'denied') {
          const rejectOpt = mappedOptions.find((o) => o.kind === 'reject_once');
          if (rejectOpt) {
            return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } };
          }
          turnNoRejectOptionCancelled = true;
        }
        return { outcome: { outcome: 'cancelled' } };
        } finally {
          activeClientRpcCount = Math.max(0, activeClientRpcCount - 1);
          lastPostHoldActivityAt = Date.now();
          notifyDeferredToolWaiters();
        }
      })
      .onRequest(methods.client.elicitation.create, async ({ params }) => {
        activeClientRpcCount += 1;
        try {
        const p = params as unknown as Record<string, unknown>;
        if (p.mode === 'url') {
          return { action: 'cancel' } as never;
        }
        const resolution = await sink.requestAction({
          kind: 'elicitation',
          title: typeof p.message === 'string' ? p.message : 'ACP subagent requested user input',
          details: p,
        });
        if (resolution.outcome === 'answers') {
          const answersPayload =
            launch.id === 'opencode'
              ? normalizeOpenCodeCustomElicitationAnswers(p, resolution.answers)
              : resolution.answers;
          return {
            action: 'accept',
            content: answersPayload,
          } as never;
        }
        if (resolution.outcome === 'approved') {
          return {
            action: 'accept',
            content: {},
          } as never;
        }
        if (resolution.outcome === 'denied') {
          return { action: 'decline' } as never;
        }
        return { action: 'cancel' } as never;
        } finally {
          activeClientRpcCount = Math.max(0, activeClientRpcCount - 1);
          lastPostHoldActivityAt = Date.now();
          notifyDeferredToolWaiters();
        }
      });

    const stream = createTolerantAcpStream(proc.stdin, proc.stdout);
    const connection = clientApp.connect(stream);
    const agent = connection.agent;

    let nativeSessionId!: string;
    let peerSupportsSteer = false;
    let peerSupportsSessionClose = false;
    let peerSupportsImagePrompt = false;
    const initialIsolationBucket = launch.getSpawnIsolationBucket?.(spec.permissionTier);

    const assertTierCompatible = (
      tier: PermissionTier,
      isInitialSetup: boolean,
    ): string | undefined => {
      if (!isInitialSetup) {
        if (hasAgentSidePersistentGrant && TIER_RANK[tier] < TIER_RANK[currentTier]) {
          throw new Error(
            `ACP session granted a persistent agent-side permission ("allow_always") at "${currentTier}" and cannot safely downgrade to "${tier}" in-place; close and start a new session instead.`,
          );
        }
        if (
          initialIsolationBucket !== undefined &&
          launch.getSpawnIsolationBucket?.(tier) !== initialIsolationBucket
        ) {
          if (launch.id === 'opencode') {
            throw new Error(
              `OpenCode session was launched with static OPENCODE_PERMISSION for "${spec.permissionTier}" and cannot switch to "${tier}" in-place; start a new session with run instead.`,
            );
          }
          if (launch.id === 'dsh') {
            throw new Error(
              `DeepSeek Harness session was launched with static DSH_PERMISSION_MODE="${initialIsolationBucket}" for "${spec.permissionTier}" and cannot switch to "${tier}" in-place; start a new session with run instead.`,
            );
          }
          throw new Error(
            `ACP target "${launch.id}" was launched with process-level "${initialIsolationBucket}" flags for "${spec.permissionTier}" and cannot switch to "${tier}" in-place; start a new session with run instead.`,
          );
        }
      }

      const targetModeId = selectMatchingModeId(tier, controls, launch.preferredModesByTier);
      if (isInitialSetup) {
        if (!targetModeId && tier === 'read-only' && !launch.enforcesReadOnlyNatively) {
          throw new Error(
            `ACP target "${launch.id}" does not advertise a read-only/plan mode and has no verified read-only enforcement contract (set enforcesReadOnly: true only if the target enforces read-only isolation natively).`,
          );
        }
        return targetModeId;
      }

      if (!targetModeId) {
        if (
          initialIsolationBucket !== undefined &&
          launch.getSpawnIsolationBucket?.(tier) === initialIsolationBucket &&
          tier !== 'read-only' &&
          currentTier !== 'read-only' &&
          tier !== 'full-access' &&
          currentTier !== 'full-access'
        ) {
          return undefined;
        }
        throw new Error(
          `ACP target "${launch.id}" does not advertise a runtime mode for permissionTier="${tier}" and cannot enforce an in-place tier transition; start a new session with run instead.`,
        );
      }
      return targetModeId;
    };

    const setConfigOptionWithSync = async (configId: string, value: string): Promise<void> => {
      const res = await agent.request(methods.agent.session.setConfigOption, {
        sessionId: nativeSessionId,
        configId,
        value,
      });
      syncControlsFromPayload(res);
    };

    const applyModeForTier = async (
      tier: PermissionTier,
      isInitialSetup: boolean,
    ): Promise<void> => {
      const targetModeId = assertTierCompatible(tier, isInitialSetup);
      if (targetModeId) {
        if (controls.modeConfigId) {
          await setConfigOptionWithSync(controls.modeConfigId, targetModeId);
        } else {
          const res = await agent.request(methods.agent.session.setMode, {
            sessionId: nativeSessionId,
            modeId: targetModeId,
          });
          syncControlsFromPayload(res);
        }
      }
      currentTier = tier;
    };

    const applyModelAndEffortTransactionally = async (params: {
      readonly model?: string | null;
      readonly effort?: string | null;
    }): Promise<void> => {
      if (params.model !== undefined && params.model !== null && params.model !== currentModel) {
        if (!controls.modelConfigId && !controls.supportsLegacySetModel) {
          throw new Error(
            `ACP target "${launch.id}" does not advertise runtime model selection via configOptions or session/set_model.`,
          );
        }
        const resolvedModelValue = resolveAdvertisedModelValue(
          params.model,
          controls,
          launch.id,
        );
        if (controls.modelConfigId) {
          await setConfigOptionWithSync(controls.modelConfigId, resolvedModelValue);
        } else {
          const res = await (
            agent as unknown as { request(method: string, params: unknown): Promise<unknown> }
          ).request(SESSION_SET_MODEL_METHOD, {
            sessionId: nativeSessionId,
            modelId: resolvedModelValue,
          });
          syncControlsFromPayload(res);
        }
        currentModel = resolvedModelValue;
        if (controls.currentEffortValue !== undefined) {
          currentEffort = controls.currentEffortValue;
        }
      }

      if (
        params.effort !== undefined &&
        params.effort !== null &&
        params.effort !== currentEffort
      ) {
        const desiredEffort = params.effort.trim();
        if (controls.effortConfigId) {
          if (
            controls.effortChoices.length > 0 &&
            !controls.effortChoices.some((e) => e.id === desiredEffort)
          ) {
            throw new Error(
              `Effort "${desiredEffort}" is not advertised by ACP target "${launch.id}" for model "${currentModel ?? 'default'}" (available: ${controls.effortChoices
                .map((e) => e.id)
                .join(', ')}).`,
            );
          }
          await setConfigOptionWithSync(controls.effortConfigId, desiredEffort);
          currentEffort = desiredEffort;
        } else if (launch.id === 'agy' && controls.modelConfigId) {
          // Reversible `agy` `<family>:<effort>` combined model option when both exist in `controls`
          const baseFamily = (currentModel ?? '').split(':')[0] ?? '';
          const combinedCandidate = baseFamily ? `${baseFamily}:${desiredEffort}` : '';
          if (
            combinedCandidate &&
            controls.modelChoices.some((c) => c.value === combinedCandidate)
          ) {
            await setConfigOptionWithSync(controls.modelConfigId, combinedCandidate);
            currentModel = combinedCandidate;
            currentEffort = desiredEffort;
          }
        }
      }
    };

    const effectiveStartupTimeoutMs =
      spec.resumeNativeSessionId && spec.hydrateHistory
        ? Math.max(spec.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS, 60_000)
        : (spec.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);

    await raceStartupHandshake({
      label: `ACP target "${launch.id}"`,
      proc,
      timeoutMs: effectiveStartupTimeoutMs,
      startupSignal,
      onCleanupClose: () => connection.close(),
      handshakeFn: async () => {
        const initRes = (await agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            elicitation: {
              form: {},
              url: {},
            },
            session: {
              compaction: {},
            },
            _meta: {
              [OPENCODE_CHILD_UPDATES_CAP]: true,
            },
          } as never,
          clientInfo: {
            name: 'hagency-subagent-acp',
            version: '0.1.0',
          },
        })) as unknown as Record<string, unknown>;

        peerSupportsSteer = detectPeerSteeringSupport(initRes);
        peerSupportsSessionClose = detectSessionCloseSupport(initRes);
        const agentCaps =
          initRes.agentCapabilities && typeof initRes.agentCapabilities === 'object'
            ? (initRes.agentCapabilities as Record<string, unknown>)
            : undefined;
        const promptCaps =
          agentCaps?.promptCapabilities && typeof agentCaps.promptCapabilities === 'object'
            ? (agentCaps.promptCapabilities as Record<string, unknown>)
            : undefined;
        peerSupportsImagePrompt = Boolean(promptCaps?.image);

        if (targetExtraDirs.length > 0 && !detectAdditionalDirectoriesSupport(initRes)) {
          throw new Error(
            `ACP target "${launch.id}" does not advertise sessionCapabilities.additionalDirectories and cannot honor additionalDirectories (${spec.additionalDirectories.join(', ')}).`,
          );
        }

        let sessionLoadFallbackNotice: string | undefined;
        if (spec.resumeNativeSessionId) {
          const resumeReq: Record<string, unknown> = {
            sessionId: spec.resumeNativeSessionId,
            cwd: targetCwd,
            mcpServers: [],
          };
          if (targetExtraDirs.length > 0) {
            resumeReq.additionalDirectories = targetExtraDirs;
          }
          const canResume = detectSessionResumeSupport(initRes);
          const canLoad = detectLoadSessionSupport(initRes);
          const preferLoadForHistory = Boolean(
            spec.hydrateHistory && spec.onHistoryHydrated && canLoad,
          );
          let resumedViaLoad = false;
          if (preferLoadForHistory || (!canResume && canLoad)) {
            isReplayingHistory = true;
            collectReplayHistory = Boolean(spec.onHistoryHydrated);
            let loaded: Record<string, unknown> | undefined;
            try {
              loaded = (await agent.request(
                methods.agent.session.load,
                resumeReq as never,
              )) as unknown as Record<string, unknown>;
              await sleepMs(0);
              resumedViaLoad = true;
            } catch (loadErr: unknown) {
              replayedTurns.length = 0;
              totalReplayedTurns = 0;
              currentReplayTurn = undefined;
              lastReplayPhase = undefined;
              lastReplayUserWasAttachment = false;
              replayToolCache.clear();
              if (!canResume || startupSignal?.aborted) {
                throw loadErr;
              }
              const detail = loadErr instanceof Error ? loadErr.message : String(loadErr);
              sessionLoadFallbackNotice = `Native history hydration via session/load failed (${detail}); fell back to session/resume without prior transcript replay.`;
            } finally {
              isReplayingHistory = false;
              collectReplayHistory = false;
            }
            if (resumedViaLoad) {
              for (const t of replayedTurns) {
                finalizeReplayTurnTools(t);
              }
              nativeSessionId =
                typeof loaded?.sessionId === 'string' && loaded.sessionId
                  ? loaded.sessionId
                  : spec.resumeNativeSessionId;
              syncControlsFromPayload(loaded);
            }
          }
          if (!resumedViaLoad) {
            if (canResume) {
              const resumed = (await agent.request(
                methods.agent.session.resume,
                resumeReq as never,
              )) as unknown as Record<string, unknown>;
              nativeSessionId =
                typeof resumed?.sessionId === 'string' && resumed.sessionId
                  ? resumed.sessionId
                  : spec.resumeNativeSessionId;
              syncControlsFromPayload(resumed);
            } else {
              throw new Error(
                `ACP target "${launch.id}" does not advertise sessionCapabilities.resume or loadSession and cannot resume native session "${spec.resumeNativeSessionId}".`,
              );
            }
          }
        } else {
          const newSessionReq: Record<string, unknown> = {
            cwd: targetCwd,
            mcpServers: [],
          };
          if (targetExtraDirs.length > 0) {
            newSessionReq.additionalDirectories = targetExtraDirs;
          }
          const created = (await agent.request(
            methods.agent.session.new,
            newSessionReq as never,
          )) as unknown as Record<string, unknown>;
          if (!created || typeof created.sessionId !== 'string') {
            throw new Error(`ACP target "${launch.id}" did not return a valid sessionId`);
          }
          nativeSessionId = created.sessionId;
          syncControlsFromPayload(created);
        }

        await applyModeForTier(spec.permissionTier, true);
        await applyModelAndEffortTransactionally({
          ...(spec.model ? { model: spec.model } : {}),
          ...(spec.effort ? { effort: spec.effort } : {}),
        });

        if (spec.onHistoryHydrated && replayedTurns.length > 0) {
          spec.onHistoryHydrated(
            replayedTurns.map((t) => ({
              promptText: t.promptText || '(Prompt)',
              outputText: t.outputText,
              stopReason: 'completed',
              events: t.events,
            })),
            totalReplayedTurns,
          );
        }
        if (sessionLoadFallbackNotice) {
          sink.emit({
            type: 'status_note',
            tone: 'warn',
            text: sessionLoadFallbackNotice,
          });
        }
      },
    });
    startupCompleted = true;

    const waitForAgyDeferredTools = async (
      abortPromise: Promise<never>,
      exitPromise: Promise<never>,
    ): Promise<void> => {
      if (launch.id !== 'agy' || openNonDaemonToolIds.size === 0) return;
      while (true) {
        while (openNonDaemonToolIds.size > 0) {
          const quietElapsed = Date.now() - lastStreamActivityAt;
          const remainingQuietMs = AGY_DEFERRED_TOOL_QUIET_CAP_MS - quietElapsed;
          if (remainingQuietMs <= 0) {
            return;
          }
          let timer: NodeJS.Timeout | undefined;
          let onToolSettled: (() => void) | undefined;
          try {
            await Promise.race([
              new Promise<void>((resolve) => {
                onToolSettled = resolve;
                deferredTurnWaiters.add(resolve);
                if (openNonDaemonToolIds.size === 0) resolve();
              }),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, Math.min(remainingQuietMs, 5_000));
              }),
              abortPromise,
              exitPromise,
            ]);
          } finally {
            if (timer) clearTimeout(timer);
            if (onToolSettled) deferredTurnWaiters.delete(onToolSettled);
          }
        }
        // Allow trailing `agent_message_chunk` frames queued right behind the final `tool_call_update` to drain!
        await Promise.race([sleepMs(50), abortPromise, exitPromise]);
        if (openNonDaemonToolIds.size === 0) {
          return;
        }
      }
    };

    const waitForOutlivingBackgroundTurn = async (
      abortPromise: Promise<never>,
      exitPromise: Promise<never>,
    ): Promise<void> => {
      if (
        openBackgroundChildren.size === 0 &&
        !(sawBackgroundChildInTurn && awaitingParentWake)
      ) {
        return;
      }
      const quietMs = this.options.deferredFinalizeQuietMs ?? DEFAULT_DEFERRED_FINALIZE_QUIET_MS;
      const wakeTimeoutMs =
        this.options.deferredFinalizeWakeTimeoutMs ?? DEFAULT_DEFERRED_FINALIZE_WAKE_TIMEOUT_MS;
      inPostPromptBackgroundPhase = true;
      lastPostHoldActivityAt = Date.now();
      try {
        while (true) {
          const now = Date.now();
          const retryActive = activeRetryUntilMs > now;
          const hasActiveHold =
            openBackgroundChildren.size > 0 ||
            openParentToolIds.size > 0 ||
            activeClientRpcCount > 0 ||
            retryActive;

          let waitDurationMs: number;
          if (hasActiveHold) {
            // Re-check periodically or when retry timer expires while event waiter wakes immediately on updates
            waitDurationMs = retryActive
              ? Math.max(50, Math.min(activeRetryUntilMs - now, 5_000))
              : 5_000;
            // Safety cap: if 30 minutes pass with zero wire frames at all while children appear stuck, break
            if (now - lastStreamActivityAt >= 30 * 60_000 && activeClientRpcCount === 0) {
              return;
            }
          } else {
            const targetQuietMs = awaitingParentWake ? wakeTimeoutMs : quietMs;
            const elapsedQuietMs = now - lastPostHoldActivityAt;
            if (elapsedQuietMs >= targetQuietMs) {
              return;
            }
            waitDurationMs = targetQuietMs - elapsedQuietMs;
          }

          let timer: NodeJS.Timeout | undefined;
          let onActivity: (() => void) | undefined;
          try {
            await Promise.race([
              new Promise<void>((resolve) => {
                onActivity = resolve;
                deferredTurnWaiters.add(resolve);
              }),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, waitDurationMs);
              }),
              abortPromise,
              exitPromise,
            ]);
          } finally {
            if (timer) clearTimeout(timer);
            if (onActivity) deferredTurnWaiters.delete(onActivity);
          }
        }
      } finally {
        inPostPromptBackgroundPhase = false;
      }
    };

    const finalizeTurnTextAndDiag = (
      baseStopReason: StopReason,
      rawPeerStopReason?: string,
    ): { stopReason: StopReason; finalText: string; diagnostic?: string } => {
      const joinedTurnText = computeActiveTurnText();
      let effectiveStopReason = baseStopReason;
      const text = turnCaptureTruncated
        ? `${joinedTurnText}\n\n[Output capture capped at ${joinedTurnText.length} of ${totalTurnTextChars} chars]`
        : joinedTurnText;
      const diagParts: string[] = [];

      if (effectiveStopReason === 'completed' && launch.id === 'agy') {
        const trailingErr = detectAgyTrailingExecutorError(joinedTurnText);
        if (trailingErr) {
          effectiveStopReason = 'error';
          diagParts.push(trailingErr);
        }
      }

      if (effectiveStopReason === 'error' && diagParts.length === 0) {
        diagParts.push(`ACP prompt ended with stopReason="${String(rawPeerStopReason)}"`);
      } else if (effectiveStopReason === 'max_turn_requests') {
        diagParts.push('ACP subagent reached its max_turn_requests budget.');
      } else if (effectiveStopReason === 'cancelled' && turnNoRejectOptionCancelled) {
        diagParts.push('ACP permission prompt offered no one-shot reject option; turn cancelled.');
      }
      if (turnCaptureTruncated) {
        diagParts.push(
          `ACP output exceeded the ${MAX_CAPTURED_TURN_TEXT_CHARS}-char capture cap (${totalTurnTextChars} chars streamed; retained first ${joinedTurnText.length} chars).`,
        );
      }
      return {
        stopReason: effectiveStopReason,
        finalText: text,
        ...(diagParts.length > 0 ? { diagnostic: diagParts.join(' ') } : {}),
      };
    };

    const handle: DriverSessionHandle = {
      nativeSessionId,
      resolvedRuntime: launch.runtime,
      targetId: launch.id,
      get effectivePermissionTier() {
        return currentTier;
      },
      get currentModel() {
        return currentModel;
      },
      get currentEffort() {
        return currentEffort;
      },
      capabilities: {
        steer: peerSupportsSteer,
        resume: true,
      },
      validateTierChange: (nextTier: PermissionTier) => {
        if (nextTier !== currentTier) {
          assertTierCompatible(nextTier, false);
        }
      },
      applySessionDefaults: async (patch) => {
        // Pre-validate known invariants before issuing mutating RPCs so deterministic failures reject cleanly
        if (patch.permissionTier !== undefined && patch.permissionTier !== currentTier) {
          assertTierCompatible(patch.permissionTier, false);
        }
        const modelChanging =
          patch.model !== undefined && patch.model !== null && patch.model !== currentModel;
        if (modelChanging) {
          if (!controls.modelConfigId && !controls.supportsLegacySetModel) {
            throw new Error(
              `ACP target "${launch.id}" does not advertise runtime model selection via configOptions or session/set_model.`,
            );
          }
          resolveAdvertisedModelValue(patch.model!, controls, launch.id);
        }
        if (
          !modelChanging &&
          patch.effort !== undefined &&
          patch.effort !== null &&
          patch.effort !== currentEffort &&
          controls.effortConfigId &&
          controls.effortChoices.length > 0 &&
          !controls.effortChoices.some((e) => e.id === patch.effort!.trim())
        ) {
          throw new Error(
            `Effort "${patch.effort.trim()}" is not advertised by ACP target "${launch.id}" for model "${currentModel ?? 'default'}" (available: ${controls.effortChoices
              .map((e) => e.id)
              .join(', ')}).`,
          );
        }

        if (patch.permissionTier !== undefined && patch.permissionTier !== currentTier) {
          await withTimeout(
            applyModeForTier(patch.permissionTier, false),
            CONTROL_RPC_TIMEOUT_MS,
            `ACP mode switch to "${patch.permissionTier}"`,
          );
        }
        if (patch.model !== undefined || patch.effort !== undefined) {
          await withTimeout(
            applyModelAndEffortTransactionally({
              model: patch.model,
              effort: patch.effort,
            }),
            CONTROL_RPC_TIMEOUT_MS,
            `ACP model/effort update on "${launch.id}"`,
          );
        }
      },
      startTurn: async (
        prompt: string,
        permissionTier: PermissionTier,
        signal: AbortSignal,
        turnOptions?: DriverTurnOptions,
      ): Promise<DriverTurnResult> => {
        totalTurnTextChars = 0;
        turnCaptureTruncated = false;
        turnNoRejectOptionCancelled = false;
        acpSegSeq = 0;
        currentAssistantSegId = undefined;
        currentThoughtSegId = undefined;
        assistantTextBySegId.clear();
        toolCallCache.clear();
        openNonDaemonToolIds.clear();
        daemonToolIds.clear();
        openParentToolIds.clear();
        openBackgroundChildren.clear();
        sawBackgroundChildInTurn = false;
        inPostPromptBackgroundPhase = false;
        awaitingParentWake = false;
        activeRetryUntilMs = 0;
        childStates.clear();
        subagentCalls.clear();
        pendingSubagentLaunches.length = 0;
        lastStreamActivityAt = Date.now();
        lastPostHoldActivityAt = lastStreamActivityAt;
        let aborted = false;
        let cancelSent = false;
        let rejectAbortRace: ((err: Error) => void) | undefined;

        const sendCancelOnce = (): void => {
          if (cancelSent) return;
          cancelSent = true;
          void agent
            .notify(methods.agent.session.cancel, { sessionId: nativeSessionId })
            .catch(() => {});
        };

        const onAbort = (): void => {
          aborted = true;
          sendCancelOnce();
          rejectAbortRace?.(new Error('ACP turn aborted by caller'));
        };
        const abortSignalPromise = new Promise<never>((_resolve, reject) => {
          rejectAbortRace = reject;
          if (signal.aborted) {
            reject(new Error('ACP turn aborted by caller'));
          }
        });
        abortSignalPromise.catch(() => {});

        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();

        const midTurnExitPromise = new Promise<never>((_resolve, reject) => {
          activeTurnExitRejecter = reject;
        });
        midTurnExitPromise.catch(() => {});

        let controlSyncPromise: Promise<void> | undefined;
        let promptPromise: Promise<{ stopReason?: AcpStopReason | string }> | undefined;

        try {
          if (
            permissionTier !== currentTier ||
            (turnOptions?.model && turnOptions.model !== currentModel) ||
            (turnOptions?.effort && turnOptions.effort !== currentEffort)
          ) {
            controlSyncPromise = (async () => {
              if (permissionTier !== currentTier) {
                await applyModeForTier(permissionTier, false);
              }
              await applyModelAndEffortTransactionally({
                ...(turnOptions?.model ? { model: turnOptions.model } : {}),
                ...(turnOptions?.effort ? { effort: turnOptions.effort } : {}),
              });
            })();
            controlSyncPromise.catch(() => {});
            await Promise.race([
              withTimeout(
                controlSyncPromise,
                CONTROL_RPC_TIMEOUT_MS,
                `ACP control sync ("${permissionTier}")`,
              ),
              abortSignalPromise,
              midTurnExitPromise,
            ]);
          }

          const promptBlocks: Array<
            | { readonly type: 'text'; readonly text: string }
            | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
          > = [{ type: 'text', text: prompt }];
          if (turnOptions?.attachments?.length) {
            const imageAttachments = turnOptions.attachments.filter((att) => att.kind === 'image');
            if (imageAttachments.length > 0) {
              if (peerSupportsImagePrompt) {
                for (const att of imageAttachments) {
                  if (att.dataBase64 && att.mimeType) {
                    promptBlocks.push({
                      type: 'image',
                      data: att.dataBase64,
                      mimeType: att.mimeType,
                    });
                  }
                }
              } else {
                sink.emit({
                  type: 'status_note',
                  tone: 'warn',
                  text: `ACP target "${launch.id}" does not advertise promptCapabilities.image; attached image(s) were provided via staged local file paths only.`,
                });
              }
            }
          }
          promptPromise = agent.request(methods.agent.session.prompt, {
            sessionId: nativeSessionId,
            prompt: promptBlocks,
          });
          promptPromise.catch(() => {});

          const promptRes = await Promise.race([
            promptPromise,
            abortSignalPromise,
            midTurnExitPromise,
          ]);

          const initialStop = aborted ? 'cancelled' : mapAcpStopReason(promptRes.stopReason);
          if (initialStop === 'completed' && launch.id === 'agy' && openNonDaemonToolIds.size > 0) {
            await waitForAgyDeferredTools(abortSignalPromise, midTurnExitPromise);
          }
          if (
            initialStop === 'completed' &&
            (openBackgroundChildren.size > 0 || (sawBackgroundChildInTurn && awaitingParentWake))
          ) {
            await waitForOutlivingBackgroundTurn(abortSignalPromise, midTurnExitPromise);
          }

          const finalized = finalizeTurnTextAndDiag(
            aborted ? 'cancelled' : initialStop,
            promptRes.stopReason,
          );
          return {
            stopReason: finalized.stopReason,
            finalText: finalized.finalText,
            ...(finalized.diagnostic ? { diagnostic: finalized.diagnostic } : {}),
          };
        } catch (err: unknown) {
          if (aborted || signal.aborted) {
            sendCancelOnce();
            const settlementPromise = promptPromise
              ? promptPromise.then(() => true).catch(() => true)
              : controlSyncPromise
                ? controlSyncPromise.then(() => true).catch(() => false)
                : Promise.resolve(true);

            const cancelGraceMs = this.options.cancelSettleGraceMs ?? CANCEL_SETTLE_GRACE_MS;
            const settledCleanly = await awaitCancelSettleOrDispose({
              turnSettlementPromise: settlementPromise,
              proc,
              graceMs: cancelGraceMs,
              onForceClose: () => {
                isClosingHandle = true;
                connection.close();
              },
            });

            if (!settledCleanly) {
              return {
                stopReason: 'cancelled',
                finalText: computeActiveTurnText(),
                handleClosed: true,
                diagnostic: `ACP target "${launch.id}" did not reach a clean state within ${cancelGraceMs}ms of cancellation; subprocess was terminated.`,
              };
            }
            return {
              stopReason: 'cancelled',
              finalText: computeActiveTurnText(),
            };
          }
          if (err && typeof err === 'object') {
            const explicitRpcRejection =
              typeof (err as { code?: unknown }).code === 'number' &&
              !isClosingHandle &&
              totalTurnTextChars === 0 &&
              assistantTextBySegId.size === 0 &&
              toolCallCache.size === 0;
            if (promptPromise === undefined || explicitRpcRejection) {
              (err as { promptDispatched?: boolean }).promptDispatched = false;
            }
          }
          throw err;
        } finally {
          totalTurnTextChars = 0;
          turnCaptureTruncated = false;
          currentAssistantSegId = undefined;
          currentThoughtSegId = undefined;
          assistantTextBySegId.clear();
          toolCallCache.clear();
          openNonDaemonToolIds.clear();
          openParentToolIds.clear();
          openBackgroundChildren.clear();
          sawBackgroundChildInTurn = false;
          inPostPromptBackgroundPhase = false;
          awaitingParentWake = false;
          activeRetryUntilMs = 0;
          childStates.clear();
          subagentCalls.clear();
          pendingSubagentLaunches.length = 0;
          activeTurnExitRejecter = undefined;
          signal.removeEventListener('abort', onAbort);
        }
      },
      ...(peerSupportsSteer
        ? {
            steerTurn: async (message: string) => {
              try {
                const rawRes = await withTimeout(
                  (
                    agent as unknown as {
                      request(method: string, params: unknown): Promise<unknown>;
                    }
                  ).request(SESSION_STEERING_METHOD, {
                    sessionId: nativeSessionId,
                    prompt: [{ type: 'text', text: message }],
                    _meta: {
                      steering: {
                        idleBehavior: 'promptRequired',
                      },
                    },
                  }),
                  CONTROL_RPC_TIMEOUT_MS,
                  'ACP _session/steering',
                );
                const resObj =
                  rawRes && typeof rawRes === 'object'
                    ? (rawRes as Record<string, unknown>)
                    : undefined;
                const outcome = typeof resObj?.outcome === 'string' ? resObj.outcome : 'injected';
                if (outcome === 'injected' || outcome === 'startedNewTurn') {
                  return { accepted: true };
                }
                if (outcome === 'promptRequired') {
                  if (inPostPromptBackgroundPhase) {
                    currentAssistantSegId = undefined;
                    currentThoughtSegId = undefined;
                    awaitingParentWake = true;
                    lastPostHoldActivityAt = Date.now();
                    notifyDeferredToolWaiters();
                    void agent
                      .request(methods.agent.session.prompt, {
                        sessionId: nativeSessionId,
                        prompt: [{ type: 'text', text: message }],
                      })
                      .catch(() => {});
                    return { accepted: true };
                  }
                  return {
                    accepted: false,
                    reason:
                      'ACP target reported no active turn running (outcome="promptRequired"); use send instead.',
                  };
                }
                return {
                  accepted: false,
                  reason: `ACP target rejected mid-turn steering (outcome="${outcome}").`,
                };
              } catch (err: unknown) {
                return {
                  accepted: false,
                  reason:
                    err instanceof Error
                      ? err.message
                      : 'ACP target rejected _session/steering request',
                };
              }
            },
          }
        : {}),
      interruptTurn: async () => {
        await withTimeout(
          agent.notify(methods.agent.session.cancel, { sessionId: nativeSessionId }),
          5_000,
          'ACP session/cancel',
        ).catch(() => {});
      },
      close: async () => {
        isClosingHandle = true;
        if (peerSupportsSessionClose && nativeSessionId) {
          await withTimeout(
            (
              agent as unknown as { request(method: string, params: unknown): Promise<unknown> }
            ).request(SESSION_CLOSE_METHOD, { sessionId: nativeSessionId }),
            SESSION_CLOSE_TIMEOUT_MS,
            'ACP session/close',
          ).catch(() => {});
        }
        connection.close();
        await proc.dispose();
      },
    };

    return handle;
  }
}

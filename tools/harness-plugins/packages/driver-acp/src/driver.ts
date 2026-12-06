import { homedir } from 'node:os';
import {
  client as createAcpClientApp,
  methods,
  PROTOCOL_VERSION,
  type ContentBlock as AcpContentBlock,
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
  type PendingActionOption,
  type PermissionTier,
  type ResolvedRuntime,
  type RuntimePreference,
  type SessionEventPayload,
  type StopReason,
  type SubagentDriver,
  type SubagentGlobalConfig,
  type TargetDescriptor,
  type TargetModelCatalog,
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

function extractTextFromContent(content: AcpContentBlock | undefined): string {
  if (!content) return '';
  if (content.type === 'text') return content.text;
  return '';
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

const MAX_ACP_TOOL_OUTPUT_CHARS = 4_096;

function extractToolCallOutputText(
  update: Record<string, unknown>,
  status: string,
  runtime: ResolvedRuntime,
  hostEnv: HostEnvironment,
): string | undefined {
  const parts: string[] = [];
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
      } else if (item.type === 'diff' && typeof item.path === 'string') {
        const displayPath = translatePathFromTarget(item.path, runtime, hostEnv);
        const lineCount =
          typeof item.newText === 'string' ? item.newText.split('\n').length : undefined;
        parts.push(
          lineCount !== undefined
            ? `Updated ${displayPath} (${lineCount} lines)`
            : `Updated ${displayPath}`,
        );
      }
    }
  }
  if (
    parts.length === 0 &&
    status === 'failed' &&
    update.rawOutput &&
    typeof update.rawOutput === 'object' &&
    typeof (update.rawOutput as { error?: unknown }).error === 'string'
  ) {
    const errText = (update.rawOutput as { error: string }).error.trim();
    if (errText) parts.push(errText);
  }
  if (parts.length === 0) return undefined;
  const joined = parts.join('\n').trim();
  if (!joined) return undefined;
  return appendCappedSurrogateSafe('', joined, MAX_ACP_TOOL_OUTPUT_CHARS).next;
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
}

interface AdvertisedModelChoice {
  readonly value: string;
  readonly name: string;
  readonly group?: string;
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
              for (const nested of c.options) {
                if (!nested || typeof nested !== 'object') continue;
                const n = nested as Record<string, unknown>;
                if (typeof n.value === 'string') {
                  parsedModels.push({
                    value: n.value,
                    name: typeof n.name === 'string' ? n.name : n.value,
                    ...(groupId ? { group: groupId } : {}),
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
    const group = c.group ?? (tuple ? tuple[0] : undefined);
    const label = tuple ? tuple[1] : c.name;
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
}

export class AcpSubagentDriver implements SubagentDriver {
  readonly driverId = 'acp';
  readonly supportsColdResume = true;
  private readonly hostEnv: HostEnvironment;

  constructor(private readonly options: AcpDriverOptions = {}) {
    this.hostEnv = options.hostEnv ?? detectHostEnvironment();
  }

  resolveOpenDefaults(
    config: SubagentGlobalConfig,
    targetId?: string,
  ): {
    readonly runtime?: RuntimePreference;
    readonly model?: string;
    readonly effort?: string;
  } {
    const effTarget = targetId ?? config.acp.defaultTarget;
    const td = effTarget ? config.acp.targetDefaults[effTarget] : undefined;
    return {
      runtime: config.acp.runtime,
      ...(td?.defaultModel ? { model: td.defaultModel } : {}),
      ...(td?.defaultEffort ? { effort: td.defaultEffort } : {}),
    };
  }

  async listTargets(
    cwd?: string,
    pluginDataDir?: string,
    callerEnv?: Readonly<Record<string, string>>,
  ): Promise<readonly TargetDescriptor[]> {
    return listAvailableAcpTargetsAsync({
      cwd,
      pluginDataDir,
      ...(callerEnv ? { callerEnv } : {}),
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

    const clientApp = createAcpClientApp({ name: 'hagency-subagent-acp-probe' });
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
      const controls = inspectSessionControls(created ?? {});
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

    let activeTurnText = '';
    let totalTurnTextChars = 0;
    let turnCaptureTruncated = false;
    let turnNoRejectOptionCancelled = false;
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
    const deferredTurnWaiters = new Set<() => void>();
    let lastStreamActivityAt = Date.now();

    const notifyDeferredToolWaiters = (): void => {
      for (const w of [...deferredTurnWaiters]) {
        w();
      }
    };

    const syncControlsFromPayload = (payload: unknown): void => {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
      controls = inspectSessionControls(payload as Record<string, unknown>, controls);
      if (controls.currentModelValue) {
        currentModel = controls.currentModelValue;
      }
      if (controls.currentEffortValue) {
        currentEffort = controls.currentEffortValue;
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
      toolCallCache.set(toolCallId, {
        title: patch.title ?? prev?.title,
        kind: patch.kind ?? prev?.kind,
        rawPaths: patch.rawPaths ?? prev?.rawPaths,
        slimInput: patch.slimInput ?? prev?.slimInput,
      });
    };

    const clientApp = createAcpClientApp({ name: 'hagency-subagent-acp' })
      .onNotification(methods.client.session.update, async ({ params }) => {
        try {
          lastStreamActivityAt = Date.now();
          const update = params.update as Record<string, unknown>;
          const kind = update.sessionUpdate;

          if (kind === 'config_option_update') {
            syncControlsFromPayload(update);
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
                if (prev?.type === 'thought_delta') {
                  turn.events[turn.events.length - 1] = {
                    type: 'thought_delta',
                    text: appendCappedSurrogateSafe(prev.text, text, 32_768).next,
                  };
                } else {
                  pushReplayEvent(turn, {
                    type: 'thought_delta',
                    text: appendCappedSurrogateSafe('', text, 32_768).next,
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
              if (status === 'completed' || status === 'failed') {
                replayToolCache.delete(toolCallId);
              } else if (toolCallId !== 'unknown') {
                replayToolCache.set(toolCallId, {
                  title: rawTitle ?? prevCached?.title,
                  kind: rawKind ?? prevCached?.kind,
                  rawPaths: rawPaths && rawPaths.length > 0 ? rawPaths : prevCached?.rawPaths,
                });
              }
              const mergedPaths =
                rawPaths && rawPaths.length > 0 ? rawPaths : (prevCached?.rawPaths ?? []);
              const displayLocations = mergedPaths.map((p) =>
                translatePathFromTarget(p, launch.runtime, this.hostEnv),
              );
              const outputSnapshot = extractToolCallOutputText(
                update,
                status,
                launch.runtime,
                this.hostEnv,
              );
              const nextPayload: SessionEventPayload = {
                type: 'tool_call',
                toolCallId,
                title: rawTitle ?? prevCached?.title ?? 'tool',
                ...(rawKind ?? prevCached?.kind ? { kind: rawKind ?? prevCached?.kind } : {}),
                status,
                ...(displayLocations.length > 0 ? { locations: displayLocations } : {}),
                ...(outputSnapshot ? { outputSnapshot } : {}),
              };
              const existingIdx =
                toolCallId !== 'unknown' ? turn.toolIndexByCallId.get(toolCallId) : undefined;
              const existingEv =
                existingIdx !== undefined ? turn.events[existingIdx] : undefined;
              if (existingIdx !== undefined && existingEv?.type === 'tool_call') {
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
                  ...(outputSnapshot !== undefined
                    ? { outputSnapshot }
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
            const retryNote = formatOpenCodeRetryNote(meta);
            if (retryNote) {
              sink.emit({ type: 'status_note', tone: 'warn', text: retryNote });
            }
            return;
          }

          if (kind === 'compaction_update') {
            if (update.status === 'in_progress') {
              sink.emit({
                type: 'status_note',
                tone: 'info',
                text: 'Compacting session context...',
              });
            } else if (update.status === 'failed' && typeof update.error === 'string' && update.error.trim()) {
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

          if (kind === 'agent_message_chunk') {
            const text = extractTextFromContent(update.content as AcpContentBlock | undefined);
            if (text) {
              totalTurnTextChars += text.length;
              activeTurnText = appendCappedSurrogateSafe(
                activeTurnText,
                text,
                MAX_CAPTURED_TURN_TEXT_CHARS,
              ).next;
              if (totalTurnTextChars > activeTurnText.length) {
                turnCaptureTruncated = true;
              }
              sink.emit({ type: 'text_delta', text });
            }
          } else if (kind === 'agent_thought_chunk') {
            const text = extractTextFromContent(update.content as AcpContentBlock | undefined);
            if (text) {
              sink.emit({ type: 'thought_delta', text });
            }
          } else if (kind === 'tool_call' || kind === 'tool_call_update') {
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

            const outputSnapshot = extractToolCallOutputText(
              update,
              status,
              launch.runtime,
              this.hostEnv,
            );

            if (status === 'completed' || status === 'failed') {
              const cachedBeforeDelete = toolCallCache.get(toolCallId);
              toolCallCache.delete(toolCallId);
              const displayLocations = (rawPaths ?? cachedBeforeDelete?.rawPaths ?? []).map((p) =>
                translatePathFromTarget(p, launch.runtime, this.hostEnv),
              );
              sink.emit({
                type: 'tool_call',
                toolCallId,
                title: rawTitle ?? cachedBeforeDelete?.title ?? 'tool',
                ...(rawKind ?? cachedBeforeDelete?.kind
                  ? { kind: rawKind ?? cachedBeforeDelete?.kind }
                  : {}),
                status,
                ...(displayLocations.length > 0 ? { locations: displayLocations } : {}),
                ...(outputSnapshot ? { outputSnapshot } : {}),
              });
              return;
            }

            const slimInput = compactRawInputForCache(update.rawInput);
            rememberToolCallContext(toolCallId, {
              ...(rawTitle ? { title: rawTitle } : {}),
              ...(rawKind ? { kind: rawKind } : {}),
              ...(rawPaths && rawPaths.length > 0 ? { rawPaths } : {}),
              ...(slimInput ? { slimInput } : {}),
            });

            const cached = toolCallCache.get(toolCallId);
            const displayLocations = (rawPaths ?? cached?.rawPaths ?? []).map((p) =>
              translatePathFromTarget(p, launch.runtime, this.hostEnv),
            );

            sink.emit({
              type: 'tool_call',
              toolCallId,
              title: rawTitle ?? cached?.title ?? 'tool',
              ...(rawKind ?? cached?.kind ? { kind: rawKind ?? cached?.kind } : {}),
              status,
              ...(displayLocations.length > 0 ? { locations: displayLocations } : {}),
              ...(outputSnapshot ? { outputSnapshot } : {}),
            });
          } else if (kind === 'plan' && Array.isArray(update.entries)) {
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
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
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
      })
      .onRequest(methods.client.elicitation.create, async ({ params }) => {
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
      });

    const stream = createTolerantAcpStream(proc.stdin, proc.stdout);
    const connection = clientApp.connect(stream);
    const agent = connection.agent;

    let nativeSessionId!: string;
    let peerSupportsSteer = false;
    let peerSupportsSessionClose = false;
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
          } as never,
          clientInfo: {
            name: 'hagency-subagent-acp',
            version: '0.1.0',
          },
        })) as unknown as Record<string, unknown>;

        peerSupportsSteer = detectPeerSteeringSupport(initRes);
        peerSupportsSessionClose = detectSessionCloseSupport(initRes);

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

    const finalizeTurnTextAndDiag = (
      baseStopReason: StopReason,
      rawPeerStopReason?: string,
    ): { stopReason: StopReason; finalText: string; diagnostic?: string } => {
      let effectiveStopReason = baseStopReason;
      const text = turnCaptureTruncated
        ? `${activeTurnText}\n\n[Output capture capped at ${activeTurnText.length} of ${totalTurnTextChars} chars]`
        : activeTurnText;
      const diagParts: string[] = [];

      if (effectiveStopReason === 'completed' && launch.id === 'agy') {
        const trailingErr = detectAgyTrailingExecutorError(activeTurnText);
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
          `ACP output exceeded the ${MAX_CAPTURED_TURN_TEXT_CHARS}-char capture cap (${totalTurnTextChars} chars streamed; retained first ${activeTurnText.length} chars).`,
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
        activeTurnText = '';
        totalTurnTextChars = 0;
        turnCaptureTruncated = false;
        turnNoRejectOptionCancelled = false;
        toolCallCache.clear();
        openNonDaemonToolIds.clear();
        daemonToolIds.clear();
        lastStreamActivityAt = Date.now();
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

          promptPromise = agent.request(methods.agent.session.prompt, {
            sessionId: nativeSessionId,
            prompt: [{ type: 'text', text: prompt }],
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

            const settledCleanly = await awaitCancelSettleOrDispose({
              turnSettlementPromise: settlementPromise,
              proc,
              graceMs: CANCEL_SETTLE_GRACE_MS,
              onForceClose: () => {
                isClosingHandle = true;
                connection.close();
              },
            });

            if (!settledCleanly) {
              return {
                stopReason: 'cancelled',
                finalText: activeTurnText,
                handleClosed: true,
                diagnostic: `ACP target "${launch.id}" did not reach a clean state within ${CANCEL_SETTLE_GRACE_MS}ms of cancellation; subprocess was terminated.`,
              };
            }
            return {
              stopReason: 'cancelled',
              finalText: activeTurnText,
            };
          }
          throw err;
        } finally {
          activeTurnText = '';
          totalTurnTextChars = 0;
          turnCaptureTruncated = false;
          toolCallCache.clear();
          openNonDaemonToolIds.clear();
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

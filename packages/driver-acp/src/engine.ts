import { homedir } from 'node:os';
import { isAbsolute, win32 } from 'node:path';
import {
  client as createAcpClientApp,
  methods,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';
import {
  detectHostEnvironment,
  HarnessExecutionError,
  isHarnessExecutionError,
  isWindowsPathMountInWsl,
  redactUnknownValue,
  resolveWindowsUserDirsAsync,
  spawnSupervisedProcess,
  translatePathForTargetAsync,
  type EffortOptionDescriptor,
  type ExecutionStage,
  type FailureDispatchState,
  type HarnessRuntimeCache,
  type HostEnvironment,
  type ModelOptionDescriptor,
  type ObservedRpcError,
  type ResolvedProgramInvocation,
  type SupervisedProcess,
  type TargetModelCatalog,
  type TokenUsage,
} from '@hagency/harness-core';
import {
  createTolerantAcpStream,
  extractValidatedPromptTokenUsage,
} from './ndjson-stream.js';

export type AcpMcpServerSpec =
  | {
      readonly transport: 'stdio';
      readonly name: string;
      readonly command: string;
      readonly args?: readonly string[];
      readonly env?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    }
  | {
      readonly transport: 'http';
      readonly name: string;
      readonly url: string;
      readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    };

export interface AcpSelectionRequest {
  readonly mode?: string;
  readonly model?: string;
  readonly thoughtLevel?: string;
}

export interface AcpConfirmedSelection {
  readonly sessionId: string;
  readonly agentInfo: { readonly name?: string; readonly version?: string };
  readonly capabilities: {
    readonly loadSession: boolean;
    readonly deleteSession: boolean;
    readonly closeSession: boolean;
  };
  readonly mode?: string;
  readonly modelRawValue: string;
  readonly thoughtLevel?: string;
}

export interface AcpNotificationAudit {
  readonly usageUpdates: readonly Record<string, unknown>[];
  readonly events: readonly Record<string, unknown>[];
  readonly omitted: { readonly usage: number; readonly events: number };
}

export interface AdvertisedModelChoice {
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
  readonly rawConfigOptions: readonly Record<string, unknown>[];
}

const SESSION_CLOSE_METHOD = 'session/close';
const SESSION_DELETE_METHOD = 'session/delete';
const SESSION_SET_MODEL_METHOD = 'session/set_model';
const MAX_NOTIFICATION_ITEMS = 128;
const MAX_NOTIFICATION_BYTES = 65_536;

export class BoundedRedactedNotificationChannel {
  readonly values: Record<string, unknown>[] = [];
  omitted = 0;
  private bytes = 0;
  private readonly sizes: number[] = [];

  constructor(private readonly redactionSecrets?: readonly string[]) {}

  add(rawValue: Record<string, unknown>): void {
    const scrubbed = redactUnknownValue(rawValue, this.redactionSecrets) as Record<
      string,
      unknown
    >;
    const size = Buffer.byteLength(JSON.stringify(scrubbed), 'utf8');
    if (size > MAX_NOTIFICATION_BYTES) {
      this.omitted += 1;
      return;
    }
    this.values.push(scrubbed);
    this.sizes.push(size);
    this.bytes += size;
    while (this.bytes > MAX_NOTIFICATION_BYTES || this.values.length > MAX_NOTIFICATION_ITEMS) {
      this.bytes -= this.sizes.shift()!;
      this.values.shift();
      this.omitted += 1;
    }
  }
}

export function serializeAcpMcpServers(
  servers: readonly AcpMcpServerSpec[] | undefined,
): ReadonlyArray<Record<string, unknown>> {
  if (!servers || servers.length === 0) return [];
  const seenServerNames = new Set<string>();
  return servers.map((server) => {
    const serverName = server.name.trim();
    if (!serverName) {
      throw new Error('ACP MCP server name must be non-empty');
    }
    if (seenServerNames.has(serverName)) {
      throw new Error(`Duplicate ACP MCP server name: "${serverName}"`);
    }
    seenServerNames.add(serverName);

    if (server.transport === 'stdio') {
      const cmd = server.command.trim();
      if (!cmd || (!isAbsolute(cmd) && !win32.isAbsolute(cmd))) {
        throw new Error(
          `ACP stdio MCP server "${serverName}" command must be an absolute path: "${server.command}"`,
        );
      }
      const seenEnvNames = new Set<string>();
      const env = (server.env ?? []).map((entry) => {
        if (!entry.name || seenEnvNames.has(entry.name)) {
          throw new Error(
            `ACP stdio MCP server "${serverName}" has empty or duplicate env key "${entry.name}"`,
          );
        }
        seenEnvNames.add(entry.name);
        return { name: entry.name, value: entry.value };
      });
      return {
        name: serverName,
        command: cmd,
        args: [...(server.args ?? [])],
        env,
      };
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(server.url);
    } catch {
      throw new Error(`ACP HTTP MCP server "${serverName}" has invalid URL: "${server.url}"`);
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(
        `ACP HTTP MCP server "${serverName}" must use http: or https: URL: "${server.url}"`,
      );
    }
    const seenHeaders = new Set<string>();
    const headers = (server.headers ?? []).map((entry) => {
      const lower = entry.name.trim().toLowerCase();
      if (!lower || seenHeaders.has(lower)) {
        throw new Error(
          `ACP HTTP MCP server "${serverName}" has empty or duplicate header "${entry.name}"`,
        );
      }
      seenHeaders.add(lower);
      return { name: entry.name, value: entry.value };
    });
    return {
      type: 'http',
      name: serverName,
      url: server.url,
      headers,
    };
  });
}

export function detectSessionCloseSupport(initRes: Record<string, unknown> | undefined): boolean {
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

export function detectSessionDeleteSupport(initRes: Record<string, unknown> | undefined): boolean {
  const agentCaps =
    initRes?.agentCapabilities && typeof initRes.agentCapabilities === 'object'
      ? (initRes.agentCapabilities as Record<string, unknown>)
      : undefined;
  const sessionCaps =
    agentCaps?.sessionCapabilities && typeof agentCaps.sessionCapabilities === 'object'
      ? (agentCaps.sessionCapabilities as Record<string, unknown>)
      : undefined;
  return Boolean(sessionCaps?.delete);
}

export function detectLoadSessionSupport(initRes: Record<string, unknown> | undefined): boolean {
  const agentCaps =
    initRes?.agentCapabilities && typeof initRes.agentCapabilities === 'object'
      ? (initRes.agentCapabilities as Record<string, unknown>)
      : undefined;
  return agentCaps?.loadSession === true;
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
  let rawConfigOptions: readonly Record<string, unknown>[] =
    previous?.rawConfigOptions ?? [];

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
  if (typeof responseOrUpdate.currentModeId === 'string') {
    currentModeId = responseOrUpdate.currentModeId;
  }

  if (hasConfigOptions) {
    rawConfigOptions = (responseOrUpdate.configOptions as unknown[]).filter(
      (x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)),
    );
    const parsedModes = new Set<string>();
    const parsedModels: AdvertisedModelChoice[] = [];
    const parsedEfforts: EffortOptionDescriptor[] = [];
    let sawModeOpt = false;
    let sawModelOpt = false;
    let sawEffortOpt = false;

    for (const opt of rawConfigOptions) {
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
    rawConfigOptions,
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

function flattenConfigOptionValues(option: Record<string, unknown> | undefined): string[] {
  if (!option || option.type !== 'select' || !Array.isArray(option.options)) return [];
  const out: string[] = [];
  for (const entry of option.options) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    if (Array.isArray(rec.options)) {
      for (const sub of rec.options) {
        if (sub && typeof sub === 'object' && typeof (sub as { value?: unknown }).value === 'string') {
          out.push((sub as { value: string }).value);
        }
      }
    } else if (typeof rec.value === 'string') {
      out.push(rec.value);
    }
  }
  return out;
}

export interface AcpSelectionVerifierInput {
  readonly agent: {
    request(method: string, params: unknown, opts?: { cancellationSignal?: AbortSignal }): Promise<unknown>;
  };
  readonly sessionId: string;
  readonly targetCwd: string;
  readonly wireMcpServers: ReadonlyArray<Record<string, unknown>>;
  readonly targetLabel: string;
  readonly agentInfo: { readonly name?: string; readonly version?: string };
  readonly capabilities: {
    readonly loadSession: boolean;
    readonly deleteSession: boolean;
    readonly closeSession: boolean;
  };
  readonly initialControls: DiscoveredSessionControls;
  readonly selection: AcpSelectionRequest;
  readonly strict: boolean;
  readonly allowAgyCombinedModelEffortFallback?: boolean;
  readonly signal?: AbortSignal;
  onControlsUpdated?(controls: DiscoveredSessionControls): void;
  onStageChanged?(stage: ExecutionStage): void;
}

export interface AcpVerifiedSelectionState {
  readonly controls: DiscoveredSessionControls;
  readonly confirmed: AcpConfirmedSelection;
  readonly requestedByConfigId: ReadonlyMap<string, string>;
}

/**
 * Single shared ACP selection applier & readback verifier used by BOTH interactive
 * `AcpSubagentDriver.openSession` / `applyModelAndEffortTransactionally` AND fixed-task
 * `probeAcpTarget` / `runAcpFixedTask`.
 */
export async function applyAndVerifyAcpSelections(
  input: AcpSelectionVerifierInput,
): Promise<AcpVerifiedSelectionState> {
  let controls = input.initialControls;
  const requestedByConfigId = new Map<string, string>();
  const reqOpts = input.signal ? { cancellationSignal: input.signal } : undefined;
  const syncControls = (payload: unknown): void => {
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      controls = inspectSessionControls(payload as Record<string, unknown>, controls);
      input.onControlsUpdated?.(controls);
    }
  };

  const setConfigOpt = async (
    categoryLabel: string,
    configId: string,
    value: string,
    verifyImmediate: boolean,
  ): Promise<void> => {
    input.onStageChanged?.('select_options');
    const changed = await input.agent.request(
      methods.agent.session.setConfigOption,
      {
        sessionId: input.sessionId,
        configId,
        value,
      },
      reqOpts,
    );
    requestedByConfigId.set(configId, value);
    syncControls(changed);
    if (verifyImmediate) {
      const opt = controls.rawConfigOptions.find((o) => o.id === configId);
      if (!opt || opt.currentValue !== value) {
        throw new Error(`Agent did not select the configured ${categoryLabel}`);
      }
    }
  };

  // 1. Mode selection
  if (input.selection.mode !== undefined) {
    if (input.strict) {
      const modeOpt = controls.rawConfigOptions.find((o) => o.category === 'mode');
      const allowed = flattenConfigOptionValues(modeOpt);
      if (!modeOpt || typeof modeOpt.id !== 'string' || !allowed.includes(input.selection.mode)) {
        throw new Error(
          `Configured mode is unsupported by ${input.targetLabel}: ${input.selection.mode}`,
        );
      }
      await setConfigOpt(
        'mode',
        modeOpt.id,
        input.selection.mode,
        input.agentInfo.name !== 'OpenCode',
      );
    } else if (controls.modeConfigId) {
      await setConfigOpt('mode', controls.modeConfigId, input.selection.mode, false);
    } else {
      input.onStageChanged?.('select_options');
      const res = await input.agent.request(
        methods.agent.session.setMode,
        {
          sessionId: input.sessionId,
          modeId: input.selection.mode,
        },
        reqOpts,
      );
      syncControls(res);
    }
  }

  // 2. Model selection
  if (input.selection.model !== undefined) {
    if (input.strict) {
      const modelOpt = controls.rawConfigOptions.find((o) => o.category === 'model');
      const allowed = flattenConfigOptionValues(modelOpt);
      if (!modelOpt || typeof modelOpt.id !== 'string' || !allowed.includes(input.selection.model)) {
        throw new Error(
          `Configured model is unsupported by ${input.targetLabel}: ${input.selection.model}`,
        );
      }
      await setConfigOpt(
        'model',
        modelOpt.id,
        input.selection.model,
        input.agentInfo.name !== 'OpenCode',
      );
    } else if (input.selection.model !== controls.currentModelValue) {
      if (!controls.modelConfigId && !controls.supportsLegacySetModel) {
        throw new Error(
          `ACP target "${input.targetLabel}" does not advertise runtime model selection via configOptions or session/set_model.`,
        );
      }
      const resolvedModelValue = resolveAdvertisedModelValue(
        input.selection.model,
        controls,
        input.targetLabel,
      );
      if (controls.modelConfigId) {
        await setConfigOpt('model', controls.modelConfigId, resolvedModelValue, false);
      } else {
        input.onStageChanged?.('select_options');
        const res = await input.agent.request(
          SESSION_SET_MODEL_METHOD,
          {
            sessionId: input.sessionId,
            modelId: resolvedModelValue,
          },
          reqOpts,
        );
        syncControls(res);
      }
    }
  }

  // 3. Thought level / effort selection
  if (input.selection.thoughtLevel !== undefined) {
    const desiredEffort = input.selection.thoughtLevel.trim();
    if (input.strict) {
      const effortOpt = controls.rawConfigOptions.find((o) => o.category === 'thought_level');
      const allowed = flattenConfigOptionValues(effortOpt);
      if (!effortOpt || typeof effortOpt.id !== 'string' || !allowed.includes(desiredEffort)) {
        throw new Error(
          `Configured thought_level is unsupported by ${input.targetLabel}: ${desiredEffort}`,
        );
      }
      await setConfigOpt(
        'thought_level',
        effortOpt.id,
        desiredEffort,
        input.agentInfo.name !== 'OpenCode',
      );
    } else if (desiredEffort !== controls.currentEffortValue) {
      if (controls.effortConfigId) {
        if (
          controls.effortChoices.length > 0 &&
          !controls.effortChoices.some((e) => e.id === desiredEffort)
        ) {
          throw new Error(
            `Effort "${desiredEffort}" is not advertised by ACP target "${input.targetLabel}" for model "${controls.currentModelValue ?? 'default'}" (available: ${controls.effortChoices
              .map((e) => e.id)
              .join(', ')}).`,
          );
        }
        await setConfigOpt('thought_level', controls.effortConfigId, desiredEffort, false);
      } else if (input.allowAgyCombinedModelEffortFallback && controls.modelConfigId) {
        const baseFamily = (controls.currentModelValue ?? '').split(':')[0] ?? '';
        const combinedCandidate = baseFamily ? `${baseFamily}:${desiredEffort}` : '';
        if (
          combinedCandidate &&
          controls.modelChoices.some((c) => c.value === combinedCandidate)
        ) {
          await setConfigOpt('model', controls.modelConfigId, combinedCandidate, false);
        }
      }
    }
  }

  // 4. Persisted readback verification for strict mode
  if (input.strict) {
    if (input.agentInfo.name === 'OpenCode' && input.capabilities.loadSession) {
      input.onStageChanged?.('verify_selection');
      const loaded = await input.agent.request(
        methods.agent.session.load,
        {
          sessionId: input.sessionId,
          cwd: input.targetCwd,
          mcpServers: input.wireMcpServers,
        },
        reqOpts,
      );
      syncControls(loaded);
    }
    input.onStageChanged?.('verify_selection');
    const confirmed = verifyStrictControlsSnapshot(
      input.sessionId,
      input.agentInfo,
      input.capabilities,
      controls,
      requestedByConfigId,
      input.selection.mode,
    );
    return { controls, confirmed, requestedByConfigId };
  }

  return {
    controls,
    confirmed: {
      sessionId: input.sessionId,
      agentInfo: input.agentInfo,
      capabilities: input.capabilities,
      ...(controls.currentModeId ? { mode: controls.currentModeId } : {}),
      modelRawValue: controls.currentModelValue ?? input.selection.model ?? '',
      ...(controls.currentEffortValue
        ? { thoughtLevel: controls.currentEffortValue }
        : input.selection.thoughtLevel
          ? { thoughtLevel: input.selection.thoughtLevel }
          : {}),
    },
    requestedByConfigId,
  };
}

export function verifyStrictControlsSnapshot(
  sessionId: string,
  agentInfo: { readonly name?: string; readonly version?: string },
  capabilities: {
    readonly loadSession: boolean;
    readonly deleteSession: boolean;
    readonly closeSession: boolean;
  },
  controls: DiscoveredSessionControls,
  requestedByConfigId: ReadonlyMap<string, string>,
  expectedMode?: string,
): AcpConfirmedSelection {
  for (const [configId, expectedValue] of requestedByConfigId.entries()) {
    const actual = controls.rawConfigOptions.find((o) => o.id === configId)?.currentValue;
    if (actual !== expectedValue) {
      throw new Error(
        `Agent did not select the configured ${configId}: requested ${expectedValue}; reported ${String(actual)}`,
      );
    }
  }

  const modelOpt = controls.rawConfigOptions.find((o) => o.category === 'model');
  const modelValues = flattenConfigOptionValues(modelOpt);
  if (
    !modelOpt ||
    modelOpt.type !== 'select' ||
    typeof modelOpt.currentValue !== 'string' ||
    !modelValues.includes(modelOpt.currentValue)
  ) {
    throw new Error('Agent did not advertise its selected model');
  }

  const effortOpt = controls.rawConfigOptions.find((o) => o.category === 'thought_level');
  if (effortOpt) {
    const effortValues = flattenConfigOptionValues(effortOpt);
    if (
      effortOpt.type !== 'select' ||
      typeof effortOpt.currentValue !== 'string' ||
      !effortValues.includes(effortOpt.currentValue)
    ) {
      throw new Error('Agent did not advertise its selected effort');
    }
  }

  const modeOpt = controls.rawConfigOptions.find((o) => o.category === 'mode');
  const modeVal =
    controls.currentModeId ??
    (modeOpt && typeof modeOpt.currentValue === 'string' ? modeOpt.currentValue : undefined);
  if (expectedMode !== undefined && modeVal !== expectedMode) {
    throw new Error(
      `Agent did not select the configured mode: requested ${expectedMode}; reported ${String(modeVal)}`,
    );
  }
  const effortVal =
    effortOpt && typeof effortOpt.currentValue === 'string' ? effortOpt.currentValue : undefined;

  return {
    sessionId,
    agentInfo,
    capabilities,
    ...(modeVal ? { mode: modeVal } : {}),
    modelRawValue: modelOpt.currentValue,
    ...(effortVal !== undefined ? { thoughtLevel: effortVal } : {}),
  };
}

function extractAcpTextChunk(rawContent: unknown): string {
  if (typeof rawContent === 'string') return rawContent;
  if (Array.isArray(rawContent)) {
    return rawContent.map(extractAcpTextChunk).join('');
  }
  if (!rawContent || typeof rawContent !== 'object') return '';
  const b = rawContent as Record<string, unknown>;
  if (typeof b.text === 'string') return b.text;
  return '';
}

function extractRpcErrorMetadata(err: unknown): {
  readonly rpcError?: ObservedRpcError;
  readonly httpStatus?: number;
  readonly retryAt?: string;
} {
  if (!err || typeof err !== 'object') return {};
  const obj = err as Record<string, unknown>;
  if (typeof obj.code !== 'number' || !Number.isFinite(obj.code)) {
    return {};
  }
  const message = typeof obj.message === 'string' ? obj.message : String(err);
  const data = obj.data;
  const dataObj =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : undefined;
  const httpStatus =
    typeof dataObj?.status === 'number' && Number.isFinite(dataObj.status)
      ? dataObj.status
      : undefined;
  const retryAt =
    typeof dataObj?.retryAt === 'string' && dataObj.retryAt.length > 0
      ? dataObj.retryAt
      : undefined;

  return {
    rpcError: {
      code: obj.code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(retryAt !== undefined ? { retryAt } : {}),
  };
}

export async function resolveSpawnWorkingDirs(options: {
  readonly cwd: string;
  readonly targetRuntime: ResolvedProgramInvocation['targetRuntime'];
  readonly hostEnv: HostEnvironment;
  readonly cache?: HarnessRuntimeCache;
}): Promise<{ readonly spawnCwd: string; readonly targetCwd: string }> {
  const targetCwd = await translatePathForTargetAsync(
    options.cwd,
    options.targetRuntime,
    options.hostEnv,
  );
  let spawnCwd = options.cwd;
  if (
    options.hostEnv.isWsl &&
    options.targetRuntime === 'windows' &&
    !isWindowsPathMountInWsl(options.cwd, options.hostEnv.windowsMountRoot)
  ) {
    const winUserDirs = await resolveWindowsUserDirsAsync(options.hostEnv, options.cache);
    spawnCwd = winUserDirs[0] ?? homedir();
  }
  return { spawnCwd, targetCwd };
}

export interface HermeticEngineRunOptions {
  readonly mode: 'probe' | 'fixed_task';
  readonly invocation: ResolvedProgramInvocation;
  readonly cwd: string;
  readonly expectedAgentName?: string;
  readonly targetLabel?: string;
  readonly selection: AcpSelectionRequest;
  readonly deadlineAtMs: number;
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly mcpServers?: readonly AcpMcpServerSpec[];
  readonly prompt?: string;
  readonly awaitReady?: (confirmed: AcpConfirmedSelection, signal: AbortSignal) => Promise<void>;
  readonly cache?: HarnessRuntimeCache;
  readonly ledgerDir?: string;
  readonly hostEnv?: HostEnvironment;
  readonly signal?: AbortSignal;
}

export interface HermeticEngineRunOutput {
  readonly confirmedSelection: AcpConfirmedSelection;
  readonly stopReason?: string;
  readonly finalText?: string;
  readonly tokenUsage?: TokenUsage;
  readonly notifications: AcpNotificationAudit;
}

/**
 * Shared hermetic session runner powering `probeAcpTarget` and `runAcpFixedTask`
 * on top of the unified selection/stream/process engine.
 */
export async function executeHermeticAcpEngine(
  options: HermeticEngineRunOptions,
): Promise<HermeticEngineRunOutput> {
  if (options.signal?.aborted) {
    throw options.signal.reason;
  }

  const hostEnv = options.hostEnv ?? detectHostEnvironment();
  const wireMcpServers = serializeAcpMcpServers(options.mcpServers);
  const remainingInitialMs = options.deadlineAtMs - Date.now();
  if (remainingInitialMs <= 0) {
    throw new HarnessExecutionError({
      message: 'ACP deadline expired before spawn',
      stage: 'spawn',
      dispatchState: 'not_sent',
      handleState: 'closed',
      timedOut: true,
      redactionSecrets: options.invocation.redactionSecrets,
    });
  }

  const { spawnCwd, targetCwd } = await resolveSpawnWorkingDirs({
    cwd: options.cwd,
    targetRuntime: options.invocation.targetRuntime,
    hostEnv,
    ...(options.cache ? { cache: options.cache } : {}),
  });

  if (options.signal?.aborted) {
    throw options.signal.reason;
  }

  let proc: SupervisedProcess;
  try {
    proc = spawnSupervisedProcess({
      invocation: options.invocation,
      args: [],
      cwd: spawnCwd,
      ...(options.ledgerDir ? { ledgerDir: options.ledgerDir } : {}),
      hostEnv,
      ...(options.cache ? { cache: options.cache } : {}),
    });
  } catch (spawnErr) {
    if (options.signal?.aborted) {
      throw options.signal.reason;
    }
    throw new HarnessExecutionError({
      message: spawnErr instanceof Error ? spawnErr.message : String(spawnErr),
      stage: 'spawn',
      dispatchState: 'not_sent',
      handleState: 'closed',
      redactionSecrets: options.invocation.redactionSecrets,
      cause: spawnErr,
    });
  }

  const usageChannel = new BoundedRedactedNotificationChannel(
    options.invocation.redactionSecrets,
  );
  const eventsChannel = new BoundedRedactedNotificationChannel(
    options.invocation.redactionSecrets,
  );

  let controls = inspectSessionControls({});
  let sawConfigDriftDuringWait = false;
  let inAwaitReady = false;
  let sawPromptSideEffect = false;
  const assistantChunks: string[] = [];
  let replacedAssistantText: string | undefined;

  const clientName = options.clientInfo?.name ?? 'hagency-driver-acp';
  const clientVersion = options.clientInfo?.version ?? '0.1.0';

  const clientApp = createAcpClientApp({ name: clientName })
    .onRequest(methods.client.session.requestPermission, async () => ({
      outcome: { outcome: 'cancelled' },
    }))
    .onRequest(methods.client.elicitation.create, async () => ({ action: 'cancel' }) as never)
    .onNotification(methods.client.session.update, async ({ params }) => {
      try {
        const update = params.update as Record<string, unknown>;
        const kind = update?.sessionUpdate;
        if (kind === 'usage_update') {
          usageChannel.add(update);
          return;
        }
        if (
          kind === 'tool_call' ||
          kind === 'tool_call_update' ||
          kind === 'config_option_update' ||
          kind === 'config_options_update' ||
          kind === 'current_mode_update'
        ) {
          eventsChannel.add(update);
        }
        if (
          kind === 'config_option_update' ||
          kind === 'config_options_update' ||
          kind === 'current_mode_update'
        ) {
          controls = inspectSessionControls(update, controls);
          if (inAwaitReady) {
            sawConfigDriftDuringWait = true;
          }
          return;
        }
        if (kind === 'tool_call' || kind === 'tool_call_update') {
          sawPromptSideEffect = true;
          return;
        }
        if (kind === 'agent_message_chunk' || kind === 'session_message_chunk') {
          const txt = extractAcpTextChunk(update.content ?? update.text);
          if (txt.length > 0) {
            sawPromptSideEffect = true;
            assistantChunks.push(txt);
          }
          return;
        }
        if (kind === 'agent_message' || kind === 'session_message') {
          const txt = extractAcpTextChunk(update.content ?? update.text);
          if (txt.length > 0) {
            sawPromptSideEffect = true;
            replacedAssistantText = txt;
          }
        }
      } catch {
        // Never crash on malformed notification payloads
      }
    });

  const stream = createTolerantAcpStream(proc.stdin, proc.stdout);
  const connection = clientApp.connect(stream);
  const agent = connection.agent as unknown as {
    request(
      method: string,
      params: unknown,
      opts?: { cancellationSignal?: AbortSignal },
    ): Promise<unknown>;
  };

  let stage: ExecutionStage = 'initialize';
  let promptDispatchedToWire = false;
  let deadlineFired = false;
  let childExitedUnexpectedly = false;
  let sessionId: string | undefined;
  let capabilities = {
    loadSession: false,
    deleteSession: false,
    closeSession: false,
  };
  let tokenUsage: TokenUsage | undefined;

  const deadlineController = new AbortController();
  const combinedSignals: AbortSignal[] = [
    deadlineController.signal,
    ...(options.signal ? [options.signal] : []),
  ];
  const combinedSignal = AbortSignal.any(combinedSignals);

  const remainingMs = Math.max(1, options.deadlineAtMs - Date.now());
  const deadlineTimer = setTimeout(() => {
    deadlineFired = true;
    const timeoutErr = new Error('ACP task timed out');
    deadlineController.abort(timeoutErr);
    connection.close();
  }, remainingMs);

  const onExternalAbort = (): void => {
    connection.close();
  };
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  let closingTeardown = false;
  proc.exited
    .then(() => {
      if (!closingTeardown) {
        childExitedUnexpectedly = true;
        connection.close();
      }
    })
    .catch((err) => {
      if (!closingTeardown) {
        childExitedUnexpectedly = true;
        connection.close();
      }
      return err;
    });

  try {
    if (options.signal?.aborted) {
      throw options.signal.reason;
    }

    const initRaw = (await agent.request(
      methods.agent.initialize,
      {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: clientName, version: clientVersion },
      },
      { cancellationSignal: combinedSignal },
    )) as Record<string, unknown>;

    const rawAgentInfo =
      initRaw?.agentInfo && typeof initRaw.agentInfo === 'object'
        ? (initRaw.agentInfo as Record<string, unknown>)
        : undefined;
    const agentInfo = {
      ...(typeof rawAgentInfo?.name === 'string' ? { name: rawAgentInfo.name } : {}),
      ...(typeof rawAgentInfo?.version === 'string' ? { version: rawAgentInfo.version } : {}),
    };

    if (
      options.expectedAgentName !== undefined &&
      agentInfo.name !== options.expectedAgentName
    ) {
      throw new Error(
        `Expected ACP agent "${options.expectedAgentName}", received "${agentInfo.name ?? 'unknown'}"`,
      );
    }

    capabilities = {
      loadSession: detectLoadSessionSupport(initRaw),
      deleteSession: detectSessionDeleteSupport(initRaw),
      closeSession: detectSessionCloseSupport(initRaw),
    };

    stage = 'create_session';
    const created = (await agent.request(
      methods.agent.session.new,
      {
        cwd: targetCwd,
        mcpServers: wireMcpServers,
      },
      { cancellationSignal: combinedSignal },
    )) as Record<string, unknown>;

    if (!created || typeof created.sessionId !== 'string' || !created.sessionId) {
      throw new Error('ACP session/new did not return a valid sessionId');
    }
    sessionId = created.sessionId;
    controls = inspectSessionControls(created, controls);

    const targetLabel = options.targetLabel ?? agentInfo.name ?? 'acp';
    const verified = await applyAndVerifyAcpSelections({
      agent,
      sessionId,
      targetCwd,
      wireMcpServers,
      targetLabel,
      agentInfo,
      capabilities,
      initialControls: controls,
      selection: options.selection,
      strict: true,
      signal: combinedSignal,
      onControlsUpdated: (next) => {
        controls = next;
      },
      onStageChanged: (nextStage) => {
        stage = nextStage;
      },
    });
    controls = verified.controls;
    let confirmed = verified.confirmed;

    if (options.mode === 'probe') {
      if (options.signal?.aborted) {
        throw options.signal.reason;
      }
      return {
        confirmedSelection: confirmed,
        notifications: {
          usageUpdates: usageChannel.values,
          events: eventsChannel.values,
          omitted: { usage: usageChannel.omitted, events: eventsChannel.omitted },
        },
      };
    }

    if (options.awaitReady) {
      stage = 'await_ready';
      inAwaitReady = true;
      let cleanupWaitRace: (() => void) | undefined;
      const waitInterrupt = new Promise<never>((_, reject) => {
        if (combinedSignal.aborted) {
          reject(combinedSignal.reason ?? new Error('ACP task aborted'));
          return;
        }
        if (childExitedUnexpectedly) {
          reject(new Error('ACP agent exited unexpectedly while awaiting readiness'));
          return;
        }
        const onAbort = (): void => {
          reject(combinedSignal.reason ?? new Error('ACP task aborted'));
        };
        combinedSignal.addEventListener('abort', onAbort, { once: true });
        cleanupWaitRace = () => combinedSignal.removeEventListener('abort', onAbort);
        void proc.exited.then(
          (res) => {
            if (!closingTeardown) {
              childExitedUnexpectedly = true;
              reject(
                new Error(
                  `ACP agent exited while awaiting readiness (code=${String(res.exitCode)}, signal=${String(res.signal)})`,
                ),
              );
            }
          },
          (exitErr) => {
            if (!closingTeardown) {
              childExitedUnexpectedly = true;
              reject(exitErr instanceof Error ? exitErr : new Error(String(exitErr)));
            }
          },
        );
      });
      try {
        await Promise.race([options.awaitReady(confirmed, combinedSignal), waitInterrupt]);
      } finally {
        cleanupWaitRace?.();
        inAwaitReady = false;
      }
      if (sawConfigDriftDuringWait) {
        stage = 'verify_selection';
        confirmed = verifyStrictControlsSnapshot(
          sessionId,
          agentInfo,
          capabilities,
          controls,
          verified.requestedByConfigId,
          options.selection.mode,
        );
      }
    }

    if (options.signal?.aborted) {
      throw options.signal.reason;
    }
    if (combinedSignal.aborted) {
      throw combinedSignal.reason ?? new Error('ACP task timed out');
    }
    if (childExitedUnexpectedly || proc.stdin.destroyed || !proc.stdin.writable) {
      throw new Error('ACP agent exited before prompt could be dispatched');
    }

    stage = 'prompt';
    promptDispatchedToWire = true;
    const promptRes = (await agent.request(
      methods.agent.session.prompt,
      {
        sessionId,
        prompt: [{ type: 'text', text: options.prompt ?? '' }],
      },
      { cancellationSignal: combinedSignal },
    )) as Record<string, unknown>;

    tokenUsage = extractValidatedPromptTokenUsage(promptRes);
    const stopReason =
      typeof promptRes?.stopReason === 'string' ? promptRes.stopReason : 'unknown';
    const finalText = replacedAssistantText ?? assistantChunks.join('');

    return {
      confirmedSelection: confirmed,
      stopReason,
      finalText,
      ...(tokenUsage ? { tokenUsage } : {}),
      notifications: {
        usageUpdates: usageChannel.values,
        events: eventsChannel.values,
        omitted: { usage: usageChannel.omitted, events: eventsChannel.omitted },
      },
    };
  } catch (err: unknown) {
    // Wait briefly for stderr flush if child exited unexpectedly before external abort
    if (!options.signal?.aborted && childExitedUnexpectedly) {
      await Promise.race([
        proc.exited.catch(() => undefined),
        new Promise<void>((r) => setTimeout(r, 150)),
      ]);
    }

    if (options.signal?.aborted) {
      closingTeardown = true;
      connection.close();
      await proc.dispose({ fast: true }).catch(() => {});
      throw options.signal.reason;
    }

    if (isHarnessExecutionError(err)) {
      if (!err.usageUpdates && usageChannel.values.length > 0) {
        throw new HarnessExecutionError({
          message: err.message,
          stage: err.stage,
          dispatchState: err.dispatchState,
          handleState: err.handleState,
          timedOut: err.timedOut,
          ...(err.rpcError ? { rpcError: err.rpcError } : {}),
          ...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}),
          ...(err.retryAt ? { retryAt: err.retryAt } : {}),
          ...(err.stderrTail ? { stderrTail: err.stderrTail } : {}),
          ...(err.tokenUsage ? { tokenUsage: err.tokenUsage } : {}),
          usageUpdates: [...usageChannel.values],
          redactionSecrets: options.invocation.redactionSecrets,
          cause: err.cause ?? err,
        });
      }
      throw err;
    }

    const rpcMeta = extractRpcErrorMetadata(err);
    const timedOut = deadlineFired || deadlineController.signal.aborted;
    let dispatchState: FailureDispatchState = 'not_sent';
    if (promptDispatchedToWire) {
      if (
        !timedOut &&
        !childExitedUnexpectedly &&
        rpcMeta.rpcError !== undefined &&
        !sawPromptSideEffect
      ) {
        dispatchState = 'rejected_by_peer';
      } else {
        dispatchState = 'dispatched_uncertain';
      }
    }

    const stderrTail = proc.getStderrTail();
    const rawMsg = err instanceof Error ? err.message : String(err);

    throw new HarnessExecutionError({
      message: rawMsg,
      stage,
      dispatchState,
      handleState: 'closed',
      timedOut,
      ...(rpcMeta.rpcError ? { rpcError: rpcMeta.rpcError } : {}),
      ...(rpcMeta.httpStatus !== undefined ? { httpStatus: rpcMeta.httpStatus } : {}),
      ...(rpcMeta.retryAt ? { retryAt: rpcMeta.retryAt } : {}),
      ...(stderrTail ? { stderrTail } : {}),
      ...(tokenUsage ? { tokenUsage } : {}),
      ...(usageChannel.values.length > 0 ? { usageUpdates: [...usageChannel.values] } : {}),
      redactionSecrets: options.invocation.redactionSecrets,
      cause: err,
    });
  } finally {
    closingTeardown = true;
    clearTimeout(deadlineTimer);
    options.signal?.removeEventListener('abort', onExternalAbort);

    if (sessionId && !combinedSignal.aborted && !childExitedUnexpectedly) {
      const teardownMethod =
        options.mode === 'probe' && capabilities.deleteSession
          ? SESSION_DELETE_METHOD
          : SESSION_CLOSE_METHOD;
      await agent
        .request(
          teardownMethod,
          { sessionId },
          { cancellationSignal: AbortSignal.timeout(1_500) },
        )
        .catch(() => {});
    }
    connection.close();
    await proc.dispose({ fast: true }).catch(() => {});
  }
}

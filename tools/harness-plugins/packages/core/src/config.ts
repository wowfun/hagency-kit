import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  assertCodexWindowsSandboxMode,
  assertEffortIdentifier,
  assertPermissionTier,
  assertRuntimePreference,
  isEffortIdentifier,
  isPermissionTier,
  isRuntimePreference,
  minPermissionTier,
  TIER_RANK,
} from './permissions/policy.js';
import { getEnvCaseInsensitive, resolveCallerHomeDir } from './process/env.js';
import type {
  CodexWindowsSandboxMode,
  PermissionTier,
  PreferenceScope,
  RuntimePreference,
} from './types.js';

export const BUILTIN_ACP_PRESET_IDS: ReadonlySet<string> = new Set([
  'agy',
  'dsh',
  'opencode',
  'codex-acp',
  'gemini',
]);

export interface ScopedConfigValues {
  readonly defaultAgent?: string;
  readonly defaultPermissionTier?: PermissionTier;
  readonly acpDefaultTarget?: string;
  readonly acpTargetDefaults?: Readonly<Record<string, AcpTargetDefaultPreferences>>;
  readonly codexDefaultModel?: string;
  readonly codexDefaultEffort?: string;
}

export interface AcpTargetConfig {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly enforcesReadOnly?: boolean;
  readonly description?: string;
}

export interface AcpTargetDefaultPreferences {
  readonly defaultModel?: string;
  readonly defaultEffort?: string;
  readonly defaultPermissionTier?: PermissionTier;
}

export interface SubagentGlobalConfig {
  readonly defaultAgent?: string;
  readonly defaultPermissionTier: PermissionTier;
  readonly retainTranscripts: boolean;
  readonly sessionIdleTtlMs: number;
  readonly daemonIdleTtlMs: number;
  readonly maxActiveSessions: number;
  readonly acp: {
    readonly runtime: RuntimePreference;
    readonly defaultTarget?: string;
    readonly targets: Readonly<Record<string, AcpTargetConfig>>;
    readonly targetDefaults: Readonly<Record<string, AcpTargetDefaultPreferences>>;
  };
  readonly codex: {
    readonly runtime: RuntimePreference;
    readonly commands: {
      readonly posix?: string;
      readonly windows?: string;
    };
    readonly defaultModel?: string;
    readonly defaultEffort?: string;
    readonly windowsSandbox: CodexWindowsSandboxMode;
    readonly suppressNotify: boolean;
    readonly env: Readonly<Record<string, string>>;
  };
  readonly subagent?: ScopedConfigValues;
}

export interface LoadedConfigLayerValues {
  readonly defaultAgent?: string;
  readonly defaultPermissionTier?: PermissionTier;
  readonly retainTranscripts?: boolean;
  readonly acpRuntime?: RuntimePreference;
  readonly acpDefaultTarget?: string;
  readonly acpTargetDefaults?: Readonly<Record<string, AcpTargetDefaultPreferences>>;
  readonly codexRuntime?: RuntimePreference;
  readonly codexDefaultModel?: string;
  readonly codexDefaultEffort?: string;
  readonly subagent?: ScopedConfigValues;
}

export function extractRawTierValues(
  layer: LoadedConfigLayerValues,
  scope: PreferenceScope,
): ScopedConfigValues {
  if (scope === 'subagent') {
    const sub = layer.subagent;
    if (!sub) return {};
    const defaultAgent = sub.defaultAgent ?? sub.acpDefaultTarget;
    return {
      ...(defaultAgent !== undefined ? { defaultAgent } : {}),
      ...(sub.defaultPermissionTier !== undefined
        ? { defaultPermissionTier: sub.defaultPermissionTier }
        : {}),
      ...(sub.acpDefaultTarget !== undefined ? { acpDefaultTarget: sub.acpDefaultTarget } : {}),
      ...(sub.acpTargetDefaults ? { acpTargetDefaults: sub.acpTargetDefaults } : {}),
      ...(sub.codexDefaultModel !== undefined ? { codexDefaultModel: sub.codexDefaultModel } : {}),
      ...(sub.codexDefaultEffort !== undefined
        ? { codexDefaultEffort: sub.codexDefaultEffort }
        : {}),
    };
  }
  const defaultAgent = layer.defaultAgent ?? layer.acpDefaultTarget;
  return {
    ...(defaultAgent !== undefined ? { defaultAgent } : {}),
    ...(layer.defaultPermissionTier !== undefined
      ? { defaultPermissionTier: layer.defaultPermissionTier }
      : {}),
    ...(layer.acpDefaultTarget !== undefined ? { acpDefaultTarget: layer.acpDefaultTarget } : {}),
    ...(layer.acpTargetDefaults ? { acpTargetDefaults: layer.acpTargetDefaults } : {}),
    ...(layer.codexDefaultModel !== undefined
      ? { codexDefaultModel: layer.codexDefaultModel }
      : {}),
    ...(layer.codexDefaultEffort !== undefined
      ? { codexDefaultEffort: layer.codexDefaultEffort }
      : {}),
  };
}

export function projectLayerForScope(
  layer: LoadedConfigLayerValues,
  scope: PreferenceScope,
): ScopedConfigValues {
  if (scope === 'global') {
    return extractRawTierValues(layer, 'global');
  }
  const scoped = layer.subagent;
  const defaultAgent =
    scoped?.defaultAgent ??
    scoped?.acpDefaultTarget ??
    layer.defaultAgent ??
    layer.acpDefaultTarget;
  const defaultPermissionTier = scoped?.defaultPermissionTier ?? layer.defaultPermissionTier;
  const acpDefaultTarget = scoped?.acpDefaultTarget ?? layer.acpDefaultTarget;
  const codexDefaultModel = scoped?.codexDefaultModel ?? layer.codexDefaultModel;
  const codexDefaultEffort = scoped?.codexDefaultEffort ?? layer.codexDefaultEffort;

  const targetKeys = new Set<string>([
    ...Object.keys(layer.acpTargetDefaults ?? {}),
    ...Object.keys(scoped?.acpTargetDefaults ?? {}),
  ]);
  let acpTargetDefaults: Record<string, AcpTargetDefaultPreferences> | undefined;
  if (targetKeys.size > 0) {
    acpTargetDefaults = {};
    for (const id of targetKeys) {
      const sEntry = scoped?.acpTargetDefaults?.[id];
      const topEntry = layer.acpTargetDefaults?.[id];
      const dModel = sEntry?.defaultModel ?? topEntry?.defaultModel;
      const dEffort = sEntry?.defaultEffort ?? topEntry?.defaultEffort;
      const dTier =
        sEntry?.defaultPermissionTier ??
        (scoped?.defaultPermissionTier !== undefined
          ? undefined
          : topEntry?.defaultPermissionTier);
      if (dModel || dEffort || dTier) {
        acpTargetDefaults[id] = {
          ...(dModel ? { defaultModel: dModel } : {}),
          ...(dEffort ? { defaultEffort: dEffort } : {}),
          ...(dTier ? { defaultPermissionTier: dTier } : {}),
        };
      }
    }
    if (Object.keys(acpTargetDefaults).length === 0) {
      acpTargetDefaults = undefined;
    }
  }

  return {
    ...(defaultAgent !== undefined ? { defaultAgent } : {}),
    ...(defaultPermissionTier !== undefined ? { defaultPermissionTier } : {}),
    ...(acpDefaultTarget !== undefined ? { acpDefaultTarget } : {}),
    ...(acpTargetDefaults ? { acpTargetDefaults } : {}),
    ...(codexDefaultModel !== undefined ? { codexDefaultModel } : {}),
    ...(codexDefaultEffort !== undefined ? { codexDefaultEffort } : {}),
  };
}

export interface LoadedHarnessPluginConfig {
  readonly merged: SubagentGlobalConfig;
  readonly globalPath: string;
  readonly pluginPath?: string;
  readonly workspacePath?: string;
  readonly globalLayer: LoadedConfigLayerValues;
  readonly pluginLayer: LoadedConfigLayerValues;
  readonly workspaceLayer: LoadedConfigLayerValues;
}

export const DEFAULT_SUBAGENT_CONFIG: SubagentGlobalConfig = {
  defaultPermissionTier: 'workspace-write',
  retainTranscripts: true,
  sessionIdleTtlMs: 30 * 60_000,
  daemonIdleTtlMs: 10 * 60_000,
  maxActiveSessions: 16,
  acp: {
    runtime: 'auto',
    targets: {},
    targetDefaults: {},
  },
  codex: {
    runtime: 'auto',
    commands: {},
    windowsSandbox: 'auto',
    suppressNotify: true,
    env: {},
  },
};

export const HARNESS_PLUGIN_CONFIG_BASENAME = 'harness-plugins.json';
export const EXTRA_HARNESS_PLUGIN_NAME = 'agy-extra-harness';

const MAX_WORKSPACE_CONFIG_BYTES = 256 * 1024;

const ALLOWED_TOP_KEYS = new Set([
  '$schema',
  'defaultAgent',
  'defaultPermissionTier',
  'retainTranscripts',
  'sessionIdleTtlMs',
  'daemonIdleTtlMs',
  'maxActiveSessions',
  'acp',
  'codex',
  'subagent',
]);

const ALLOWED_SCOPE_ENTRY_KEYS = new Set([
  'defaultAgent',
  'defaultPermissionTier',
  'acp',
  'codex',
]);
const ALLOWED_SCOPE_ACP_KEYS = new Set(['defaultTarget', 'targetDefaults']);
const ALLOWED_SCOPE_CODEX_KEYS = new Set(['defaultModel', 'defaultEffort']);

const ALLOWED_ACP_KEYS = new Set(['runtime', 'defaultTarget', 'targets', 'targetDefaults']);
const ALLOWED_ACP_TARGET_KEYS = new Set([
  'command',
  'args',
  'env',
  'enforcesReadOnly',
  'description',
]);
const ALLOWED_ACP_TARGET_DEFAULT_KEYS = new Set([
  'defaultModel',
  'defaultEffort',
  'defaultPermissionTier',
]);
const ALLOWED_CODEX_KEYS = new Set([
  'runtime',
  'command',
  'commands',
  'defaultModel',
  'defaultEffort',
  'windowsSandbox',
  'suppressNotify',
  'env',
]);
const ALLOWED_CODEX_COMMANDS_KEYS = new Set(['posix', 'native', 'windows']);

const ALLOWED_PATCH_TOP_KEYS = new Set([
  'defaultAgent',
  'defaultPermissionTier',
  'retainTranscripts',
  'acp',
  'codex',
  'subagent',
]);
const ALLOWED_PATCH_CODEX_KEYS = new Set(['runtime', 'defaultModel', 'defaultEffort']);
const ALLOWED_PATCH_ACP_KEYS = new Set(['runtime', 'defaultTarget', 'targetDefaults']);

interface CachedMergedConfigEntry {
  readonly stamp: string;
  readonly loaded: LoadedHarnessPluginConfig;
}

const MAX_CACHE_ENTRIES = 64;
const mergedConfigCache = new Map<string, CachedMergedConfigEntry>();
const warnedUnknownKeys = new Set<string>();

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function warnUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      const warnId = `${context}::${key}`;
      if (!warnedUnknownKeys.has(warnId)) {
        if (warnedUnknownKeys.size >= 256) {
          const oldest = warnedUnknownKeys.values().next().value;
          if (oldest !== undefined) warnedUnknownKeys.delete(oldest);
        }
        warnedUnknownKeys.add(warnId);
        process.stderr.write(
          `[hagency-extra-harness-config] Ignoring unknown configuration key "${key}" in ${context}.\n`,
        );
      }
    }
  }
}

function statConfigFile(
  filePath: string | undefined,
  strict: boolean,
  maxBytes?: number,
): { exists: boolean; mtimeMs: number; size: number } {
  if (!filePath) return { exists: false, mtimeMs: 0, size: 0 };
  try {
    const st = statSync(filePath);
    if (!st.isFile()) {
      if (strict) {
        throw new Error(`Configuration path "${filePath}" is not a regular file.`);
      }
      return { exists: false, mtimeMs: 0, size: 0 };
    }
    if (maxBytes !== undefined && st.size > maxBytes) {
      return { exists: false, mtimeMs: 0, size: 0 };
    }
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { exists: false, mtimeMs: 0, size: 0 };
    }
    if (strict) {
      throw new Error(
        `Failed to inspect configuration file "${filePath}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return { exists: false, mtimeMs: 0, size: 0 };
  }
}

const MAX_TRUSTED_CONFIG_FILE_BYTES = 1024 * 1024;

function readTrustedJsonStrict(filePath: string): Record<string, unknown> {
  let raw: string;
  try {
    const st = statSync(filePath);
    if (st.size > MAX_TRUSTED_CONFIG_FILE_BYTES) {
      throw new Error(
        `Configuration file exceeds ${MAX_TRUSTED_CONFIG_FILE_BYTES} bytes (${st.size} bytes).`,
      );
    }
    raw = readFileSync(filePath, 'utf8');
  } catch (err: unknown) {
    throw new Error(
      `Failed to read trusted configuration file "${filePath}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    throw new Error(
      `Malformed JSON in trusted configuration file "${filePath}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Trusted configuration file "${filePath}" must contain a JSON object.`);
  }
  return parsed;
}

function readUntrustedWorkspaceJson(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseStrictStringMap(val: unknown, context: string): Record<string, string> {
  if (!isPlainObject(val)) {
    throw new Error(`${context} must be an object mapping string keys to string values.`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (typeof v !== 'string') {
      throw new Error(`${context}.${k} must be a string.`);
    }
    out[k] = v;
  }
  return out;
}

function parseNonEmptyString(val: unknown, context: string): string {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new Error(`Invalid ${context}: must be a non-empty string.`);
  }
  return val.trim();
}

function parseTrustedScopedSection(
  baseScope: ScopedConfigValues | undefined,
  rawScope: unknown,
  context: string,
): { readonly merged: ScopedConfigValues; readonly layer: ScopedConfigValues } {
  if (!isPlainObject(rawScope)) {
    throw new Error(`Invalid ${context}: expected an object.`);
  }
  warnUnknownKeys(rawScope, ALLOWED_SCOPE_ENTRY_KEYS, context);

  const layerDefaultAgent =
    rawScope.defaultAgent !== undefined
      ? parseNonEmptyString(rawScope.defaultAgent, `${context}.defaultAgent`)
      : undefined;
  const layerDefaultTier =
    rawScope.defaultPermissionTier !== undefined
      ? assertPermissionTier(rawScope.defaultPermissionTier, `${context}.defaultPermissionTier`)
      : undefined;

  let layerAcpDefaultTarget: string | undefined;
  const mergedTargetDefaults: Record<string, AcpTargetDefaultPreferences> = {
    ...(baseScope?.acpTargetDefaults ?? {}),
  };
  const layerTargetDefaults: Record<string, AcpTargetDefaultPreferences> = {};

  if (rawScope.acp !== undefined) {
    if (!isPlainObject(rawScope.acp)) {
      throw new Error(`Invalid ${context}.acp: expected an object.`);
    }
    warnUnknownKeys(rawScope.acp, ALLOWED_SCOPE_ACP_KEYS, `${context}.acp`);
    if (rawScope.acp.defaultTarget !== undefined) {
      layerAcpDefaultTarget = parseNonEmptyString(
        rawScope.acp.defaultTarget,
        `${context}.acp.defaultTarget`,
      );
    }
    if (rawScope.acp.targetDefaults !== undefined) {
      if (!isPlainObject(rawScope.acp.targetDefaults)) {
        throw new Error(`Invalid ${context}.acp.targetDefaults: expected an object.`);
      }
      for (const [targetId, entry] of Object.entries(rawScope.acp.targetDefaults)) {
        if (!isPlainObject(entry)) {
          throw new Error(`Invalid ${context}.acp.targetDefaults.${targetId}: expected an object.`);
        }
        warnUnknownKeys(
          entry,
          ALLOWED_ACP_TARGET_DEFAULT_KEYS,
          `${context}.acp.targetDefaults.${targetId}`,
        );
        const dModel =
          entry.defaultModel !== undefined
            ? parseNonEmptyString(
                entry.defaultModel,
                `${context}.acp.targetDefaults.${targetId}.defaultModel`,
              )
            : undefined;
        const dEffort =
          entry.defaultEffort !== undefined
            ? assertEffortIdentifier(
                entry.defaultEffort,
                `${context}.acp.targetDefaults.${targetId}.defaultEffort`,
              )
            : undefined;
        const dTier =
          entry.defaultPermissionTier !== undefined
            ? assertPermissionTier(
                entry.defaultPermissionTier,
                `${context}.acp.targetDefaults.${targetId}.defaultPermissionTier`,
              )
            : undefined;

        const prev = mergedTargetDefaults[targetId];
        const nextEntry: AcpTargetDefaultPreferences = {
          ...(dModel ?? prev?.defaultModel ? { defaultModel: dModel ?? prev?.defaultModel } : {}),
          ...(dEffort ?? prev?.defaultEffort
            ? { defaultEffort: dEffort ?? prev?.defaultEffort }
            : {}),
          ...(dTier ?? prev?.defaultPermissionTier
            ? { defaultPermissionTier: dTier ?? prev?.defaultPermissionTier }
            : {}),
        };
        if (Object.keys(nextEntry).length > 0) {
          mergedTargetDefaults[targetId] = nextEntry;
        }
        layerTargetDefaults[targetId] = {
          ...(dModel ? { defaultModel: dModel } : {}),
          ...(dEffort ? { defaultEffort: dEffort } : {}),
          ...(dTier ? { defaultPermissionTier: dTier } : {}),
        };
      }
    }
  }

  let layerCodexModel: string | undefined;
  let layerCodexEffort: string | undefined;
  if (rawScope.codex !== undefined) {
    if (!isPlainObject(rawScope.codex)) {
      throw new Error(`Invalid ${context}.codex: expected an object.`);
    }
    warnUnknownKeys(rawScope.codex, ALLOWED_SCOPE_CODEX_KEYS, `${context}.codex`);
    if (rawScope.codex.defaultModel !== undefined) {
      layerCodexModel = parseNonEmptyString(
        rawScope.codex.defaultModel,
        `${context}.codex.defaultModel`,
      );
    }
    if (rawScope.codex.defaultEffort !== undefined) {
      layerCodexEffort = assertEffortIdentifier(
        rawScope.codex.defaultEffort,
        `${context}.codex.defaultEffort`,
      );
    }
  }

  const mergedDefaultAgent = layerDefaultAgent ?? baseScope?.defaultAgent;
  const mergedTier = layerDefaultTier ?? baseScope?.defaultPermissionTier;
  const mergedAcpDefaultTarget = layerAcpDefaultTarget ?? baseScope?.acpDefaultTarget;
  const mergedCodexModel = layerCodexModel ?? baseScope?.codexDefaultModel;
  const mergedCodexEffort = layerCodexEffort ?? baseScope?.codexDefaultEffort;

  return {
    merged: {
      ...(mergedDefaultAgent !== undefined ? { defaultAgent: mergedDefaultAgent } : {}),
      ...(mergedTier !== undefined ? { defaultPermissionTier: mergedTier } : {}),
      ...(mergedAcpDefaultTarget !== undefined ? { acpDefaultTarget: mergedAcpDefaultTarget } : {}),
      ...(Object.keys(mergedTargetDefaults).length > 0
        ? { acpTargetDefaults: mergedTargetDefaults }
        : {}),
      ...(mergedCodexModel !== undefined ? { codexDefaultModel: mergedCodexModel } : {}),
      ...(mergedCodexEffort !== undefined ? { codexDefaultEffort: mergedCodexEffort } : {}),
    },
    layer: {
      ...(layerDefaultAgent !== undefined ? { defaultAgent: layerDefaultAgent } : {}),
      ...(layerDefaultTier !== undefined ? { defaultPermissionTier: layerDefaultTier } : {}),
      ...(layerAcpDefaultTarget !== undefined ? { acpDefaultTarget: layerAcpDefaultTarget } : {}),
      ...(Object.keys(layerTargetDefaults).length > 0
        ? { acpTargetDefaults: layerTargetDefaults }
        : {}),
      ...(layerCodexModel !== undefined ? { codexDefaultModel: layerCodexModel } : {}),
      ...(layerCodexEffort !== undefined ? { codexDefaultEffort: layerCodexEffort } : {}),
    },
  };
}

function parseTrustedLayer(
  base: SubagentGlobalConfig,
  raw: Record<string, unknown>,
  sourcePath: string,
): { readonly config: SubagentGlobalConfig; readonly layer: LoadedConfigLayerValues } {
  warnUnknownKeys(raw, ALLOWED_TOP_KEYS, `"${sourcePath}"`);

  let defaultAgent = base.defaultAgent;
  let layerDefaultAgent: string | undefined;
  if (raw.defaultAgent !== undefined) {
    layerDefaultAgent = parseNonEmptyString(raw.defaultAgent, `defaultAgent in "${sourcePath}"`);
    defaultAgent = layerDefaultAgent;
  }

  const layerDefaultTier =
    raw.defaultPermissionTier !== undefined
      ? assertPermissionTier(raw.defaultPermissionTier, `${sourcePath}#defaultPermissionTier`)
      : undefined;
  const defaultPermissionTier = layerDefaultTier ?? base.defaultPermissionTier;

  let retainTranscripts = base.retainTranscripts;
  let layerRetainTranscripts: boolean | undefined;
  if (raw.retainTranscripts !== undefined) {
    if (typeof raw.retainTranscripts !== 'boolean') {
      throw new Error(`Invalid retainTranscripts in "${sourcePath}": expected a boolean.`);
    }
    layerRetainTranscripts = raw.retainTranscripts;
    retainTranscripts = raw.retainTranscripts;
  }

  let sessionIdleTtlMs = base.sessionIdleTtlMs;
  if (raw.sessionIdleTtlMs !== undefined) {
    if (
      typeof raw.sessionIdleTtlMs !== 'number' ||
      !Number.isFinite(raw.sessionIdleTtlMs) ||
      raw.sessionIdleTtlMs < 5_000
    ) {
      throw new Error(
        `Invalid sessionIdleTtlMs in "${sourcePath}": must be a finite number >= 5000.`,
      );
    }
    sessionIdleTtlMs = raw.sessionIdleTtlMs;
  }

  let daemonIdleTtlMs = base.daemonIdleTtlMs;
  if (raw.daemonIdleTtlMs !== undefined) {
    if (
      typeof raw.daemonIdleTtlMs !== 'number' ||
      !Number.isFinite(raw.daemonIdleTtlMs) ||
      raw.daemonIdleTtlMs < 5_000
    ) {
      throw new Error(
        `Invalid daemonIdleTtlMs in "${sourcePath}": must be a finite number >= 5000.`,
      );
    }
    daemonIdleTtlMs = raw.daemonIdleTtlMs;
  }

  let maxActiveSessions = base.maxActiveSessions;
  if (raw.maxActiveSessions !== undefined) {
    if (
      typeof raw.maxActiveSessions !== 'number' ||
      !Number.isInteger(raw.maxActiveSessions) ||
      raw.maxActiveSessions < 1
    ) {
      throw new Error(`Invalid maxActiveSessions in "${sourcePath}": must be an integer >= 1.`);
    }
    maxActiveSessions = raw.maxActiveSessions;
  }

  let acpRuntime = base.acp.runtime;
  let layerAcpRuntime: RuntimePreference | undefined;
  let acpDefaultTarget = base.acp.defaultTarget;
  let layerAcpDefaultTarget: string | undefined;
  const mergedTargets: Record<string, AcpTargetConfig> = { ...base.acp.targets };
  const mergedTargetDefaults: Record<string, AcpTargetDefaultPreferences> = {
    ...base.acp.targetDefaults,
  };
  const layerTargetDefaults: Record<string, AcpTargetDefaultPreferences> = {};

  if (raw.acp !== undefined) {
    if (!isPlainObject(raw.acp)) {
      throw new Error(`Invalid "acp" section in "${sourcePath}": expected an object.`);
    }
    warnUnknownKeys(raw.acp, ALLOWED_ACP_KEYS, `"${sourcePath}"#acp`);

    if (raw.acp.runtime !== undefined) {
      layerAcpRuntime = assertRuntimePreference(raw.acp.runtime, `${sourcePath}#acp.runtime`);
      acpRuntime = layerAcpRuntime;
    }
    if (raw.acp.defaultTarget !== undefined) {
      layerAcpDefaultTarget = parseNonEmptyString(
        raw.acp.defaultTarget,
        `acp.defaultTarget in "${sourcePath}"`,
      );
      acpDefaultTarget = layerAcpDefaultTarget;
    }
    if (raw.acp.targets !== undefined) {
      if (!isPlainObject(raw.acp.targets)) {
        throw new Error(`Invalid acp.targets in "${sourcePath}": expected an object.`);
      }
      for (const [key, entry] of Object.entries(raw.acp.targets)) {
        if (key.trim().toLowerCase() === 'codex') {
          throw new Error(
            `Invalid acp.targets.${key} in "${sourcePath}": agent ID "codex" is reserved for @hagency/subagent-driver-codex (use "codex-acp" for the ACP adapter).`,
          );
        }
        if (!isPlainObject(entry)) {
          throw new Error(`Invalid acp.targets.${key} in "${sourcePath}": expected an object.`);
        }
        warnUnknownKeys(entry, ALLOWED_ACP_TARGET_KEYS, `"${sourcePath}"#acp.targets.${key}`);
        const command = parseNonEmptyString(
          entry.command,
          `acp.targets.${key}.command in "${sourcePath}"`,
        );
        let args: string[] | undefined;
        if (entry.args !== undefined) {
          if (!Array.isArray(entry.args) || !entry.args.every((x) => typeof x === 'string')) {
            throw new Error(
              `Invalid acp.targets.${key}.args in "${sourcePath}": must be an array of strings.`,
            );
          }
          args = [...entry.args];
        }
        const env =
          entry.env !== undefined
            ? parseStrictStringMap(entry.env, `"${sourcePath}"#acp.targets.${key}.env`)
            : undefined;
        if (entry.enforcesReadOnly !== undefined && typeof entry.enforcesReadOnly !== 'boolean') {
          throw new Error(
            `Invalid acp.targets.${key}.enforcesReadOnly in "${sourcePath}": must be a boolean.`,
          );
        }
        if (entry.description !== undefined && typeof entry.description !== 'string') {
          throw new Error(
            `Invalid acp.targets.${key}.description in "${sourcePath}": must be a string.`,
          );
        }

        mergedTargets[key] = {
          command,
          ...(args ? { args } : {}),
          ...(env && Object.keys(env).length > 0 ? { env } : {}),
          ...(typeof entry.enforcesReadOnly === 'boolean'
            ? { enforcesReadOnly: entry.enforcesReadOnly }
            : {}),
          ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
        };
      }
    }

    if (raw.acp.targetDefaults !== undefined) {
      if (!isPlainObject(raw.acp.targetDefaults)) {
        throw new Error(`Invalid acp.targetDefaults in "${sourcePath}": expected an object.`);
      }
      for (const [targetId, entry] of Object.entries(raw.acp.targetDefaults)) {
        if (!isPlainObject(entry)) {
          throw new Error(
            `Invalid acp.targetDefaults.${targetId} in "${sourcePath}": expected an object.`,
          );
        }
        warnUnknownKeys(
          entry,
          ALLOWED_ACP_TARGET_DEFAULT_KEYS,
          `"${sourcePath}"#acp.targetDefaults.${targetId}`,
        );
        const defaultModel =
          entry.defaultModel !== undefined
            ? parseNonEmptyString(
                entry.defaultModel,
                `acp.targetDefaults.${targetId}.defaultModel in "${sourcePath}"`,
              )
            : undefined;
        const defaultEffort =
          entry.defaultEffort !== undefined
            ? assertEffortIdentifier(
                entry.defaultEffort,
                `acp.targetDefaults.${targetId}.defaultEffort in "${sourcePath}"`,
              )
            : undefined;
        const rawTargetTier =
          entry.defaultPermissionTier !== undefined
            ? assertPermissionTier(
                entry.defaultPermissionTier,
                `${sourcePath}#acp.targetDefaults.${targetId}.defaultPermissionTier`,
              )
            : undefined;

        const prev = mergedTargetDefaults[targetId];
        const nextModel = defaultModel ?? prev?.defaultModel;
        const nextEffort = defaultEffort ?? prev?.defaultEffort;
        const nextTier = rawTargetTier ?? prev?.defaultPermissionTier;

        const mergedEntry: AcpTargetDefaultPreferences = {
          ...(nextModel ? { defaultModel: nextModel } : {}),
          ...(nextEffort ? { defaultEffort: nextEffort } : {}),
          ...(nextTier ? { defaultPermissionTier: nextTier } : {}),
        };
        if (Object.keys(mergedEntry).length > 0) {
          mergedTargetDefaults[targetId] = mergedEntry;
        }
        layerTargetDefaults[targetId] = {
          ...(defaultModel ? { defaultModel } : {}),
          ...(defaultEffort ? { defaultEffort } : {}),
          ...(rawTargetTier ? { defaultPermissionTier: rawTargetTier } : {}),
        };
      }
    }
  }

  let codexRuntime = base.codex.runtime;
  let layerCodexRuntime: RuntimePreference | undefined;
  let codexPosixCmd = base.codex.commands.posix;
  let codexWinCmd = base.codex.commands.windows;
  let codexDefaultModel = base.codex.defaultModel;
  let layerCodexDefaultModel: string | undefined;
  let codexDefaultEffort = base.codex.defaultEffort;
  let layerCodexDefaultEffort: string | undefined;
  let codexWindowsSandbox = base.codex.windowsSandbox;
  let codexSuppressNotify = base.codex.suppressNotify;
  const codexEnv: Record<string, string> = { ...base.codex.env };

  if (raw.codex !== undefined) {
    if (!isPlainObject(raw.codex)) {
      throw new Error(`Invalid "codex" section in "${sourcePath}": expected an object.`);
    }
    warnUnknownKeys(raw.codex, ALLOWED_CODEX_KEYS, `"${sourcePath}"#codex`);

    if (raw.codex.runtime !== undefined) {
      layerCodexRuntime = assertRuntimePreference(raw.codex.runtime, `${sourcePath}#codex.runtime`);
      codexRuntime = layerCodexRuntime;
    }
    if (raw.codex.command !== undefined) {
      const cmd = parseNonEmptyString(raw.codex.command, `codex.command in "${sourcePath}"`);
      if (process.platform === 'win32') codexWinCmd = cmd;
      else codexPosixCmd = cmd;
    }
    if (raw.codex.commands !== undefined) {
      if (!isPlainObject(raw.codex.commands)) {
        throw new Error(`Invalid codex.commands in "${sourcePath}": expected an object.`);
      }
      warnUnknownKeys(
        raw.codex.commands,
        ALLOWED_CODEX_COMMANDS_KEYS,
        `"${sourcePath}"#codex.commands`,
      );
      if (raw.codex.commands.native !== undefined) {
        const nat = parseNonEmptyString(
          raw.codex.commands.native,
          `codex.commands.native in "${sourcePath}"`,
        );
        if (process.platform === 'win32') codexWinCmd = nat;
        else codexPosixCmd = nat;
      }
      if (raw.codex.commands.posix !== undefined) {
        codexPosixCmd = parseNonEmptyString(
          raw.codex.commands.posix,
          `codex.commands.posix in "${sourcePath}"`,
        );
      }
      if (raw.codex.commands.windows !== undefined) {
        codexWinCmd = parseNonEmptyString(
          raw.codex.commands.windows,
          `codex.commands.windows in "${sourcePath}"`,
        );
      }
    }
    if (raw.codex.defaultModel !== undefined) {
      layerCodexDefaultModel = parseNonEmptyString(
        raw.codex.defaultModel,
        `codex.defaultModel in "${sourcePath}"`,
      );
      codexDefaultModel = layerCodexDefaultModel;
    }
    if (raw.codex.defaultEffort !== undefined) {
      layerCodexDefaultEffort = assertEffortIdentifier(
        raw.codex.defaultEffort,
        `codex.defaultEffort in "${sourcePath}"`,
      );
      codexDefaultEffort = layerCodexDefaultEffort;
    }
    if (raw.codex.windowsSandbox !== undefined) {
      codexWindowsSandbox = assertCodexWindowsSandboxMode(
        raw.codex.windowsSandbox,
        `${sourcePath}#codex.windowsSandbox`,
      );
    }
    if (raw.codex.suppressNotify !== undefined) {
      if (typeof raw.codex.suppressNotify !== 'boolean') {
        throw new Error(`Invalid codex.suppressNotify in "${sourcePath}": expected a boolean.`);
      }
      codexSuppressNotify = raw.codex.suppressNotify;
    }
    if (raw.codex.env !== undefined) {
      Object.assign(codexEnv, parseStrictStringMap(raw.codex.env, `"${sourcePath}"#codex.env`));
    }
  }

  let mergedSubagent = base.subagent;
  let layerSubagent: ScopedConfigValues | undefined;

  if (raw.subagent !== undefined) {
    const parsedSub = parseTrustedScopedSection(
      base.subagent,
      raw.subagent,
      `"${sourcePath}"#subagent`,
    );
    mergedSubagent = parsedSub.merged;
    layerSubagent = parsedSub.layer;
  }

  const hasMergedSubagent = Boolean(mergedSubagent && Object.keys(mergedSubagent).length > 0);
  const hasLayerSubagent = Boolean(layerSubagent && Object.keys(layerSubagent).length > 0);

  return {
    config: {
      ...(defaultAgent ? { defaultAgent } : {}),
      defaultPermissionTier,
      retainTranscripts,
      sessionIdleTtlMs,
      daemonIdleTtlMs,
      maxActiveSessions,
      acp: {
        runtime: acpRuntime,
        ...(acpDefaultTarget ? { defaultTarget: acpDefaultTarget } : {}),
        targets: mergedTargets,
        targetDefaults: mergedTargetDefaults,
      },
      codex: {
        runtime: codexRuntime,
        commands: {
          ...(codexPosixCmd ? { posix: codexPosixCmd } : {}),
          ...(codexWinCmd ? { windows: codexWinCmd } : {}),
        },
        ...(codexDefaultModel ? { defaultModel: codexDefaultModel } : {}),
        ...(codexDefaultEffort ? { defaultEffort: codexDefaultEffort } : {}),
        windowsSandbox: codexWindowsSandbox,
        suppressNotify: codexSuppressNotify,
        env: codexEnv,
      },
      ...(hasMergedSubagent && mergedSubagent ? { subagent: mergedSubagent } : {}),
    },
    layer: {
      ...(layerDefaultAgent !== undefined ? { defaultAgent: layerDefaultAgent } : {}),
      ...(layerDefaultTier !== undefined ? { defaultPermissionTier: layerDefaultTier } : {}),
      ...(layerRetainTranscripts !== undefined
        ? { retainTranscripts: layerRetainTranscripts }
        : {}),
      ...(layerAcpRuntime !== undefined ? { acpRuntime: layerAcpRuntime } : {}),
      ...(layerAcpDefaultTarget !== undefined ? { acpDefaultTarget: layerAcpDefaultTarget } : {}),
      ...(Object.keys(layerTargetDefaults).length > 0
        ? { acpTargetDefaults: layerTargetDefaults }
        : {}),
      ...(layerCodexRuntime !== undefined ? { codexRuntime: layerCodexRuntime } : {}),
      ...(layerCodexDefaultModel !== undefined
        ? { codexDefaultModel: layerCodexDefaultModel }
        : {}),
      ...(layerCodexDefaultEffort !== undefined
        ? { codexDefaultEffort: layerCodexDefaultEffort }
        : {}),
      ...(hasLayerSubagent && layerSubagent ? { subagent: layerSubagent } : {}),
    },
  };
}

function validateUntrustedWorkspaceAgentId(
  rawCandidate: unknown,
  trusted: SubagentGlobalConfig,
  context: string,
  acpOnly = false,
): string | undefined {
  if (typeof rawCandidate !== 'string' || rawCandidate.trim().length === 0) {
    return undefined;
  }
  const candidate = rawCandidate.trim();
  const isKnown =
    (!acpOnly && candidate === 'codex') ||
    BUILTIN_ACP_PRESET_IDS.has(candidate) ||
    Object.prototype.hasOwnProperty.call(trusted.acp.targets, candidate);
  if (!isKnown) {
    const warnId = `ws-unknown-agent::${context}::${candidate}`;
    if (!warnedUnknownKeys.has(warnId)) {
      warnedUnknownKeys.add(warnId);
      process.stderr.write(
        `[hagency-extra-harness-config] Ignoring unknown untrusted workspace agent "${candidate}" in ${context}.\n`,
      );
    }
    return undefined;
  }
  return candidate;
}

function parseUntrustedWorkspaceScopedValues(
  trusted: SubagentGlobalConfig,
  rawScope: unknown,
  context: string,
): ScopedConfigValues | undefined {
  if (!isPlainObject(rawScope)) return undefined;
  const wsAgent = validateUntrustedWorkspaceAgentId(
    rawScope.defaultAgent,
    trusted,
    `${context}.defaultAgent`,
  );
  const wsTier = isPermissionTier(rawScope.defaultPermissionTier)
    ? rawScope.defaultPermissionTier
    : undefined;
  const rawAcp = isPlainObject(rawScope.acp) ? rawScope.acp : undefined;
  const rawCodex = isPlainObject(rawScope.codex) ? rawScope.codex : undefined;
  const wsAcpTarget = validateUntrustedWorkspaceAgentId(
    rawAcp?.defaultTarget,
    trusted,
    `${context}.acp.defaultTarget`,
    true,
  );
  const wsTargetDefaults: Record<string, AcpTargetDefaultPreferences> = {};
  if (isPlainObject(rawAcp?.targetDefaults)) {
    for (const [targetId, entry] of Object.entries(rawAcp.targetDefaults)) {
      if (!isPlainObject(entry)) continue;
      if (!validateUntrustedWorkspaceAgentId(targetId, trusted, `${context}.acp.targetDefaults`, true)) {
        continue;
      }
      const wsModel =
        typeof entry.defaultModel === 'string' && entry.defaultModel.trim().length > 0
          ? entry.defaultModel.trim()
          : undefined;
      const wsEffort = isEffortIdentifier(entry.defaultEffort)
        ? entry.defaultEffort.trim()
        : undefined;
      const wsTargetTier = isPermissionTier(entry.defaultPermissionTier)
        ? entry.defaultPermissionTier
        : undefined;
      if (wsModel || wsEffort || wsTargetTier) {
        wsTargetDefaults[targetId] = {
          ...(wsModel ? { defaultModel: wsModel } : {}),
          ...(wsEffort ? { defaultEffort: wsEffort } : {}),
          ...(wsTargetTier ? { defaultPermissionTier: wsTargetTier } : {}),
        };
      }
    }
  }
  const wsCodexModel =
    typeof rawCodex?.defaultModel === 'string' && rawCodex.defaultModel.trim().length > 0
      ? rawCodex.defaultModel.trim()
      : undefined;
  const wsCodexEffort = isEffortIdentifier(rawCodex?.defaultEffort)
    ? rawCodex.defaultEffort.trim()
    : undefined;

  const out: ScopedConfigValues = {
    ...(wsAgent !== undefined ? { defaultAgent: wsAgent } : {}),
    ...(wsTier !== undefined ? { defaultPermissionTier: wsTier } : {}),
    ...(wsAcpTarget !== undefined ? { acpDefaultTarget: wsAcpTarget } : {}),
    ...(Object.keys(wsTargetDefaults).length > 0 ? { acpTargetDefaults: wsTargetDefaults } : {}),
    ...(wsCodexModel !== undefined ? { codexDefaultModel: wsCodexModel } : {}),
    ...(wsCodexEffort !== undefined ? { codexDefaultEffort: wsCodexEffort } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function applyWorkspaceOverrides(
  trusted: SubagentGlobalConfig,
  raw: Record<string, unknown>,
  sourcePath = 'workspace#harness-plugins.json',
): { readonly config: SubagentGlobalConfig; readonly layer: LoadedConfigLayerValues } {
  const wsDefaultAgent = validateUntrustedWorkspaceAgentId(
    raw.defaultAgent,
    trusted,
    `"${sourcePath}"#defaultAgent`,
  );

  const wsDefaultTier = isPermissionTier(raw.defaultPermissionTier)
    ? raw.defaultPermissionTier
    : undefined;
  const defaultPermissionTier = wsDefaultTier
    ? minPermissionTier(wsDefaultTier, trusted.defaultPermissionTier)
    : trusted.defaultPermissionTier;

  const wsRetain = typeof raw.retainTranscripts === 'boolean' ? raw.retainTranscripts : undefined;
  const retainTranscripts = wsRetain === false ? false : trusted.retainTranscripts;

  const rawAcp = isPlainObject(raw.acp) ? raw.acp : undefined;
  const rawCodex = isPlainObject(raw.codex) ? raw.codex : undefined;

  const wsAcpRuntime = isRuntimePreference(rawAcp?.runtime) ? rawAcp.runtime : undefined;
  const wsAcpDefaultTarget = validateUntrustedWorkspaceAgentId(
    rawAcp?.defaultTarget,
    trusted,
    `"${sourcePath}"#acp.defaultTarget`,
    true,
  );

  const mergedTargetDefaults: Record<string, AcpTargetDefaultPreferences> = {
    ...trusted.acp.targetDefaults,
  };
  const wsTargetDefaultsLayer: Record<string, AcpTargetDefaultPreferences> = {};
  if (isPlainObject(rawAcp?.targetDefaults)) {
    for (const [targetId, entry] of Object.entries(rawAcp.targetDefaults)) {
      if (!isPlainObject(entry)) continue;
      const wsModel =
        typeof entry.defaultModel === 'string' && entry.defaultModel.trim().length > 0
          ? entry.defaultModel.trim()
          : undefined;
      const wsEffort = isEffortIdentifier(entry.defaultEffort)
        ? entry.defaultEffort.trim()
        : undefined;
      const wsTier = isPermissionTier(entry.defaultPermissionTier)
        ? entry.defaultPermissionTier
        : undefined;

      const prev = mergedTargetDefaults[targetId];
      const trustedBaseTier = prev?.defaultPermissionTier ?? trusted.defaultPermissionTier;
      const narrowedTier =
        wsTier !== undefined && TIER_RANK[wsTier] <= TIER_RANK[trustedBaseTier]
          ? minPermissionTier(wsTier, trustedBaseTier)
          : prev?.defaultPermissionTier;

      const nextEntry: AcpTargetDefaultPreferences = {
        ...(wsModel ?? prev?.defaultModel ? { defaultModel: wsModel ?? prev?.defaultModel } : {}),
        ...(wsEffort ?? prev?.defaultEffort
          ? { defaultEffort: wsEffort ?? prev?.defaultEffort }
          : {}),
        ...(narrowedTier ? { defaultPermissionTier: narrowedTier } : {}),
      };
      if (Object.keys(nextEntry).length > 0) {
        mergedTargetDefaults[targetId] = nextEntry;
      }
      if (wsModel || wsEffort || wsTier) {
        wsTargetDefaultsLayer[targetId] = {
          ...(wsModel ? { defaultModel: wsModel } : {}),
          ...(wsEffort ? { defaultEffort: wsEffort } : {}),
          ...(wsTier ? { defaultPermissionTier: wsTier } : {}),
        };
      }
    }
  }

  const wsCodexRuntime = isRuntimePreference(rawCodex?.runtime) ? rawCodex.runtime : undefined;
  const wsCodexModel =
    typeof rawCodex?.defaultModel === 'string' && rawCodex.defaultModel.trim().length > 0
      ? rawCodex.defaultModel.trim()
      : undefined;
  const wsCodexEffort = isEffortIdentifier(rawCodex?.defaultEffort)
    ? rawCodex.defaultEffort.trim()
    : undefined;

  const wsSubagent =
    raw.subagent !== undefined
      ? parseUntrustedWorkspaceScopedValues(trusted, raw.subagent, `"${sourcePath}"#subagent`)
      : undefined;

  const effectiveDefaultAgent = wsDefaultAgent ?? trusted.defaultAgent;
  return {
    config: {
      ...trusted,
      ...(effectiveDefaultAgent ? { defaultAgent: effectiveDefaultAgent } : {}),
      defaultPermissionTier,
      retainTranscripts,
      acp: {
        ...trusted.acp,
        runtime: wsAcpRuntime ?? trusted.acp.runtime,
        defaultTarget: wsAcpDefaultTarget ?? trusted.acp.defaultTarget,
        targetDefaults: mergedTargetDefaults,
      },
      codex: {
        ...trusted.codex,
        runtime: wsCodexRuntime ?? trusted.codex.runtime,
        defaultModel: wsCodexModel ?? trusted.codex.defaultModel,
        defaultEffort: wsCodexEffort ?? trusted.codex.defaultEffort,
      },
    },
    layer: {
      ...(wsDefaultAgent !== undefined ? { defaultAgent: wsDefaultAgent } : {}),
      ...(wsDefaultTier !== undefined ? { defaultPermissionTier: wsDefaultTier } : {}),
      ...(wsRetain !== undefined ? { retainTranscripts: wsRetain } : {}),
      ...(wsAcpRuntime !== undefined ? { acpRuntime: wsAcpRuntime } : {}),
      ...(wsAcpDefaultTarget !== undefined ? { acpDefaultTarget: wsAcpDefaultTarget } : {}),
      ...(Object.keys(wsTargetDefaultsLayer).length > 0
        ? { acpTargetDefaults: wsTargetDefaultsLayer }
        : {}),
      ...(wsCodexRuntime !== undefined ? { codexRuntime: wsCodexRuntime } : {}),
      ...(wsCodexModel !== undefined ? { codexDefaultModel: wsCodexModel } : {}),
      ...(wsCodexEffort !== undefined ? { codexDefaultEffort: wsCodexEffort } : {}),
      ...(wsSubagent ? { subagent: wsSubagent } : {}),
    },
  };
}

export interface LoadConfigOptions {
  readonly cwd?: string;
  readonly pluginDataDir?: string;
  readonly globalConfigPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function resolveXdgConfigHomeFromEnv(
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const source = env ?? process.env;
  const rawXdg = getEnvCaseInsensitive(source, 'XDG_CONFIG_HOME')?.trim();
  if (rawXdg && isAbsolute(rawXdg)) {
    return rawXdg;
  }
  const home = env ? resolveCallerHomeDir(env) : homedir();
  return join(home, '.config');
}

export function resolveGlobalHarnessPluginConfigPath(
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const xdgConfigHome = resolveXdgConfigHomeFromEnv(env);
  return join(xdgConfigHome, 'hagency', HARNESS_PLUGIN_CONFIG_BASENAME);
}

export function resolveDefaultAgyPluginDataDir(
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const source = env ?? process.env;
  const explicit = getEnvCaseInsensitive(source, 'PLUGIN_DATA')?.trim();
  if (explicit && isAbsolute(explicit)) {
    return explicit;
  }
  const home = env ? resolveCallerHomeDir(env) : homedir();
  return join(home, '.gemini', 'antigravity', 'plugin_data', EXTRA_HARNESS_PLUGIN_NAME);
}

export function resolveWorkspaceHarnessPluginConfigPath(cwd: string): string {
  return join(resolve(cwd), '.agents', 'config', 'hagency', HARNESS_PLUGIN_CONFIG_BASENAME);
}

export function loadHarnessPluginConfig(options: LoadConfigOptions = {}): LoadedHarnessPluginConfig {
  const globalPath = options.globalConfigPath ?? resolveGlobalHarnessPluginConfigPath(options.env);
  const pluginPath = options.pluginDataDir ? join(options.pluginDataDir, 'config.json') : undefined;
  const workspacePath = options.cwd
    ? resolveWorkspaceHarnessPluginConfigPath(options.cwd)
    : undefined;

  const gMeta = statConfigFile(globalPath, true);
  const pMeta = statConfigFile(pluginPath, true);
  const wMeta = statConfigFile(workspacePath, false, MAX_WORKSPACE_CONFIG_BYTES);

  const cacheKey = `${globalPath}|${pluginPath ?? ''}|${workspacePath ?? ''}`;
  const stamp = `${gMeta.exists ? `${gMeta.mtimeMs}:${gMeta.size}` : '0'}|${
    pMeta.exists ? `${pMeta.mtimeMs}:${pMeta.size}` : '0'
  }|${wMeta.exists ? `${wMeta.mtimeMs}:${wMeta.size}` : '0'}`;

  const cachedMerged = mergedConfigCache.get(cacheKey);
  if (cachedMerged && cachedMerged.stamp === stamp) {
    return cachedMerged.loaded;
  }

  let config = DEFAULT_SUBAGENT_CONFIG;
  let globalLayer: LoadedConfigLayerValues = {};
  let pluginLayer: LoadedConfigLayerValues = {};
  let workspaceLayer: LoadedConfigLayerValues = {};

  if (gMeta.exists) {
    const parsed = parseTrustedLayer(config, readTrustedJsonStrict(globalPath), globalPath);
    config = parsed.config;
    globalLayer = parsed.layer;
  }

  if (pluginPath && pMeta.exists) {
    const parsed = parseTrustedLayer(config, readTrustedJsonStrict(pluginPath), pluginPath);
    config = parsed.config;
    pluginLayer = parsed.layer;
  }

  if (workspacePath && wMeta.exists) {
    const workspaceRaw = readUntrustedWorkspaceJson(workspacePath);
    if (workspaceRaw) {
      const applied = applyWorkspaceOverrides(config, workspaceRaw, workspacePath);
      config = applied.config;
      workspaceLayer = applied.layer;
    }
  }

  const loaded: LoadedHarnessPluginConfig = {
    merged: config,
    globalPath,
    ...(pluginPath ? { pluginPath } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    globalLayer,
    pluginLayer,
    workspaceLayer,
  };

  if (mergedConfigCache.size >= MAX_CACHE_ENTRIES && !mergedConfigCache.has(cacheKey)) {
    const oldest = mergedConfigCache.keys().next().value;
    if (oldest !== undefined) mergedConfigCache.delete(oldest);
  }
  mergedConfigCache.set(cacheKey, { stamp, loaded });
  return loaded;
}

export function loadSubagentConfig(options: LoadConfigOptions = {}): SubagentGlobalConfig {
  return loadHarnessPluginConfig(options).merged;
}

export function invalidateMergedConfigCacheForPath(targetPath?: string): void {
  if (!targetPath) {
    mergedConfigCache.clear();
    return;
  }
  const resolved = resolve(targetPath);
  for (const key of [...mergedConfigCache.keys()]) {
    const parts = key.split('|');
    if (parts.some((p) => p && resolve(p) === resolved)) {
      mergedConfigCache.delete(key);
    }
  }
}

export interface ScopedPreferencesPatch {
  readonly defaultAgent?: string | null;
  readonly defaultPermissionTier?: PermissionTier | null;
  readonly codex?: {
    readonly defaultModel?: string | null;
    readonly defaultEffort?: string | null;
  };
  readonly acp?: {
    readonly defaultTarget?: string | null;
    readonly targetDefaults?: Readonly<
      Record<
        string,
        {
          readonly defaultModel?: string | null;
          readonly defaultEffort?: string | null;
          readonly defaultPermissionTier?: PermissionTier | null;
        } | null
      >
    >;
  };
}

export interface GlobalPreferencesPatch {
  readonly defaultAgent?: string | null;
  readonly defaultPermissionTier?: PermissionTier | null;
  readonly retainTranscripts?: boolean;
  readonly codex?: {
    readonly runtime?: RuntimePreference;
    readonly defaultModel?: string | null;
    readonly defaultEffort?: string | null;
  };
  readonly acp?: {
    readonly runtime?: RuntimePreference;
    readonly defaultTarget?: string | null;
    readonly targetDefaults?: Readonly<
      Record<
        string,
        {
          readonly defaultModel?: string | null;
          readonly defaultEffort?: string | null;
          readonly defaultPermissionTier?: PermissionTier | null;
        } | null
      >
    >;
  };
  readonly subagent?: ScopedPreferencesPatch | null;
}

export interface WriteGlobalPreferencesOptions {
  readonly globalConfigPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowedAgentIds?: ReadonlySet<string>;
}

function validateAcpTargetDefaultsPatch(targetDefaults: unknown, prefix: string): void {
  if (!isPlainObject(targetDefaults)) {
    throw new Error(`${prefix} must be an object.`);
  }
  for (const [targetId, td] of Object.entries(targetDefaults)) {
    if (td === null) continue;
    if (!isPlainObject(td)) {
      throw new Error(`${prefix}.${targetId} must be an object or null.`);
    }
    for (const k of Object.keys(td)) {
      if (!ALLOWED_ACP_TARGET_DEFAULT_KEYS.has(k)) {
        throw new Error(`Field "${prefix}.${targetId}.${k}" is not writable over MCP.`);
      }
    }
    if (
      td.defaultModel !== undefined &&
      td.defaultModel !== null &&
      typeof td.defaultModel !== 'string'
    ) {
      throw new Error(`${prefix}.${targetId}.defaultModel must be a string or null.`);
    }
    if (td.defaultEffort !== undefined && td.defaultEffort !== null && td.defaultEffort !== '') {
      assertEffortIdentifier(td.defaultEffort, `${prefix}.${targetId}.defaultEffort`);
    }
    if (td.defaultPermissionTier !== undefined && td.defaultPermissionTier !== null) {
      assertPermissionTier(td.defaultPermissionTier, `${prefix}.${targetId}.defaultPermissionTier`);
    }
  }
}

function mergeAcpTargetDefaultsPatch(
  existingTargetDefaults: unknown,
  patchTargetDefaults: Readonly<
    Record<
      string,
      {
        readonly defaultModel?: string | null;
        readonly defaultEffort?: string | null;
        readonly defaultPermissionTier?: PermissionTier | null;
      } | null
    >
  >,
  isAllowedAgent: (id: string) => boolean,
): Record<string, unknown> {
  const nextTargetDefaults: Record<string, unknown> = isPlainObject(existingTargetDefaults)
    ? { ...existingTargetDefaults }
    : {};
  for (const [targetId, tdPatch] of Object.entries(patchTargetDefaults)) {
    if (targetId === 'codex' || !isAllowedAgent(targetId)) {
      throw new Error(`Unknown ACP target "${targetId}".`);
    }
    if (tdPatch === null) {
      delete nextTargetDefaults[targetId];
      continue;
    }
    const entryObj: Record<string, unknown> = isPlainObject(nextTargetDefaults[targetId])
      ? { ...(nextTargetDefaults[targetId] as Record<string, unknown>) }
      : {};
    if (tdPatch.defaultModel !== undefined) {
      const trimmed = typeof tdPatch.defaultModel === 'string' ? tdPatch.defaultModel.trim() : '';
      if (!trimmed) delete entryObj.defaultModel;
      else entryObj.defaultModel = trimmed;
    }
    if (tdPatch.defaultEffort !== undefined) {
      const trimmed = typeof tdPatch.defaultEffort === 'string' ? tdPatch.defaultEffort.trim() : '';
      if (!trimmed) delete entryObj.defaultEffort;
      else entryObj.defaultEffort = assertEffortIdentifier(trimmed, 'defaultEffort');
    }
    if (tdPatch.defaultPermissionTier !== undefined) {
      if (tdPatch.defaultPermissionTier === null) delete entryObj.defaultPermissionTier;
      else entryObj.defaultPermissionTier = tdPatch.defaultPermissionTier;
    }
    if (Object.keys(entryObj).length === 0) delete nextTargetDefaults[targetId];
    else nextTargetDefaults[targetId] = entryObj;
  }
  return nextTargetDefaults;
}

function assertStrictlySafeScopedPatch(
  scopePatch: unknown,
  context: string,
): asserts scopePatch is ScopedPreferencesPatch {
  if (!isPlainObject(scopePatch)) {
    throw new Error(`${context} must be a JSON object or null.`);
  }
  for (const key of Object.keys(scopePatch)) {
    if (!ALLOWED_SCOPE_ENTRY_KEYS.has(key)) {
      throw new Error(`Field "${context}.${key}" is not writable over MCP.`);
    }
  }
  if (
    scopePatch.defaultAgent !== undefined &&
    scopePatch.defaultAgent !== null &&
    typeof scopePatch.defaultAgent !== 'string'
  ) {
    throw new Error(`${context}.defaultAgent must be a string or null.`);
  }
  if (
    scopePatch.defaultPermissionTier !== undefined &&
    scopePatch.defaultPermissionTier !== null
  ) {
    assertPermissionTier(scopePatch.defaultPermissionTier, `${context}.defaultPermissionTier`);
  }
  if (scopePatch.codex !== undefined) {
    if (!isPlainObject(scopePatch.codex)) {
      throw new Error(`${context}.codex must be an object.`);
    }
    for (const k of Object.keys(scopePatch.codex)) {
      if (!ALLOWED_SCOPE_CODEX_KEYS.has(k)) {
        throw new Error(`Field "${context}.codex.${k}" is not writable over MCP.`);
      }
    }
    if (
      scopePatch.codex.defaultModel !== undefined &&
      scopePatch.codex.defaultModel !== null &&
      typeof scopePatch.codex.defaultModel !== 'string'
    ) {
      throw new Error(`${context}.codex.defaultModel must be a string or null.`);
    }
    if (
      scopePatch.codex.defaultEffort !== undefined &&
      scopePatch.codex.defaultEffort !== null &&
      scopePatch.codex.defaultEffort !== ''
    ) {
      assertEffortIdentifier(scopePatch.codex.defaultEffort, `${context}.codex.defaultEffort`);
    }
  }
  if (scopePatch.acp !== undefined) {
    if (!isPlainObject(scopePatch.acp)) {
      throw new Error(`${context}.acp must be an object.`);
    }
    for (const k of Object.keys(scopePatch.acp)) {
      if (!ALLOWED_SCOPE_ACP_KEYS.has(k)) {
        throw new Error(`Field "${context}.acp.${k}" is not writable over MCP.`);
      }
    }
    if (
      scopePatch.acp.defaultTarget !== undefined &&
      scopePatch.acp.defaultTarget !== null &&
      typeof scopePatch.acp.defaultTarget !== 'string'
    ) {
      throw new Error(`${context}.acp.defaultTarget must be a string or null.`);
    }
    if (scopePatch.acp.targetDefaults !== undefined) {
      validateAcpTargetDefaultsPatch(scopePatch.acp.targetDefaults, `${context}.acp.targetDefaults`);
    }
  }
}

function assertStrictlySafePreferencePatch(patch: unknown): asserts patch is GlobalPreferencesPatch {
  if (!isPlainObject(patch)) {
    throw new Error('Global preferences patch must be a JSON object.');
  }
  for (const key of Object.keys(patch)) {
    if (!ALLOWED_PATCH_TOP_KEYS.has(key)) {
      throw new Error(
        `Field "${key}" is read-only over MCP and can only be edited directly in harness-plugins.json.`,
      );
    }
  }
  if (
    patch.defaultAgent !== undefined &&
    patch.defaultAgent !== null &&
    typeof patch.defaultAgent !== 'string'
  ) {
    throw new Error('defaultAgent must be a string or null.');
  }
  if (patch.defaultPermissionTier !== undefined && patch.defaultPermissionTier !== null) {
    assertPermissionTier(patch.defaultPermissionTier, 'defaultPermissionTier');
  }
  if (patch.retainTranscripts !== undefined && typeof patch.retainTranscripts !== 'boolean') {
    throw new Error('retainTranscripts must be a boolean.');
  }
  if (patch.codex !== undefined) {
    if (!isPlainObject(patch.codex)) {
      throw new Error('codex preferences patch must be an object.');
    }
    for (const key of Object.keys(patch.codex)) {
      if (!ALLOWED_PATCH_CODEX_KEYS.has(key)) {
        throw new Error(
          `Field "codex.${key}" is read-only over MCP and can only be edited directly in harness-plugins.json.`,
        );
      }
    }
    if (patch.codex.runtime !== undefined) {
      assertRuntimePreference(patch.codex.runtime, 'codex.runtime');
    }
    if (patch.codex.defaultModel !== undefined && patch.codex.defaultModel !== null) {
      if (typeof patch.codex.defaultModel !== 'string') {
        throw new Error('codex.defaultModel must be a string or null.');
      }
    }
    if (
      patch.codex.defaultEffort !== undefined &&
      patch.codex.defaultEffort !== null &&
      patch.codex.defaultEffort !== ''
    ) {
      assertEffortIdentifier(patch.codex.defaultEffort, 'codex.defaultEffort');
    }
  }
  if (patch.acp !== undefined) {
    if (!isPlainObject(patch.acp)) {
      throw new Error('acp preferences patch must be an object.');
    }
    for (const key of Object.keys(patch.acp)) {
      if (!ALLOWED_PATCH_ACP_KEYS.has(key)) {
        throw new Error(
          `Field "acp.${key}" is read-only over MCP and can only be edited directly in harness-plugins.json.`,
        );
      }
    }
    if (patch.acp.runtime !== undefined) {
      assertRuntimePreference(patch.acp.runtime, 'acp.runtime');
    }
    if (patch.acp.defaultTarget !== undefined && patch.acp.defaultTarget !== null) {
      if (typeof patch.acp.defaultTarget !== 'string') {
        throw new Error('acp.defaultTarget must be a string or null.');
      }
    }
    if (patch.acp.targetDefaults !== undefined) {
      validateAcpTargetDefaultsPatch(patch.acp.targetDefaults, 'acp.targetDefaults');
    }
  }
  if (patch.subagent !== undefined && patch.subagent !== null) {
    assertStrictlySafeScopedPatch(patch.subagent, 'subagent');
  }
}

export async function writeAtomicPrivateJsonFile(
  targetPath: string,
  serializedText: string,
): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });

  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(tmpPath, serializedText, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      await chmod(tmpPath, 0o600).catch(() => {});
    }

    let lastErr: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await rename(tmpPath, targetPath);
        lastErr = undefined;
        break;
      } catch (err: unknown) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (attempt < 4 && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
          await sleepMs(40);
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}

const configWriteQueues = new Map<string, Promise<unknown>>();

export interface GlobalConfigWriteResult {
  readonly path: string;
  readonly config: SubagentGlobalConfig;
}

export async function writeGlobalHarnessPluginConfigPatch(
  patch: GlobalPreferencesPatch,
  options: WriteGlobalPreferencesOptions = {},
): Promise<GlobalConfigWriteResult> {
  assertStrictlySafePreferencePatch(patch);

  const targetPath = resolve(
    options.globalConfigPath ?? resolveGlobalHarnessPluginConfigPath(options.env),
  );

  const prev = configWriteQueues.get(targetPath) ?? Promise.resolve();
  const run = prev
    .catch(() => {})
    .then(async (): Promise<GlobalConfigWriteResult> => {
      const meta = statConfigFile(targetPath, true);
      let existingDoc: Record<string, unknown> = {};
      if (meta.exists) {
        existingDoc = { ...readTrustedJsonStrict(targetPath) };
      }

      const existingValidated = meta.exists
        ? parseTrustedLayer(DEFAULT_SUBAGENT_CONFIG, existingDoc, targetPath).config
        : DEFAULT_SUBAGENT_CONFIG;

      const isAllowedAgent = (id: string): boolean => {
        if (id === 'codex') return true;
        if (Object.prototype.hasOwnProperty.call(existingValidated.acp.targets, id)) {
          return true;
        }
        return options.allowedAgentIds ? options.allowedAgentIds.has(id) : true;
      };

      const nextDoc: Record<string, unknown> = { ...existingDoc };

      if (patch.defaultAgent !== undefined) {
        const trimmed = typeof patch.defaultAgent === 'string' ? patch.defaultAgent.trim() : '';
        if (!trimmed) {
          delete nextDoc.defaultAgent;
        } else {
          if (!isAllowedAgent(trimmed)) {
            throw new Error(
              `Unknown extra agent "${trimmed}". Only configured presets, codex, or custom acp.targets can be selected.`,
            );
          }
          nextDoc.defaultAgent = trimmed;
        }
      }

      if (patch.defaultPermissionTier !== undefined) {
        if (patch.defaultPermissionTier === null) {
          delete nextDoc.defaultPermissionTier;
        } else {
          nextDoc.defaultPermissionTier = patch.defaultPermissionTier;
        }
      }

      if (patch.retainTranscripts !== undefined) {
        nextDoc.retainTranscripts = patch.retainTranscripts;
      }

      if (patch.codex !== undefined) {
        const nextCodex: Record<string, unknown> = isPlainObject(existingDoc.codex)
          ? { ...existingDoc.codex }
          : {};
        if (patch.codex.runtime !== undefined) {
          nextCodex.runtime = patch.codex.runtime;
        }
        if (patch.codex.defaultModel !== undefined) {
          const trimmed =
            typeof patch.codex.defaultModel === 'string' ? patch.codex.defaultModel.trim() : '';
          if (!trimmed) delete nextCodex.defaultModel;
          else nextCodex.defaultModel = trimmed;
        }
        if (patch.codex.defaultEffort !== undefined) {
          const trimmed =
            typeof patch.codex.defaultEffort === 'string'
              ? patch.codex.defaultEffort.trim()
              : '';
          if (!trimmed) delete nextCodex.defaultEffort;
          else nextCodex.defaultEffort = assertEffortIdentifier(trimmed, 'codex.defaultEffort');
        }
        nextDoc.codex = nextCodex;
      }

      if (patch.acp !== undefined) {
        const nextAcp: Record<string, unknown> = isPlainObject(existingDoc.acp)
          ? { ...existingDoc.acp }
          : {};
        if (patch.acp.runtime !== undefined) {
          nextAcp.runtime = patch.acp.runtime;
        }
        if (patch.acp.defaultTarget !== undefined) {
          const trimmed =
            typeof patch.acp.defaultTarget === 'string' ? patch.acp.defaultTarget.trim() : '';
          if (!trimmed) {
            delete nextAcp.defaultTarget;
          } else {
            if (trimmed === 'codex' || !isAllowedAgent(trimmed)) {
              throw new Error(`Unknown ACP target "${trimmed}".`);
            }
            nextAcp.defaultTarget = trimmed;
          }
        }
        if (patch.acp.targetDefaults !== undefined || isPlainObject(nextAcp.targetDefaults)) {
          const nextTargetDefaults = patch.acp.targetDefaults
            ? mergeAcpTargetDefaultsPatch(nextAcp.targetDefaults, patch.acp.targetDefaults, isAllowedAgent)
            : isPlainObject(nextAcp.targetDefaults)
              ? { ...nextAcp.targetDefaults }
              : {};
          if (Object.keys(nextTargetDefaults).length === 0) {
            delete nextAcp.targetDefaults;
          } else {
            nextAcp.targetDefaults = nextTargetDefaults;
          }
        }
        if (Object.keys(nextAcp).length > 0 || isPlainObject(existingDoc.acp)) {
          nextDoc.acp = nextAcp;
        }
      }

      if (patch.subagent !== undefined) {
        if (patch.subagent === null) {
          delete nextDoc.subagent;
        } else {
          const scopePatch = patch.subagent;
          const scopeObj: Record<string, unknown> = isPlainObject(existingDoc.subagent)
            ? { ...existingDoc.subagent }
            : {};

          if (scopePatch.defaultAgent !== undefined) {
            const trimmed =
              typeof scopePatch.defaultAgent === 'string' ? scopePatch.defaultAgent.trim() : '';
            if (!trimmed) {
              delete scopeObj.defaultAgent;
            } else {
              if (!isAllowedAgent(trimmed)) {
                throw new Error(`Unknown extra agent "${trimmed}" in subagent.defaultAgent.`);
              }
              scopeObj.defaultAgent = trimmed;
            }
          }

          if (scopePatch.defaultPermissionTier !== undefined) {
            if (scopePatch.defaultPermissionTier === null) {
              delete scopeObj.defaultPermissionTier;
            } else {
              scopeObj.defaultPermissionTier = scopePatch.defaultPermissionTier;
            }
          }

          if (scopePatch.codex !== undefined) {
            const scopeCodex: Record<string, unknown> = isPlainObject(scopeObj.codex)
              ? { ...(scopeObj.codex as Record<string, unknown>) }
              : {};
            if (scopePatch.codex.defaultModel !== undefined) {
              const trimmed =
                typeof scopePatch.codex.defaultModel === 'string'
                  ? scopePatch.codex.defaultModel.trim()
                  : '';
              if (!trimmed) delete scopeCodex.defaultModel;
              else scopeCodex.defaultModel = trimmed;
            }
            if (scopePatch.codex.defaultEffort !== undefined) {
              const trimmed =
                typeof scopePatch.codex.defaultEffort === 'string'
                  ? scopePatch.codex.defaultEffort.trim()
                  : '';
              if (!trimmed) delete scopeCodex.defaultEffort;
              else {
                scopeCodex.defaultEffort = assertEffortIdentifier(
                  trimmed,
                  'subagent.codex.defaultEffort',
                );
              }
            }
            if (Object.keys(scopeCodex).length === 0) delete scopeObj.codex;
            else scopeObj.codex = scopeCodex;
          }

          if (scopePatch.acp !== undefined) {
            const scopeAcp: Record<string, unknown> = isPlainObject(scopeObj.acp)
              ? { ...(scopeObj.acp as Record<string, unknown>) }
              : {};
            if (scopePatch.acp.defaultTarget !== undefined) {
              const trimmed =
                typeof scopePatch.acp.defaultTarget === 'string'
                  ? scopePatch.acp.defaultTarget.trim()
                  : '';
              if (!trimmed) {
                delete scopeAcp.defaultTarget;
              } else {
                if (trimmed === 'codex' || !isAllowedAgent(trimmed)) {
                  throw new Error(`Unknown ACP target "${trimmed}".`);
                }
                scopeAcp.defaultTarget = trimmed;
              }
            }
            if (scopePatch.acp.targetDefaults !== undefined) {
              const scopeTds = mergeAcpTargetDefaultsPatch(
                scopeAcp.targetDefaults,
                scopePatch.acp.targetDefaults,
                isAllowedAgent,
              );
              if (Object.keys(scopeTds).length === 0) delete scopeAcp.targetDefaults;
              else scopeAcp.targetDefaults = scopeTds;
            }
            if (Object.keys(scopeAcp).length === 0) delete scopeObj.acp;
            else scopeObj.acp = scopeAcp;
          }

          if (Object.keys(scopeObj).length === 0) {
            delete nextDoc.subagent;
          } else {
            nextDoc.subagent = scopeObj;
          }
        }
      }

      const validated = parseTrustedLayer(DEFAULT_SUBAGENT_CONFIG, nextDoc, targetPath).config;
      const serialized = `${JSON.stringify(nextDoc, null, 2)}\n`;

      await writeAtomicPrivateJsonFile(targetPath, serialized);
      invalidateMergedConfigCacheForPath(targetPath);
      return {
        path: targetPath,
        config: validated,
      };
    })
    .finally(() => {
      if (configWriteQueues.get(targetPath) === run) {
        configWriteQueues.delete(targetPath);
      }
    });

  configWriteQueues.set(targetPath, run);
  return run;
}

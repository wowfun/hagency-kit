import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { releaseDaemonLock, tryAcquireMutexLock } from './daemon/lock.js';
import {
  assertCodexWindowsSandboxMode,
  assertEffortIdentifier,
  assertPermissionTier,
  assertRuntimePreference,
  clampPermissionTier,
  isEffortIdentifier,
  isPermissionTier,
  isRuntimePreference,
  minPermissionTier,
  TIER_RANK,
} from './permissions/policy.js';
import { getEnvCaseInsensitive, resolveCallerHomeDir } from './process/env.js';
import type { CodexWindowsSandboxMode, PermissionTier, RuntimePreference } from './types.js';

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
  readonly defaultPermissionTier: PermissionTier;
  readonly maxPermissionTier: PermissionTier;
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
      /** @deprecated Alias for `posix` kept for config backward compatibility. */
      readonly wsl?: string;
      readonly windows?: string;
    };
    readonly defaultModel?: string;
    readonly defaultEffort?: string;
    readonly windowsSandbox: CodexWindowsSandboxMode;
    readonly suppressNotify: boolean;
    readonly env: Readonly<Record<string, string>>;
  };
}

export interface LoadedConfigLayerValues {
  readonly defaultPermissionTier?: PermissionTier;
  readonly maxPermissionTier?: PermissionTier;
  readonly retainTranscripts?: boolean;
  readonly acpRuntime?: RuntimePreference;
  readonly acpDefaultTarget?: string;
  readonly acpTargetDefaults?: Readonly<Record<string, AcpTargetDefaultPreferences>>;
  readonly codexRuntime?: RuntimePreference;
  readonly codexDefaultModel?: string;
  readonly codexDefaultEffort?: string;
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
  maxPermissionTier: 'workspace-write',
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
export const RETIRED_SUBAGENT_CONFIG_BASENAME = 'subagents.json';
export const CONFIG_REVISION_CONFLICT_CODE = 'CONFIG_REVISION_CONFLICT';

export class LegacyConfigHoldError extends Error {
  readonly code = 'LEGACY_CONFIG_HOLD';
  readonly legacyPath: string;
  readonly expectedPath: string;

  constructor(legacyPath: string, expectedPath: string) {
    super(
      `Retired configuration file "${legacyPath}" detected without "${expectedPath}". Rename or migrate "${legacyPath}" to "${expectedPath}" so permission ceilings and pinned commands are preserved explicitly.`,
    );
    this.name = 'LegacyConfigHoldError';
    this.legacyPath = legacyPath;
    this.expectedPath = expectedPath;
  }
}

export class ConfigRevisionConflictError extends Error {
  readonly code = CONFIG_REVISION_CONFLICT_CODE;
  readonly expectedRevision: string;
  readonly currentRevision: string;

  constructor(expectedRevision: string, currentRevision: string) {
    super(
      `${CONFIG_REVISION_CONFLICT_CODE}: global configuration changed on disk (expected revision "${expectedRevision}", found "${currentRevision}"). Reload panel state and retry.`,
    );
    this.name = 'ConfigRevisionConflictError';
    this.expectedRevision = expectedRevision;
    this.currentRevision = currentRevision;
  }
}

const MAX_WORKSPACE_CONFIG_BYTES = 256 * 1024;

const ALLOWED_TOP_KEYS = new Set([
  '$schema',
  'defaultPermissionTier',
  'maxPermissionTier',
  'retainTranscripts',
  'sessionIdleTtlMs',
  'daemonIdleTtlMs',
  'maxActiveSessions',
  'acp',
  'codex',
]);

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
const ALLOWED_CODEX_COMMANDS_KEYS = new Set(['posix', 'native', 'wsl', 'windows']);

const ALLOWED_PATCH_TOP_KEYS = new Set([
  'defaultPermissionTier',
  'maxPermissionTier',
  'confirmWidenCeiling',
  'retainTranscripts',
  'acp',
  'codex',
]);
const ALLOWED_PATCH_CODEX_KEYS = new Set(['runtime', 'defaultModel', 'defaultEffort']);
const ALLOWED_PATCH_ACP_KEYS = new Set(['runtime', 'defaultTarget', 'targetDefaults']);

interface CachedMergedConfigEntry {
  readonly stamp: string;
  readonly loaded: LoadedHarnessPluginConfig;
}

interface CachedGlobalRevisionEntry {
  readonly stamp: string;
  readonly snapshot: GlobalConfigRevisionSnapshot;
}

const MAX_CACHE_ENTRIES = 64;
const mergedConfigCache = new Map<string, CachedMergedConfigEntry>();
const globalRevisionCache = new Map<string, CachedGlobalRevisionEntry>();
const warnedUnknownKeys = new Set<string>();
const warnedIgnoredLegacyFiles = new Set<string>();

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
        warnedUnknownKeys.add(warnId);
        process.stderr.write(
          `[hagency-subagent-config] Ignoring unknown configuration key "${key}" in ${context}.\n`,
        );
      }
    }
  }
}

function warnIgnoredLegacyConfigOnce(legacyPath: string, activePath: string): void {
  const key = `${legacyPath}=>${activePath}`;
  if (!warnedIgnoredLegacyFiles.has(key)) {
    warnedIgnoredLegacyFiles.add(key);
    process.stderr.write(
      `[hagency-subagent-config] Ignoring retired configuration file "${legacyPath}" because "${activePath}" is present.\n`,
    );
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

function readTrustedJsonStrict(filePath: string): Record<string, unknown> {
  let raw: string;
  try {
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

function parseTrustedLayer(
  base: SubagentGlobalConfig,
  raw: Record<string, unknown>,
  sourcePath: string,
  explicitCeiling?: PermissionTier,
): { readonly config: SubagentGlobalConfig; readonly layer: LoadedConfigLayerValues } {
  warnUnknownKeys(raw, ALLOWED_TOP_KEYS, `"${sourcePath}"`);

  const layerMaxTier =
    raw.maxPermissionTier !== undefined
      ? assertPermissionTier(raw.maxPermissionTier, `${sourcePath}#maxPermissionTier`)
      : undefined;
  const unclampedMaxTier = layerMaxTier ?? base.maxPermissionTier;
  const maxPermissionTier = explicitCeiling
    ? minPermissionTier(unclampedMaxTier, explicitCeiling)
    : unclampedMaxTier;

  const layerDefaultTier =
    raw.defaultPermissionTier !== undefined
      ? assertPermissionTier(raw.defaultPermissionTier, `${sourcePath}#defaultPermissionTier`)
      : undefined;
  const rawDefaultTier = layerDefaultTier ?? base.defaultPermissionTier;

  const defaultPermissionTier = clampPermissionTier(
    rawDefaultTier,
    rawDefaultTier,
    maxPermissionTier,
  );

  let retainTranscripts = base.retainTranscripts;
  let layerRetainTranscripts: boolean | undefined;
  if (raw.retainTranscripts !== undefined) {
    if (typeof raw.retainTranscripts !== 'boolean') {
      throw new Error(
        `Invalid retainTranscripts in "${sourcePath}": expected a boolean.`,
      );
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
      throw new Error(
        `Invalid maxActiveSessions in "${sourcePath}": must be an integer >= 1.`,
      );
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
        if (!isPlainObject(entry)) {
          throw new Error(`Invalid acp.targets.${key} in "${sourcePath}": expected an object.`);
        }
        warnUnknownKeys(
          entry,
          ALLOWED_ACP_TARGET_KEYS,
          `"${sourcePath}"#acp.targets.${key}`,
        );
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
        const clampedTargetTier =
          rawTargetTier !== undefined
            ? minPermissionTier(rawTargetTier, maxPermissionTier)
            : undefined;

        const prev = mergedTargetDefaults[targetId];
        const nextModel = defaultModel ?? prev?.defaultModel;
        const nextEffort = defaultEffort ?? prev?.defaultEffort;
        const nextTier =
          clampedTargetTier !== undefined
            ? clampedTargetTier
            : prev?.defaultPermissionTier !== undefined
              ? minPermissionTier(prev.defaultPermissionTier, maxPermissionTier)
              : undefined;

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
          ...(clampedTargetTier ? { defaultPermissionTier: clampedTargetTier } : {}),
        };
      }
    }
  }

  for (const [targetId, td] of Object.entries(mergedTargetDefaults)) {
    if (td.defaultPermissionTier !== undefined) {
      mergedTargetDefaults[targetId] = {
        ...td,
        defaultPermissionTier: minPermissionTier(td.defaultPermissionTier, maxPermissionTier),
      };
    }
  }

  let codexRuntime = base.codex.runtime;
  let layerCodexRuntime: RuntimePreference | undefined;
  let codexPosixCmd = base.codex.commands.posix ?? base.codex.commands.wsl;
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
      if (process.platform === 'win32') {
        codexWinCmd = cmd;
      } else {
        codexPosixCmd = cmd;
      }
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
      if (raw.codex.commands.wsl !== undefined) {
        codexPosixCmd = parseNonEmptyString(
          raw.codex.commands.wsl,
          `codex.commands.wsl in "${sourcePath}"`,
        );
      }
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
        throw new Error(
          `Invalid codex.suppressNotify in "${sourcePath}": expected a boolean.`,
        );
      }
      codexSuppressNotify = raw.codex.suppressNotify;
    }
    if (raw.codex.env !== undefined) {
      Object.assign(codexEnv, parseStrictStringMap(raw.codex.env, `"${sourcePath}"#codex.env`));
    }
  }

  return {
    config: {
      defaultPermissionTier,
      maxPermissionTier,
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
          ...(codexPosixCmd ? { posix: codexPosixCmd, wsl: codexPosixCmd } : {}),
          ...(codexWinCmd ? { windows: codexWinCmd } : {}),
        },
        ...(codexDefaultModel ? { defaultModel: codexDefaultModel } : {}),
        ...(codexDefaultEffort ? { defaultEffort: codexDefaultEffort } : {}),
        windowsSandbox: codexWindowsSandbox,
        suppressNotify: codexSuppressNotify,
        env: codexEnv,
      },
    },
    layer: {
      ...(layerDefaultTier !== undefined
        ? { defaultPermissionTier: minPermissionTier(layerDefaultTier, maxPermissionTier) }
        : {}),
      ...(layerMaxTier !== undefined ? { maxPermissionTier: maxPermissionTier } : {}),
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
    },
  };
}

function applyWorkspaceOverrides(
  trusted: SubagentGlobalConfig,
  raw: Record<string, unknown>,
): { readonly config: SubagentGlobalConfig; readonly layer: LoadedConfigLayerValues } {
  const wsMaxTier = isPermissionTier(raw.maxPermissionTier) ? raw.maxPermissionTier : undefined;
  const maxPermissionTier = wsMaxTier
    ? minPermissionTier(wsMaxTier, trusted.maxPermissionTier)
    : trusted.maxPermissionTier;

  const wsDefaultTier = isPermissionTier(raw.defaultPermissionTier)
    ? raw.defaultPermissionTier
    : undefined;
  // Narrowing-only: workspace `defaultPermissionTier` can never raise `trusted.defaultPermissionTier`.
  const defaultPermissionTier = wsDefaultTier
    ? minPermissionTier(wsDefaultTier, trusted.defaultPermissionTier, maxPermissionTier)
    : minPermissionTier(trusted.defaultPermissionTier, maxPermissionTier);

  // Narrowing-only: workspace may opt out of disk transcript retention (`false`), never re-enable `true`.
  const wsRetain = typeof raw.retainTranscripts === 'boolean' ? raw.retainTranscripts : undefined;
  const retainTranscripts = wsRetain === false ? false : trusted.retainTranscripts;

  const rawAcp = isPlainObject(raw.acp) ? raw.acp : undefined;
  const rawCodex = isPlainObject(raw.codex) ? raw.codex : undefined;

  const wsAcpRuntime = isRuntimePreference(rawAcp?.runtime) ? rawAcp.runtime : undefined;
  const wsAcpDefaultTarget =
    typeof rawAcp?.defaultTarget === 'string' && rawAcp.defaultTarget.trim().length > 0
      ? rawAcp.defaultTarget.trim()
      : undefined;

  const mergedTargetDefaults: Record<string, AcpTargetDefaultPreferences> = {};
  for (const [id, td] of Object.entries(trusted.acp.targetDefaults)) {
    mergedTargetDefaults[id] = {
      ...td,
      ...(td.defaultPermissionTier !== undefined
        ? { defaultPermissionTier: minPermissionTier(td.defaultPermissionTier, maxPermissionTier) }
        : {}),
    };
  }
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
          ? minPermissionTier(wsTier, trustedBaseTier, maxPermissionTier)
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

  return {
    config: {
      ...trusted,
      defaultPermissionTier,
      maxPermissionTier,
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
      ...(wsDefaultTier !== undefined ? { defaultPermissionTier: wsDefaultTier } : {}),
      ...(wsMaxTier !== undefined ? { maxPermissionTier: wsMaxTier } : {}),
      ...(wsRetain !== undefined ? { retainTranscripts: wsRetain } : {}),
      ...(wsAcpRuntime !== undefined ? { acpRuntime: wsAcpRuntime } : {}),
      ...(wsAcpDefaultTarget !== undefined ? { acpDefaultTarget: wsAcpDefaultTarget } : {}),
      ...(Object.keys(wsTargetDefaultsLayer).length > 0
        ? { acpTargetDefaults: wsTargetDefaultsLayer }
        : {}),
      ...(wsCodexRuntime !== undefined ? { codexRuntime: wsCodexRuntime } : {}),
      ...(wsCodexModel !== undefined ? { codexDefaultModel: wsCodexModel } : {}),
      ...(wsCodexEffort !== undefined ? { codexDefaultEffort: wsCodexEffort } : {}),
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

export function resolveWorkspaceHarnessPluginConfigPath(cwd: string): string {
  return join(resolve(cwd), '.agents', 'config', 'hagency', HARNESS_PLUGIN_CONFIG_BASENAME);
}

function checkLegacyConfigHold(
  expectedPath: string,
  expectedExists: boolean,
  legacyPath: string | undefined,
): void {
  if (!legacyPath) return;
  const legacyMeta = statConfigFile(legacyPath, false);
  if (!legacyMeta.exists) return;
  if (!expectedExists) {
    throw new LegacyConfigHoldError(legacyPath, expectedPath);
  }
  warnIgnoredLegacyConfigOnce(legacyPath, expectedPath);
}

export function loadHarnessPluginConfig(options: LoadConfigOptions = {}): LoadedHarnessPluginConfig {
  const globalPath = options.globalConfigPath ?? resolveGlobalHarnessPluginConfigPath(options.env);
  const legacyGlobalPath =
    basename(globalPath) === HARNESS_PLUGIN_CONFIG_BASENAME
      ? join(dirname(globalPath), RETIRED_SUBAGENT_CONFIG_BASENAME)
      : undefined;
  const pluginPath = options.pluginDataDir ? join(options.pluginDataDir, 'config.json') : undefined;
  const workspacePath = options.cwd
    ? resolveWorkspaceHarnessPluginConfigPath(options.cwd)
    : undefined;
  const legacyWorkspacePath = options.cwd
    ? join(resolve(options.cwd), '.agents', RETIRED_SUBAGENT_CONFIG_BASENAME)
    : undefined;

  const gMeta = statConfigFile(globalPath, true);
  checkLegacyConfigHold(globalPath, gMeta.exists, legacyGlobalPath);

  const pMeta = statConfigFile(pluginPath, true);
  const wMeta = statConfigFile(workspacePath, false, MAX_WORKSPACE_CONFIG_BYTES);
  if (workspacePath) {
    checkLegacyConfigHold(workspacePath, wMeta.exists, legacyWorkspacePath);
  }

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
    const parsed = parseTrustedLayer(
      config,
      readTrustedJsonStrict(pluginPath),
      pluginPath,
      globalLayer.maxPermissionTier,
    );
    config = parsed.config;
    pluginLayer = parsed.layer;
  }

  if (workspacePath && wMeta.exists) {
    const workspaceRaw = readUntrustedWorkspaceJson(workspacePath);
    if (workspaceRaw) {
      const applied = applyWorkspaceOverrides(config, workspaceRaw);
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
    globalRevisionCache.clear();
    return;
  }
  const resolved = resolve(targetPath);
  globalRevisionCache.delete(resolved);
  for (const key of [...mergedConfigCache.keys()]) {
    const parts = key.split('|');
    if (parts.some((p) => p && resolve(p) === resolved)) {
      mergedConfigCache.delete(key);
    }
  }
}

export interface GlobalConfigRevisionSnapshot {
  readonly path: string;
  readonly revision: string;
  readonly config: SubagentGlobalConfig;
}

export function readGlobalConfigWithRevision(
  options: Pick<LoadConfigOptions, 'globalConfigPath' | 'env'> = {},
): GlobalConfigRevisionSnapshot {
  const globalPath = resolve(
    options.globalConfigPath ?? resolveGlobalHarnessPluginConfigPath(options.env),
  );
  const legacyGlobalPath =
    basename(globalPath) === HARNESS_PLUGIN_CONFIG_BASENAME
      ? join(dirname(globalPath), RETIRED_SUBAGENT_CONFIG_BASENAME)
      : undefined;

  const meta = statConfigFile(globalPath, true);
  checkLegacyConfigHold(globalPath, meta.exists, legacyGlobalPath);

  if (!meta.exists) {
    globalRevisionCache.delete(globalPath);
    return {
      path: globalPath,
      revision: 'absent',
      config: DEFAULT_SUBAGENT_CONFIG,
    };
  }

  const stamp = `${meta.mtimeMs}:${meta.size}`;
  const cached = globalRevisionCache.get(globalPath);
  if (cached && cached.stamp === stamp) {
    return cached.snapshot;
  }

  let rawBytes: Buffer;
  try {
    rawBytes = readFileSync(globalPath);
  } catch (err: unknown) {
    throw new Error(
      `Failed to read global configuration file "${globalPath}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  const revision = createHash('sha256').update(rawBytes).digest('hex');
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBytes.toString('utf8'));
  } catch (err: unknown) {
    throw new Error(
      `Malformed JSON in trusted configuration file "${globalPath}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (!isPlainObject(parsedJson)) {
    throw new Error(`Trusted configuration file "${globalPath}" must contain a JSON object.`);
  }
  const { config } = parseTrustedLayer(DEFAULT_SUBAGENT_CONFIG, parsedJson, globalPath);
  const snapshot: GlobalConfigRevisionSnapshot = {
    path: globalPath,
    revision,
    config,
  };
  if (globalRevisionCache.size >= MAX_CACHE_ENTRIES && !globalRevisionCache.has(globalPath)) {
    const oldest = globalRevisionCache.keys().next().value;
    if (oldest !== undefined) globalRevisionCache.delete(oldest);
  }
  globalRevisionCache.set(globalPath, { stamp, snapshot });
  return snapshot;
}

export interface GlobalPreferencesPatch {
  readonly defaultPermissionTier?: PermissionTier;
  readonly maxPermissionTier?: PermissionTier;
  readonly confirmWidenCeiling?: boolean;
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
        }
      >
    >;
  };
}

export interface WriteGlobalPreferencesOptions {
  readonly expectedRevision: string;
  readonly globalConfigPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowedAcpTargetIds?: ReadonlySet<string>;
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
  if (patch.defaultPermissionTier !== undefined) {
    assertPermissionTier(patch.defaultPermissionTier, 'defaultPermissionTier');
  }
  if (patch.maxPermissionTier !== undefined) {
    assertPermissionTier(patch.maxPermissionTier, 'maxPermissionTier');
  }
  if (
    patch.confirmWidenCeiling !== undefined &&
    typeof patch.confirmWidenCeiling !== 'boolean'
  ) {
    throw new Error('confirmWidenCeiling must be a boolean.');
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
      if (!isPlainObject(patch.acp.targetDefaults)) {
        throw new Error('acp.targetDefaults must be an object.');
      }
      for (const [targetId, td] of Object.entries(patch.acp.targetDefaults)) {
        if (!isPlainObject(td)) {
          throw new Error(`acp.targetDefaults.${targetId} must be an object.`);
        }
        for (const k of Object.keys(td)) {
          if (!ALLOWED_ACP_TARGET_DEFAULT_KEYS.has(k)) {
            throw new Error(`Field "acp.targetDefaults.${targetId}.${k}" is not writable over MCP.`);
          }
        }
        if (td.defaultModel !== undefined && td.defaultModel !== null && typeof td.defaultModel !== 'string') {
          throw new Error(`acp.targetDefaults.${targetId}.defaultModel must be a string or null.`);
        }
        if (
          td.defaultEffort !== undefined &&
          td.defaultEffort !== null &&
          td.defaultEffort !== ''
        ) {
          assertEffortIdentifier(td.defaultEffort, `acp.targetDefaults.${targetId}.defaultEffort`);
        }
        if (td.defaultPermissionTier !== undefined && td.defaultPermissionTier !== null) {
          assertPermissionTier(
            td.defaultPermissionTier,
            `acp.targetDefaults.${targetId}.defaultPermissionTier`,
          );
        }
      }
    }
  }
}

/**
 * Atomically writes a private JSON/text file (`0o600` on POSIX) via temp file + retryable rename
 * without blocking the daemon event loop or altering permissions on shared parent directories.
 */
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

export async function writeGlobalHarnessPluginConfigPatch(
  patch: GlobalPreferencesPatch,
  options: WriteGlobalPreferencesOptions,
): Promise<GlobalConfigRevisionSnapshot> {
  assertStrictlySafePreferencePatch(patch);
  if (typeof options.expectedRevision !== 'string' || options.expectedRevision.trim().length === 0) {
    throw new Error('expectedRevision is required when updating global preferences.');
  }
  const expectedRevision = options.expectedRevision.trim();

  const targetPath = resolve(
    options.globalConfigPath ?? resolveGlobalHarnessPluginConfigPath(options.env),
  );

  const prev = configWriteQueues.get(targetPath) ?? Promise.resolve();
  const run = prev
    .catch(() => {})
    .then(async (): Promise<GlobalConfigRevisionSnapshot> => {
      const dir = dirname(targetPath);
      await mkdir(dir, { recursive: true, mode: 0o700 });

      const lockPath = `${targetPath}.lock`;
      let lock = tryAcquireMutexLock(lockPath);
      const deadline = Date.now() + 3_000;
      while (!lock && Date.now() < deadline) {
        await sleepMs(25);
        lock = tryAcquireMutexLock(lockPath);
      }
      if (!lock) {
        throw new Error(
          `Timed out acquiring configuration write lock "${lockPath}". Try again once concurrent edits finish.`,
        );
      }

      try {
        const legacyGlobalPath =
          basename(targetPath) === HARNESS_PLUGIN_CONFIG_BASENAME
            ? join(dir, RETIRED_SUBAGENT_CONFIG_BASENAME)
            : undefined;
        const meta = statConfigFile(targetPath, true);
        checkLegacyConfigHold(targetPath, meta.exists, legacyGlobalPath);

        let currentRevision = 'absent';
        let existingDoc: Record<string, unknown> = {};
        if (meta.exists) {
          const rawBytes = readFileSync(targetPath);
          currentRevision = createHash('sha256').update(rawBytes).digest('hex');
          const parsed = JSON.parse(rawBytes.toString('utf8')) as unknown;
          if (!isPlainObject(parsed)) {
            throw new Error(
              `Trusted configuration file "${targetPath}" must contain a JSON object.`,
            );
          }
          existingDoc = { ...parsed };
        }

        if (currentRevision !== expectedRevision) {
          throw new ConfigRevisionConflictError(expectedRevision, currentRevision);
        }

        const existingValidated = meta.exists
          ? parseTrustedLayer(DEFAULT_SUBAGENT_CONFIG, existingDoc, targetPath).config
          : DEFAULT_SUBAGENT_CONFIG;

        if (
          patch.maxPermissionTier !== undefined &&
          TIER_RANK[patch.maxPermissionTier] > TIER_RANK[existingValidated.maxPermissionTier] &&
          patch.confirmWidenCeiling !== true
        ) {
          throw new Error(
            `Widening maxPermissionTier from "${existingValidated.maxPermissionTier}" to "${patch.maxPermissionTier}" requires explicit confirmation (confirmWidenCeiling=true).`,
          );
        }

        const ceiling = patch.maxPermissionTier ?? existingValidated.maxPermissionTier;

        const isAllowedAcpTarget = (id: string): boolean => {
          if (Object.prototype.hasOwnProperty.call(existingValidated.acp.targets, id)) {
            return true;
          }
          if (options.allowedAcpTargetIds) {
            return options.allowedAcpTargetIds.has(id);
          }
          return true;
        };

        const nextDoc: Record<string, unknown> = { ...existingDoc };

        if (patch.maxPermissionTier !== undefined) {
          nextDoc.maxPermissionTier = patch.maxPermissionTier;
        }

        if (patch.defaultPermissionTier !== undefined) {
          nextDoc.defaultPermissionTier = minPermissionTier(patch.defaultPermissionTier, ceiling);
        } else if (isPermissionTier(nextDoc.defaultPermissionTier)) {
          nextDoc.defaultPermissionTier = minPermissionTier(nextDoc.defaultPermissionTier, ceiling);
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
            if (!trimmed) {
              delete nextCodex.defaultModel;
            } else {
              nextCodex.defaultModel = trimmed;
            }
          }
          if (patch.codex.defaultEffort !== undefined) {
            const trimmed =
              typeof patch.codex.defaultEffort === 'string'
                ? patch.codex.defaultEffort.trim()
                : '';
            if (!trimmed) {
              delete nextCodex.defaultEffort;
            } else {
              nextCodex.defaultEffort = assertEffortIdentifier(trimmed, 'codex.defaultEffort');
            }
          }
          nextDoc.codex = nextCodex;
        }

        if (patch.acp !== undefined || patch.maxPermissionTier !== undefined) {
          const nextAcp: Record<string, unknown> = isPlainObject(existingDoc.acp)
            ? { ...existingDoc.acp }
            : {};
          if (patch.acp?.runtime !== undefined) {
            nextAcp.runtime = patch.acp.runtime;
          }
          if (patch.acp?.defaultTarget !== undefined) {
            const trimmed =
              typeof patch.acp.defaultTarget === 'string' ? patch.acp.defaultTarget.trim() : '';
            if (!trimmed) {
              delete nextAcp.defaultTarget;
            } else {
              if (!isAllowedAcpTarget(trimmed)) {
                throw new Error(
                  `Unknown ACP target "${trimmed}". Only configured presets or targets in harness-plugins.json can be selected.`,
                );
              }
              nextAcp.defaultTarget = trimmed;
            }
          }
          if (patch.acp?.targetDefaults !== undefined || isPlainObject(nextAcp.targetDefaults)) {
            const nextTargetDefaults: Record<string, unknown> = isPlainObject(
              nextAcp.targetDefaults,
            )
              ? { ...nextAcp.targetDefaults }
              : {};

            if (patch.acp?.targetDefaults) {
              for (const [targetId, tdPatch] of Object.entries(patch.acp.targetDefaults)) {
                if (!isAllowedAcpTarget(targetId)) {
                  throw new Error(
                    `Unknown ACP target "${targetId}". Only configured presets or targets in harness-plugins.json can be customized.`,
                  );
                }
                const entryObj: Record<string, unknown> = isPlainObject(
                  nextTargetDefaults[targetId],
                )
                  ? { ...(nextTargetDefaults[targetId] as Record<string, unknown>) }
                  : {};

                if (tdPatch.defaultModel !== undefined) {
                  const trimmed =
                    typeof tdPatch.defaultModel === 'string' ? tdPatch.defaultModel.trim() : '';
                  if (!trimmed) delete entryObj.defaultModel;
                  else entryObj.defaultModel = trimmed;
                }
                if (tdPatch.defaultEffort !== undefined) {
                  const trimmed =
                    typeof tdPatch.defaultEffort === 'string' ? tdPatch.defaultEffort.trim() : '';
                  if (!trimmed) delete entryObj.defaultEffort;
                  else entryObj.defaultEffort = assertEffortIdentifier(trimmed, 'defaultEffort');
                }
                if (tdPatch.defaultPermissionTier !== undefined) {
                  if (tdPatch.defaultPermissionTier === null) {
                    delete entryObj.defaultPermissionTier;
                  } else {
                    entryObj.defaultPermissionTier = minPermissionTier(
                      tdPatch.defaultPermissionTier,
                      ceiling,
                    );
                  }
                }

                if (Object.keys(entryObj).length === 0) {
                  delete nextTargetDefaults[targetId];
                } else {
                  nextTargetDefaults[targetId] = entryObj;
                }
              }
            }

            if (patch.maxPermissionTier !== undefined) {
              for (const [targetId, entryVal] of Object.entries(nextTargetDefaults)) {
                if (isPlainObject(entryVal) && isPermissionTier(entryVal.defaultPermissionTier)) {
                  nextTargetDefaults[targetId] = {
                    ...entryVal,
                    defaultPermissionTier: minPermissionTier(
                      entryVal.defaultPermissionTier,
                      ceiling,
                    ),
                  };
                }
              }
            }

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

        const validated = parseTrustedLayer(DEFAULT_SUBAGENT_CONFIG, nextDoc, targetPath).config;
        const serialized = `${JSON.stringify(nextDoc, null, 2)}\n`;
        const nextRevision = createHash('sha256')
          .update(Buffer.from(serialized, 'utf8'))
          .digest('hex');

        await writeAtomicPrivateJsonFile(targetPath, serialized);
        invalidateMergedConfigCacheForPath(targetPath);
        const postMeta = statConfigFile(targetPath, true);
        const snapshot: GlobalConfigRevisionSnapshot = {
          path: targetPath,
          revision: nextRevision,
          config: validated,
        };
        if (postMeta.exists) {
          globalRevisionCache.set(targetPath, {
            stamp: `${postMeta.size}:${postMeta.mtimeMs}`,
            snapshot,
          });
        }
        return snapshot;
      } finally {
        releaseDaemonLock(lock, lockPath);
      }
    })
    .finally(() => {
      if (configWriteQueues.get(targetPath) === run) {
        configWriteQueues.delete(targetPath);
      }
    });

  configWriteQueues.set(targetPath, run);
  return run;
}

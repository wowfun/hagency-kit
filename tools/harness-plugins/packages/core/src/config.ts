import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  assertPermissionTier,
  assertRuntimePreference,
  clampPermissionTier,
  isPermissionTier,
  isRuntimePreference,
  minPermissionTier,
} from './permissions/policy.js';
import { getEnvCaseInsensitive, resolveCallerHomeDir } from './process/env.js';
import type { PermissionTier, RuntimePreference } from './types.js';

export interface AcpTargetConfig {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly enforcesReadOnly?: boolean;
  readonly description?: string;
}

export interface SubagentGlobalConfig {
  readonly defaultPermissionTier: PermissionTier;
  readonly maxPermissionTier: PermissionTier;
  readonly sessionIdleTtlMs: number;
  readonly daemonIdleTtlMs: number;
  readonly maxActiveSessions: number;
  readonly acp: {
    readonly runtime: RuntimePreference;
    readonly defaultTarget?: string;
    readonly targets: Readonly<Record<string, AcpTargetConfig>>;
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
    readonly env: Readonly<Record<string, string>>;
  };
}

export const DEFAULT_SUBAGENT_CONFIG: SubagentGlobalConfig = {
  defaultPermissionTier: 'workspace-write',
  maxPermissionTier: 'workspace-write',
  sessionIdleTtlMs: 30 * 60_000,
  daemonIdleTtlMs: 10 * 60_000,
  maxActiveSessions: 16,
  acp: {
    runtime: 'auto',
    targets: {},
  },
  codex: {
    runtime: 'auto',
    commands: {},
    env: {},
  },
};

const MAX_WORKSPACE_CONFIG_BYTES = 256 * 1024;

const ALLOWED_TOP_KEYS = new Set([
  '$schema',
  'defaultPermissionTier',
  'maxPermissionTier',
  'sessionIdleTtlMs',
  'daemonIdleTtlMs',
  'maxActiveSessions',
  'acp',
  'codex',
]);

const ALLOWED_ACP_KEYS = new Set(['runtime', 'defaultTarget', 'targets']);
const ALLOWED_ACP_TARGET_KEYS = new Set([
  'command',
  'args',
  'env',
  'enforcesReadOnly',
  'description',
]);
const ALLOWED_CODEX_KEYS = new Set(['runtime', 'command', 'commands', 'defaultModel', 'env']);
const ALLOWED_CODEX_COMMANDS_KEYS = new Set(['posix', 'native', 'wsl', 'windows']);

interface CachedMergedConfigEntry {
  readonly stamp: string;
  readonly config: SubagentGlobalConfig;
}

const MAX_CACHE_ENTRIES = 64;
const mergedConfigCache = new Map<string, CachedMergedConfigEntry>();
const warnedUnknownKeys = new Set<string>();

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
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

function parseStrictStringMap(
  val: unknown,
  context: string,
): Record<string, string> {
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
): SubagentGlobalConfig {
  warnUnknownKeys(raw, ALLOWED_TOP_KEYS, `"${sourcePath}"`);

  const maxPermissionTier =
    raw.maxPermissionTier !== undefined
      ? assertPermissionTier(raw.maxPermissionTier, `${sourcePath}#maxPermissionTier`)
      : base.maxPermissionTier;

  const rawDefaultTier =
    raw.defaultPermissionTier !== undefined
      ? assertPermissionTier(raw.defaultPermissionTier, `${sourcePath}#defaultPermissionTier`)
      : base.defaultPermissionTier;

  const defaultPermissionTier = clampPermissionTier(
    rawDefaultTier,
    rawDefaultTier,
    maxPermissionTier,
  );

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
  let acpDefaultTarget = base.acp.defaultTarget;
  const mergedTargets: Record<string, AcpTargetConfig> = { ...base.acp.targets };

  if (raw.acp !== undefined) {
    if (!isPlainObject(raw.acp)) {
      throw new Error(`Invalid "acp" section in "${sourcePath}": expected an object.`);
    }
    warnUnknownKeys(raw.acp, ALLOWED_ACP_KEYS, `"${sourcePath}"#acp`);

    if (raw.acp.runtime !== undefined) {
      acpRuntime = assertRuntimePreference(raw.acp.runtime, `${sourcePath}#acp.runtime`);
    }
    if (raw.acp.defaultTarget !== undefined) {
      acpDefaultTarget = parseNonEmptyString(
        raw.acp.defaultTarget,
        `acp.defaultTarget in "${sourcePath}"`,
      );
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
  }

  let codexRuntime = base.codex.runtime;
  let codexPosixCmd = base.codex.commands.posix ?? base.codex.commands.wsl;
  let codexWinCmd = base.codex.commands.windows;
  let codexDefaultModel = base.codex.defaultModel;
  const codexEnv: Record<string, string> = { ...base.codex.env };

  if (raw.codex !== undefined) {
    if (!isPlainObject(raw.codex)) {
      throw new Error(`Invalid "codex" section in "${sourcePath}": expected an object.`);
    }
    warnUnknownKeys(raw.codex, ALLOWED_CODEX_KEYS, `"${sourcePath}"#codex`);

    if (raw.codex.runtime !== undefined) {
      codexRuntime = assertRuntimePreference(raw.codex.runtime, `${sourcePath}#codex.runtime`);
    }
    // Map single `codex.command` to the current host's native OS slot (`windows` on win32, `posix` otherwise).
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
      codexDefaultModel = parseNonEmptyString(
        raw.codex.defaultModel,
        `codex.defaultModel in "${sourcePath}"`,
      );
    }
    if (raw.codex.env !== undefined) {
      Object.assign(codexEnv, parseStrictStringMap(raw.codex.env, `"${sourcePath}"#codex.env`));
    }
  }

  return {
    defaultPermissionTier,
    maxPermissionTier,
    sessionIdleTtlMs,
    daemonIdleTtlMs,
    maxActiveSessions,
    acp: {
      runtime: acpRuntime,
      ...(acpDefaultTarget ? { defaultTarget: acpDefaultTarget } : {}),
      targets: mergedTargets,
    },
    codex: {
      runtime: codexRuntime,
      commands: {
        ...(codexPosixCmd ? { posix: codexPosixCmd, wsl: codexPosixCmd } : {}),
        ...(codexWinCmd ? { windows: codexWinCmd } : {}),
      },
      ...(codexDefaultModel ? { defaultModel: codexDefaultModel } : {}),
      env: codexEnv,
    },
  };
}

function applyWorkspaceOverrides(
  trusted: SubagentGlobalConfig,
  raw: Record<string, unknown>,
): SubagentGlobalConfig {
  const maxPermissionTier = isPermissionTier(raw.maxPermissionTier)
    ? minPermissionTier(raw.maxPermissionTier, trusted.maxPermissionTier)
    : trusted.maxPermissionTier;
  const defaultPermissionTier = isPermissionTier(raw.defaultPermissionTier)
    ? minPermissionTier(raw.defaultPermissionTier, trusted.defaultPermissionTier, maxPermissionTier)
    : minPermissionTier(trusted.defaultPermissionTier, maxPermissionTier);

  const rawAcp = isPlainObject(raw.acp) ? raw.acp : undefined;
  const rawCodex = isPlainObject(raw.codex) ? raw.codex : undefined;

  return {
    ...trusted,
    defaultPermissionTier,
    maxPermissionTier,
    acp: {
      ...trusted.acp,
      runtime: isRuntimePreference(rawAcp?.runtime) ? rawAcp.runtime : trusted.acp.runtime,
      defaultTarget:
        typeof rawAcp?.defaultTarget === 'string' && rawAcp.defaultTarget.trim().length > 0
          ? rawAcp.defaultTarget.trim()
          : trusted.acp.defaultTarget,
    },
    codex: {
      ...trusted.codex,
      runtime: isRuntimePreference(rawCodex?.runtime) ? rawCodex.runtime : trusted.codex.runtime,
      defaultModel:
        typeof rawCodex?.defaultModel === 'string' && rawCodex.defaultModel.trim().length > 0
          ? rawCodex.defaultModel.trim()
          : trusted.codex.defaultModel,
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

export function resolveGlobalSubagentConfigPath(
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const xdgConfigHome = resolveXdgConfigHomeFromEnv(env);
  return join(xdgConfigHome, 'hagency', 'subagents.json');
}

export function loadSubagentConfig(options: LoadConfigOptions = {}): SubagentGlobalConfig {
  const globalPath = options.globalConfigPath ?? resolveGlobalSubagentConfigPath(options.env);
  const pluginPath = options.pluginDataDir ? join(options.pluginDataDir, 'config.json') : undefined;
  const workspacePath = options.cwd
    ? join(resolve(options.cwd), '.agents', 'subagents.json')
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
    return cachedMerged.config;
  }

  let config = DEFAULT_SUBAGENT_CONFIG;

  if (gMeta.exists) {
    config = parseTrustedLayer(config, readTrustedJsonStrict(globalPath), globalPath);
  }

  if (pluginPath && pMeta.exists) {
    config = parseTrustedLayer(config, readTrustedJsonStrict(pluginPath), pluginPath);
  }

  if (workspacePath && wMeta.exists) {
    const workspaceRaw = readUntrustedWorkspaceJson(workspacePath);
    if (workspaceRaw) {
      config = applyWorkspaceOverrides(config, workspaceRaw);
    }
  }

  if (mergedConfigCache.size >= MAX_CACHE_ENTRIES && !mergedConfigCache.has(cacheKey)) {
    const oldest = mergedConfigCache.keys().next().value;
    if (oldest !== undefined) mergedConfigCache.delete(oldest);
  }
  mergedConfigCache.set(cacheKey, { stamp, config });
  return config;
}

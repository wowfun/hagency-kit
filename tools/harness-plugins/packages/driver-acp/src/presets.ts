import { statSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import {
  detectHostEnvironment,
  findBinaryCandidatesAsync,
  getCachedExecutableVersion,
  getEnvCaseInsensitive,
  loadSubagentConfig,
  resolveCallerHomeDir,
  selectCandidateByPreference,
  translatePathForTargetAsync,
  type AcpTargetConfig,
  type CandidateBinary,
  type HostEnvironment,
  type PermissionTier,
  type ResolvedRuntime,
  type RuntimePreference,
  type SubagentGlobalConfig,
  type TargetDescriptor,
} from '@hagency/subagent-core';

export interface BuiltinAcpPreset {
  readonly id: string;
  readonly label: string;
  readonly binaryNames: readonly string[];
  readonly baseArgs: readonly string[];
  readonly description: string;
  readonly enforcesReadOnlyNatively: boolean;
  readonly preferredModesByTier?: Readonly<Record<PermissionTier, readonly string[]>>;
  getSpawnIsolationBucket?(tier: PermissionTier): string;
  buildLaunchOverrides?(tier: PermissionTier): {
    readonly extraArgs?: readonly string[];
    readonly extraEnv?: Readonly<Record<string, string>>;
  };
}

const OPENCODE_READ_ONLY_PERMISSION = JSON.stringify({
  '*': 'deny',
  read: 'allow',
  glob: 'allow',
  grep: 'allow',
  list: 'allow',
  question: 'allow',
  todoread: 'allow',
});

const OPENCODE_ASK_MUTATIONS_PERMISSION = JSON.stringify({
  '*': 'ask',
  read: 'allow',
  glob: 'allow',
  grep: 'allow',
  list: 'allow',
  question: 'allow',
  todoread: 'allow',
  todowrite: 'allow',
});

const OPENCODE_FULL_ACCESS_PERMISSION = JSON.stringify({
  '*': 'allow',
  question: 'allow',
});

export function getOpenCodePermissionBucket(
  tier: PermissionTier,
): 'read-only' | 'ask' | 'full-access' {
  if (tier === 'read-only') return 'read-only';
  if (tier === 'full-access') return 'full-access';
  return 'ask';
}

export function getDshPermissionMode(
  tier: PermissionTier,
): 'read-only' | 'workspace-write' | 'danger-full-access' {
  if (tier === 'read-only') return 'read-only';
  if (tier === 'full-access') return 'danger-full-access';
  return 'workspace-write';
}

const BUILTIN_ACP_PRESETS: readonly BuiltinAcpPreset[] = [
  {
    id: 'agy',
    label: 'Antigravity CLI (ACP)',
    binaryNames: ['agy'],
    baseArgs: ['acp', '--stdio'],
    description: 'Google Antigravity CLI native ACP server (`agy acp --stdio`).',
    enforcesReadOnlyNatively: false,
    preferredModesByTier: {
      'read-only': ['plan', 'read-only'],
      'workspace-write': ['auto', 'default', 'workspace-write'],
      'auto-review': ['accept-edits', 'auto'],
      'full-access': ['accept-edits', 'auto'],
    },
    getSpawnIsolationBucket(tier) {
      return tier === 'full-access' ? 'dangerously-skip-permissions' : 'sandbox';
    },
    buildLaunchOverrides(tier) {
      const extraEnv = {
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      };
      if (tier === 'full-access') {
        return { extraArgs: ['--dangerously-skip-permissions'], extraEnv };
      }
      return { extraArgs: ['--sandbox'], extraEnv };
    },
  },
  {
    id: 'dsh',
    label: 'DeepSeek Harness (ACP)',
    binaryNames: ['dsh'],
    baseArgs: ['--profile', 'acp'],
    description:
      'DeepSeek Harness native ACP v1 profile (`dsh --profile acp`) with DSH_PERMISSION_MODE isolation.',
    enforcesReadOnlyNatively: true,
    preferredModesByTier: {
      'read-only': ['read-only', 'plan'],
      'workspace-write': ['auto', 'workspace-write', 'default'],
      'auto-review': ['auto', 'accept-edits'],
      'full-access': ['danger-full-access', 'full-access', 'auto'],
    },
    getSpawnIsolationBucket(tier) {
      return getDshPermissionMode(tier);
    },
    buildLaunchOverrides(tier) {
      return {
        extraEnv: {
          DSH_PERMISSION_MODE: getDshPermissionMode(tier),
        },
      };
    },
  },
  {
    id: 'opencode',
    label: 'OpenCode (ACP)',
    binaryNames: ['opencode'],
    baseArgs: ['acp'],
    description: 'OpenCode CLI ACP server (`opencode acp`) with OPENCODE_PERMISSION enforcement.',
    enforcesReadOnlyNatively: true,
    preferredModesByTier: {
      'read-only': ['plan'],
      'workspace-write': ['build'],
      'auto-review': ['build'],
      'full-access': ['build'],
    },
    getSpawnIsolationBucket(tier) {
      return getOpenCodePermissionBucket(tier);
    },
    buildLaunchOverrides(tier) {
      const bucket = getOpenCodePermissionBucket(tier);
      if (bucket === 'read-only') {
        return { extraEnv: { OPENCODE_PERMISSION: OPENCODE_READ_ONLY_PERMISSION } };
      }
      if (bucket === 'full-access') {
        return { extraEnv: { OPENCODE_PERMISSION: OPENCODE_FULL_ACCESS_PERMISSION } };
      }
      return { extraEnv: { OPENCODE_PERMISSION: OPENCODE_ASK_MUTATIONS_PERMISSION } };
    },
  },
  {
    id: 'codex-acp',
    label: 'Codex ACP Adapter',
    binaryNames: ['codex-acp'],
    baseArgs: [],
    description: 'External @agentclientprotocol/codex-acp stdio server.',
    enforcesReadOnlyNatively: true,
    preferredModesByTier: {
      'read-only': ['read-only'],
      'workspace-write': ['workspace-write'],
      'auto-review': ['agent', 'workspace-write'],
      'full-access': ['agent-full-access'],
    },
    buildLaunchOverrides(tier) {
      const initialMode =
        tier === 'read-only'
          ? 'read-only'
          : tier === 'workspace-write'
            ? 'workspace-write'
            : tier === 'auto-review'
              ? 'agent'
              : 'agent-full-access';
      return { extraEnv: { INITIAL_AGENT_MODE: initialMode } };
    },
  },
  {
    id: 'gemini',
    label: 'Gemini CLI (ACP)',
    binaryNames: ['gemini'],
    baseArgs: ['--experimental-acp'],
    description: 'Gemini CLI experimental ACP server.',
    enforcesReadOnlyNatively: false,
    preferredModesByTier: {
      'read-only': ['plan', 'read-only'],
      'workspace-write': ['default', 'auto', 'workspace-write'],
      'auto-review': ['auto_edit', 'accept-edits', 'auto'],
      'full-access': ['yolo', 'full-access'],
    },
  },
];

export interface ResolvedAcpLaunchSpec {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly runtime: ResolvedRuntime;
  readonly env: Readonly<Record<string, string>>;
  readonly enforcesReadOnlyNatively: boolean;
  readonly preferredModesByTier?: Readonly<Record<PermissionTier, readonly string[]>>;
  getSpawnIsolationBucket?(tier: PermissionTier): string;
}

const WINDOWS_APPS_PATH_RE = /[/\\]WindowsApps[/\\]/i;
const GIT_BASH_CACHE_TTL_MS = 120_000;
const gitBashDiscoveryCache = new Map<
  string,
  { readonly resolvedPath: string | undefined; readonly expiresAt: number }
>();

function isRegularNonAliasFile(filePath: string): boolean {
  if (WINDOWS_APPS_PATH_RE.test(filePath)) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export async function resolveWindowsGitBashPathAsync(options: {
  readonly hostEnv: HostEnvironment;
  readonly envPath: string;
  readonly homeDir: string;
}): Promise<string | undefined> {
  const { hostEnv, envPath, homeDir } = options;
  if (hostEnv.platform !== 'win32' && !hostEnv.isWsl) return undefined;

  const cacheKey = `${hostEnv.platform}::${hostEnv.windowsMountRoot}::${envPath}::${homeDir}`;
  const now = Date.now();
  const cached = gitBashDiscoveryCache.get(cacheKey);
  if (cached && now < cached.expiresAt) {
    return cached.resolvedPath;
  }

  const candidateHostPaths: string[] = [];
  const gitBins = await findBinaryCandidatesAsync('git', hostEnv, envPath, 'windows', homeDir).catch(
    () => [] as CandidateBinary[],
  );
  for (const g of gitBins) {
    if (g.runtime !== 'windows') continue;
    const sepJoin = hostEnv.platform === 'win32' ? win32.join : join;
    const sepDir = hostEnv.platform === 'win32' ? win32.dirname : dirname;
    const gitDir = sepDir(g.path);
    candidateHostPaths.push(
      sepJoin(gitDir, '..', 'bin', 'bash.exe'),
      sepJoin(gitDir, '..', '..', 'bin', 'bash.exe'),
    );
  }

  if (hostEnv.platform === 'win32') {
    for (const root of [
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.LOCALAPPDATA ? win32.join(process.env.LOCALAPPDATA, 'Programs') : undefined,
      'C:\\Program Files',
      'D:\\Program Files',
    ]) {
      if (root) candidateHostPaths.push(win32.join(root, 'Git', 'bin', 'bash.exe'));
    }
  } else if (hostEnv.isWsl) {
    const mnt = hostEnv.windowsMountRoot.replace(/\/+$/, '') || '/mnt';
    for (const drive of ['c', 'd', 'e']) {
      candidateHostPaths.push(
        `${mnt}/${drive}/Program Files/Git/bin/bash.exe`,
        `${mnt}/${drive}/Program Files (x86)/Git/bin/bash.exe`,
      );
    }
    for (const winUserDir of hostEnv.windowsUserDirs) {
      candidateHostPaths.push(join(winUserDir, 'AppData', 'Local', 'Programs', 'Git', 'bin', 'bash.exe'));
    }
  }

  let resolvedPath: string | undefined;
  for (const cand of candidateHostPaths) {
    if (isRegularNonAliasFile(cand)) {
      resolvedPath = await translatePathForTargetAsync(cand, 'windows', hostEnv);
      break;
    }
  }
  gitBashDiscoveryCache.set(cacheKey, {
    resolvedPath,
    expiresAt: now + GIT_BASH_CACHE_TTL_MS,
  });
  return resolvedPath;
}

function isWindowsCompatibleCallerShell(raw: string, hostEnv: HostEnvironment): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (WINDOWS_APPS_PATH_RE.test(trimmed)) return false;
  if (/^[a-zA-Z]:[/\\]/.test(trimmed) || /^\\\\/.test(trimmed)) return true;
  if (hostEnv.isWsl) {
    const mnt = hostEnv.windowsMountRoot.replace(/\/+$/, '') || '/mnt';
    if (trimmed.startsWith(`${mnt}/`)) return true;
  }
  return false;
}

function looksLikeOpenCodeBinary(spec: ResolvedAcpLaunchSpec): boolean {
  return (
    spec.id === 'opencode' ||
    /(?:^|[/\\])opencode(?:\.(?:exe|cmd|bat|ps1))?$/i.test(spec.command.trim())
  );
}

async function enrichOpenCodeWindowsLaunchSpecAsync(
  spec: ResolvedAcpLaunchSpec,
  hostEnv: HostEnvironment,
  envPath: string,
  homeDir: string,
  callerEnv?: Readonly<Record<string, string>>,
): Promise<ResolvedAcpLaunchSpec> {
  if (!looksLikeOpenCodeBinary(spec) || spec.runtime !== 'windows') return spec;

  const rawTargetShell = getEnvCaseInsensitive(spec.env, 'SHELL')?.trim();
  const hasTargetShell = Boolean(rawTargetShell);
  const rawTargetGitBash = getEnvCaseInsensitive(spec.env, 'OPENCODE_GIT_BASH_PATH')?.trim();
  const hasTargetGitBash = Boolean(rawTargetGitBash);
  if (hasTargetShell && hasTargetGitBash) {
    return spec;
  }

  const targetWinGitBash =
    rawTargetGitBash && isWindowsCompatibleCallerShell(rawTargetGitBash, hostEnv)
      ? await translatePathForTargetAsync(rawTargetGitBash, 'windows', hostEnv)
      : undefined;

  const rawCallerShell = getEnvCaseInsensitive(callerEnv, 'SHELL')?.trim();
  const callerWinShell =
    rawCallerShell && isWindowsCompatibleCallerShell(rawCallerShell, hostEnv)
      ? await translatePathForTargetAsync(rawCallerShell, 'windows', hostEnv)
      : undefined;

  const rawCallerGitBash = getEnvCaseInsensitive(callerEnv, 'OPENCODE_GIT_BASH_PATH')?.trim();
  const callerGitBash =
    rawCallerGitBash && isWindowsCompatibleCallerShell(rawCallerGitBash, hostEnv)
      ? await translatePathForTargetAsync(rawCallerGitBash, 'windows', hostEnv)
      : undefined;

  const needsAutoProbe =
    (!hasTargetGitBash && !callerGitBash) ||
    (!hasTargetShell && !callerWinShell && !targetWinGitBash && !callerGitBash);
  const autoGitBash = needsAutoProbe
    ? await resolveWindowsGitBashPathAsync({
        hostEnv,
        envPath,
        homeDir,
      })
    : undefined;

  const nextGitBash = !hasTargetGitBash ? (callerGitBash ?? autoGitBash) : undefined;
  const nextShell = !hasTargetShell
    ? (callerWinShell ?? targetWinGitBash ?? callerGitBash ?? autoGitBash)
    : undefined;

  if (!nextGitBash && !nextShell) return spec;
  return {
    ...spec,
    env: {
      ...spec.env,
      ...(nextGitBash ? { OPENCODE_GIT_BASH_PATH: nextGitBash } : {}),
      ...(nextShell ? { SHELL: nextShell } : {}),
    },
  };
}

function buildPresetLaunchSpec(
  preset: BuiltinAcpPreset,
  picked: CandidateBinary,
  tier: PermissionTier,
): ResolvedAcpLaunchSpec {
  const overrides = preset.buildLaunchOverrides?.(tier);
  return {
    id: preset.id,
    label: preset.label,
    command: picked.path,
    args: [...preset.baseArgs, ...(overrides?.extraArgs ?? [])],
    runtime: picked.runtime,
    env: overrides?.extraEnv ?? {},
    enforcesReadOnlyNatively: preset.enforcesReadOnlyNatively,
    ...(preset.preferredModesByTier ? { preferredModesByTier: preset.preferredModesByTier } : {}),
    ...(preset.getSpawnIsolationBucket
      ? { getSpawnIsolationBucket: (t: PermissionTier) => preset.getSpawnIsolationBucket!(t) }
      : {}),
  };
}

async function resolveConfiguredTargetAsync(
  id: string,
  cfg: AcpTargetConfig,
  preference: RuntimePreference,
  hostEnv: HostEnvironment,
  envPath: string,
  homeDir: string,
): Promise<ResolvedAcpLaunchSpec | undefined> {
  const candidates = await findBinaryCandidatesAsync(
    cfg.command,
    hostEnv,
    envPath,
    preference,
    homeDir,
  );
  const picked = selectCandidateByPreference(candidates, preference, hostEnv);
  if (!picked) return undefined;
  return {
    id,
    label: cfg.description ?? `Custom ACP (${id})`,
    command: picked.path,
    args: cfg.args ?? [],
    runtime: picked.runtime,
    env: cfg.env ?? {},
    enforcesReadOnlyNatively: cfg.enforcesReadOnly ?? false,
  };
}

export async function listAvailableAcpTargetsAsync(options: {
  readonly cwd?: string;
  readonly pluginDataDir?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly hostEnv?: HostEnvironment;
  readonly envPath?: string;
  readonly config?: SubagentGlobalConfig;
}): Promise<TargetDescriptor[]> {
  const hostEnv = options.hostEnv ?? detectHostEnvironment();
  const envPath =
    options.envPath ??
    (options.callerEnv
      ? getEnvCaseInsensitive(options.callerEnv, 'PATH') ?? ''
      : process.env.PATH ?? process.env.Path ?? '');
  const homeDir = resolveCallerHomeDir(options.callerEnv);
  const config =
    options.config ??
    loadSubagentConfig({
      cwd: options.cwd,
      pluginDataDir: options.pluginDataDir,
      ...(options.callerEnv ? { env: options.callerEnv } : {}),
    });
  const pref = config.acp.runtime;

  const customEntries = Object.entries(config.acp.targets);
  const customIds = new Set(customEntries.map(([id]) => id));
  const configuredDefaultId = config.acp.defaultTarget;

  const [customResults, presetResults] = await Promise.all([
    Promise.all(
      customEntries.map(async ([id, targetCfg]): Promise<TargetDescriptor> => {
        const resolved = await resolveConfiguredTargetAsync(
          id,
          targetCfg,
          pref,
          hostEnv,
          envPath,
          homeDir,
        );
        const available = Boolean(resolved);
        const isConfiguredDefault = configuredDefaultId === id;
        return {
          id,
          driver: 'acp',
          label: targetCfg.description ?? `Custom ACP (${id})`,
          available,
          runtime: resolved?.runtime ?? hostEnv.hostRuntime,
          ...(resolved ? { binaryPath: resolved.command } : {}),
          isDefault: isConfiguredDefault && available,
          notes: resolved
            ? targetCfg.description
            : isConfiguredDefault
              ? `Configured defaultTarget "${id}" command "${targetCfg.command}" is unavailable for runtime="${pref}"; run without explicit target will fail.`
              : `Configured command "${targetCfg.command}" not found for runtime="${pref}"`,
        };
      }),
    ),
    Promise.all(
      BUILTIN_ACP_PRESETS.filter((p) => !customIds.has(p.id)).map(
        async (preset): Promise<TargetDescriptor> => {
          const nested = await Promise.all(
            preset.binaryNames.map((b) =>
              findBinaryCandidatesAsync(b, hostEnv, envPath, pref, homeDir),
            ),
          );
          const picked = selectCandidateByPreference(nested.flat(), pref, hostEnv);
          const available = Boolean(picked);
          const isConfiguredDefault = configuredDefaultId === preset.id;
          const cachedVer = picked ? getCachedExecutableVersion(picked.path) : undefined;
          return {
            id: preset.id,
            driver: 'acp',
            label: preset.label,
            available,
            runtime: picked?.runtime ?? hostEnv.hostRuntime,
            ...(picked ? { binaryPath: picked.path } : {}),
            ...(cachedVer ? { version: cachedVer } : {}),
            isDefault: isConfiguredDefault && available,
            notes:
              !available && isConfiguredDefault
                ? `${preset.description} (Configured defaultTarget "${preset.id}" is unavailable for runtime="${pref}"; run without explicit target will fail.)`
                : preset.description,
          };
        },
      ),
    ),
  ]);

  const results = [...customResults, ...presetResults];

  if (configuredDefaultId) {
    if (!results.some((r) => r.id === configuredDefaultId)) {
      results.unshift({
        id: configuredDefaultId,
        driver: 'acp',
        label: `Configured Default (${configuredDefaultId})`,
        available: false,
        runtime: hostEnv.hostRuntime,
        isDefault: false,
        notes: `Unknown configured defaultTarget "${configuredDefaultId}"; run without explicit target will fail until configured or overridden.`,
      });
    }
    return results;
  }

  const firstAvail = results.find((r) => r.available);
  if (firstAvail) {
    const idx = results.indexOf(firstAvail);
    results[idx] = { ...firstAvail, isDefault: true };
  }

  return results;
}

export async function resolveAcpTargetSpecAsync(options: {
  readonly targetId?: string;
  readonly runtimePreference: RuntimePreference;
  readonly permissionTier: PermissionTier;
  readonly cwd?: string;
  readonly pluginDataDir?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly envPath?: string;
  readonly hostEnv?: HostEnvironment;
  readonly config?: SubagentGlobalConfig;
}): Promise<ResolvedAcpLaunchSpec> {
  const hostEnv = options.hostEnv ?? detectHostEnvironment();
  const envPath =
    options.envPath ??
    (options.callerEnv
      ? getEnvCaseInsensitive(options.callerEnv, 'PATH') ?? ''
      : process.env.PATH ?? process.env.Path ?? '');
  const homeDir = resolveCallerHomeDir(options.callerEnv);
  const config =
    options.config ??
    loadSubagentConfig({
      cwd: options.cwd,
      pluginDataDir: options.pluginDataDir,
      ...(options.callerEnv ? { env: options.callerEnv } : {}),
    });

  const tryResolveById = async (id: string): Promise<ResolvedAcpLaunchSpec | undefined> => {
    const customCfg = config.acp.targets[id];
    if (customCfg) {
      const resolvedCustom = await resolveConfiguredTargetAsync(
        id,
        customCfg,
        options.runtimePreference,
        hostEnv,
        envPath,
        homeDir,
      );
      return resolvedCustom
        ? enrichOpenCodeWindowsLaunchSpecAsync(
            resolvedCustom,
            hostEnv,
            envPath,
            homeDir,
            options.callerEnv,
          )
        : undefined;
    }
    const preset = BUILTIN_ACP_PRESETS.find((p) => p.id === id);
    if (!preset) return undefined;
    const nested = await Promise.all(
      preset.binaryNames.map((b) =>
        findBinaryCandidatesAsync(b, hostEnv, envPath, options.runtimePreference, homeDir),
      ),
    );
    const picked = selectCandidateByPreference(nested.flat(), options.runtimePreference, hostEnv);
    if (!picked) return undefined;
    return enrichOpenCodeWindowsLaunchSpecAsync(
      buildPresetLaunchSpec(preset, picked, options.permissionTier),
      hostEnv,
      envPath,
      homeDir,
      options.callerEnv,
    );
  };

  const explicitTargetId = options.targetId ?? config.acp.defaultTarget;
  if (explicitTargetId) {
    const knownCustom = Boolean(config.acp.targets[explicitTargetId]);
    const knownPreset = BUILTIN_ACP_PRESETS.some((p) => p.id === explicitTargetId);
    if (!knownCustom && !knownPreset) {
      throw new Error(
        `Unknown ACP target "${explicitTargetId}". Call inspect(action="targets") to inspect available presets or add it to ~/.config/hagency/harness-plugins.json.`,
      );
    }
    const exact = await tryResolveById(explicitTargetId);
    if (!exact) {
      throw new Error(
        `ACP target "${explicitTargetId}" is not installed or unavailable for runtime "${options.runtimePreference}".`,
      );
    }
    return exact;
  }

  for (const id of Object.keys(config.acp.targets)) {
    const found = await tryResolveById(id);
    if (found) return found;
  }
  for (const preset of BUILTIN_ACP_PRESETS) {
    const found = await tryResolveById(preset.id);
    if (found) return found;
  }

  throw new Error(
    `No ACP-compatible harness binary was detected for runtime="${options.runtimePreference}" (checked: agy, dsh, opencode, codex-acp, gemini).`,
  );
}

import { statSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import {
  deriveBuiltinAcpProfileDefaults,
  detectHostEnvironment,
  findBinaryCandidatesAsync,
  getCachedExecutableVersion,
  getEnvCaseInsensitive,
  isAutoReviewAccessProfile,
  resolveCallerHomeDir,
  selectCandidateByPreference,
  translatePathForTargetAsync,
  type AcpCustomTargetSpec,
  type AcpInteractiveDriverInput,
  type BuiltinAcpProfileDefaults,
  type CandidateBinary,
  type HarnessRuntimeCache,
  type HostEnvironment,
  type InteractiveAccessProfile,
  type ResolvedRuntime,
  type RuntimePreference,
  type TargetDescriptor,
} from '@hagency/harness-core';

export interface BuiltinAcpPreset {
  readonly id: string;
  readonly label: string;
  readonly binaryNames: readonly string[];
  readonly baseArgs: readonly string[];
  readonly description: string;
  readonly enforcesReadOnlyNatively: boolean;
  deriveProfileDefaults(profile: InteractiveAccessProfile): BuiltinAcpProfileDefaults;
}

const DEFAULT_ACP_DRIVER_INPUT: AcpInteractiveDriverInput = {
  runtime: 'auto',
  targets: {},
};

function requirePresetDefaults(
  presetId: string,
  profile: InteractiveAccessProfile,
): BuiltinAcpProfileDefaults {
  return (
    deriveBuiltinAcpProfileDefaults(presetId, profile) ?? {
      preferredModes: [],
    }
  );
}

const BUILTIN_ACP_PRESETS: readonly BuiltinAcpPreset[] = [
  {
    id: 'agy',
    label: 'Antigravity CLI (ACP)',
    binaryNames: ['agy'],
    baseArgs: ['acp', '--stdio'],
    description: 'Google Antigravity CLI native ACP server (`agy acp --stdio`).',
    enforcesReadOnlyNatively: false,
    deriveProfileDefaults: (profile) => requirePresetDefaults('agy', profile),
  },
  {
    id: 'dsh',
    label: 'DeepSeek Harness (ACP)',
    binaryNames: ['dsh'],
    baseArgs: ['--profile', 'acp'],
    description:
      'DeepSeek Harness native ACP v1 profile (`dsh --profile acp`) with DSH_PERMISSION_MODE isolation.',
    enforcesReadOnlyNatively: true,
    deriveProfileDefaults: (profile) => requirePresetDefaults('dsh', profile),
  },
  {
    id: 'opencode',
    label: 'OpenCode (ACP)',
    binaryNames: ['opencode'],
    baseArgs: ['acp'],
    description: 'OpenCode CLI ACP server (`opencode acp`) with OPENCODE_PERMISSION enforcement.',
    enforcesReadOnlyNatively: true,
    deriveProfileDefaults: (profile) => requirePresetDefaults('opencode', profile),
  },
  {
    id: 'codex-acp',
    label: 'Codex ACP Adapter',
    binaryNames: ['codex-acp'],
    baseArgs: [],
    description: 'Extra @agentclientprotocol/codex-acp stdio server.',
    enforcesReadOnlyNatively: true,
    deriveProfileDefaults: (profile) => requirePresetDefaults('codex-acp', profile),
  },
  {
    id: 'gemini',
    label: 'Gemini CLI (ACP)',
    binaryNames: ['gemini'],
    baseArgs: ['--experimental-acp'],
    description: 'Gemini CLI experimental ACP server.',
    enforcesReadOnlyNatively: false,
    deriveProfileDefaults: (profile) => requirePresetDefaults('gemini', profile),
  },
];

export const READ_ONLY_PROBE_PROFILE: InteractiveAccessProfile = {
  profileId: 'read-only',
  privilegeRank: 0,
  requiresReadOnlyMode: true,
};

export interface ResolvedAcpLaunchSpec {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly runtime: ResolvedRuntime;
  readonly env: Readonly<Record<string, string>>;
  readonly enforcesReadOnlyNatively: boolean;
  readonly initialIsolationBucket?: string;
  resolveProfileModes(profile: InteractiveAccessProfile): readonly string[];
  resolveProfileIsolationBucket(profile: InteractiveAccessProfile): string | undefined;
}

const WINDOWS_APPS_PATH_RE = /[/\\]WindowsApps[/\\]/i;
const GIT_BASH_CACHE_TTL_MS = 120_000;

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
  readonly cache?: HarnessRuntimeCache;
}): Promise<string | undefined> {
  const { hostEnv, envPath, homeDir, cache } = options;
  if (hostEnv.platform !== 'win32' && !hostEnv.isWsl) return undefined;

  const cacheKey = `git-bash::${hostEnv.platform}::${hostEnv.windowsMountRoot}::${envPath}::${homeDir}`;
  const cached = cache?.getCustom<{ readonly resolvedPath: string | undefined }>(cacheKey);
  if (cached !== undefined) {
    return cached.resolvedPath;
  }

  const candidateHostPaths: string[] = [];
  const gitBins = await findBinaryCandidatesAsync('git', hostEnv, envPath, 'windows', homeDir, {
    ...(cache ? { cache } : {}),
  }).catch(() => [] as CandidateBinary[]);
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
      candidateHostPaths.push(
        join(winUserDir, 'AppData', 'Local', 'Programs', 'Git', 'bin', 'bash.exe'),
      );
    }
  }

  let resolvedPath: string | undefined;
  for (const cand of candidateHostPaths) {
    if (isRegularNonAliasFile(cand)) {
      resolvedPath = await translatePathForTargetAsync(cand, 'windows', hostEnv);
      break;
    }
  }
  cache?.setCustom(cacheKey, { resolvedPath }, GIT_BASH_CACHE_TTL_MS);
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
  cache?: HarnessRuntimeCache,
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
        ...(cache ? { cache } : {}),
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

function genericFallbackModesForProfile(profile: InteractiveAccessProfile): readonly string[] {
  if (profile.requiresReadOnlyMode) {
    return ['read-only', 'plan', 'readonly', 'ask'];
  }
  if (profile.autoApproveSingleAllowOnce) {
    return ['agent-full-access', 'danger-full-access', 'full-access', 'yolo'];
  }
  if (isAutoReviewAccessProfile(profile)) {
    return ['agent', 'accept-edits', 'auto_edit', 'auto', 'build'];
  }
  return ['workspace-write', 'auto', 'build', 'code', 'default'];
}

function buildPresetLaunchSpec(
  preset: BuiltinAcpPreset,
  picked: CandidateBinary,
  accessProfile: InteractiveAccessProfile,
): ResolvedAcpLaunchSpec {
  const derived = preset.deriveProfileDefaults(accessProfile);
  const extraArgs = accessProfile.launchOverrides?.extraArgs ?? derived.extraArgs ?? [];
  const extraEnv = accessProfile.launchOverrides?.extraEnv ?? derived.extraEnv ?? {};
  const initialBucket =
    accessProfile.spawnIsolationBucket ?? derived.spawnIsolationBucket;

  return {
    id: preset.id,
    label: preset.label,
    command: picked.path,
    args: [...preset.baseArgs, ...extraArgs],
    runtime: picked.runtime,
    env: extraEnv,
    enforcesReadOnlyNatively: preset.enforcesReadOnlyNatively,
    ...(initialBucket !== undefined ? { initialIsolationBucket: initialBucket } : {}),
    resolveProfileModes(p: InteractiveAccessProfile): readonly string[] {
      const pDerived = preset.deriveProfileDefaults(p);
      return [
        ...(p.preferredModes ?? pDerived.preferredModes),
        ...genericFallbackModesForProfile(p),
      ];
    },
    resolveProfileIsolationBucket(p: InteractiveAccessProfile): string | undefined {
      return p.spawnIsolationBucket ?? preset.deriveProfileDefaults(p).spawnIsolationBucket;
    },
  };
}

async function resolveConfiguredTargetAsync(
  id: string,
  cfg: AcpCustomTargetSpec,
  preference: RuntimePreference,
  hostEnv: HostEnvironment,
  envPath: string,
  homeDir: string,
  cache?: HarnessRuntimeCache,
): Promise<ResolvedAcpLaunchSpec | undefined> {
  const candidates = await findBinaryCandidatesAsync(
    cfg.command,
    hostEnv,
    envPath,
    preference,
    homeDir,
    cache ? { cache } : undefined,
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
    resolveProfileModes(p: InteractiveAccessProfile): readonly string[] {
      return [...(p.preferredModes ?? []), ...genericFallbackModesForProfile(p)];
    },
    resolveProfileIsolationBucket(p: InteractiveAccessProfile): string | undefined {
      return p.spawnIsolationBucket;
    },
  };
}

export async function listAvailableAcpTargetsAsync(options: {
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly hostEnv?: HostEnvironment;
  readonly envPath?: string;
  readonly acpConfig?: AcpInteractiveDriverInput;
  readonly cache?: HarnessRuntimeCache;
}): Promise<TargetDescriptor[]> {
  const hostEnv = options.hostEnv ?? detectHostEnvironment();
  const envPath =
    options.envPath ??
    (options.callerEnv
      ? getEnvCaseInsensitive(options.callerEnv, 'PATH') ?? ''
      : process.env.PATH ?? process.env.Path ?? '');
  const homeDir = resolveCallerHomeDir(options.callerEnv);
  const acpConfig = options.acpConfig ?? DEFAULT_ACP_DRIVER_INPUT;
  const pref = acpConfig.runtime;
  const cache = options.cache;

  const customEntries = Object.entries(acpConfig.targets);
  const customIds = new Set(customEntries.map(([id]) => id));
  const configuredDefaultId = acpConfig.defaultTarget;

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
          cache,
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
              findBinaryCandidatesAsync(
                b,
                hostEnv,
                envPath,
                pref,
                homeDir,
                cache ? { cache } : undefined,
              ),
            ),
          );
          const picked = selectCandidateByPreference(nested.flat(), pref, hostEnv);
          const available = Boolean(picked);
          const isConfiguredDefault = configuredDefaultId === preset.id;
          const cachedVer = picked ? getCachedExecutableVersion(picked.path, cache) : undefined;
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
  readonly accessProfile: InteractiveAccessProfile;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly envPath?: string;
  readonly hostEnv?: HostEnvironment;
  readonly acpConfig?: AcpInteractiveDriverInput;
  readonly cache?: HarnessRuntimeCache;
}): Promise<ResolvedAcpLaunchSpec> {
  const hostEnv = options.hostEnv ?? detectHostEnvironment();
  const envPath =
    options.envPath ??
    (options.callerEnv
      ? getEnvCaseInsensitive(options.callerEnv, 'PATH') ?? ''
      : process.env.PATH ?? process.env.Path ?? '');
  const homeDir = resolveCallerHomeDir(options.callerEnv);
  const acpConfig = options.acpConfig ?? DEFAULT_ACP_DRIVER_INPUT;
  const cache = options.cache;

  const tryResolveById = async (id: string): Promise<ResolvedAcpLaunchSpec | undefined> => {
    const customCfg = acpConfig.targets[id];
    if (customCfg) {
      const resolvedCustom = await resolveConfiguredTargetAsync(
        id,
        customCfg,
        options.runtimePreference,
        hostEnv,
        envPath,
        homeDir,
        cache,
      );
      return resolvedCustom
        ? enrichOpenCodeWindowsLaunchSpecAsync(
            resolvedCustom,
            hostEnv,
            envPath,
            homeDir,
            options.callerEnv,
            cache,
          )
        : undefined;
    }
    const preset = BUILTIN_ACP_PRESETS.find((p) => p.id === id);
    if (!preset) return undefined;
    const nested = await Promise.all(
      preset.binaryNames.map((b) =>
        findBinaryCandidatesAsync(
          b,
          hostEnv,
          envPath,
          options.runtimePreference,
          homeDir,
          cache ? { cache } : undefined,
        ),
      ),
    );
    const picked = selectCandidateByPreference(nested.flat(), options.runtimePreference, hostEnv);
    if (!picked) return undefined;
    return enrichOpenCodeWindowsLaunchSpecAsync(
      buildPresetLaunchSpec(preset, picked, options.accessProfile),
      hostEnv,
      envPath,
      homeDir,
      options.callerEnv,
      cache,
    );
  };

  const explicitTargetId = options.targetId ?? acpConfig.defaultTarget;
  if (explicitTargetId) {
    const knownCustom = Boolean(acpConfig.targets[explicitTargetId]);
    const knownPreset = BUILTIN_ACP_PRESETS.some((p) => p.id === explicitTargetId);
    if (!knownCustom && !knownPreset) {
      throw new Error(
        `Unknown ACP target "${explicitTargetId}". Call inspect(action="agents") to inspect available presets or add it to ~/.config/hagency/harness-plugins.json.`,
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

  for (const id of Object.keys(acpConfig.targets)) {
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

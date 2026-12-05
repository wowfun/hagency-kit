import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  classifyExecutableRuntime,
  compareComparableVersionsDesc,
  detectHostEnvironment,
  findBinaryCandidatesAsync,
  getCachedExecutableVersion,
  getEnvCaseInsensitive,
  isExecutableFileAsync,
  isWindowsPathMountInWsl,
  loadSubagentConfig,
  normalizeConfiguredExecutablePath,
  parseComparableVersion,
  probeExecutableVersionAsync,
  resolveCallerHomeDir,
  resolveWindowsUserDirsAsync,
  selectCandidateByPreference,
  type ComparableVersion,
  type HostEnvironment,
  type ResolvedRuntime,
  type RuntimePreference,
  type SubagentGlobalConfig,
  type TargetDescriptor,
} from '@hagency/subagent-core';

export interface DiscoveredCodexCandidate {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly runtime: ResolvedRuntime;
  readonly codexHome: string;
  readonly prependPathDirs: readonly string[];
  readonly source: string;
  readonly version?: string;
}

const DISCOVERY_CACHE_TTL_MS = 120_000;
const MAX_CACHE_ENTRIES = 64;
const discoveryCache = new Map<
  string,
  { readonly expiresAt: number; readonly candidates: readonly DiscoveredCodexCandidate[] }
>();
const inFlightDiscoveries = new Map<string, Promise<readonly DiscoveredCodexCandidate[]>>();

const FALLBACK_ZERO_VERSION: ComparableVersion = { core: [0], prerelease: [] };

function isMatchingExtensionArchDir(archDir: string, targetRuntime: 'windows' | 'posix'): boolean {
  const lower = archDir.toLowerCase();
  const isArm = process.arch === 'arm64';
  if (targetRuntime === 'windows') {
    if (!lower.startsWith('win')) return false;
    return isArm
      ? lower.includes('aarch64') || lower.includes('arm64')
      : lower.includes('x86_64') || lower.includes('x64');
  }
  if (process.platform === 'darwin') {
    if (!lower.startsWith('darwin') && !lower.startsWith('macos')) return false;
    return isArm
      ? lower.includes('aarch64') || lower.includes('arm64')
      : lower.includes('x86_64') || lower.includes('x64');
  }
  if (!lower.startsWith('linux')) return false;
  return isArm
    ? lower.includes('aarch64') || lower.includes('arm64')
    : lower.includes('x86_64') || lower.includes('x64');
}

async function dirExistsAsync(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function findExtensionBundledCodexAsync(
  userHomeDir: string,
  targetRuntime: 'windows' | 'posix',
): Promise<string[]> {
  const editorDotDirs = ['.vscode', '.vscode-insiders', '.cursor', '.antigravity'];
  const perEditorMatches = await Promise.all(
    editorDotDirs.map(async (dotDir) => {
      const extRoot = join(userHomeDir, dotDir, 'extensions');
      let entries: string[];
      try {
        entries = await readdir(extRoot);
      } catch {
        return [];
      }
      const chatgptDirs = entries.filter((e) => e.toLowerCase().startsWith('openai.chatgpt-'));
      const foundInEditor = await Promise.all(
        chatgptDirs.map(async (entry) => {
          const binParent = join(extRoot, entry, 'bin');
          let archDirs: string[];
          try {
            archDirs = await readdir(binParent);
          } catch {
            return [];
          }
          const hits: Array<{ ver: ComparableVersion; binPath: string }> = [];
          for (const archDir of archDirs) {
            if (!isMatchingExtensionArchDir(archDir, targetRuntime)) continue;
            const candidateBin =
              targetRuntime === 'windows'
                ? join(binParent, archDir, 'codex.exe')
                : join(binParent, archDir, 'codex');
            if (await isExecutableFileAsync(candidateBin)) {
              hits.push({
                ver: parseComparableVersion(entry) ?? FALLBACK_ZERO_VERSION,
                binPath: candidateBin,
              });
            }
          }
          return hits;
        }),
      );
      return foundInEditor.flat();
    }),
  );

  const matches = perEditorMatches.flat();
  matches.sort((a, b) => compareComparableVersionsDesc(a.ver, b.ver));
  return matches.map((m) => m.binPath);
}

async function findWingetCodexAsync(localAppDataDir: string): Promise<string[]> {
  const packagesRoot = join(localAppDataDir, 'Microsoft', 'WinGet', 'Packages');
  let pkgEntries: string[];
  try {
    pkgEntries = await readdir(packagesRoot);
  } catch {
    return [];
  }
  const codexPkgs = pkgEntries.filter((e) => e.toLowerCase().includes('codex'));
  const hits: string[] = [];
  for (const pkg of codexPkgs) {
    const pkgDir = join(packagesRoot, pkg);
    const directExe = join(pkgDir, 'codex.exe');
    if (await isExecutableFileAsync(directExe)) {
      hits.push(directExe);
      continue;
    }
    try {
      const subEntries = await readdir(pkgDir, { withFileTypes: true });
      for (const sub of subEntries) {
        if (!sub.isDirectory()) continue;
        const nestedExe = join(pkgDir, sub.name, 'codex.exe');
        if (await isExecutableFileAsync(nestedExe)) {
          hits.push(nestedExe);
        }
      }
    } catch {}
  }
  return hits;
}

/**
 * Determines whether a caller-supplied `CODEX_HOME` override can reach a Windows `codex.exe`
 * subprocess launched from WSL:
 * - Preserves explicit `config.codex.env.CODEX_HOME`, native Windows paths (`C:\...`, `\\...`),
 *   and WSL-mounted Windows paths (`/mnt/c/Users/.../.codex`).
 * - Ignores unmounted Linux-local paths (`/home/alice/.codex`) during automatic WSL -> Windows fallback.
 */
export function resolveUsableWindowsCodexHomeInWsl(
  overridePath: string | undefined,
  explicitConfigCodexHome: string | undefined,
  defaultWinUserDir: string | undefined,
  hostEnv: HostEnvironment,
): string {
  if (explicitConfigCodexHome && explicitConfigCodexHome.trim().length > 0) {
    return explicitConfigCodexHome.trim();
  }
  if (overridePath && overridePath.trim().length > 0) {
    const trimmed = overridePath.trim();
    if (
      /^[a-zA-Z]:[\\/]/.test(trimmed) ||
      trimmed.startsWith('\\\\') ||
      isWindowsPathMountInWsl(trimmed, hostEnv.windowsMountRoot)
    ) {
      return trimmed;
    }
  }
  return defaultWinUserDir ? join(defaultWinUserDir, '.codex') : '';
}

export interface DiscoverCodexOptions {
  readonly cwd?: string;
  readonly pluginDataDir?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly hostEnv?: HostEnvironment;
  readonly envPath?: string;
  readonly codexHomeOverride?: string;
  readonly homeDir?: string;
  readonly config?: SubagentGlobalConfig;
  readonly runtimeHint?: RuntimePreference;
  readonly versionRankBudgetMs?: number;
}

export async function discoverCodexCandidatesAsync(
  options: DiscoverCodexOptions = {},
): Promise<DiscoveredCodexCandidate[]> {
  const hostEnv = options.hostEnv ?? detectHostEnvironment();
  const config =
    options.config ??
    loadSubagentConfig({
      cwd: options.cwd,
      pluginDataDir: options.pluginDataDir,
      ...(options.callerEnv ? { env: options.callerEnv } : {}),
    });
  const envPath =
    options.envPath ??
    (options.callerEnv
      ? getEnvCaseInsensitive(options.callerEnv, 'PATH') ?? ''
      : process.env.PATH ?? process.env.Path ?? '');
  const home =
    options.homeDir ?? (options.callerEnv ? resolveCallerHomeDir(options.callerEnv) : homedir());
  const effectiveCodexHomeOverride =
    options.codexHomeOverride ??
    (options.callerEnv
      ? getEnvCaseInsensitive(options.callerEnv, 'CODEX_HOME')
      : process.env.CODEX_HOME);
  const explicitConfigCodexHome = getEnvCaseInsensitive(config.codex.env, 'CODEX_HOME');
  const configuredPosixCmd = config.codex.commands.posix ?? config.codex.commands.wsl;
  const configuredWinCmd = config.codex.commands.windows;
  const disableImplicitDirs =
    getEnvCaseInsensitive(options.callerEnv ?? process.env, 'HAGENCY_DISABLE_IMPLICIT_SEARCH_DIRS') ===
    '1';
  const findOpts =
    options.versionRankBudgetMs !== undefined
      ? { versionRankBudgetMs: options.versionRankBudgetMs }
      : undefined;

  const useDefaultCache = options.versionRankBudgetMs === undefined;
  const cacheKey = [
    hostEnv.platform,
    hostEnv.isWsl ? '1' : '0',
    hostEnv.windowsMountRoot,
    home,
    configuredPosixCmd ?? '',
    configuredWinCmd ?? '',
    effectiveCodexHomeOverride ?? '',
    explicitConfigCodexHome ?? '',
    disableImplicitDirs ? '1' : '0',
    options.runtimeHint ?? 'all',
    envPath,
  ].join('|');

  const now = Date.now();
  if (useDefaultCache) {
    const cached = discoveryCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return [...cached.candidates];
    }
  }

  let inFlight = useDefaultCache ? inFlightDiscoveries.get(cacheKey) : undefined;
  if (!inFlight) {
    inFlight = (async () => {
      const candidates: DiscoveredCodexCandidate[] = [];
      const seenPaths = new Set<string>();

      const addVerifiedCandidate = async (
        binPath: string,
        runtime: ResolvedRuntime,
        codexHome: string,
        source: string,
      ): Promise<boolean> => {
        const dedupeKey = hostEnv.platform === 'win32' ? binPath.toLowerCase() : binPath;
        if (seenPaths.has(dedupeKey)) return true;
        if (!(await isExecutableFileAsync(binPath))) return false;
        seenPaths.add(dedupeKey);

        const siblingCodexPath = join(dirname(binPath), 'codex-path');
        const prependPathDirs = (await dirExistsAsync(siblingCodexPath)) ? [siblingCodexPath] : [];
        const cachedVersion = getCachedExecutableVersion(binPath);

        candidates.push({
          id: `codex-${runtime}`,
          label:
            runtime === 'windows'
              ? 'OpenAI Codex (Windows)'
              : `OpenAI Codex (${runtime.toUpperCase()})`,
          command: binPath,
          runtime,
          codexHome,
          prependPathDirs,
          source,
          ...(cachedVersion ? { version: cachedVersion } : {}),
        });
        return true;
      };

      const finish = (): readonly DiscoveredCodexCandidate[] => {
        if (useDefaultCache) {
          if (discoveryCache.size >= MAX_CACHE_ENTRIES && !discoveryCache.has(cacheKey)) {
            const first = discoveryCache.keys().next().value;
            if (first !== undefined) discoveryCache.delete(first);
          }
          discoveryCache.set(cacheKey, {
            expiresAt: Date.now() + DISCOVERY_CACHE_TTL_MS,
            candidates,
          });
        }
        return candidates;
      };

      if (hostEnv.platform !== 'win32') {
        const posixCodexHome = effectiveCodexHomeOverride || join(home, '.codex');

        if (configuredPosixCmd && options.runtimeHint !== 'windows') {
          const cfgHits = await findBinaryCandidatesAsync(
            configuredPosixCmd,
            hostEnv,
            envPath,
            'wsl',
            home,
            findOpts,
          );
          for (const hit of cfgHits) {
            await addVerifiedCandidate(
              hit.path,
              hit.runtime,
              posixCodexHome,
              'config.codex.commands.posix',
            );
          }
          if (
            candidates.length > 0 &&
            (options.runtimeHint === 'native' ||
              options.runtimeHint === 'wsl' ||
              options.runtimeHint === 'auto')
          ) {
            return finish();
          }
        }

        if (options.runtimeHint !== 'windows') {
          const [pathHits, extBins] = await Promise.all([
            findBinaryCandidatesAsync('codex', hostEnv, envPath, 'wsl', home, findOpts),
            disableImplicitDirs ? Promise.resolve([]) : findExtensionBundledCodexAsync(home, 'posix'),
          ]);
          for (const hit of pathHits) {
            await addVerifiedCandidate(hit.path, hit.runtime, posixCodexHome, 'PATH / user bin');
          }
          for (const extBin of extBins) {
            await addVerifiedCandidate(
              extBin,
              classifyExecutableRuntime(extBin, hostEnv),
              posixCodexHome,
              'IDE extension (POSIX)',
            );
          }
          if (
            candidates.length > 0 &&
            (options.runtimeHint === 'native' ||
              options.runtimeHint === 'wsl' ||
              options.runtimeHint === 'auto')
          ) {
            return finish();
          }
        }

        if (hostEnv.isWsl && options.runtimeHint !== 'wsl' && options.runtimeHint !== 'native') {
          const winUserDirs = disableImplicitDirs ? [] : await resolveWindowsUserDirsAsync(hostEnv);
          const defaultWinHome = resolveUsableWindowsCodexHomeInWsl(
            effectiveCodexHomeOverride,
            explicitConfigCodexHome,
            winUserDirs[0],
            hostEnv,
          );

          if (configuredWinCmd) {
            const mappedWinCmd = normalizeConfiguredExecutablePath(configuredWinCmd, hostEnv);
            if (
              (await addVerifiedCandidate(
                mappedWinCmd,
                'windows',
                defaultWinHome,
                'config.codex.commands.windows',
              )) &&
              options.runtimeHint === 'windows'
            ) {
              return finish();
            }
          }

          const [winPathHits, perUserExtBins, perUserWingetBins] = await Promise.all([
            findBinaryCandidatesAsync('codex', hostEnv, envPath, 'windows', home, findOpts),
            Promise.all(
              winUserDirs.map(async (u) => ({
                userDir: u,
                bins: await findExtensionBundledCodexAsync(u, 'windows'),
              })),
            ),
            Promise.all(
              winUserDirs.map(async (u) => ({
                userDir: u,
                bins: await findWingetCodexAsync(join(u, 'AppData', 'Local')),
              })),
            ),
          ]);

          for (const hit of winPathHits) {
            if (hit.runtime === 'windows') {
              await addVerifiedCandidate(
                hit.path,
                'windows',
                defaultWinHome,
                'Windows PATH / shims',
              );
            }
          }
          for (const { userDir, bins } of perUserWingetBins) {
            const winCodexHome = resolveUsableWindowsCodexHomeInWsl(
              effectiveCodexHomeOverride,
              explicitConfigCodexHome,
              userDir,
              hostEnv,
            );
            for (const wBin of bins) {
              await addVerifiedCandidate(wBin, 'windows', winCodexHome, 'Windows WinGet package');
            }
          }
          for (const { userDir, bins } of perUserExtBins) {
            const winCodexHome = resolveUsableWindowsCodexHomeInWsl(
              effectiveCodexHomeOverride,
              explicitConfigCodexHome,
              userDir,
              hostEnv,
            );
            for (const extBin of bins) {
              await addVerifiedCandidate(extBin, 'windows', winCodexHome, 'Windows IDE extension');
            }
          }
        }
      } else if (options.runtimeHint !== 'wsl') {
        const winCodexHome =
          explicitConfigCodexHome || effectiveCodexHomeOverride || join(home, '.codex');
        if (configuredWinCmd) {
          if (
            (await addVerifiedCandidate(
              configuredWinCmd,
              'windows',
              winCodexHome,
              'config.codex.commands.windows',
            )) &&
            options.runtimeHint !== undefined
          ) {
            return finish();
          }
        }

        const localAppData =
          getEnvCaseInsensitive(options.callerEnv ?? process.env, 'LOCALAPPDATA') ??
          join(home, 'AppData', 'Local');
        const [winPathHits, wingetBins, extBins] = await Promise.all([
          findBinaryCandidatesAsync('codex', hostEnv, envPath, 'windows', home, findOpts),
          disableImplicitDirs ? Promise.resolve([]) : findWingetCodexAsync(localAppData),
          disableImplicitDirs ? Promise.resolve([]) : findExtensionBundledCodexAsync(home, 'windows'),
        ]);
        for (const hit of winPathHits) {
          await addVerifiedCandidate(hit.path, 'windows', winCodexHome, 'Windows PATH');
        }
        for (const wBin of wingetBins) {
          await addVerifiedCandidate(wBin, 'windows', winCodexHome, 'Windows WinGet package');
        }
        for (const extBin of extBins) {
          await addVerifiedCandidate(extBin, 'windows', winCodexHome, 'Windows IDE extension');
        }
      }

      return finish();
    })().finally(() => {
      if (useDefaultCache) {
        inFlightDiscoveries.delete(cacheKey);
      }
    });
    if (useDefaultCache) {
      inFlightDiscoveries.set(cacheKey, inFlight);
    }
  }

  return [...(await inFlight)];
}

export function selectCodexCandidate(
  candidates: readonly DiscoveredCodexCandidate[],
  preference: RuntimePreference,
  hostEnv: HostEnvironment = detectHostEnvironment(),
): DiscoveredCodexCandidate {
  if (candidates.length === 0) {
    if (hostEnv.platform === 'win32' && preference === 'wsl') {
      throw new Error(
        'Codex runtime="wsl" is not auto-bridged from a native Windows host; run inside WSL or use runtime="auto" / "windows".',
      );
    }
    throw new Error(
      'No Codex binary (`codex` or `codex.exe`) was detected. Install `@openai/codex` / Codex CLI or configure `codex.commands` in ~/.config/hagency/harness-plugins.json.',
    );
  }

  const picked = selectCandidateByPreference(candidates, preference, hostEnv);
  if (picked) return picked;

  if (preference === 'native') {
    throw new Error(
      `Codex runtime="native" requested on ${hostEnv.hostRuntime}, but only [${candidates
        .map((c) => c.runtime)
        .join(', ')}] installations were found.`,
    );
  }
  if (preference === 'wsl') {
    throw new Error(
      hostEnv.platform === 'win32'
        ? 'Codex runtime="wsl" is not auto-bridged from a native Windows host; use runtime="windows" or "auto".'
        : `Codex runtime="wsl" requested, but no WSL/Linux Codex binary was found (available: [${candidates
            .map((c) => `${c.runtime}:${c.command}`)
            .join(', ')}]).`,
    );
  }
  throw new Error(
    `Codex runtime="windows" requested, but no Windows codex.exe binary was found (available: [${candidates
      .map((c) => `${c.runtime}:${c.command}`)
      .join(', ')}]).`,
  );
}

export async function listCodexTargets(
  options: DiscoverCodexOptions = {},
): Promise<TargetDescriptor[]> {
  const hostEnv = options.hostEnv ?? detectHostEnvironment();
  const config =
    options.config ??
    loadSubagentConfig({
      cwd: options.cwd,
      pluginDataDir: options.pluginDataDir,
      ...(options.callerEnv ? { env: options.callerEnv } : {}),
    });
  const candidates = await discoverCodexCandidatesAsync({ ...options, config });

  if (candidates.length === 0) {
    return [
      {
        id: 'codex',
        driver: 'codex',
        label: 'OpenAI Codex',
        available: false,
        runtime: hostEnv.hostRuntime,
        notes:
          hostEnv.platform === 'win32'
            ? 'No native Windows Codex installation detected.'
            : 'No Codex installation detected in WSL or Windows.',
      },
    ];
  }

  let selected: DiscoveredCodexCandidate | undefined;
  let selectionIncompatibleReason: string | undefined;
  try {
    selected = selectCodexCandidate(candidates, config.codex.runtime, hostEnv);
  } catch (err: unknown) {
    selected = undefined;
    selectionIncompatibleReason = err instanceof Error ? err.message : String(err);
  }

  const selectedVersion = selected
    ? getCachedExecutableVersion(selected.command) ??
      (await probeExecutableVersionAsync(selected.command, selected.runtime, hostEnv))
    : undefined;

  const seenIdCounts = new Map<string, number>();

  return candidates.map((c) => {
    const baseId = `${c.runtime}:${c.source}`;
    const count = (seenIdCounts.get(baseId) ?? 0) + 1;
    seenIdCounts.set(baseId, count);
    const id = count === 1 ? baseId : `${baseId}#${count}`;
    const ver =
      selected?.command === c.command
        ? selectedVersion ?? c.version ?? getCachedExecutableVersion(c.command)
        : c.version ?? getCachedExecutableVersion(c.command);

    return {
      id,
      driver: 'codex',
      label: c.label,
      available: true,
      runtime: c.runtime,
      binaryPath: c.command,
      ...(ver ? { version: ver } : {}),
      ...(c.codexHome ? { homeDir: c.codexHome } : {}),
      isDefault: selected?.command === c.command,
      notes: selectionIncompatibleReason
        ? `Source: ${c.source} (not usable as default: ${selectionIncompatibleReason})`
        : `Source: ${c.source} (policy=${config.codex.runtime})`,
    };
  });
}

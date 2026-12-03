import { execFile, spawn } from 'node:child_process';
import { constants, statSync } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, normalize } from 'node:path';
import type { ResolvedRuntime, RuntimePreference } from '../types.js';
import {
  classifyExecutableRuntime,
  detectHostEnvironment,
  isWindowsPathMountInWsl,
  resolveWindowsUserDirsAsync,
  windowsToWslPathChecked,
  wslToWindowsPath,
  type HostEnvironment,
} from '../wsl/interop.js';
import { buildMinimalSystemEnv } from './env.js';
import { quoteWinCmdExecutable, resolveWslCmdExePath } from './supervisor.js';

export const DEFAULT_VERSION_RANK_BUDGET_MS = 3_000;

export interface CandidateBinary {
  readonly path: string;
  readonly runtime: ResolvedRuntime;
}

export interface FindBinaryCandidatesOptions {
  readonly versionRankBudgetMs?: number;
  readonly disableImplicitSearchDirs?: boolean;
}

export interface ComparableVersion {
  readonly core: readonly number[];
  readonly prerelease: ReadonlyArray<number | string>;
}

const DISCOVERY_CACHE_TTL_MS = 120_000;
const MAX_CACHE_ENTRIES = 128;
const MAX_VERSION_PROBE_OUTPUT_BYTES = 16 * 1024;
const MAX_DIR_PROBE_CONCURRENCY = 6;
const MAX_VERSION_PROBE_CONCURRENCY = 4;

interface CachedExecutableVersion {
  readonly stamp: string;
  readonly version: string | undefined;
}

const binarySearchCache = new Map<
  string,
  { readonly expiresAt: number; readonly results: readonly CandidateBinary[] }
>();
const inFlightBinarySearches = new Map<string, Promise<readonly CandidateBinary[]>>();
const executableVersionCache = new Map<string, CachedExecutableVersion>();

function setBoundedMap<K, V>(map: Map<K, V>, key: K, val: V): void {
  if (map.size >= MAX_CACHE_ENTRIES && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

/**
 * Extracts the first SemVer-like token (`major.minor[.patch...][-prerelease][+build]`)
 * from a CLI `--version` banner or folder name.
 */
export function parseComparableVersion(raw: string): ComparableVersion | undefined {
  const match =
    /(?:^|[^0-9A-Za-z.]|[vV])(\d+(?:\.\d+)+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?/.exec(
      raw,
    );
  if (!match?.[1]) return undefined;

  const core = match[1].split('.').map((part) => Number.parseInt(part, 10) || 0);
  const prerelease = match[2]
    ? match[2]
        .split('.')
        .filter((part) => part.length > 0)
        .map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : part))
    : [];

  return { core, prerelease };
}

/**
 * Compares two `ComparableVersion` values in descending order (highest version first)
 * following SemVer 2.0.0 §11 precedence rules.
 */
export function compareComparableVersionsDesc(
  a: ComparableVersion,
  b: ComparableVersion,
): number {
  const coreLen = Math.max(a.core.length, b.core.length);
  for (let i = 0; i < coreLen; i++) {
    const av = a.core[i] ?? 0;
    const bv = b.core[i] ?? 0;
    if (bv !== av) return bv - av;
  }

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return -1;
  if (bPre.length === 0) return 1;

  const preLen = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < preLen; i++) {
    const ai = aPre[i]!;
    const bi = bPre[i]!;
    if (ai === bi) continue;
    const aIsNum = typeof ai === 'number';
    const bIsNum = typeof bi === 'number';
    if (aIsNum && bIsNum) {
      return bi - ai;
    }
    if (aIsNum !== bIsNum) {
      return aIsNum ? 1 : -1;
    }
    return String(ai) > String(bi) ? -1 : 1;
  }

  return bPre.length - aPre.length;
}

export function compareVersionStringsDesc(
  a: string | undefined,
  b: string | undefined,
): number {
  const pa = a ? parseComparableVersion(a) : undefined;
  const pb = b ? parseComparableVersion(b) : undefined;
  if (pa && pb) return compareComparableVersionsDesc(pa, pb);
  if (pa && !pb) return -1;
  if (!pa && pb) return 1;
  return 0;
}

function getFileStampSync(filePath: string): string | undefined {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return undefined;
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return undefined;
  }
}

export function getCachedExecutableVersion(command: string): string | undefined {
  const cached = executableVersionCache.get(command);
  if (!cached) return undefined;
  const stamp = getFileStampSync(command);
  if (!stamp || stamp !== cached.stamp) {
    executableVersionCache.delete(command);
    return undefined;
  }
  return cached.version;
}

function extractVersionLine(output: string): string | undefined {
  for (const rawLine of output.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (parseComparableVersion(trimmed)) {
      return trimmed;
    }
  }
  return undefined;
}

function killProbeProcessTree(pid: number | undefined, usePosixGroup: boolean): void {
  if (!pid || pid <= 0) return;
  if (usePosixGroup) {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {}
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {}
  if (process.platform === 'win32') {
    execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  }
}

/**
 * Runs `<command> --version` with a credential-free minimal environment (`buildMinimalSystemEnv`),
 * closed `stdin` (`ignore`), bounded output capture, strict `exitCode === 0` verification, and
 * mtime/size-validated caching.
 */
export async function probeExecutableVersionAsync(
  command: string,
  runtime: ResolvedRuntime,
  hostEnv: HostEnvironment = detectHostEnvironment(),
  options?: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<string | undefined> {
  if (options?.signal?.aborted) return undefined;

  let fileStamp: string | undefined;
  try {
    const st = await stat(command);
    if (!st.isFile()) return undefined;
    fileStamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    return undefined;
  }

  const cached = executableVersionCache.get(command);
  if (cached && cached.stamp === fileStamp) {
    return cached.version;
  }

  const timeoutMs = Math.max(1, options?.timeoutMs ?? DEFAULT_VERSION_RANK_BUDGET_MS);
  const usePosixGroup = hostEnv.platform !== 'win32';
  let launchCommand = command;
  let launchArgs: string[] = ['--version'];
  let windowsVerbatimArguments = false;

  if (/\.(cmd|bat)$/i.test(command)) {
    if (hostEnv.platform === 'win32') {
      try {
        launchCommand = process.env.ComSpec || 'cmd.exe';
        launchArgs = ['/d', '/s', '/c', `"${quoteWinCmdExecutable(command)} --version"`];
        windowsVerbatimArguments = true;
      } catch {
        return undefined;
      }
    } else if (hostEnv.isWsl && runtime === 'windows') {
      const wslCmdExe = resolveWslCmdExePath(hostEnv);
      if (!wslCmdExe) return undefined;
      const winCmdTarget = wslToWindowsPath(command, hostEnv);
      if (/[\r\n\0"&|<>^%]/.test(winCmdTarget)) return undefined;
      launchCommand = wslCmdExe;
      launchArgs = ['/d', '/c', 'call', winCmdTarget, '--version'];
    } else {
      return undefined;
    }
  }

  const probeEnv = buildMinimalSystemEnv(process.env);
  let abortedOrTimedOut = false;

  const outcome = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>(
    (resolveOutcome) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let cleanupSignal: (() => void) | undefined;
      let childPid: number | undefined;
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;

      const finish = (exitCode: number | null): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        cleanupSignal?.();
        resolveOutcome({
          exitCode,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
        });
      };

      let child;
      try {
        child = spawn(launchCommand, launchArgs, {
          env: probeEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: usePosixGroup,
          windowsHide: true,
          windowsVerbatimArguments,
        });
        childPid = child.pid;
      } catch {
        finish(null);
        return;
      }

      const abortNow = (): void => {
        abortedOrTimedOut = true;
        killProbeProcessTree(childPid, usePosixGroup);
        finish(null);
      };

      timer = setTimeout(abortNow, timeoutMs);
      timer.unref?.();

      if (options?.signal) {
        if (options.signal.aborted) {
          abortNow();
          return;
        }
        options.signal.addEventListener('abort', abortNow, { once: true });
        cleanupSignal = () => options.signal?.removeEventListener('abort', abortNow);
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        if (outBytes < MAX_VERSION_PROBE_OUTPUT_BYTES) {
          const slice = chunk.subarray(0, MAX_VERSION_PROBE_OUTPUT_BYTES - outBytes);
          outChunks.push(slice);
          outBytes += slice.length;
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (errBytes < MAX_VERSION_PROBE_OUTPUT_BYTES) {
          const slice = chunk.subarray(0, MAX_VERSION_PROBE_OUTPUT_BYTES - errBytes);
          errChunks.push(slice);
          errBytes += slice.length;
        }
      });
      child.once('error', () => finish(null));
      child.once('close', (code) => finish(code));
    },
  );

  if (abortedOrTimedOut) {
    return undefined;
  }

  const version =
    outcome.exitCode === 0
      ? extractVersionLine(outcome.stdout) ?? extractVersionLine(outcome.stderr)
      : undefined;

  setBoundedMap(executableVersionCache, command, {
    stamp: fileStamp,
    version,
  });
  return version;
}

export async function isExecutableFileAsync(filePath: string): Promise<boolean> {
  try {
    const st = await stat(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      await access(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function getExtraPosixSearchDirs(home = homedir()): string[] {
  return [
    dirname(process.execPath),
    join(home, '.local', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.cargo', 'bin'),
    '/usr/local/bin',
  ];
}

function lexicalDirDedupKey(dirPath: string, caseInsensitive: boolean): string {
  const norm = normalize(dirPath).replace(/[\\/]+$/, '') || '/';
  return caseInsensitive ? norm.toLowerCase() : norm;
}

async function probeSingleDirDirect(
  dir: string,
  wantedNames: readonly string[],
  hostEnv: HostEnvironment,
): Promise<CandidateBinary[]> {
  const hits: CandidateBinary[] = [];
  for (const wanted of wantedNames) {
    const fullPath = join(dir, wanted);
    if (await isExecutableFileAsync(fullPath)) {
      hits.push({
        path: fullPath,
        runtime: classifyExecutableRuntime(fullPath, hostEnv),
      });
    }
  }
  return hits;
}

/**
 * Executes ordered directory probes with bounded concurrency (`MAX_DIR_PROBE_CONCURRENCY`)
 * and strictly honors `deadlineMs` on BOTH hits and misses — never awaiting stalled mounts
 * after the deadline expires.
 */
async function runBoundedDirProbes(
  probeFns: ReadonlyArray<() => Promise<CandidateBinary[]>>,
  deadlineMs: number,
): Promise<{ readonly hits: CandidateBinary[]; readonly timedOut: boolean }> {
  if (probeFns.length === 0) return { hits: [], timedOut: false };
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    return { hits: [], timedOut: true };
  }

  const slots: Array<CandidateBinary[] | undefined> = new Array(probeFns.length);
  let nextIdx = 0;
  let deadlineExpired = false;

  const workerCount = Math.min(MAX_DIR_PROBE_CONCURRENCY, probeFns.length);
  const allWorkers = Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!deadlineExpired) {
        const idx = nextIdx++;
        if (idx >= probeFns.length) break;
        if (Date.now() >= deadlineMs) {
          deadlineExpired = true;
          break;
        }
        try {
          const res = await probeFns[idx]!();
          slots[idx] = res;
        } catch {
          slots[idx] = [];
        }
      }
    }),
  );

  let timer: NodeJS.Timeout | undefined;
  const finishedBeforeDeadline = await Promise.race([
    allWorkers.then(() => !deadlineExpired),
    new Promise<boolean>((resolveTimeout) => {
      timer = setTimeout(() => {
        deadlineExpired = true;
        resolveTimeout(false);
      }, Math.max(1, deadlineMs - Date.now()));
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });

  if (!finishedBeforeDeadline) {
    allWorkers.catch(() => {});
  }

  return {
    hits: slots.flatMap((s) => s ?? []),
    timedOut: !finishedBeforeDeadline,
  };
}

/**
 * Deduplicates candidate binaries whose paths resolve via symlinks (e.g. `/bin/foo` -> `/usr/bin/foo`)
 * to the exact same canonical file on disk, bounded by `deadlineMs`, without blocking the event loop.
 */
async function dedupeCandidatesByRealpathBounded(
  candidates: readonly CandidateBinary[],
  isWin32: boolean,
  deadlineMs: number,
): Promise<CandidateBinary[]> {
  if (candidates.length <= 1 || Date.now() >= deadlineMs) {
    return [...candidates];
  }
  const out: CandidateBinary[] = [];
  const seenReal = new Set<string>();
  for (const cand of candidates) {
    if (Date.now() >= deadlineMs) {
      out.push(cand);
      continue;
    }
    let key: string;
    try {
      const rp = await realpath(cand.path);
      key = isWin32 ? rp.toLowerCase() : rp;
    } catch {
      key = isWin32 ? cand.path.toLowerCase() : cand.path;
    }
    if (seenReal.has(key)) continue;
    seenReal.add(key);
    out.push(cand);
  }
  return out;
}

/**
 * Ranks multi-candidate same-runtime groups by highest `--version` within `deadlineMs`
 * using bounded concurrency (`MAX_VERSION_PROBE_CONCURRENCY = 4`).
 */
async function rankCandidatesByVersionWithinBudget(
  candidates: readonly CandidateBinary[],
  hostEnv: HostEnvironment,
  deadlineMs: number,
): Promise<{ readonly ranked: CandidateBinary[]; readonly timedOut: boolean }> {
  if (candidates.length <= 1) {
    return { ranked: [...candidates], timedOut: false };
  }

  const indicesByRuntime = new Map<ResolvedRuntime, number[]>();
  for (let i = 0; i < candidates.length; i++) {
    const rt = candidates[i]!.runtime;
    let group = indicesByRuntime.get(rt);
    if (!group) {
      group = [];
      indicesByRuntime.set(rt, group);
    }
    group.push(i);
  }

  const multiRuntimeIndices: number[] = [];
  for (const group of indicesByRuntime.values()) {
    if (group.length >= 2) {
      multiRuntimeIndices.push(...group);
    }
  }

  if (multiRuntimeIndices.length === 0) {
    return { ranked: [...candidates], timedOut: false };
  }

  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    return { ranked: [...candidates], timedOut: true };
  }

  const settledVersions = new Map<number, string | undefined>();
  const abortController = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  let cursor = 0;

  const workerCount = Math.min(MAX_VERSION_PROBE_CONCURRENCY, multiRuntimeIndices.length);
  const probeAll = Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!abortController.signal.aborted) {
        const slot = cursor++;
        if (slot >= multiRuntimeIndices.length) break;
        const origIdx = multiRuntimeIndices[slot]!;
        const leftMs = deadlineMs - Date.now();
        if (leftMs <= 0) {
          timedOut = true;
          abortController.abort();
          break;
        }
        const cand = candidates[origIdx]!;
        const ver = await probeExecutableVersionAsync(cand.path, cand.runtime, hostEnv, {
          timeoutMs: leftMs,
          signal: abortController.signal,
        });
        if (!abortController.signal.aborted) {
          settledVersions.set(origIdx, ver);
        }
      }
    }),
  );

  await Promise.race([
    probeAll,
    new Promise<void>((resolveTimeout) => {
      timer = setTimeout(() => {
        timedOut = true;
        abortController.abort();
        resolveTimeout();
      }, Math.max(1, deadlineMs - Date.now()));
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });

  if (timedOut) {
    probeAll.catch(() => {});
  }

  const sortedGroupQueues = new Map<ResolvedRuntime, CandidateBinary[]>();
  for (const [rt, group] of indicesByRuntime.entries()) {
    if (group.length <= 1) continue;
    let comparableCount = 0;
    for (const idx of group) {
      const v = settledVersions.get(idx);
      if (v !== undefined && parseComparableVersion(v) !== undefined) {
        comparableCount += 1;
      }
    }
    const shouldSortByVersion = timedOut ? comparableCount >= 2 : comparableCount >= 1;
    const orderedIndices = shouldSortByVersion
      ? [...group].sort((idxA, idxB) => {
          const cmp = compareVersionStringsDesc(
            settledVersions.get(idxA),
            settledVersions.get(idxB),
          );
          return cmp !== 0 ? cmp : idxA - idxB;
        })
      : group;
    sortedGroupQueues.set(
      rt,
      orderedIndices.map((idx) => candidates[idx]!),
    );
  }

  const groupReadPos = new Map<ResolvedRuntime, number>();
  const result: CandidateBinary[] = [];
  for (const cand of candidates) {
    const queue = sortedGroupQueues.get(cand.runtime);
    if (!queue) {
      result.push(cand);
    } else {
      const pos = groupReadPos.get(cand.runtime) ?? 0;
      result.push(queue[pos]!);
      groupReadPos.set(cand.runtime, pos + 1);
    }
  }

  return { ranked: result, timedOut };
}

export function normalizeConfiguredExecutablePath(
  binaryName: string,
  hostEnv: HostEnvironment,
): string {
  if (hostEnv.isWsl && /^[a-zA-Z]:[\\/]/.test(binaryName)) {
    return windowsToWslPathChecked(binaryName, hostEnv) ?? binaryName;
  }
  return binaryName;
}

export async function findBinaryCandidatesAsync(
  binaryName: string,
  hostEnv: HostEnvironment = detectHostEnvironment(),
  envPath: string = process.env.PATH ?? process.env.Path ?? '',
  runtimeHint?: RuntimePreference,
  extraPosixHome?: string,
  options?: FindBinaryCandidatesOptions,
): Promise<CandidateBinary[]> {
  const normalizedTarget = normalizeConfiguredExecutablePath(binaryName, hostEnv);
  if (isAbsolute(normalizedTarget)) {
    return (await isExecutableFileAsync(normalizedTarget))
      ? [{ path: normalizedTarget, runtime: classifyExecutableRuntime(normalizedTarget, hostEnv) }]
      : [];
  }

  const budgetMs = options?.versionRankBudgetMs ?? DEFAULT_VERSION_RANK_BUDGET_MS;
  const disableImplicit =
    options?.disableImplicitSearchDirs ??
    process.env.HAGENCY_DISABLE_IMPLICIT_SEARCH_DIRS === '1';
  const customFlags = [
    options?.versionRankBudgetMs !== undefined ? `b=${options.versionRankBudgetMs}` : '',
    disableImplicit ? 'noimp=1' : '',
  ]
    .filter(Boolean)
    .join('|');
  const cacheKey = `${hostEnv.platform}|${hostEnv.isWsl ? '1' : '0'}|${hostEnv.windowsMountRoot}|${extraPosixHome ?? ''}|${runtimeHint ?? 'all'}|${normalizedTarget}|${envPath}${customFlags ? `|${customFlags}` : ''}`;
  const now = Date.now();
  const cached = binarySearchCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return [...cached.results];
  }

  let inFlight = inFlightBinarySearches.get(cacheKey);
  if (!inFlight) {
    inFlight = (async () => {
      const deadlineMs = Date.now() + Math.max(1, budgetMs);
      let anyTimedOut = false;
      const found: CandidateBinary[] = [];
      const seenPaths = new Set<string>();

      const appendUnique = (items: readonly CandidateBinary[]): void => {
        for (const item of items) {
          const key = hostEnv.platform === 'win32' ? item.path.toLowerCase() : item.path;
          if (seenPaths.has(key)) continue;
          seenPaths.add(key);
          found.push(item);
        }
      };

      const isWin32 = hostEnv.platform === 'win32';
      const pathSep = isWin32 ? ';' : delimiter;
      const rawDirs = envPath.split(pathSep).filter(Boolean);
      const nativeDirs: string[] = [];
      const seenNativeDirs = new Set<string>();
      const winMountDirs: string[] = [];
      const seenWinMountDirs = new Set<string>();

      const pushUniqueNativeDir = (dir: string): void => {
        const key = lexicalDirDedupKey(dir, isWin32);
        if (seenNativeDirs.has(key)) return;
        seenNativeDirs.add(key);
        nativeDirs.push(dir);
      };

      const pushUniqueWinMountDir = (dir: string): void => {
        const key = lexicalDirDedupKey(dir, true);
        if (seenWinMountDirs.has(key)) return;
        seenWinMountDirs.add(key);
        winMountDirs.push(dir);
      };

      for (const dir of rawDirs) {
        if (hostEnv.isWsl && isWindowsPathMountInWsl(dir, hostEnv.windowsMountRoot)) {
          pushUniqueWinMountDir(dir);
        } else {
          pushUniqueNativeDir(dir);
        }
      }

      if (!isWin32) {
        if (!disableImplicit) {
          for (const extra of getExtraPosixSearchDirs(extraPosixHome)) {
            pushUniqueNativeDir(extra);
          }
        }

        if (runtimeHint !== 'windows') {
          const posixDirRes = await runBoundedDirProbes(
            nativeDirs.map((dir) => () => probeSingleDirDirect(dir, [normalizedTarget], hostEnv)),
            deadlineMs,
          );
          if (posixDirRes.timedOut) anyTimedOut = true;
          appendUnique(
            await dedupeCandidatesByRealpathBounded(posixDirRes.hits, false, deadlineMs),
          );

          if (
            found.length > 0 &&
            (runtimeHint === 'auto' || runtimeHint === 'native' || runtimeHint === 'wsl')
          ) {
            const rankedPosix = await rankCandidatesByVersionWithinBudget(
              found,
              hostEnv,
              deadlineMs,
            );
            if (rankedPosix.timedOut) anyTimedOut = true;
            if (!anyTimedOut) {
              setBoundedMap(binarySearchCache, cacheKey, {
                expiresAt: Date.now() + DISCOVERY_CACHE_TTL_MS,
                results: rankedPosix.ranked,
              });
            }
            return rankedPosix.ranked;
          }
        }

        if (hostEnv.isWsl && runtimeHint !== 'native' && runtimeHint !== 'wsl') {
          if (!disableImplicit && Date.now() < deadlineMs) {
            const winUserDirs = await resolveWindowsUserDirsAsync(hostEnv);
            for (const u of winUserDirs) {
              pushUniqueWinMountDir(join(u, 'AppData', 'Roaming', 'npm'));
              pushUniqueWinMountDir(join(u, 'scoop', 'shims'));
              pushUniqueWinMountDir(join(u, '.cargo', 'bin'));
            }
          }
          const wantedWin = [
            `${normalizedTarget}.exe`,
            `${normalizedTarget}.cmd`,
            `${normalizedTarget}.bat`,
          ];
          const winDirRes = await runBoundedDirProbes(
            winMountDirs.map((dir) => () => probeSingleDirDirect(dir, wantedWin, hostEnv)),
            deadlineMs,
          );
          if (winDirRes.timedOut) anyTimedOut = true;
          appendUnique(winDirRes.hits);
        }
      } else if (runtimeHint !== 'wsl') {
        const winNames = /\.(exe|cmd|bat)$/i.test(normalizedTarget)
          ? [normalizedTarget]
          : [`${normalizedTarget}.exe`, `${normalizedTarget}.cmd`, `${normalizedTarget}.bat`];
        const winDirRes = await runBoundedDirProbes(
          nativeDirs.map((dir) => () => probeSingleDirDirect(dir, winNames, hostEnv)),
          deadlineMs,
        );
        if (winDirRes.timedOut) anyTimedOut = true;
        appendUnique(await dedupeCandidatesByRealpathBounded(winDirRes.hits, true, deadlineMs));
      }

      const rankedAll = await rankCandidatesByVersionWithinBudget(found, hostEnv, deadlineMs);
      if (rankedAll.timedOut) anyTimedOut = true;

      if (!anyTimedOut) {
        setBoundedMap(binarySearchCache, cacheKey, {
          expiresAt: Date.now() + DISCOVERY_CACHE_TTL_MS,
          results: rankedAll.ranked,
        });
      }
      return rankedAll.ranked;
    })().finally(() => {
      inFlightBinarySearches.delete(cacheKey);
    });
    inFlightBinarySearches.set(cacheKey, inFlight);
  }

  return [...(await inFlight)];
}

export function selectCandidateByPreference<T extends { readonly runtime: ResolvedRuntime }>(
  candidates: readonly T[],
  preference: RuntimePreference,
  hostEnv: HostEnvironment = detectHostEnvironment(),
): T | undefined {
  if (candidates.length === 0) return undefined;
  const sameEnv = candidates.find((c) => c.runtime === hostEnv.hostRuntime);

  switch (preference) {
    case 'native':
      return sameEnv;
    case 'wsl':
      return candidates.find((c) => c.runtime === 'wsl' || c.runtime === 'linux');
    case 'windows':
      return candidates.find((c) => c.runtime === 'windows');
    case 'auto':
      return sameEnv ?? candidates[0];
    default: {
      const _exhaustive: never = preference;
      throw new Error(`Unhandled runtime preference: ${String(_exhaustive)}`);
    }
  }
}

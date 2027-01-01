import { execFile, spawn } from 'node:child_process';
import { constants, existsSync, statSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { release as osRelease } from 'node:os';
import { extname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { promisify } from 'node:util';
import type { HarnessRuntimeCache, RawProbeObservation } from '../cache.js';
import {
  HarnessExecutionError,
  isUnsupportedWindowsShimError,
} from '../errors.js';
import type { ResolvedRuntime, RuntimePreference } from '../types.js';
import {
  classifyExecutableRuntime,
  detectHostEnvironment,
  detectImmediateWindowsUserDirs,
  isWindowsPathMountInWsl,
  mapWindowsDriveToMount,
  windowsToWslPathChecked,
  wslToWindowsPath,
  type HostEnvironment,
} from '../wsl/interop.js';
import {
  buildEnvironmentFromPolicy,
  buildMinimalSystemEnv,
  getEnvCaseInsensitive,
  type ChildEnvPolicy,
} from './env.js';
import { unwrapWindowsLauncherShim } from './shims.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const MAX_PROBE_OUTPUT_BYTES = 32 * 1024;

export interface InvocationIdentity {
  readonly executable: string;
  readonly fixedPrefixArgs: readonly string[];
  readonly entrypointPath: string;
  readonly unwrappedShimPath?: string;
  readonly targetRuntime: ResolvedRuntime;
  readonly resolvedEnvDigest: string;
}

export interface ResolvedProgramInvocation {
  readonly executable: string;
  readonly fixedPrefixArgs: readonly string[];
  readonly entrypointPath: string;
  readonly unwrappedShimPath?: string;
  readonly targetRuntime: ResolvedRuntime;
  readonly resolvedEnv: Readonly<Record<string, string>>;
  readonly resolvedEnvDigest: string;
  readonly redactionSecrets: readonly string[];
  readonly identity: InvocationIdentity;
}

export interface ExplicitProgramSourceSpec {
  readonly command: string;
  readonly baseArgs?: readonly string[];
  readonly envPolicy: ChildEnvPolicy;
  readonly runtimePreference?: RuntimePreference;
  readonly nodeExecPath?: string;
  readonly hostEnv?: HostEnvironment;
}

export function computeInvocationIdentityKey(
  identity: InvocationIdentity,
  extraArgs: readonly string[] = [],
): string {
  return JSON.stringify([
    identity.targetRuntime,
    identity.executable,
    identity.fixedPrefixArgs,
    identity.entrypointPath,
    identity.unwrappedShimPath ?? null,
    identity.resolvedEnvDigest,
    extraArgs,
  ]);
}

export function getFileStampSync(filePath: string): string | undefined {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return undefined;
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return undefined;
  }
}

export async function isExecutableFileAsync(filePath: string): Promise<boolean> {
  try {
    const st = await stat(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32' && !/\.(exe|cmd|bat|ps1|[cm]?js)$/i.test(filePath)) {
      await access(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function normalizeConfiguredExecutablePath(
  binaryName: string,
  hostEnv: HostEnvironment = detectHostEnvironment(),
): string {
  if (hostEnv.isWsl && /^[a-zA-Z]:[\\/]/.test(binaryName)) {
    return windowsToWslPathChecked(binaryName, hostEnv) ?? binaryName;
  }
  return binaryName;
}

function extractEffectiveSearchPath(
  policy: ChildEnvPolicy,
  hostEnv: HostEnvironment,
): { readonly pathValue: string; readonly pathextValue: string } {
  const baseSource = policy.mode === 'inherit-sanitized' ? policy.baseEnv : policy.sourceEnv;
  const rawPath =
    getEnvCaseInsensitive(policy.explicitEnv, 'PATH') ??
    getEnvCaseInsensitive(baseSource, 'PATH') ??
    '';
  const sep = hostEnv.platform === 'win32' ? ';' : ':';
  const pathValue =
    policy.prependPathDirs && policy.prependPathDirs.length > 0
      ? [...policy.prependPathDirs, ...(rawPath ? [rawPath] : [])].join(sep)
      : rawPath;
  const pathextValue =
    getEnvCaseInsensitive(policy.explicitEnv, 'PATHEXT') ??
    getEnvCaseInsensitive(baseSource, 'PATHEXT') ??
    '.EXE;.CMD;.BAT;.PS1';
  return { pathValue, pathextValue };
}

async function resolveCommandPathFromExplicitEnv(
  rawCommand: string,
  policy: ChildEnvPolicy,
  hostEnv: HostEnvironment,
  runtimePreference?: RuntimePreference,
): Promise<string | undefined> {
  const trimmed = rawCommand.trim();
  if (!trimmed) return undefined;

  const normalized = normalizeConfiguredExecutablePath(trimmed, hostEnv);
  const hasSeparator =
    isAbsolute(normalized) ||
    /^[a-zA-Z]:[\\/]/.test(normalized) ||
    normalized.includes('/') ||
    normalized.includes('\\');

  if (hasSeparator) {
    const abs =
      hostEnv.platform === 'win32' ? win32.resolve(normalized) : resolve(normalized);
    if (await isExecutableFileAsync(abs)) {
      return abs;
    }
    if (hostEnv.platform === 'win32' && !extname(abs)) {
      for (const ext of ['.exe', '.cmd', '.bat', '.ps1', '.mjs', '.cjs', '.js']) {
        if (await isExecutableFileAsync(`${abs}${ext}`)) {
          return `${abs}${ext}`;
        }
      }
    }
    return undefined;
  }

  const { pathValue, pathextValue } = extractEffectiveSearchPath(policy, hostEnv);
  const sep = hostEnv.platform === 'win32' ? ';' : ':';
  const dirs = pathValue.split(sep).map((d) => d.trim()).filter(Boolean);
  const winExts = Array.from(
    new Set([
      ...pathextValue
        .split(';')
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e === '.exe' || e === '.cmd' || e === '.bat' || e === '.ps1'),
      '.exe',
      '.cmd',
      '.bat',
      '.ps1',
    ]),
  );

  for (const dir of dirs) {
    const isWinMount = hostEnv.isWsl && isWindowsPathMountInWsl(dir, hostEnv.windowsMountRoot);
    if (runtimePreference === 'windows' && hostEnv.isWsl && !isWinMount) {
      continue;
    }
    if (
      (runtimePreference === 'wsl' || (runtimePreference === 'native' && hostEnv.platform !== 'win32')) &&
      isWinMount
    ) {
      continue;
    }

    if (hostEnv.platform === 'win32' || isWinMount) {
      const candidates = extname(normalized)
        ? [normalized]
        : winExts.map((ext) => `${normalized}${ext}`);
      for (const cand of candidates) {
        const full = hostEnv.platform === 'win32' ? win32.join(dir, cand) : posix.join(dir, cand);
        if (await isExecutableFileAsync(full)) {
          return full;
        }
      }
    } else {
      const full = join(dir, normalized);
      if (await isExecutableFileAsync(full)) {
        return full;
      }
    }
  }

  return undefined;
}

function assertRuntimeMatchesPreference(
  targetRuntime: ResolvedRuntime,
  preference: RuntimePreference | undefined,
  hostEnv: HostEnvironment,
  entrypointPath: string,
): void {
  if (!preference || preference === 'auto') return;
  if (preference === 'native' && targetRuntime !== hostEnv.hostRuntime) {
    throw new HarnessExecutionError({
      message: `Resolved entrypoint "${entrypointPath}" targets runtime "${targetRuntime}", which does not match runtimePreference="native" (${hostEnv.hostRuntime}).`,
      stage: 'resolve',
      dispatchState: 'not_sent',
      handleState: 'closed',
    });
  }
  if (preference === 'wsl' && targetRuntime !== 'wsl' && targetRuntime !== 'linux') {
    throw new HarnessExecutionError({
      message: `Resolved entrypoint "${entrypointPath}" targets runtime "${targetRuntime}", which does not match runtimePreference="wsl".`,
      stage: 'resolve',
      dispatchState: 'not_sent',
      handleState: 'closed',
    });
  }
  if (preference === 'windows' && targetRuntime !== 'windows') {
    throw new HarnessExecutionError({
      message: `Resolved entrypoint "${entrypointPath}" targets runtime "${targetRuntime}", which does not match runtimePreference="windows".`,
      stage: 'resolve',
      dispatchState: 'not_sent',
      handleState: 'closed',
    });
  }
}

export function unwrapResolvedEntrypointPath(
  resolvedCommandPath: string,
  options?: {
    readonly baseArgs?: readonly string[];
    readonly nodeExecPath?: string;
    readonly hostEnv?: HostEnvironment;
  },
): {
  readonly executable: string;
  readonly fixedPrefixArgs: readonly string[];
  readonly entrypointPath: string;
  readonly unwrappedShimPath?: string;
  readonly targetRuntime: ResolvedRuntime;
} {
  const hostEnv = options?.hostEnv ?? detectHostEnvironment();
  const baseArgs = options?.baseArgs ?? [];
  const ext = extname(resolvedCommandPath).toLowerCase();

  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const nodeExec = options?.nodeExecPath ?? process.execPath;
    const nodeRuntime = classifyExecutableRuntime(nodeExec, hostEnv);
    const scriptArg =
      hostEnv.isWsl && nodeRuntime === 'windows'
        ? wslToWindowsPath(resolvedCommandPath, hostEnv)
        : resolvedCommandPath;
    return {
      executable: nodeExec,
      fixedPrefixArgs: [scriptArg, ...baseArgs],
      entrypointPath: resolvedCommandPath,
      targetRuntime: nodeRuntime,
    };
  }

  if (ext === '.cmd' || ext === '.bat' || ext === '.ps1') {
    const unwrapped = unwrapWindowsLauncherShim(resolvedCommandPath, {
      hostEnv,
      ...(options?.nodeExecPath ? { nodeExecOverride: options.nodeExecPath } : {}),
    });
    return {
      executable: unwrapped.executable,
      fixedPrefixArgs: [...unwrapped.prefixArgs, ...baseArgs],
      entrypointPath: unwrapped.entrypointPath,
      ...(unwrapped.unwrappedShimPath ? { unwrappedShimPath: unwrapped.unwrappedShimPath } : {}),
      targetRuntime: classifyExecutableRuntime(unwrapped.executable, hostEnv),
    };
  }

  return {
    executable: resolvedCommandPath,
    fixedPrefixArgs: [...baseArgs],
    entrypointPath: resolvedCommandPath,
    targetRuntime: classifyExecutableRuntime(resolvedCommandPath, hostEnv),
  };
}

/**
 * Deterministically resolves an explicit command + baseArgs + ChildEnvPolicy into a
 * shell-free `ResolvedProgramInvocation`. Never scans implicit user/IDE presets and
 * never falls back to `cmd.exe` or `/bin/sh`.
 */
export async function resolveExplicitInvocation(
  spec: ExplicitProgramSourceSpec,
): Promise<ResolvedProgramInvocation> {
  const hostEnv = spec.hostEnv ?? detectHostEnvironment();
  const foundPath = await resolveCommandPathFromExplicitEnv(
    spec.command,
    spec.envPolicy,
    hostEnv,
    spec.runtimePreference,
  );

  if (!foundPath) {
    throw new HarnessExecutionError({
      message: `Executable not found for explicit command: ${spec.command}`,
      stage: 'resolve',
      dispatchState: 'not_sent',
      handleState: 'closed',
    });
  }

  const unwrapped = unwrapResolvedEntrypointPath(foundPath, {
    ...(spec.baseArgs ? { baseArgs: spec.baseArgs } : {}),
    ...(spec.nodeExecPath ? { nodeExecPath: spec.nodeExecPath } : {}),
    hostEnv,
  });

  assertRuntimeMatchesPreference(
    unwrapped.targetRuntime,
    spec.runtimePreference,
    hostEnv,
    unwrapped.entrypointPath,
  );

  const builtEnv = buildEnvironmentFromPolicy(
    spec.envPolicy,
    unwrapped.targetRuntime,
    hostEnv,
  );

  const identity: InvocationIdentity = {
    executable: unwrapped.executable,
    fixedPrefixArgs: unwrapped.fixedPrefixArgs,
    entrypointPath: unwrapped.entrypointPath,
    ...(unwrapped.unwrappedShimPath ? { unwrappedShimPath: unwrapped.unwrappedShimPath } : {}),
    targetRuntime: unwrapped.targetRuntime,
    resolvedEnvDigest: builtEnv.envDigest,
  };

  return {
    executable: unwrapped.executable,
    fixedPrefixArgs: unwrapped.fixedPrefixArgs,
    entrypointPath: unwrapped.entrypointPath,
    ...(unwrapped.unwrappedShimPath ? { unwrappedShimPath: unwrapped.unwrappedShimPath } : {}),
    targetRuntime: unwrapped.targetRuntime,
    resolvedEnv: builtEnv.env,
    resolvedEnvDigest: builtEnv.envDigest,
    redactionSecrets: builtEnv.redactionSecrets,
    identity,
  };
}

async function killProbeProcessTreeBounded(
  pid: number | undefined,
  usePosixGroup: boolean,
  exitedPromise: Promise<void>,
): Promise<void> {
  if (pid && pid > 0) {
    if (usePosixGroup) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
    } else {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
      if (process.platform === 'win32') {
        await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
          timeout: 1_500,
          windowsHide: true,
        }).catch(() => {});
      }
    }
  }
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    exitedPromise,
    new Promise<void>((r) => {
      timer = setTimeout(r, 1_500);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function extractFirstNonEmptyLine(stdout: string, stderr: string): string | undefined {
  for (const source of [stdout, stderr]) {
    for (const line of source.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

/**
 * Executes a short-lived raw probe (e.g. `['--version']`) against an already-resolved
 * `ResolvedProgramInvocation` with closed stdin, bounded stdout/stderr, instance-scoped
 * cache validation (`(InvocationIdentity, args)` + file stamps), and strict `signal.reason`
 * passthrough on external abort.
 */
export async function probeInvocationRaw(
  invocation: ResolvedProgramInvocation,
  options?: {
    readonly args?: readonly string[];
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly cache?: HarnessRuntimeCache;
    readonly hostEnv?: HostEnvironment;
  },
): Promise<RawProbeObservation> {
  if (options?.signal?.aborted) {
    throw options.signal.reason;
  }

  const probeArgs = options?.args ?? ['--version'];
  const entrypointStamp = getFileStampSync(invocation.entrypointPath);
  const shimStamp = invocation.unwrappedShimPath
    ? getFileStampSync(invocation.unwrappedShimPath)
    : undefined;
  const cacheKey = computeInvocationIdentityKey(invocation.identity, probeArgs);

  if (options?.cache && entrypointStamp) {
    const cached = options.cache.getRawProbe(cacheKey, entrypointStamp, shimStamp);
    if (cached) {
      return cached;
    }
  }

  const hostEnv = options?.hostEnv ?? detectHostEnvironment();
  const usePosixGroup = hostEnv.platform !== 'win32';
  const timeoutMs = Math.max(1, options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  const fullArgs = [...invocation.fixedPrefixArgs, ...probeArgs];

  const executeSingleProbe = async (
    probeSignal?: AbortSignal,
  ): Promise<RawProbeObservation> => {
    let childPid: number | undefined;
    let timedOut = false;
    let spawnErr: unknown;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;

    let resolveExited!: () => void;
    const childClosedPromise = new Promise<void>((r) => {
      resolveExited = r;
    });

    const exitCode = await new Promise<number | null>((resolveCode) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let cleanupAbort: (() => void) | undefined;

      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        cleanupAbort?.();
        resolveCode(code);
      };

      let child;
      try {
        child = spawn(invocation.executable, fullArgs, {
          env: { ...invocation.resolvedEnv },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: usePosixGroup,
          windowsHide: true,
        });
        childPid = child.pid;
      } catch (err) {
        spawnErr = err;
        resolveExited();
        finish(null);
        return;
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        if (outBytes < MAX_PROBE_OUTPUT_BYTES) {
          const slice = chunk.subarray(0, MAX_PROBE_OUTPUT_BYTES - outBytes);
          outChunks.push(slice);
          outBytes += slice.length;
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (errBytes < MAX_PROBE_OUTPUT_BYTES) {
          const slice = chunk.subarray(0, MAX_PROBE_OUTPUT_BYTES - errBytes);
          errChunks.push(slice);
          errBytes += slice.length;
        }
      });

      child.once('error', (err) => {
        spawnErr = err;
        resolveExited();
        finish(null);
      });
      child.once('close', (code) => {
        resolveExited();
        finish(code);
      });

      timer = setTimeout(() => {
        timedOut = true;
        void killProbeProcessTreeBounded(childPid, usePosixGroup, childClosedPromise).finally(() =>
          finish(null),
        );
      }, timeoutMs);

      if (probeSignal) {
        const onAbort = (): void => {
          void killProbeProcessTreeBounded(childPid, usePosixGroup, childClosedPromise).finally(
            () => finish(null),
          );
        };
        if (probeSignal.aborted) {
          onAbort();
          return;
        }
        probeSignal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => probeSignal.removeEventListener('abort', onAbort);
      }
    });

    if (probeSignal?.aborted) {
      await killProbeProcessTreeBounded(childPid, usePosixGroup, childClosedPromise);
      throw probeSignal.reason;
    }

    const stdout = Buffer.concat(outChunks).toString('utf8');
    const stderr = Buffer.concat(errChunks).toString('utf8');

    if (timedOut) {
      throw new HarnessExecutionError({
        message: `Invocation probe timed out after ${timeoutMs}ms: ${invocation.entrypointPath}`,
        stage: 'resolve',
        dispatchState: 'not_sent',
        handleState: 'closed',
        timedOut: true,
        stderrTail: stderr.trim(),
        redactionSecrets: invocation.redactionSecrets,
      });
    }

    if (spawnErr !== undefined) {
      throw new HarnessExecutionError({
        message: `Failed to spawn invocation probe "${invocation.executable}": ${
          spawnErr instanceof Error ? spawnErr.message : String(spawnErr)
        }`,
        stage: 'spawn',
        dispatchState: 'not_sent',
        handleState: 'closed',
        stderrTail: stderr.trim(),
        redactionSecrets: invocation.redactionSecrets,
        cause: spawnErr,
      });
    }

    const firstLine = extractFirstNonEmptyLine(stdout, stderr);
    const observation: RawProbeObservation = {
      exitCode,
      stdout,
      stderr,
      ...(firstLine !== undefined ? { firstLine } : {}),
    };

    if (options?.cache && entrypointStamp && exitCode !== null) {
      options.cache.setRawProbe(
        cacheKey,
        invocation.entrypointPath,
        entrypointStamp,
        shimStamp,
        observation,
      );
    }

    return observation;
  };

  if (!options?.cache || !entrypointStamp) {
    return executeSingleProbe(options?.signal);
  }

  const sharedKey = `raw-probe:${cacheKey}|${entrypointStamp}|${shimStamp ?? ''}|${timeoutMs}`;
  type SharedProbeGroup = {
    readonly promise: Promise<RawProbeObservation>;
    readonly controller: AbortController;
    activeWaiters: number;
    settled: boolean;
  };
  let group = options.cache.getCustom<SharedProbeGroup>(`inflight:${sharedKey}`);
  if (!group || group.settled) {
    const controller = new AbortController();
    const created: SharedProbeGroup = {
      controller,
      activeWaiters: 0,
      settled: false,
      promise: Promise.resolve().then(() => executeSingleProbe(controller.signal)),
    };
    created.promise.then(
      () => {
        created.settled = true;
      },
      () => {
        created.settled = true;
      },
    );
    options.cache.setCustom(`inflight:${sharedKey}`, created, timeoutMs + 5_000);
    group = created;
  }

  const activeGroup = group;
  activeGroup.activeWaiters += 1;

  if (!options.signal) {
    try {
      return await activeGroup.promise;
    } finally {
      activeGroup.activeWaiters = Math.max(0, activeGroup.activeWaiters - 1);
    }
  }

  const callerSignal = options.signal;
  let removeAbort: (() => void) | undefined;
  let callerAborted = false;
  try {
    return await Promise.race([
      activeGroup.promise,
      new Promise<never>((_resolve, reject) => {
        const onCallerAbort = (): void => {
          callerAborted = true;
          activeGroup.activeWaiters = Math.max(0, activeGroup.activeWaiters - 1);
          if (activeGroup.activeWaiters === 0 && !activeGroup.settled) {
            activeGroup.controller.abort(callerSignal.reason);
          }
          reject(callerSignal.reason);
        };
        if (callerSignal.aborted) {
          onCallerAbort();
          return;
        }
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
        removeAbort = () => callerSignal.removeEventListener('abort', onCallerAbort);
      }),
    ]);
  } finally {
    removeAbort?.();
    if (!callerAborted) {
      activeGroup.activeWaiters = Math.max(0, activeGroup.activeWaiters - 1);
    }
  }
}

const SEMVER_PROBE_RE =
  /(?:^|[^0-9A-Za-z.]|[vV])(\d+(?:\.\d+)+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?/;

function extractFirstSemverLine(stdout: string, stderr: string): string | undefined {
  for (const source of [stdout, stderr]) {
    for (const rawLine of source.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (trimmed && SEMVER_PROBE_RE.test(trimmed)) {
        return trimmed;
      }
    }
  }
  return undefined;
}

export function getCachedExecutableVersion(
  commandPath: string,
  cache?: HarnessRuntimeCache,
  hostEnv?: HostEnvironment,
): string | undefined {
  if (!cache) return undefined;
  const checkPath = (p: string): string | undefined => {
    const line = cache.getLastKnownFirstLineForPath(p, getFileStampSync(p));
    return line && SEMVER_PROBE_RE.test(line) ? line : undefined;
  };
  const direct = checkPath(commandPath);
  if (direct !== undefined) return direct;
  try {
    const unwrapped = unwrapResolvedEntrypointPath(
      commandPath,
      hostEnv ? { hostEnv } : undefined,
    );
    if (unwrapped.entrypointPath !== commandPath) {
      return checkPath(unwrapped.entrypointPath);
    }
  } catch {
    // Ignore missing or opaque shims
  }
  return undefined;
}

/**
 * Credential-free `--version` probe used by interactive target discovery.
 * Returns `undefined` on missing/opaque shims, timeouts, or non-zero exits without leaking
 * host environment variables.
 */
export async function probeExecutableVersionAsync(
  commandPath: string,
  _runtime?: ResolvedRuntime,
  hostEnv: HostEnvironment = detectHostEnvironment(),
  options?: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly cache?: HarnessRuntimeCache;
  },
): Promise<string | undefined> {
  if (options?.signal?.aborted) return undefined;
  if (!existsSync(commandPath)) return undefined;

  let unwrapped;
  try {
    unwrapped = unwrapResolvedEntrypointPath(commandPath, { hostEnv });
  } catch (err) {
    if (isUnsupportedWindowsShimError(err)) return undefined;
    return undefined;
  }

  const minimalEnv = buildMinimalSystemEnv(process.env);
  const builtEnv = buildEnvironmentFromPolicy(
    {
      mode: 'strict-allowlist',
      sourceEnv: minimalEnv,
      allowKeys: [],
      includeStandardProxyAndCerts: false,
    },
    unwrapped.targetRuntime,
    hostEnv,
  );

  const identity: InvocationIdentity = {
    executable: unwrapped.executable,
    fixedPrefixArgs: unwrapped.fixedPrefixArgs,
    entrypointPath: unwrapped.entrypointPath,
    ...(unwrapped.unwrappedShimPath ? { unwrappedShimPath: unwrapped.unwrappedShimPath } : {}),
    targetRuntime: unwrapped.targetRuntime,
    resolvedEnvDigest: builtEnv.envDigest,
  };

  const invocation: ResolvedProgramInvocation = {
    ...unwrapped,
    resolvedEnv: builtEnv.env,
    resolvedEnvDigest: builtEnv.envDigest,
    redactionSecrets: builtEnv.redactionSecrets,
    identity,
  };

  try {
    const obs = await probeInvocationRaw(invocation, {
      args: ['--version'],
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.cache ? { cache: options.cache } : {}),
      hostEnv,
    });
    if (obs.exitCode !== 0) return undefined;
    return extractFirstSemverLine(obs.stdout, obs.stderr);
  } catch {
    return undefined;
  }
}

export async function resolveWindowsUserDirsAsync(
  hostEnv: HostEnvironment = detectHostEnvironment(),
  cache?: HarnessRuntimeCache,
): Promise<readonly string[]> {
  if (!hostEnv.isWsl) return [];
  if (hostEnv.windowsUserDirs.length > 0 || hostEnv.explicitWindowsUserDirs) {
    return hostEnv.windowsUserDirs;
  }

  const mountKey = hostEnv.windowsMountRoot.replace(/\/+$/, '') || '/mnt';
  const query = async (): Promise<readonly string[]> => {
    const cmdExe = `${mountKey}/c/Windows/System32/cmd.exe`;
    try {
      await stat(cmdExe);
      const { stdout } = await execFileAsync(cmdExe, ['/d', '/c', 'echo %USERPROFILE%'], {
        encoding: 'utf8',
        timeout: 1_500,
        env: buildMinimalSystemEnv(process.env),
      });
      const out = stdout.trim();
      if (out && !out.includes('%USERPROFILE%')) {
        const mapped = mapWindowsDriveToMount(out, mountKey);
        if (mapped && (await stat(mapped)).isDirectory()) {
          return [mapped];
        }
      }
    } catch {
      // Interop unavailable
    }
    return detectImmediateWindowsUserDirs(mountKey);
  };

  return cache ? cache.getOrCreateWslWindowsUserDirs(mountKey, query) : query();
}

export async function detectTargetWindowsBuildAsync(
  hostEnv: HostEnvironment = detectHostEnvironment(),
  cache?: HarnessRuntimeCache,
): Promise<number | undefined> {
  if (hostEnv.platform === 'win32') {
    const parts = osRelease().split('.');
    const build = Number(parts[2] ?? '');
    return Number.isFinite(build) && build > 0 ? build : undefined;
  }
  if (!hostEnv.isWsl) return undefined;

  const detect = (): Promise<number | undefined> =>
    new Promise<number | undefined>((resolveBuild) => {
      const cmdExe = `${hostEnv.windowsMountRoot.replace(/\/+$/, '')}/c/Windows/System32/cmd.exe`;
      execFile(
        cmdExe,
        ['/d', '/s', '/c', 'ver'],
        {
          timeout: 1_500,
          windowsHide: true,
          env: buildMinimalSystemEnv(process.env),
        },
        (err, stdout) => {
          if (err || !stdout) {
            resolveBuild(undefined);
            return;
          }
          const match = /\b10\.0\.(\d{4,6})\b/.exec(stdout);
          const build = match?.[1] ? Number(match[1]) : NaN;
          resolveBuild(Number.isFinite(build) && build > 0 ? build : undefined);
        },
      ).stdin?.end();
    });

  return cache ? cache.getOrDetectWslWindowsBuild(detect) : detect();
}

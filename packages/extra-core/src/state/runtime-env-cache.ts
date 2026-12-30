import {
  detectHostEnvironment,
  HarnessRuntimeCache,
  resolveWslWorkspaceCase,
  type HostEnvironment,
} from '@hagency/harness-core';

let cachedStamp = '';
let cachedHostEnv: HostEnvironment | undefined;
let cachedRuntimeCache: HarnessRuntimeCache | undefined;

function computeProcessEnvStamp(env: NodeJS.ProcessEnv = process.env): string {
  return [
    env.WSL_DISTRO_NAME ?? '',
    env.WSL_INTEROP ?? '',
    env.HOME ?? '',
    env.USERPROFILE ?? '',
    env.XDG_RUNTIME_DIR ?? '',
    env.XDG_STATE_HOME ?? '',
    env.TEMP ?? '',
    env.TMP ?? '',
    env.TMPDIR ?? '',
  ].join('\0');
}

function ensureSharedState(): {
  readonly hostEnv: HostEnvironment;
  readonly runtimeCache: HarnessRuntimeCache;
} {
  const stamp = computeProcessEnvStamp();
  if (!cachedHostEnv || !cachedRuntimeCache || cachedStamp !== stamp) {
    cachedStamp = stamp;
    cachedHostEnv = detectHostEnvironment();
    cachedRuntimeCache = new HarnessRuntimeCache();
  }
  return {
    hostEnv: cachedHostEnv,
    runtimeCache: cachedRuntimeCache,
  };
}

export function getSharedHostEnvironment(): HostEnvironment {
  return ensureSharedState().hostEnv;
}

export function getSharedHarnessRuntimeCache(): HarnessRuntimeCache {
  return ensureSharedState().runtimeCache;
}

export function resolveCanonicalWslWorkspaceCase(cwd: string): string {
  const { hostEnv, runtimeCache } = ensureSharedState();
  return resolveWslWorkspaceCase(cwd, hostEnv, runtimeCache);
}

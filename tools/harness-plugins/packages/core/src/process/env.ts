import { homedir } from 'node:os';
import { delimiter, isAbsolute } from 'node:path';
import type { ResolvedRuntime } from '../types.js';
import {
  detectHostEnvironment,
  mergeWslEnv,
  type HostEnvironment,
  type WslEnvEntry,
} from '../wsl/interop.js';

const SCRUBBED_EXACT_KEYS = new Set([
  'CLAUDE_CONFIG_DIR',
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
  'LD_LIBRARY_PATH',
  'DYLD_LIBRARY_PATH',
]);

/**
 * User-owned target home directories under otherwise-scrubbed prefixes (`DSH_*`)
 * that MUST pass through from the caller environment so child harnesses locate
 * user credentials, profiles, and native session stores cleanly.
 */
const PRESERVED_EXACT_KEYS = new Set(['DSH_HOME', 'DSH_AGENTS_HOME']);

const SCRUBBED_PREFIXES = [
  'ANTIGRAVITY_',
  'AGY_',
  'DSH_',
  'T3CODE_',
  'T3_ACP_',
  'ORCA_AGENT_',
];

const PROXY_VALUE_KEYS = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']);

const AUTO_BRIDGED_WSL_CALLER_KEYS = new Set([
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_ORG_ID',
  'OPENAI_PROJECT_ID',
  'CODEX_API_KEY',
  'CODEX_HOME',
  'DSH_HOME',
  'DSH_AGENTS_HOME',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
]);

const DEFAULT_PATH_TYPED_KEYS = new Set([
  'CODEX_HOME',
  'DSH_HOME',
  'DSH_AGENTS_HOME',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
]);

function shouldScrubEnvironmentKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (PRESERVED_EXACT_KEYS.has(upper)) return false;
  if (SCRUBBED_EXACT_KEYS.has(upper)) return true;
  return SCRUBBED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * Detects loopback proxy endpoints (`127.0.0.1`, `localhost`, `::1`, `[::1]`) across
 * URL, bracketed IPv6, and bare IPv4/IPv6 forms. On `WSL -> Windows`, loopback proxies are
 * preserved when WSL2 uses mirrored networking (`/sys/class/net/loopback0`) or explicit target
 * `env`, and stripped for isolated NAT-mode WSL-local proxy ports.
 */
export function isLoopbackProxyValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;

  const checkHost = (host: string): boolean => {
    const clean = host.replace(/^\[|\]$/g, '').toLowerCase();
    return (
      clean === 'localhost' ||
      clean === '::1' ||
      clean === '0:0:0:0:0:0:0:1' ||
      clean === '127.0.0.1' ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(clean) ||
      /^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(clean)
    );
  };

  if (checkHost(trimmed)) return true;

  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`);
    return checkHost(parsed.hostname);
  } catch {
    const bracketMatch = /^\[([^\]]+)\](?::\d+)?(?:\/.*)?$/.exec(trimmed);
    if (bracketMatch?.[1]) return checkHost(bracketMatch[1]);
    const hostPart = trimmed.split(/[/:]/)[0] ?? '';
    return checkHost(hostPart);
  }
}

function stripRemovedKeysFromWslEnv(
  rawWslEnv: string | undefined,
  removedUpperKeys: ReadonlySet<string>,
): string | undefined {
  if (!rawWslEnv || removedUpperKeys.size === 0) return rawWslEnv;
  const kept = rawWslEnv
    .split(':')
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const slashIdx = part.indexOf('/');
      const key = (slashIdx >= 0 ? part.slice(0, slashIdx) : part).toUpperCase();
      return !removedUpperKeys.has(key);
    });
  return kept.join(':');
}

export function getEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>> | undefined,
  targetKey: string,
): string | undefined {
  if (!env) return undefined;
  const direct = env[targetKey];
  if (direct !== undefined) return direct;
  const upperTarget = targetKey.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && k.toUpperCase() === upperTarget) {
      return v;
    }
  }
  return undefined;
}

export function resolveCallerHomeDir(
  env?: Readonly<Record<string, string | undefined>>,
): string {
  if (env) {
    const candidate =
      process.platform === 'win32'
        ? getEnvCaseInsensitive(env, 'USERPROFILE') ?? getEnvCaseInsensitive(env, 'HOME')
        : getEnvCaseInsensitive(env, 'HOME') ?? getEnvCaseInsensitive(env, 'USERPROFILE');
    if (candidate && candidate.trim().length > 0 && isAbsolute(candidate.trim())) {
      return candidate.trim();
    }
  }
  return homedir();
}

const MINIMAL_SYSTEM_ENV_KEYS = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'SYSTEMDRIVE',
  'USERDOMAIN',
  'USERNAME',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'XDG_DATA_HOME',
  'WSL_DISTRO_NAME',
  'WSL_INTEROP',
  'LANG',
  'LC_ALL',
  'TERM',
  'HAGENCY_DISABLE_IMPLICIT_SEARCH_DIRS',
]);

const CONFIG_LOCATION_ENV_KEYS = new Set([
  'XDG_CONFIG_HOME',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
]);

export function captureSanitizedCallerEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const captured: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== 'string') continue;
    if (shouldScrubEnvironmentKey(key)) continue;
    captured[key] = value;
  }
  return captured;
}

const PROXY_PASS_ENV_KEYS = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']);

/**
 * Retains configuration-directory lookup keys (`XDG_CONFIG_HOME`, `HOME`, `USERPROFILE`) and
 * credential-free proxy routing variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`)
 * so `SessionPool` and `resume` RPCs never hold or retransmit caller API keys or tokens.
 */
export function captureCallerConfigEnv(
  sourceEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  if (!sourceEnv) return {};
  const captured: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== 'string') continue;
    const upper = key.toUpperCase();
    if (CONFIG_LOCATION_ENV_KEYS.has(upper)) {
      captured[key] = value;
    } else if (PROXY_PASS_ENV_KEYS.has(upper) && !value.includes('@')) {
      captured[key] = value;
    }
  }
  return captured;
}

/**
 * Minimal credential-free OS environment for the shared detached daemon process itself
 * and for short-lived `--version` discovery probes.
 */
export function buildMinimalSystemEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== 'string') continue;
    const upper = key.toUpperCase();
    if (MINIMAL_SYSTEM_ENV_KEYS.has(upper)) {
      out[key] = value;
    } else if (PROXY_PASS_ENV_KEYS.has(upper) && !value.includes('@')) {
      out[key] = value;
    }
  }
  return out;
}

export interface BuildChildEnvOptions {
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly explicitEnv?: Readonly<Record<string, string>>;
  readonly pathTypedKeys?: readonly string[];
  readonly prependPathDirs?: readonly string[];
  readonly targetRuntime: ResolvedRuntime;
  readonly hostEnv?: HostEnvironment;
}

export function buildChildEnvironment(options: BuildChildEnvOptions): Record<string, string> {
  const hostEnv = options.hostEnv ?? detectHostEnvironment();
  const baseEnv = options.baseEnv ?? process.env;
  const caseInsensitive = hostEnv.platform === 'win32' || options.targetRuntime === 'windows';
  const result = new Map<string, { actualKey: string; value: string }>();
  const strippedCrossOsKeys = new Set<string>();
  const explicitUpperKeys = new Set(
    Object.keys(options.explicitEnv ?? {}).map((k) => k.toUpperCase()),
  );
  const preserveSharedLoopbackProxy = hostEnv.wslMirroredNetworking === true;

  const setKey = (key: string, value: string): void => {
    const lookup = caseInsensitive ? key.toUpperCase() : key;
    const existing = result.get(lookup);
    const preferredKey =
      existing === undefined
        ? key
        : caseInsensitive && lookup !== 'PATH' && key === lookup
          ? key
          : existing.actualKey;
    result.set(lookup, { actualKey: preferredKey, value });
  };

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (shouldScrubEnvironmentKey(key)) continue;
    if (hostEnv.isWsl && options.targetRuntime === 'windows') {
      const upper = key.toUpperCase();
      if (upper === 'HOME' || upper.startsWith('XDG_')) {
        strippedCrossOsKeys.add(upper);
        continue;
      }
      if (
        PROXY_VALUE_KEYS.has(upper) &&
        !explicitUpperKeys.has(upper) &&
        !preserveSharedLoopbackProxy &&
        isLoopbackProxyValue(value)
      ) {
        strippedCrossOsKeys.add(upper);
        continue;
      }
    }
    setKey(key, value);
  }

  setKey('NO_BROWSER', '1');

  if (options.prependPathDirs && options.prependPathDirs.length > 0) {
    const currentPath = result.get('PATH')?.value ?? '';
    const sep = hostEnv.platform === 'win32' ? ';' : delimiter;
    const joined = [...options.prependPathDirs, ...(currentPath ? [currentPath] : [])].join(sep);
    setKey('PATH', joined);
  }

  const pathKeySet = new Set<string>(DEFAULT_PATH_TYPED_KEYS);
  for (const k of options.pathTypedKeys ?? []) {
    pathKeySet.add(k.toUpperCase());
  }

  const wslEntries: WslEnvEntry[] = [{ key: 'NO_BROWSER', flag: 'w' }];

  if (options.explicitEnv) {
    for (const [key, value] of Object.entries(options.explicitEnv)) {
      const upper = key.toUpperCase();
      strippedCrossOsKeys.delete(upper);
      setKey(key, value);
      wslEntries.push({
        key: result.get(caseInsensitive ? upper : key)?.actualKey ?? key,
        flag: pathKeySet.has(upper) ? 'p' : 'w',
      });
    }
  }

  if (hostEnv.isWsl && options.targetRuntime === 'windows') {
    for (const [upperKey, entry] of result.entries()) {
      if (AUTO_BRIDGED_WSL_CALLER_KEYS.has(upperKey) || pathKeySet.has(upperKey)) {
        wslEntries.push({
          key: entry.actualKey,
          flag: pathKeySet.has(upperKey) ? 'p' : 'w',
        });
      }
    }
    const existingWslEnv = stripRemovedKeysFromWslEnv(
      result.get('WSLENV')?.value,
      strippedCrossOsKeys,
    );
    setKey('WSLENV', mergeWslEnv(existingWslEnv, wslEntries));
  }

  const plain: Record<string, string> = {};
  for (const { actualKey, value } of result.values()) {
    plain[actualKey] = value;
  }
  return plain;
}

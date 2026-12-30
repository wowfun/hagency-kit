import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, parse } from 'node:path';
import type { ResolvedRuntime } from '../types.js';
import {
  detectHostEnvironment,
  mergeWslEnv,
  type HostEnvironment,
  type WslEnvEntry,
} from '../wsl/interop.js';

const SCRUBBED_EXACT_KEYS = new Set([
  'CLAUDE_CONFIG_DIR',
  'PLUGIN_ROOT',
  'PLUGIN_DATA',
  'CLAUDE_PLUGIN_ROOT',
  'CLAUDE_PLUGIN_DATA',
  'CODEX_THREAD_ID',
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
  'LD_LIBRARY_PATH',
  'DYLD_LIBRARY_PATH',
]);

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

const STANDARD_PROXY_AND_CERT_KEYS = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
] as const;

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

const SECRET_KEY_NAME_RE = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|COOKIE|CONFIG_CONTENT/i;

function shouldScrubEnvironmentKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (PRESERVED_EXACT_KEYS.has(upper)) return false;
  if (SCRUBBED_EXACT_KEYS.has(upper)) return true;
  return SCRUBBED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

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

export function absoluteXdgDirectory(raw: string | undefined): string | undefined {
  const dir = raw?.trim();
  if (!dir || !isAbsolute(dir)) return undefined;
  if (process.platform === 'win32' && parse(dir).root.length === 1) return undefined;
  return dir;
}

export function resolveCallerHomeDir(
  env?: Readonly<Record<string, string | undefined>>,
): string {
  if (env) {
    const candidate =
      process.platform === 'win32'
        ? (getEnvCaseInsensitive(env, 'USERPROFILE') ?? getEnvCaseInsensitive(env, 'HOME'))
        : (getEnvCaseInsensitive(env, 'HOME') ?? getEnvCaseInsensitive(env, 'USERPROFILE'));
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

/**
 * Strict OS baseline keys for `strict-allowlist` mode: deliberately omits `XDG_*` unless the
 * caller explicitly includes them in `allowKeys` (matching Feedgarden's per-backend isolation).
 */
const STRICT_BASELINE_OS_KEYS = new Set([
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
  'WSL_DISTRO_NAME',
  'WSL_INTEROP',
  'LANG',
  'LC_ALL',
  'TERM',
  'TZ',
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

export function buildMinimalSystemEnv(
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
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

export type ChildEnvPolicy =
  | {
      readonly mode: 'inherit-sanitized';
      readonly baseEnv: Readonly<Record<string, string | undefined>>;
      readonly explicitEnv?: Readonly<Record<string, string>>;
      readonly pathTypedKeys?: readonly string[];
      readonly prependPathDirs?: readonly string[];
      readonly extraRedactionSecrets?: readonly string[];
    }
  | {
      readonly mode: 'strict-allowlist';
      readonly sourceEnv: Readonly<Record<string, string | undefined>>;
      readonly allowKeys: readonly string[];
      readonly secretAllowKeys?: readonly string[];
      readonly includeStandardProxyAndCerts?: boolean;
      readonly explicitEnv?: Readonly<Record<string, string>>;
      readonly pathTypedKeys?: readonly string[];
      readonly prependPathDirs?: readonly string[];
      readonly extraRedactionSecrets?: readonly string[];
    };

export interface BuiltChildEnvironmentResult {
  readonly env: Record<string, string>;
  readonly envDigest: string;
  readonly redactionSecrets: readonly string[];
}

export function assertNoCaseInsensitiveDuplicateKeys(
  record: Readonly<Record<string, string>> | undefined,
  label = 'explicitEnv',
): void {
  if (!record) return;
  const seen = new Map<string, string>();
  for (const key of Object.keys(record)) {
    const upper = key.toUpperCase();
    const prev = seen.get(upper);
    if (prev !== undefined && prev !== key) {
      throw new Error(
        `Duplicate case-insensitive environment key in ${label}: "${prev}" and "${key}"`,
      );
    }
    seen.set(upper, key);
  }
}

export function computeEnvironmentDigest(
  env: Readonly<Record<string, string>>,
  caseInsensitive: boolean,
): string {
  const entries = Object.entries(env).map(
    ([k, v]) => [caseInsensitive ? k.toUpperCase() : k, v] as const,
  );
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const hash = createHash('sha256');
  for (const [k, v] of entries) {
    hash.update(k);
    hash.update('\0');
    hash.update(v);
    hash.update('\n');
  }
  return hash.digest('hex');
}

export function buildEnvironmentFromPolicy(
  policy: ChildEnvPolicy,
  targetRuntime: ResolvedRuntime,
  hostEnv: HostEnvironment = detectHostEnvironment(),
): BuiltChildEnvironmentResult {
  const caseInsensitive = hostEnv.platform === 'win32' || targetRuntime === 'windows';
  if (caseInsensitive) {
    assertNoCaseInsensitiveDuplicateKeys(policy.explicitEnv, 'explicitEnv');
  }

  const result = new Map<string, { actualKey: string; value: string }>();
  const strippedCrossOsKeys = new Set<string>();
  const explicitUpperKeys = new Set(
    Object.keys(policy.explicitEnv ?? {}).map((k) => k.toUpperCase()),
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

  if (policy.mode === 'inherit-sanitized') {
    for (const [key, value] of Object.entries(policy.baseEnv)) {
      if (value === undefined) continue;
      if (shouldScrubEnvironmentKey(key)) continue;
      if (hostEnv.isWsl && targetRuntime === 'windows') {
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
  } else {
    const allowedExact = new Set<string>(policy.allowKeys);
    const allowedUpper = new Set<string>(policy.allowKeys.map((k) => k.toUpperCase()));
    if (policy.includeStandardProxyAndCerts !== false) {
      for (const k of STANDARD_PROXY_AND_CERT_KEYS) {
        allowedExact.add(k);
        allowedUpper.add(k.toUpperCase());
      }
    }

    for (const [key, value] of Object.entries(policy.sourceEnv)) {
      if (typeof value !== 'string') continue;
      const upper = key.toUpperCase();
      const isBaseline = STRICT_BASELINE_OS_KEYS.has(upper);
      const isExplicitlyAllowed = caseInsensitive
        ? allowedUpper.has(upper)
        : allowedExact.has(key);
      if (!isBaseline && !isExplicitlyAllowed) continue;

      if (hostEnv.isWsl && targetRuntime === 'windows') {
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
    setKey('NO_COLOR', '1');
    setKey('NO_BROWSER', '1');
  }

  if (policy.prependPathDirs && policy.prependPathDirs.length > 0) {
    const currentPath = result.get(caseInsensitive ? 'PATH' : 'PATH')?.value ?? '';
    const sep = hostEnv.platform === 'win32' ? ';' : delimiter;
    const joined = [...policy.prependPathDirs, ...(currentPath ? [currentPath] : [])].join(sep);
    setKey('PATH', joined);
  }

  const pathKeySet = new Set<string>(DEFAULT_PATH_TYPED_KEYS);
  for (const k of policy.pathTypedKeys ?? []) {
    pathKeySet.add(k.toUpperCase());
  }

  const wslEntries: WslEnvEntry[] = [{ key: 'NO_BROWSER', flag: 'w' }];
  if (policy.mode === 'strict-allowlist') {
    wslEntries.push({ key: 'NO_COLOR', flag: 'w' });
  }

  if (policy.explicitEnv) {
    for (const [key, value] of Object.entries(policy.explicitEnv)) {
      const upper = key.toUpperCase();
      strippedCrossOsKeys.delete(upper);
      setKey(key, value);
      wslEntries.push({
        key: result.get(caseInsensitive ? upper : key)?.actualKey ?? key,
        flag: pathKeySet.has(upper) ? 'p' : 'w',
      });
    }
  }

  if (hostEnv.isWsl && targetRuntime === 'windows') {
    const allowUpperForBridge =
      policy.mode === 'strict-allowlist'
        ? new Set(policy.allowKeys.map((k) => k.toUpperCase()))
        : undefined;
    for (const [lookupKey, entry] of result.entries()) {
      const upperKey = lookupKey.toUpperCase();
      if (
        AUTO_BRIDGED_WSL_CALLER_KEYS.has(upperKey) ||
        pathKeySet.has(upperKey) ||
        allowUpperForBridge?.has(upperKey)
      ) {
        wslEntries.push({
          key: entry.actualKey,
          flag: pathKeySet.has(upperKey) ? 'p' : 'w',
        });
      }
    }
    const existingWslEnv = stripRemovedKeysFromWslEnv(
      result.get(caseInsensitive ? 'WSLENV' : 'WSLENV')?.value,
      strippedCrossOsKeys,
    );
    setKey('WSLENV', mergeWslEnv(existingWslEnv, wslEntries));
  }

  const plain: Record<string, string> = {};
  const secretSet = new Set<string>();
  const forcedSecretUpper = new Set<string>(
    policy.mode === 'strict-allowlist'
      ? (policy.secretAllowKeys ?? policy.allowKeys).map((k) => k.toUpperCase())
      : [],
  );

  for (const { actualKey, value } of result.values()) {
    plain[actualKey] = value;
    if (
      value.length >= 4 &&
      (SECRET_KEY_NAME_RE.test(actualKey) || forcedSecretUpper.has(actualKey.toUpperCase()))
    ) {
      secretSet.add(value);
    }
  }
  for (const extra of policy.extraRedactionSecrets ?? []) {
    if (extra && extra.length >= 4) {
      secretSet.add(extra);
    }
  }

  return {
    env: plain,
    envDigest: computeEnvironmentDigest(plain, caseInsensitive),
    redactionSecrets: [...secretSet],
  };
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
  return buildEnvironmentFromPolicy(
    {
      mode: 'inherit-sanitized',
      baseEnv: options.baseEnv ?? process.env,
      ...(options.explicitEnv ? { explicitEnv: options.explicitEnv } : {}),
      ...(options.pathTypedKeys ? { pathTypedKeys: options.pathTypedKeys } : {}),
      ...(options.prependPathDirs ? { prependPathDirs: options.prependPathDirs } : {}),
    },
    options.targetRuntime,
    options.hostEnv,
  ).env;
}

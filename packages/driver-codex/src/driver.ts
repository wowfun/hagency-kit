import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  appendCappedSurrogateSafe,
  awaitCancelSettleOrDispose,
  buildEnvironmentFromPolicy,
  compareComparableVersionsDesc,
  detectHostEnvironment,
  detectTargetWindowsBuildAsync,
  getCachedExecutableVersion,
  getEnvCaseInsensitive,
  HarnessExecutionError,
  HarnessRuntimeCache,
  isHarnessExecutionError,
  isWindowsPathMountInWsl,
  parseComparableVersion,
  raceStartupHandshake,
  resolveWindowsUserDirsAsync,
  spawnSupervisedProcess,
  translatePathForTargetAsync,
  translatePathFromTarget,
  translatePathFromTargetChecked,
  type CodexInteractiveDriverInput,
  type CodexWindowsSandboxMode,
  type ComparableVersion,
  type DriverListTargetsOptions,
  type DriverOpenSpec,
  type DriverProbeCatalogOptions,
  type DriverSessionHandle,
  type DriverSessionSink,
  type DriverTurnOptions,
  type DriverTurnResult,
  type EffortOptionDescriptor,
  type HostEnvironment,
  type InteractiveAccessProfile,
  type MessageSegmentPhase,
  type MessageSegmentRole,
  type ModelOptionDescriptor,
  type ObservedAgentSkill,
  type ObservedRpcError,
  type PendingActionOption,
  type PendingActionQuestion,
  type SubagentDriver,
  type TargetDescriptor,
  type TargetModelCatalog,
  type TokenUsage,
  type ToolCallPresentation,
} from '@hagency/harness-core';
import {
  DEFAULT_CODEX_DRIVER_INPUT,
  discoverCodexCandidatesAsync,
  listCodexTargets,
  selectCodexCandidate,
  type DiscoveredCodexCandidate,
} from './resolver.js';
import {
  isPermanentCodexSqliteFatalError,
  retryCodexStartupOnSqliteContention,
} from './startup-lock.js';
import {
  classifyCodexTurnTerminal,
  CodexJsonRpcPeer,
  isCodexRpcTimeoutError,
  mapAccessProfileToThreadStartParams,
  mapAccessProfileToTurnStartParams,
  sanitizeUnicodeText,
  SERVER_REQUEST_ALREADY_RESOLVED,
} from './wire.js';

type JsonObject = Record<string, unknown>;

const MAX_CODEX_TOOL_OUTPUT_CHARS = 65_536;
const MAX_CODEX_TOOL_INPUT_CHARS = 32_768;

function formatCodexMcpToolOutput(item: JsonObject): string | undefined {
  if (item.result !== undefined && item.result !== null) {
    if (typeof item.result === 'string' && item.result.trim()) {
      return appendCappedSurrogateSafe('', item.result, MAX_CODEX_TOOL_OUTPUT_CHARS).next;
    }
    if (typeof item.result === 'object') {
      const resObj = item.result as JsonObject;
      if (Array.isArray(resObj.content)) {
        const texts: string[] = [];
        for (const entry of resObj.content) {
          if (
            entry &&
            typeof entry === 'object' &&
            (entry as JsonObject).type === 'text' &&
            typeof (entry as JsonObject).text === 'string'
          ) {
            const t = (entry as { text: string }).text;
            if (t.trim()) texts.push(t);
          }
        }
        if (texts.length > 0) {
          return appendCappedSurrogateSafe(
            '',
            texts.join('\n').replace(/(?:\r?\n)+$/, ''),
            MAX_CODEX_TOOL_OUTPUT_CHARS,
          ).next;
        }
      }
      const target = resObj.structuredContent !== undefined ? resObj.structuredContent : resObj;
      const serialized = JSON.stringify(target, null, 2);
      if (serialized && serialized !== '{}') {
        return appendCappedSurrogateSafe('', serialized, MAX_CODEX_TOOL_OUTPUT_CHARS).next;
      }
    }
  }
  if (item.error !== undefined && item.error !== null) {
    if (typeof item.error === 'string' && item.error.trim()) {
      return appendCappedSurrogateSafe('', item.error.trim(), MAX_CODEX_TOOL_OUTPUT_CHARS).next;
    }
    if (typeof item.error === 'object') {
      const errObj = item.error as JsonObject;
      const msg =
        typeof errObj.message === 'string' && errObj.message.trim()
          ? errObj.message.trim()
          : JSON.stringify(errObj, null, 2);
      if (msg) {
        return appendCappedSurrogateSafe('', msg, MAX_CODEX_TOOL_OUTPUT_CHARS).next;
      }
    }
  }
  return undefined;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const CANCEL_SETTLE_GRACE_MS = 1_500;
const STDOUT_EOF_DRAIN_MS = 250;
const MAX_STREAMED_FALLBACK_CHARS = 16 * 1024 * 1024;
const MAX_RETIRED_TURN_IDS = 64;
const MAX_PRE_ACK_EVENTS = 64;
const MAX_PRE_ACK_BYTES = 256 * 1024;

const VERSION_0_154_0: ComparableVersion = { core: [0, 154, 0], prerelease: [] };
const VERSION_0_170_0: ComparableVersion = { core: [0, 170, 0], prerelease: [] };

const KNOWN_COMMAND_APPROVAL_KEYS = new Set([
  'threadId',
  'turnId',
  'itemId',
  'approvalId',
  'startedAtMs',
  'reason',
  'availableDecisions',
  'commandActions',
  'kind',
  'command',
  'cwd',
  'environmentId',
  'networkApprovalContext',
  'additionalPermissions',
  'proposedExecpolicyAmendment',
  'proposedNetworkPolicyAmendments',
]);

const KNOWN_FILE_CHANGE_APPROVAL_KEYS = new Set([
  'threadId',
  'turnId',
  'itemId',
  'approvalId',
  'startedAtMs',
  'reason',
  'availableDecisions',
  'grantRoot',
]);

const KNOWN_PERMISSIONS_APPROVAL_KEYS = new Set([
  'threadId',
  'turnId',
  'itemId',
  'startedAtMs',
  'cwd',
  'reason',
  'permissions',
  'environmentId',
]);

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isVersionAtLeast(ver: ComparableVersion | undefined, minVer: ComparableVersion): boolean {
  if (!ver) return false;
  return compareComparableVersionsDesc(ver, minVer) <= 0;
}

interface CumulativeUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  thoughtTokens?: number;
  cachedReadTokens?: number;
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function parseCumulativeTokenTotal(rawTotal: unknown): CumulativeUsageSnapshot | undefined {
  if (!rawTotal || typeof rawTotal !== 'object' || Array.isArray(rawTotal)) return undefined;
  const obj = rawTotal as JsonObject;
  const inputTokens = obj.inputTokens ?? obj.input_tokens;
  const outputTokens = obj.outputTokens ?? obj.output_tokens;
  const totalTokens = obj.totalTokens ?? obj.total_tokens;
  if (
    !isNonNegativeInt(inputTokens) ||
    !isNonNegativeInt(outputTokens) ||
    !isNonNegativeInt(totalTokens)
  ) {
    return undefined;
  }
  const rawThought =
    obj.reasoningOutputTokens ?? obj.reasoning_output_tokens ?? obj.thoughtTokens;
  const rawCachedRead =
    obj.cachedInputTokens ?? obj.cached_input_tokens ?? obj.cachedReadTokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(isNonNegativeInt(rawThought) ? { thoughtTokens: rawThought } : {}),
    ...(isNonNegativeInt(rawCachedRead) ? { cachedReadTokens: rawCachedRead } : {}),
  };
}

const DISABLE_EXTRA_HARNESS = 'plugins.codex-extra-harness@hagency-kit.enabled=false';

export function buildCodexAppServerLaunchArgs(params: {
  readonly chosen: DiscoveredCodexCandidate;
  readonly codexConfig: CodexInteractiveDriverInput;
  readonly accessProfile: InteractiveAccessProfile;
  readonly windowsSandboxToApply?: 'mxc' | 'unelevated' | 'elevated';
  readonly parsedVersion?: ComparableVersion;
}): string[] {
  const args = ['app-server', '--stdio', '-c', DISABLE_EXTRA_HARNESS];
  if (params.codexConfig.suppressNotify !== false) {
    args.push('-c', 'notify=[]');
  }
  if (isVersionAtLeast(params.parsedVersion, VERSION_0_154_0)) {
    args.push('-c', 'thread_unload_delay_secs=0');
  }
  const isFullAccess =
    params.accessProfile.codexSandboxMode === 'danger-full-access' ||
    params.accessProfile.autoApproveSingleAllowOnce === true;
  if (
    params.chosen.runtime === 'windows' &&
    !isFullAccess &&
    params.windowsSandboxToApply
  ) {
    args.push('-c', `windows.sandbox="${params.windowsSandboxToApply}"`);
  }
  return args;
}

function canonicalStableJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStableJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const entries = keys
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .map(
      (k) => `${JSON.stringify(k)}:${canonicalStableJson((value as Record<string, unknown>)[k])}`,
    );
  return `{${entries.join(',')}}`;
}

const VOLATILE_APPROVAL_KEYS = new Set([
  'threadId',
  'turnId',
  'itemId',
  'approvalId',
  'startedAtMs',
  'reason',
  'availableDecisions',
]);

function extractExtraApprovalFields(
  params: JsonObject,
  knownKeys: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  let extras: Record<string, unknown> | undefined;
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || knownKeys.has(k) || VOLATILE_APPROVAL_KEYS.has(k)) continue;
    extras ??= {};
    extras[k] = v;
  }
  return extras;
}

export function buildCodexCommandScopeKey(specCwd: string, params: JsonObject): string | undefined {
  if (params.kind !== undefined && params.kind !== null && params.kind !== 'command') {
    return undefined;
  }
  if (typeof params.command !== 'string' || params.command.length === 0) {
    return undefined;
  }
  const extra = extractExtraApprovalFields(params, KNOWN_COMMAND_APPROVAL_KEYS);
  return `codex-cmd:${specCwd}::${canonicalStableJson({
    kind: 'command',
    cwd: typeof params.cwd === 'string' ? params.cwd : '',
    command: params.command,
    environmentId: params.environmentId ?? null,
    networkApprovalContext: params.networkApprovalContext ?? null,
    additionalPermissions: params.additionalPermissions ?? null,
    ...(extra ? { extra } : {}),
  })}`;
}

export function buildCodexFileChangeScopeKey(
  specCwd: string,
  params: JsonObject,
  verifyPaths: readonly string[],
): string | undefined {
  if (verifyPaths.length === 0) {
    return undefined;
  }
  const extra = extractExtraApprovalFields(params, KNOWN_FILE_CHANGE_APPROVAL_KEYS);
  return `codex-grant-root:${specCwd}::${canonicalStableJson(
    extra ? { paths: verifyPaths, extra } : verifyPaths,
  )}`;
}

export function buildCodexPermissionsScopeKey(
  specCwd: string,
  params: JsonObject,
  translatedCwd?: string,
): string | undefined {
  const extra = extractExtraApprovalFields(params, KNOWN_PERMISSIONS_APPROVAL_KEYS);
  return `codex-perms:${specCwd}::${canonicalStableJson({
    cwd: translatedCwd ?? (typeof params.cwd === 'string' ? params.cwd : ''),
    permissions: params.permissions ?? {},
    environmentId: params.environmentId ?? null,
    ...(extra ? { extra } : {}),
  })}`;
}

interface ParsedApprovalDecisionCatalog {
  readonly options: PendingActionOption[];
  readonly decisionMap: ReadonlyMap<
    string,
    { readonly wireDecision: unknown; readonly persistentGrant: boolean }
  >;
  readonly supportsSimpleAccept: boolean;
  readonly supportsSimpleDecline: boolean;
  readonly supportsSimpleCancel: boolean;
}

export function parseCodexApprovalDecisions(params: JsonObject): ParsedApprovalDecisionCatalog {
  const rawList = Array.isArray(params.availableDecisions)
    ? params.availableDecisions
    : ['accept', 'acceptForSession', 'decline', 'cancel'];

  const options: PendingActionOption[] = [];
  const decisionMap = new Map<
    string,
    { readonly wireDecision: unknown; readonly persistentGrant: boolean }
  >();
  let supportsSimpleAccept = false;
  let supportsSimpleDecline = false;
  let supportsSimpleCancel = false;
  let seenExecAmendment = false;
  const seenNetKeys = new Set<string>();

  const registerOption = (
    opt: PendingActionOption,
    wireDecision: unknown,
    persistentGrant: boolean,
  ): void => {
    if (decisionMap.has(opt.optionId)) return;
    options.push(opt);
    decisionMap.set(opt.optionId, { wireDecision, persistentGrant });
  };

  for (const entry of rawList) {
    if (typeof entry === 'string') {
      switch (entry) {
        case 'accept':
          supportsSimpleAccept = true;
          registerOption(
            { optionId: 'accept', label: 'Allow once', kind: 'allow_once' },
            'accept',
            false,
          );
          break;
        case 'acceptForSession':
          registerOption(
            { optionId: 'acceptForSession', label: 'Allow for session', kind: 'allow_always' },
            'acceptForSession',
            true,
          );
          break;
        case 'decline':
          supportsSimpleDecline = true;
          registerOption(
            { optionId: 'decline', label: 'Decline and continue', kind: 'reject_once' },
            'decline',
            false,
          );
          break;
        case 'cancel':
          supportsSimpleCancel = true;
          registerOption(
            { optionId: 'cancel', label: 'Cancel turn', kind: 'reject_once' },
            'cancel',
            false,
          );
          break;
        case 'acceptWithExecpolicyAmendment': {
          const argv = Array.isArray(params.proposedExecpolicyAmendment)
            ? params.proposedExecpolicyAmendment.filter((x): x is string => typeof x === 'string')
            : [];
          if (argv.length > 0) {
            seenExecAmendment = true;
            registerOption(
              {
                optionId: 'acceptWithExecpolicyAmendment',
                label: `Allow & save command prefix rule: ${argv.join(' ')}`,
                kind: 'allow_always',
              },
              { acceptWithExecpolicyAmendment: { execpolicy_amendment: argv } },
              true,
            );
          }
          break;
        }
      }
      continue;
    }

    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const rec = entry as JsonObject;
      if (
        rec.acceptWithExecpolicyAmendment &&
        typeof rec.acceptWithExecpolicyAmendment === 'object'
      ) {
        const inner = rec.acceptWithExecpolicyAmendment as JsonObject;
        const argv = Array.isArray(inner.execpolicy_amendment)
          ? inner.execpolicy_amendment.filter((x): x is string => typeof x === 'string')
          : Array.isArray(params.proposedExecpolicyAmendment)
            ? params.proposedExecpolicyAmendment.filter((x): x is string => typeof x === 'string')
            : [];
        seenExecAmendment = true;
        registerOption(
          {
            optionId: 'acceptWithExecpolicyAmendment',
            label:
              argv.length > 0
                ? `Allow & save command prefix rule: ${argv.join(' ')}`
                : 'Allow & save command prefix rule',
            kind: 'allow_always',
          },
          entry,
          true,
        );
      } else if (
        rec.applyNetworkPolicyAmendment &&
        typeof rec.applyNetworkPolicyAmendment === 'object'
      ) {
        const inner = rec.applyNetworkPolicyAmendment as JsonObject;
        const npa =
          inner.network_policy_amendment && typeof inner.network_policy_amendment === 'object'
            ? (inner.network_policy_amendment as JsonObject)
            : inner;
        const host = typeof npa.host === 'string' && npa.host ? npa.host : 'host';
        const action = npa.action === 'deny' ? 'deny' : 'allow';
        const isAllow = action === 'allow';
        const netKey = `${action}:${host}`;
        seenNetKeys.add(netKey);
        registerOption(
          {
            optionId: `applyNetworkPolicyAmendment:${action}:${host}`,
            label: `${isAllow ? 'Allow' : 'Block'} & save network rule for ${host}`,
            kind: isAllow ? 'allow_always' : 'reject_always',
          },
          entry,
          isAllow,
        );
      }
    }
  }

  // Also surface top-level `proposedExecpolicyAmendment` / `proposedNetworkPolicyAmendments` if not already in `availableDecisions`
  if (!seenExecAmendment && Array.isArray(params.proposedExecpolicyAmendment)) {
    const argv = params.proposedExecpolicyAmendment.filter(
      (x): x is string => typeof x === 'string',
    );
    if (argv.length > 0) {
      registerOption(
        {
          optionId: 'acceptWithExecpolicyAmendment',
          label: `Allow & save command prefix rule: ${argv.join(' ')}`,
          kind: 'allow_always',
        },
        { acceptWithExecpolicyAmendment: { execpolicy_amendment: argv } },
        true,
      );
    }
  }

  if (Array.isArray(params.proposedNetworkPolicyAmendments)) {
    for (const rawAmend of params.proposedNetworkPolicyAmendments) {
      if (!rawAmend || typeof rawAmend !== 'object') continue;
      const npa = rawAmend as JsonObject;
      const host = typeof npa.host === 'string' && npa.host ? npa.host : '';
      if (!host) continue;
      const action = npa.action === 'deny' ? 'deny' : 'allow';
      const netKey = `${action}:${host}`;
      if (seenNetKeys.has(netKey)) continue;
      seenNetKeys.add(netKey);
      const isAllow = action === 'allow';
      registerOption(
        {
          optionId: `applyNetworkPolicyAmendment:${action}:${host}`,
          label: `${isAllow ? 'Allow' : 'Block'} & save network rule for ${host}`,
          kind: isAllow ? 'allow_always' : 'reject_always',
        },
        { applyNetworkPolicyAmendment: { network_policy_amendment: { host, action } } },
        isAllow,
      );
    }
  }

  return {
    options,
    decisionMap,
    supportsSimpleAccept,
    supportsSimpleDecline,
    supportsSimpleCancel,
  };
}

function makeProviderRequestKey(reqId: number | string): string {
  return `codex-req:${typeof reqId}:${String(reqId)}`;
}

function parseModelListResponse(rawItems: readonly unknown[]): {
  readonly models: ModelOptionDescriptor[];
  readonly defaultModel?: string;
  readonly defaultEffort?: string;
} {
  const models: ModelOptionDescriptor[] = [];
  let defaultModel: string | undefined;
  let defaultEffort: string | undefined;

  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as JsonObject;
    if (item.hidden === true) continue;
    const id =
      typeof item.model === 'string' && item.model
        ? item.model
        : typeof item.id === 'string' && item.id
          ? item.id
          : undefined;
    if (!id) continue;

    const label =
      typeof item.displayName === 'string' && item.displayName ? item.displayName : id;
    const description =
      typeof item.description === 'string' && item.description ? item.description : undefined;
    const isDefault = item.isDefault === true;
    const modelDefaultEffort =
      typeof item.defaultReasoningEffort === 'string' && item.defaultReasoningEffort
        ? item.defaultReasoningEffort
        : undefined;

    const efforts: EffortOptionDescriptor[] = [];
    if (Array.isArray(item.supportedReasoningEfforts)) {
      for (const eff of item.supportedReasoningEfforts) {
        if (typeof eff === 'string' && eff) {
          efforts.push({
            id: eff,
            label: eff,
            ...(modelDefaultEffort === eff ? { isDefault: true } : {}),
          });
        } else if (eff && typeof eff === 'object') {
          const effObj = eff as JsonObject;
          const effId =
            typeof effObj.reasoningEffort === 'string'
              ? effObj.reasoningEffort
              : typeof effObj.id === 'string'
                ? effObj.id
                : undefined;
          if (effId) {
            efforts.push({
              id: effId,
              label: effId,
              ...(typeof effObj.description === 'string'
                ? { description: effObj.description }
                : {}),
              ...(modelDefaultEffort === effId ? { isDefault: true } : {}),
            });
          }
        }
      }
    }

    if (isDefault && !defaultModel) {
      defaultModel = id;
      defaultEffort = modelDefaultEffort;
    }

    models.push({
      id,
      label,
      ...(description ? { description } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      status: 'advertised',
      ...(modelDefaultEffort ? { defaultEffort: modelDefaultEffort } : {}),
      efforts,
    });
  }

  if (!defaultModel && models[0]) {
    defaultModel = models[0].id;
    defaultEffort = models[0].defaultEffort;
  }

  return {
    models,
    ...(defaultModel ? { defaultModel } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
  };
}

function buildSanitizedCallerBaseEnvForCodex(
  callerEnv: Readonly<Record<string, string>> | undefined,
  targetRuntime: 'wsl' | 'linux' | 'windows' | 'darwin',
  explicitConfigCodexHome: string | undefined,
  hostEnv: HostEnvironment,
): Record<string, string> | undefined {
  if (!callerEnv) return undefined;
  if (!hostEnv.isWsl || targetRuntime !== 'windows' || explicitConfigCodexHome) {
    return { ...callerEnv };
  }
  const copy: Record<string, string> = {};
  for (const [k, v] of Object.entries(callerEnv)) {
    if (k.toUpperCase() === 'CODEX_HOME') {
      if (
        /^[a-zA-Z]:[\\/]/.test(v) ||
        v.startsWith('\\\\') ||
        isWindowsPathMountInWsl(v, hostEnv.windowsMountRoot)
      ) {
        copy[k] = v;
      }
      continue;
    }
    copy[k] = v;
  }
  return copy;
}

export interface CodexDriverOptions {
  readonly hostEnv?: HostEnvironment;
  readonly ledgerDir?: string;
  readonly customStateDir?: string;
  readonly cache?: HarnessRuntimeCache;
}

export class CodexSubagentDriver implements SubagentDriver {
  readonly driverId = 'codex';
  private readonly hostEnv: HostEnvironment;
  private readonly cache: HarnessRuntimeCache;
  private readonly defaultLedgerDir: string | undefined;

  constructor(private readonly options: CodexDriverOptions = {}) {
    this.hostEnv = options.hostEnv ?? detectHostEnvironment();
    this.cache = options.cache ?? new HarnessRuntimeCache();
    this.defaultLedgerDir =
      options.ledgerDir ??
      (options.customStateDir ? join(options.customStateDir, 'pids-v2') : undefined);
  }

  async listTargets(options?: DriverListTargetsOptions): Promise<readonly TargetDescriptor[]> {
    return listCodexTargets({
      ...(options?.callerEnv ? { callerEnv: options.callerEnv } : {}),
      ...(options?.driverConfig?.codex ? { codexConfig: options.driverConfig.codex } : {}),
      hostEnv: this.hostEnv,
      cache: this.cache,
    });
  }

  /**
   * Zero-ghost-session Codex model & reasoning-effort catalog probe:
   * calls `initialize` -> `model/list` (paginated) and closes in `finally` WITHOUT `thread/start`.
   */
  async probeCatalog(options: DriverProbeCatalogOptions): Promise<TargetModelCatalog> {
    if (options.force === false) {
      return {
        driver: 'codex',
        targetId: options.targetId ?? 'codex',
        origin: 'unknown',
        supportsModelSelection: true,
        supportsEffortSelection: true,
        models: [],
      };
    }
    const codexConfig = options.driverConfig?.codex ?? DEFAULT_CODEX_DRIVER_INPUT;
    const candidates = await discoverCodexCandidatesAsync({
      ...(options.callerEnv ? { callerEnv: options.callerEnv } : {}),
      hostEnv: this.hostEnv,
      codexConfig,
      runtimeHint: codexConfig.runtime,
      cache: this.cache,
    });
    const chosen = selectCodexCandidate(candidates, codexConfig.runtime, this.hostEnv);
    const explicitConfigCodexHome = getEnvCaseInsensitive(codexConfig.env, 'CODEX_HOME');
    const sanitizedCallerEnv = buildSanitizedCallerBaseEnvForCodex(
      options.callerEnv,
      chosen.runtime,
      explicitConfigCodexHome,
      this.hostEnv,
    );

    const builtEnv = buildEnvironmentFromPolicy(
      {
        mode: 'inherit-sanitized',
        baseEnv: sanitizedCallerEnv ?? process.env,
        explicitEnv: {
          ...(chosen.codexHome ? { CODEX_HOME: chosen.codexHome } : {}),
          ...codexConfig.env,
        },
        pathTypedKeys: ['CODEX_HOME'],
        prependPathDirs: chosen.prependPathDirs,
      },
      chosen.runtime,
      this.hostEnv,
    );

    let spawnCwd = options.cwd ?? process.cwd();
    if (
      this.hostEnv.isWsl &&
      chosen.runtime === 'windows' &&
      !isWindowsPathMountInWsl(spawnCwd, this.hostEnv.windowsMountRoot)
    ) {
      const winUserDirs = await resolveWindowsUserDirsAsync(this.hostEnv, this.cache);
      spawnCwd = winUserDirs[0] ?? homedir();
    }

    const args = ['app-server', '--stdio', '-c', 'approval_policy="never"', '-c', 'features.plugins=false'];
    if (codexConfig.suppressNotify !== false) {
      args.push('-c', 'notify=[]');
    }

    const proc = spawnSupervisedProcess({
      command: chosen.command,
      args,
      cwd: spawnCwd,
      env: builtEnv.env,
      targetRuntime: chosen.runtime,
      ...(this.defaultLedgerDir ? { ledgerDir: this.defaultLedgerDir } : {}),
      hostEnv: this.hostEnv,
      cache: this.cache,
    });

    const peer = new CodexJsonRpcPeer(proc.stdout, proc.stdin, {
      onNotification: () => {},
      onServerRequest: async () => ({}),
      onProtocolClosed: () => {},
    });

    try {
      await peer.request(
        'initialize',
        {
          clientInfo: {
            name: 'codex_app_server_daemon',
            title: 'Hagency Subagent Codex Catalog Probe',
            version: '0.1.0',
          },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: ['turn/diff/updated'],
          },
        },
        10_000,
      );
      peer.notify('initialized');

      const rawItems: unknown[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10 && rawItems.length < 512; page++) {
        const res = (await peer.request(
          'model/list',
          {
            includeHidden: false,
            limit: 100,
            ...(cursor ? { cursor } : {}),
          },
          10_000,
        )) as JsonObject | undefined;
        const pageData = Array.isArray(res?.data)
          ? res.data
          : Array.isArray(res?.models)
            ? res.models
            : [];
        rawItems.push(...pageData.slice(0, 512 - rawItems.length));
        const nextCursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : undefined;
        if (!nextCursor || pageData.length === 0) break;
        cursor = nextCursor;
      }

      const parsed = parseModelListResponse(rawItems);
      return {
        driver: 'codex',
        targetId: options.targetId ?? 'codex',
        origin: 'probed',
        fetchedAt: Date.now(),
        ...(parsed.defaultModel ? { defaultModel: parsed.defaultModel } : {}),
        ...(parsed.defaultEffort ? { defaultEffort: parsed.defaultEffort } : {}),
        supportsModelSelection: true,
        supportsEffortSelection: true,
        models: parsed.models,
      };
    } finally {
      peer.close();
      await proc.dispose({ fast: true });
    }
  }

  async openSession(
    spec: DriverOpenSpec,
    sink: DriverSessionSink,
    startupSignal?: AbortSignal,
  ): Promise<DriverSessionHandle> {
    if (startupSignal?.aborted) {
      throw startupSignal.reason;
    }

    const startupTimeoutMs = spec.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const deadlineAt = Date.now() + startupTimeoutMs;

    const codexConfig = spec.driverConfig?.codex ?? DEFAULT_CODEX_DRIVER_INPUT;
    const callerPath = getEnvCaseInsensitive(spec.callerEnv, 'PATH');
    const callerCodexHome = getEnvCaseInsensitive(spec.callerEnv, 'CODEX_HOME');
    const explicitConfigCodexHome = getEnvCaseInsensitive(codexConfig.env, 'CODEX_HOME');

    const candidates = await discoverCodexCandidatesAsync({
      ...(spec.callerEnv ? { callerEnv: spec.callerEnv } : {}),
      hostEnv: this.hostEnv,
      ...(callerPath !== undefined ? { envPath: callerPath } : {}),
      ...(callerCodexHome !== undefined ? { codexHomeOverride: callerCodexHome } : {}),
      codexConfig,
      runtimeHint: spec.runtimePreference,
      cache: this.cache,
    });
    const chosen = selectCodexCandidate(candidates, spec.runtimePreference, this.hostEnv);

    const rawVersionString =
      chosen.version ?? getCachedExecutableVersion(chosen.command, this.cache);
    const parsedVersion = rawVersionString
      ? parseComparableVersion(rawVersionString)
      : undefined;

    const sanitizedCallerEnv = buildSanitizedCallerBaseEnvForCodex(
      spec.callerEnv,
      chosen.runtime,
      explicitConfigCodexHome,
      this.hostEnv,
    );

    const explicitEnv: Record<string, string> = {
      ...(chosen.codexHome ? { CODEX_HOME: chosen.codexHome } : {}),
      ...codexConfig.env,
    };

    const builtEnv = buildEnvironmentFromPolicy(
      {
        mode: 'inherit-sanitized',
        baseEnv: sanitizedCallerEnv ?? process.env,
        explicitEnv,
        pathTypedKeys: ['CODEX_HOME'],
        prependPathDirs: chosen.prependPathDirs,
      },
      chosen.runtime,
      this.hostEnv,
    );

    const effectiveLedgerDir = spec.ledgerDir ?? this.defaultLedgerDir;
    const targetCwd = await translatePathForTargetAsync(spec.cwd, chosen.runtime, this.hostEnv);
    const targetExtraRoots = await Promise.all(
      spec.additionalDirectories.map((d) =>
        translatePathForTargetAsync(d, chosen.runtime, this.hostEnv),
      ),
    );

    let spawnCwd = spec.cwd;
    if (
      this.hostEnv.isWsl &&
      chosen.runtime === 'windows' &&
      !isWindowsPathMountInWsl(spec.cwd, this.hostEnv.windowsMountRoot)
    ) {
      const winUserDirs = await resolveWindowsUserDirsAsync(this.hostEnv, this.cache);
      spawnCwd = winUserDirs[0] ?? homedir();
    }

    const configuredSandboxMode: CodexWindowsSandboxMode = codexConfig.windowsSandbox ?? 'auto';
    const isInitialFullAccess =
      spec.accessProfile.codexSandboxMode === 'danger-full-access' ||
      spec.accessProfile.autoApproveSingleAllowOnce === true;
    let windowsSandboxToApply: 'mxc' | 'unelevated' | 'elevated' | undefined;
    let windowsBuild: number | undefined;
    if (chosen.runtime === 'windows' && !isInitialFullAccess) {
      windowsBuild = await detectTargetWindowsBuildAsync(this.hostEnv, this.cache);
      if (configuredSandboxMode === 'auto') {
        const supportsMxc =
          (windowsBuild === undefined || windowsBuild >= 22000) &&
          (parsedVersion === undefined || isVersionAtLeast(parsedVersion, VERSION_0_170_0));
        windowsSandboxToApply = supportsMxc ? 'mxc' : 'unelevated';
      } else if (configuredSandboxMode !== 'inherit') {
        windowsSandboxToApply = configuredSandboxMode;
      }
    }

    const openWithSandboxChoice = async (
      sandboxOverride: 'mxc' | 'unelevated' | 'elevated' | undefined,
      allowUnelevatedFallback: boolean,
    ): Promise<DriverSessionHandle> => {
      let anyInitializeSucceeded = false;
      try {
        return await retryCodexStartupOnSqliteContention(
          async (remainingStartupMs) => {
            if (startupSignal?.aborted) {
              throw startupSignal.reason;
            }

            const launchArgs = buildCodexAppServerLaunchArgs({
              chosen,
              codexConfig,
              accessProfile: spec.accessProfile,
              windowsSandboxToApply: sandboxOverride,
              parsedVersion,
            });

            const proc = spawnSupervisedProcess({
              command: chosen.command,
              args: launchArgs,
              cwd: spawnCwd,
              env: builtEnv.env,
              targetRuntime: chosen.runtime,
              ...(effectiveLedgerDir ? { ledgerDir: effectiveLedgerDir } : {}),
              hostEnv: this.hostEnv,
              cache: this.cache,
            });

            let threadId: string | undefined;
            let activeTurnId: string | undefined;
            let awaitingTurnStartAck = false;
            let turnEpoch = 0;
            let currentProfile: InteractiveAccessProfile = spec.accessProfile;
            let currentModel: string | undefined = spec.model;
            let currentEffort: string | undefined = spec.effort;
            let hasAgentSidePersistentGrant = false;
            let hasManagedPolicyOverride = false;
            let effectiveConfigSandbox: string | undefined;
            let readinessStatus: string | undefined;
            let isClosingHandle = false;
            let startupCompleted = false;
            let refreshCodexSkills: ((forceReload?: boolean) => void) | undefined;
            let activeTurnExitRejecter: ((err: Error) => void) | undefined;
            let totalStreamedChars = 0;
            let turnStreamTruncated = false;
            let turnFinalAnswer: string | undefined;
            let turnPartialAnswer: string | undefined;
            let turnUnphasedAnswer: string | undefined;
            let turnSegSeq = 0;
            let fallbackAgentSegId: string | undefined;
            let fallbackThoughtSegId: string | undefined;
            const knownItemRoleById = new Map<string, MessageSegmentRole>();
            const knownItemPhaseById = new Map<string, MessageSegmentPhase>();
            const streamedAssistantBySegId = new Map<string, string>();
            let turnDoneResolver: ((turnObj: JsonObject) => void) | undefined;
            let turnDoneRejecter: ((err: Error) => void) | undefined;

            const retiredTurnIds = new Set<string>();
            const threadTotalHighWaterMark: CumulativeUsageSnapshot = {
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
            };
            const turnUsageLedger = new Map<
              string,
              {
                readonly baselineTotal: CumulativeUsageSnapshot;
                latestTurnTotal?: CumulativeUsageSnapshot;
              }
            >();
            const ensureTurnUsageLedgerEntry = (tid: string) => {
              let entry = turnUsageLedger.get(tid);
              if (!entry) {
                if (turnUsageLedger.size >= MAX_RETIRED_TURN_IDS) {
                  const oldest = turnUsageLedger.keys().next().value;
                  if (oldest !== undefined) turnUsageLedger.delete(oldest);
                }
                entry = {
                  baselineTotal: { ...threadTotalHighWaterMark },
                };
                turnUsageLedger.set(tid, entry);
              }
              return entry;
            };
            const advanceThreadUsageHighWaterMark = (snap: CumulativeUsageSnapshot): void => {
              threadTotalHighWaterMark.inputTokens = Math.max(
                threadTotalHighWaterMark.inputTokens,
                snap.inputTokens,
              );
              threadTotalHighWaterMark.outputTokens = Math.max(
                threadTotalHighWaterMark.outputTokens,
                snap.outputTokens,
              );
              threadTotalHighWaterMark.totalTokens = Math.max(
                threadTotalHighWaterMark.totalTokens,
                snap.totalTokens,
              );
              if (snap.thoughtTokens !== undefined) {
                threadTotalHighWaterMark.thoughtTokens = Math.max(
                  threadTotalHighWaterMark.thoughtTokens ?? 0,
                  snap.thoughtTokens,
                );
              }
              if (snap.cachedReadTokens !== undefined) {
                threadTotalHighWaterMark.cachedReadTokens = Math.max(
                  threadTotalHighWaterMark.cachedReadTokens ?? 0,
                  snap.cachedReadTokens,
                );
              }
            };
            const computeTurnTokenUsageDelta = (tid: string | undefined): TokenUsage | undefined => {
              if (!tid) return undefined;
              const entry = turnUsageLedger.get(tid);
              const latest = entry?.latestTurnTotal;
              if (!entry || !latest) return undefined;
              const base = entry.baselineTotal;
              return {
                inputTokens: Math.max(0, latest.inputTokens - base.inputTokens),
                outputTokens: Math.max(0, latest.outputTokens - base.outputTokens),
                totalTokens: Math.max(0, latest.totalTokens - base.totalTokens),
                ...(latest.thoughtTokens !== undefined
                  ? {
                      thoughtTokens: Math.max(
                        0,
                        latest.thoughtTokens - (base.thoughtTokens ?? 0),
                      ),
                    }
                  : {}),
                ...(latest.cachedReadTokens !== undefined
                  ? {
                      cachedReadTokens: Math.max(
                        0,
                        latest.cachedReadTokens - (base.cachedReadTokens ?? 0),
                      ),
                    }
                  : {}),
              };
            };
            const activeTurnProcessIds = new Set<string>();
            const activeCommandMeta = new Map<
              string,
              { readonly command?: string; readonly cwd?: string }
            >();
            const revokedProviderKeys = new Set<string>();
            let preAckBuffer: Array<{ method: string; params: JsonObject; bytes: number }> = [];
            let preAckBytes = 0;

            const retireTurnId = (tid: string | undefined): void => {
              if (!tid) return;
              if (!retiredTurnIds.has(tid)) {
                retiredTurnIds.add(tid);
                if (retiredTurnIds.size > MAX_RETIRED_TURN_IDS) {
                  const oldest = retiredTurnIds.values().next().value;
                  if (oldest !== undefined) retiredTurnIds.delete(oldest);
                }
              }
            };

            let peer!: CodexJsonRpcPeer;

            // Await stdout `end` (`framer.flush()`, bounded `250 ms` post-exit drain) BEFORE
            // rejecting an active turn so final `turn/completed` frames written right before exit win!
            proc.exited
              .then(async (outcome) => {
                if (isClosingHandle || !startupCompleted) return;
                if (peer) {
                  await Promise.race([peer.stdoutEnded, sleepMs(STDOUT_EOF_DRAIN_MS)]);
                }
                if (isClosingHandle) return;
                const msg = `Codex app-server exited (code=${outcome.exitCode}, signal=${outcome.signal})${
                  outcome.stderrTail ? `: ${outcome.stderrTail}` : ''
                }`;
                if (activeTurnExitRejecter) {
                  const rej = activeTurnExitRejecter;
                  activeTurnExitRejecter = undefined;
                  rej(new Error(msg));
                } else {
                  sink.onClosed?.(outcome.exitCode === 0 && !outcome.signal ? undefined : msg);
                }
              })
              .catch(() => {});

            let preAckOverflowed = false;
            let preAckTurnFailed = false;
            const adoptActiveTurnId = (tid: string): void => {
              if (retiredTurnIds.has(tid) || preAckTurnFailed) return;
              ensureTurnUsageLedgerEntry(tid);
              activeTurnId = tid;
              awaitingTurnStartAck = false;
              const hadOverflow = preAckOverflowed;
              preAckOverflowed = false;
              if (hadOverflow) {
                sink.emit({
                  type: 'status_note',
                  tone: 'warn',
                  text: 'Pre-ack notification buffer reached capacity; intermediate streaming deltas were dropped.',
                });
              }
              if (preAckBuffer.length > 0) {
                const buffered = preAckBuffer;
                preAckBuffer = [];
                preAckBytes = 0;
                for (const frame of buffered) {
                  processVerifiedNotification(frame.method, frame.params);
                }
              }
            };

            const processVerifiedNotification = (method: string, params: JsonObject): void => {
              switch (method) {
                case 'item/agentMessage/delta': {
                  const itemTurnId = typeof params.turnId === 'string' ? params.turnId : undefined;
                  if (itemTurnId && retiredTurnIds.has(itemTurnId)) return;
                  if (activeTurnId && itemTurnId && itemTurnId !== activeTurnId) return;
                  const delta = typeof params.delta === 'string' ? params.delta : '';
                  if (delta) {
                    const rawItemId =
                      typeof params.itemId === 'string' && params.itemId.length > 0
                        ? params.itemId
                        : undefined;
                    fallbackThoughtSegId = undefined;
                    const segmentId = rawItemId ?? (fallbackAgentSegId ??= `seg-${++turnSegSeq}`);
                    const role: MessageSegmentRole =
                      (rawItemId ? knownItemRoleById.get(rawItemId) : undefined) ?? 'assistant';
                    const phase = rawItemId ? knownItemPhaseById.get(rawItemId) : undefined;
                    if (role === 'assistant') {
                      totalStreamedChars += delta.length;
                      const prevSeg = streamedAssistantBySegId.get(segmentId) ?? '';
                      if (prevSeg || streamedAssistantBySegId.size < 64) {
                        const nextSeg = appendCappedSurrogateSafe(
                          prevSeg,
                          delta,
                          MAX_STREAMED_FALLBACK_CHARS,
                        );
                        streamedAssistantBySegId.set(segmentId, nextSeg.next);
                        if (nextSeg.truncated) {
                          turnStreamTruncated = true;
                        }
                      } else {
                        turnStreamTruncated = true;
                      }
                      if (totalStreamedChars > MAX_STREAMED_FALLBACK_CHARS) {
                        turnStreamTruncated = true;
                      }
                    }
                    sink.emit({
                      type: 'message_segment',
                      segmentId,
                      role,
                      mode: 'append',
                      text: delta,
                      ...(phase ? { phase } : {}),
                    });
                  }
                  break;
                }
                case 'item/reasoning/summaryTextDelta':
                case 'item/reasoning/textDelta': {
                  const itemTurnId = typeof params.turnId === 'string' ? params.turnId : undefined;
                  if (itemTurnId && retiredTurnIds.has(itemTurnId)) return;
                  if (activeTurnId && itemTurnId && itemTurnId !== activeTurnId) return;
                  const delta = typeof params.delta === 'string' ? params.delta : '';
                  if (delta) {
                    const rawItemId =
                      typeof params.itemId === 'string' && params.itemId.length > 0
                        ? params.itemId
                        : undefined;
                    fallbackAgentSegId = undefined;
                    const segmentId =
                      rawItemId ?? (fallbackThoughtSegId ??= `thought-${++turnSegSeq}`);
                    sink.emit({
                      type: 'message_segment',
                      segmentId,
                      role: 'thought',
                      mode: 'append',
                      text: delta,
                    });
                  }
                  break;
                }
                case 'item/commandExecution/outputDelta': {
                  const itemTurnId = typeof params.turnId === 'string' ? params.turnId : undefined;
                  if (itemTurnId && retiredTurnIds.has(itemTurnId)) return;
                  if (activeTurnId && itemTurnId && itemTurnId !== activeTurnId) return;
                  const delta = typeof params.delta === 'string' ? params.delta : '';
                  const itemId = typeof params.itemId === 'string' ? params.itemId : 'cmd';
                  if (delta) {
                    const cachedCmd = activeCommandMeta.get(itemId);
                    sink.emit({
                      type: 'tool_call',
                      toolCallId: itemId,
                      title: cachedCmd?.command ?? 'commandExecution',
                      kind: 'execute',
                      status: 'in_progress',
                      ...(cachedCmd?.command || cachedCmd?.cwd
                        ? {
                            presentation: {
                              kind: 'terminal',
                              ...(cachedCmd.command !== undefined
                                ? { command: cachedCmd.command }
                                : {}),
                              ...(cachedCmd.cwd !== undefined ? { cwd: cachedCmd.cwd } : {}),
                            },
                          }
                        : {}),
                      outputDelta: delta,
                    });
                  }
                  break;
                }
                case 'item/started':
                case 'item/completed': {
                  const itemTurnId = typeof params.turnId === 'string' ? params.turnId : undefined;
                  if (itemTurnId && retiredTurnIds.has(itemTurnId)) return;
                  if (activeTurnId && itemTurnId && itemTurnId !== activeTurnId) return;
                  const item =
                    params.item && typeof params.item === 'object'
                      ? (params.item as JsonObject)
                      : undefined;
                  if (!item) break;
                  const itemType = String(item.type ?? '');

                  if (itemType === 'commandExecution' && typeof item.processId === 'string') {
                    if (method === 'item/started') {
                      activeTurnProcessIds.add(item.processId);
                    } else {
                      activeTurnProcessIds.delete(item.processId);
                    }
                  }

                  if (itemType === 'agentMessage') {
                    const rawItemId =
                      typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined;
                    const isCommentary =
                      item.phase === 'commentary' || item.delivery === 'async';
                    const phase: MessageSegmentPhase | undefined = isCommentary
                      ? 'commentary'
                      : item.phase === 'final_answer'
                        ? 'final_answer'
                        : item.phase === 'partial_answer'
                          ? 'partial_answer'
                          : undefined;
                    const role: MessageSegmentRole = isCommentary ? 'thought' : 'assistant';
                    if (rawItemId && (knownItemRoleById.has(rawItemId) || knownItemRoleById.size < 128)) {
                      knownItemRoleById.set(rawItemId, role);
                      if (phase) knownItemPhaseById.set(rawItemId, phase);
                    }
                    if (method === 'item/completed' && typeof item.text === 'string') {
                      const segmentId =
                        rawItemId ?? fallbackAgentSegId ?? `seg-${++turnSegSeq}`;
                      fallbackAgentSegId = undefined;
                      // Non-blocking `commentary` / `async` agent messages transition in place to `thought` and stay out of `turnFinalAnswer`!
                      if (isCommentary) {
                        streamedAssistantBySegId.delete(segmentId);
                        if (item.text.trim().length > 0 || rawItemId !== undefined) {
                          sink.emit({
                            type: 'message_segment',
                            segmentId,
                            role: 'thought',
                            mode: 'replace',
                            text: item.text,
                            phase: 'commentary',
                            final: true,
                          });
                        }
                      } else {
                        if (item.phase === 'final_answer') {
                          turnFinalAnswer = item.text;
                        } else if (item.phase === 'partial_answer') {
                          turnPartialAnswer = item.text;
                        } else if (item.phase === null || item.phase === undefined) {
                          turnUnphasedAnswer = item.text;
                        }
                        if (streamedAssistantBySegId.has(segmentId) || streamedAssistantBySegId.size < 64) {
                          streamedAssistantBySegId.set(segmentId, item.text);
                        }
                        sink.emit({
                          type: 'message_segment',
                          segmentId,
                          role: 'assistant',
                          mode: 'replace',
                          text: item.text,
                          ...(phase ? { phase } : {}),
                          final: true,
                        });
                      }
                    }
                  } else if (
                    itemType === 'commandExecution' ||
                    itemType === 'fileChange' ||
                    itemType === 'mcpToolCall' ||
                    itemType === 'webSearch'
                  ) {
                    fallbackAgentSegId = undefined;
                    fallbackThoughtSegId = undefined;
                    const toolCallId = String(item.id ?? itemType);
                    const status =
                      method === 'item/started'
                        ? 'in_progress'
                        : item.status === 'failed' || item.status === 'declined'
                          ? 'failed'
                          : 'completed';

                    const locations: string[] = [];
                    let title = itemType;
                    let inputText: string | undefined;
                    let outputSnapshot: string | undefined;
                    let presentation: ToolCallPresentation | undefined;

                    if (itemType === 'commandExecution') {
                      const prevMeta = activeCommandMeta.get(toolCallId);
                      const rawCommand =
                        typeof item.command === 'string'
                          ? item.command
                          : Array.isArray(item.command)
                            ? item.command.map(String).join(' ')
                            : prevMeta?.command;
                      const command = rawCommand
                        ? appendCappedSurrogateSafe('', rawCommand, MAX_CODEX_TOOL_INPUT_CHARS).next
                        : undefined;
                      const cwd =
                        typeof item.cwd === 'string' && item.cwd
                          ? translatePathFromTarget(item.cwd, chosen.runtime, this.hostEnv)
                          : prevMeta?.cwd;
                      const exitCode: number | null | undefined =
                        typeof item.exitCode === 'number' || item.exitCode === null
                          ? item.exitCode
                          : undefined;
                      title = command ?? 'commandExecution';
                      if (method === 'item/started') {
                        if (activeCommandMeta.size >= 64 && !activeCommandMeta.has(toolCallId)) {
                          const oldest = activeCommandMeta.keys().next().value;
                          if (oldest !== undefined) activeCommandMeta.delete(oldest);
                        }
                        activeCommandMeta.set(toolCallId, {
                          ...(command !== undefined ? { command } : {}),
                          ...(cwd !== undefined ? { cwd } : {}),
                        });
                      } else {
                        activeCommandMeta.delete(toolCallId);
                        if (
                          typeof item.aggregatedOutput === 'string' &&
                          item.aggregatedOutput.length > 0
                        ) {
                          outputSnapshot = appendCappedSurrogateSafe(
                            '',
                            item.aggregatedOutput.replace(/(?:\r?\n)+$/, ''),
                            MAX_CODEX_TOOL_OUTPUT_CHARS,
                          ).next;
                        }
                      }
                      presentation = {
                        kind: 'terminal',
                        ...(command !== undefined ? { command } : {}),
                        ...(cwd !== undefined ? { cwd } : {}),
                        ...(exitCode !== undefined ? { exitCode } : {}),
                      };
                    } else if (itemType === 'fileChange') {
                      const parsedChanges: Array<{
                        readonly displayPath: string;
                        readonly oldText?: string;
                        readonly newText?: string;
                        readonly diff?: string;
                      }> = [];
                      if (Array.isArray(item.changes)) {
                        for (const ch of item.changes) {
                          if (!ch || typeof ch !== 'object') continue;
                          const rec = ch as JsonObject;
                          const rawPath = rec.path;
                          if (typeof rawPath === 'string' && rawPath) {
                            const displayPath = translatePathFromTarget(
                              rawPath,
                              chosen.runtime,
                              this.hostEnv,
                            );
                            locations.push(displayPath);
                            parsedChanges.push({
                              displayPath,
                              ...(typeof rec.oldText === 'string' ? { oldText: rec.oldText } : {}),
                              ...(typeof rec.newText === 'string' ? { newText: rec.newText } : {}),
                              ...(typeof rec.diff === 'string' ? { diff: rec.diff } : {}),
                            });
                          }
                        }
                      }
                      title = 'File Change';
                      if (
                        parsedChanges.length === 1 &&
                        parsedChanges[0]!.newText !== undefined
                      ) {
                        const single = parsedChanges[0]!;
                        presentation = {
                          kind: 'diff',
                          path: single.displayPath,
                          ...(single.oldText !== undefined
                            ? {
                                oldText: appendCappedSurrogateSafe(
                                  '',
                                  single.oldText,
                                  MAX_CODEX_TOOL_OUTPUT_CHARS,
                                ).next,
                              }
                            : {}),
                          newText: appendCappedSurrogateSafe(
                            '',
                            single.newText!,
                            MAX_CODEX_TOOL_OUTPUT_CHARS,
                          ).next,
                        };
                      } else if (parsedChanges.length > 0) {
                        const patchParts = parsedChanges
                          .map((c) =>
                            c.diff && c.diff.trim()
                              ? c.diff
                              : c.newText !== undefined
                                ? `=== ${c.displayPath} ===\n${c.newText}`
                                : '',
                          )
                          .filter(Boolean);
                        if (patchParts.length > 0) {
                          presentation = {
                            kind: 'code',
                            language: 'diff',
                            code: appendCappedSurrogateSafe(
                              '',
                              patchParts.join('\n\n'),
                              MAX_CODEX_TOOL_OUTPUT_CHARS,
                            ).next,
                          };
                        }
                      }
                    } else if (itemType === 'mcpToolCall') {
                      title =
                        typeof item.server === 'string' &&
                        item.server &&
                        typeof item.tool === 'string' &&
                        item.tool
                          ? `${item.server}/${item.tool}`
                          : typeof item.tool === 'string' && item.tool
                            ? item.tool
                            : 'mcpToolCall';
                      if (typeof item.arguments === 'string' && item.arguments.trim()) {
                        inputText = appendCappedSurrogateSafe(
                          '',
                          item.arguments,
                          MAX_CODEX_TOOL_INPUT_CHARS,
                        ).next;
                      } else if (item.arguments !== undefined && item.arguments !== null) {
                        const serializedArgs = JSON.stringify(item.arguments, null, 2);
                        if (serializedArgs) {
                          inputText = appendCappedSurrogateSafe(
                            '',
                            serializedArgs,
                            MAX_CODEX_TOOL_INPUT_CHARS,
                          ).next;
                        }
                      }
                      if (method === 'item/completed') {
                        outputSnapshot = formatCodexMcpToolOutput(item);
                      }
                    } else if (itemType === 'webSearch') {
                      title = 'Web Search';
                      const query = typeof item.query === 'string' ? item.query.trim() : '';
                      if (query) {
                        presentation = {
                          kind: 'web',
                          mode: 'search',
                          queryOrUrl: query,
                        };
                      }
                    } else if (itemType === 'contextCompaction') {
                      title = status === 'completed' ? 'Context compacted' : 'Compacting context';
                    }

                    sink.emit({
                      type: 'tool_call',
                      toolCallId,
                      title,
                      kind:
                        itemType === 'fileChange'
                          ? 'edit'
                          : itemType === 'commandExecution'
                            ? 'execute'
                            : itemType === 'webSearch'
                              ? 'web'
                              : 'other',
                      status,
                      ...(locations.length > 0 ? { locations } : {}),
                      ...(inputText !== undefined ? { inputText } : {}),
                      ...(presentation !== undefined ? { presentation } : {}),
                      ...(outputSnapshot !== undefined ? { outputSnapshot } : {}),
                    });
                  }
                  break;
                }
                case 'turn/plan/updated': {
                  const itemTurnId = typeof params.turnId === 'string' ? params.turnId : undefined;
                  if (itemTurnId && retiredTurnIds.has(itemTurnId)) return;
                  if (activeTurnId && itemTurnId && itemTurnId !== activeTurnId) return;
                  if (Array.isArray(params.plan)) {
                    const entries = params.plan
                      .map((p: unknown) => {
                        if (!p || typeof p !== 'object') return undefined;
                        const r = p as JsonObject;
                        return {
                          content: String(r.step ?? r.content ?? ''),
                          status: String(r.status ?? 'pending'),
                        };
                      })
                      .filter((x): x is { content: string; status: string } => Boolean(x));
                    sink.emit({ type: 'plan_updated', entries });
                  }
                  break;
                }
                case 'turn/completed': {
                  const turn =
                    params.turn && typeof params.turn === 'object'
                      ? (params.turn as JsonObject)
                      : undefined;
                  const completedTurnId =
                    typeof turn?.id === 'string'
                      ? turn.id
                      : typeof params.turnId === 'string'
                        ? params.turnId
                        : undefined;
                  if (completedTurnId && retiredTurnIds.has(completedTurnId)) return;
                  if (turn && (!activeTurnId || completedTurnId === activeTurnId)) {
                    retireTurnId(completedTurnId ?? activeTurnId);
                    const resolveFn = turnDoneResolver;
                    turnDoneResolver = undefined;
                    turnDoneRejecter = undefined;
                    activeTurnId = undefined;
                    awaitingTurnStartAck = false;
                    resolveFn?.(turn);
                  }
                  break;
                }
              }
            };

            const handleNotification = (method: string, params: JsonObject): void => {
              if (method === 'serverRequest/resolved') {
                const rawReqId = params.requestId ?? params.id;
                if (typeof rawReqId === 'number' || typeof rawReqId === 'string') {
                  const providerKey = makeProviderRequestKey(rawReqId);
                  revokedProviderKeys.add(providerKey);
                  if (revokedProviderKeys.size > 256) {
                    const oldest = revokedProviderKeys.values().next().value;
                    if (oldest) revokedProviderKeys.delete(oldest);
                  }
                  sink.revokeActionByProviderKey?.(
                    providerKey,
                    'Resolved by Codex serverRequest/resolved',
                  );
                }
                return;
              }

              if (method === 'skills/changed') {
                refreshCodexSkills?.(true);
                return;
              }

              if (threadId && typeof params.threadId === 'string' && params.threadId !== threadId) {
                return;
              }

              if (method === 'thread/tokenUsage/updated') {
                const rawUsageObj =
                  params.tokenUsage && typeof params.tokenUsage === 'object'
                    ? (params.tokenUsage as JsonObject)
                    : params.token_usage && typeof params.token_usage === 'object'
                      ? (params.token_usage as JsonObject)
                      : undefined;
                const parsedTotal = parseCumulativeTokenTotal(rawUsageObj?.total);
                if (parsedTotal) {
                  const notifTurnId =
                    typeof params.turnId === 'string' && params.turnId
                      ? params.turnId
                      : typeof params.turn_id === 'string' && params.turn_id
                        ? params.turn_id
                        : activeTurnId;
                  if (notifTurnId) {
                    const entry = ensureTurnUsageLedgerEntry(notifTurnId);
                    entry.latestTurnTotal = parsedTotal;
                  }
                  advanceThreadUsageHighWaterMark(parsedTotal);
                }
                return;
              }

              if (method === 'turn/started') {
                const turn =
                  params.turn && typeof params.turn === 'object'
                    ? (params.turn as JsonObject)
                    : undefined;
                const startedId =
                  typeof turn?.id === 'string'
                    ? turn.id
                    : typeof params.turnId === 'string'
                      ? params.turnId
                      : undefined;
                if (startedId) {
                  adoptActiveTurnId(startedId);
                }
                return;
              }

              // Pre-ack buffering if `item/*` or `turn/completed` arrives before `turn/started` or `turn/start` response:
              // NEVER fall through into `processVerifiedNotification` un-correlated on overflow!
              if (preAckTurnFailed && !activeTurnId) {
                return;
              }
              if (awaitingTurnStartAck && !activeTurnId) {
                const approxBytes = JSON.stringify(params).length * 2 + 64;
                if (
                  preAckBuffer.length < MAX_PRE_ACK_EVENTS &&
                  preAckBytes + approxBytes <= MAX_PRE_ACK_BYTES
                ) {
                  preAckBuffer.push({ method, params, bytes: approxBytes });
                  preAckBytes += approxBytes;
                  return;
                }
                preAckOverflowed = true;
                const isCriticalFrame =
                  method === 'turn/completed' ||
                  method === 'item/completed' ||
                  method === 'item/started';
                if (!isCriticalFrame) {
                  return;
                }
                // Reclaim non-critical buffered delta frames so structural `item/started`, `item/completed`, and `turn/completed` can queue in order
                for (let idx = preAckBuffer.length - 1; idx >= 0; idx--) {
                  const candidate = preAckBuffer[idx]!;
                  if (
                    candidate.method !== 'turn/completed' &&
                    candidate.method !== 'item/completed' &&
                    candidate.method !== 'item/started'
                  ) {
                    preAckBytes = Math.max(0, preAckBytes - candidate.bytes);
                    preAckBuffer.splice(idx, 1);
                    if (
                      preAckBuffer.length < MAX_PRE_ACK_EVENTS &&
                      preAckBytes + approxBytes <= MAX_PRE_ACK_BYTES
                    ) {
                      break;
                    }
                  }
                }
                if (
                  preAckBuffer.length < MAX_PRE_ACK_EVENTS &&
                  preAckBytes + approxBytes <= MAX_PRE_ACK_BYTES
                ) {
                  preAckBuffer.push({ method, params, bytes: approxBytes });
                  preAckBytes += approxBytes;
                  return;
                }
                const rejectFn = turnDoneRejecter;
                turnDoneResolver = undefined;
                turnDoneRejecter = undefined;
                awaitingTurnStartAck = false;
                preAckTurnFailed = true;
                preAckBuffer = [];
                preAckBytes = 0;
                rejectFn?.(
                  new Error(
                    `Codex pre-ack notification buffer exceeded ${MAX_PRE_ACK_BYTES} bytes before turn/start ACK.`,
                  ),
                );
                return;
              }

              processVerifiedNotification(method, params);
            };

            const handleServerRequest = async (
              reqId: number | string,
              method: string,
              params: JsonObject,
            ): Promise<unknown> => {
              const providerRequestKey = makeProviderRequestKey(reqId);

              switch (method) {
                case 'item/commandExecution/requestApproval':
                case 'item/fileChange/requestApproval': {
                  const isCommand = method === 'item/commandExecution/requestApproval';
                  const operation = isCommand ? 'execute' : 'write';
                  const decisionCatalog = parseCodexApprovalDecisions(params);

                  const verifyPaths: string[] = [];
                  if (!isCommand && typeof params.grantRoot === 'string') {
                    const checkedRoot = translatePathFromTargetChecked(
                      params.grantRoot,
                      chosen.runtime,
                      this.hostEnv,
                    );
                    if (checkedRoot) {
                      verifyPaths.push(checkedRoot);
                    }
                  }

                  const scopeKey = isCommand
                    ? buildCodexCommandScopeKey(spec.cwd, params)
                    : buildCodexFileChangeScopeKey(spec.cwd, params, verifyPaths);

                  const hasNetworkEscalation =
                    params.networkApprovalContext !== undefined &&
                    params.networkApprovalContext !== null;
                  const hasNetworkAmendments =
                    Array.isArray(params.proposedNetworkPolicyAmendments) &&
                    params.proposedNetworkPolicyAmendments.length > 0;

                  // Managed `configRequirements` overrides are authoritative across all profiles;
                  // network escalations/amendments also block automatic `full-access` grants.
                  const isFullProfile =
                    currentProfile.codexSandboxMode === 'danger-full-access' ||
                    currentProfile.autoApproveSingleAllowOnce === true;
                  const blockAutoAccept =
                    hasManagedPolicyOverride ||
                    (isFullProfile && (hasNetworkEscalation || hasNetworkAmendments));

                  const access = blockAutoAccept
                    ? 'escalate'
                    : sink.evaluateAccess({
                        operation,
                        paths: verifyPaths,
                        allowEmptyPaths: false,
                        scopeKey,
                      });

                  if (access === 'allow' && decisionCatalog.supportsSimpleAccept) {
                    return { decision: 'accept' };
                  }

                  const cmdTitle =
                    typeof params.command === 'string'
                      ? `Codex command approval: ${params.command}`
                      : isCommand
                        ? 'Codex command execution approval'
                        : 'Codex file change approval';

                  const displayLocs: string[] = [...verifyPaths];
                  if (typeof params.cwd === 'string' && displayLocs.length === 0) {
                    displayLocs.push(
                      translatePathFromTarget(params.cwd, chosen.runtime, this.hostEnv),
                    );
                  }

                  const res = await sink.requestAction({
                    kind: 'permission',
                    title:
                      typeof params.reason === 'string'
                        ? `${cmdTitle} (${params.reason})`
                        : cmdTitle,
                    toolKind: isCommand ? 'execute' : 'edit',
                    operation,
                    providerRequestKey,
                    ...(scopeKey ? { scopeKey } : {}),
                    ...(verifyPaths.length > 0 ? { paths: verifyPaths } : {}),
                    ...(displayLocs.length > 0 ? { locations: displayLocs } : {}),
                    options: decisionCatalog.options,
                    details: params,
                  });

                  if (revokedProviderKeys.has(providerRequestKey)) {
                    return SERVER_REQUEST_ALREADY_RESOLVED;
                  }

                  if (res.outcome === 'selected') {
                    const mapped = decisionCatalog.decisionMap.get(res.optionId);
                    if (mapped) {
                      if (mapped.persistentGrant) {
                        hasAgentSidePersistentGrant = true;
                      }
                      return { decision: mapped.wireDecision };
                    }
                  }
                  if (res.outcome === 'approved' && decisionCatalog.supportsSimpleAccept) {
                    return { decision: 'accept' };
                  }
                  if (res.outcome === 'denied') {
                    if (decisionCatalog.supportsSimpleDecline) {
                      return { decision: 'decline' };
                    }
                    const rejectOnceOpt = decisionCatalog.options.find(
                      (o) => o.kind === 'reject_once',
                    );
                    const mappedReject = rejectOnceOpt
                      ? decisionCatalog.decisionMap.get(rejectOnceOpt.optionId)
                      : undefined;
                    if (mappedReject && !mappedReject.persistentGrant) {
                      return { decision: mappedReject.wireDecision };
                    }
                  }
                  return {
                    decision: decisionCatalog.supportsSimpleCancel
                      ? 'cancel'
                      : decisionCatalog.supportsSimpleDecline
                        ? 'decline'
                        : 'cancel',
                  };
                }

                case 'item/permissions/requestApproval': {
                  const isReadOnlyProfile =
                    currentProfile.codexSandboxMode === 'read-only' ||
                    currentProfile.requiresReadOnlyMode === true;
                  const isFullProfile =
                    currentProfile.codexSandboxMode === 'danger-full-access' ||
                    currentProfile.autoApproveSingleAllowOnce === true;
                  if (isReadOnlyProfile) {
                    return { permissions: {}, scope: 'turn' };
                  }
                  if (isFullProfile && !hasManagedPolicyOverride) {
                    return {
                      permissions: params.permissions ?? {},
                      scope: 'turn',
                    };
                  }
                  const translatedPermCwd =
                    typeof params.cwd === 'string'
                      ? translatePathFromTargetChecked(params.cwd, chosen.runtime, this.hostEnv) ??
                        translatePathFromTarget(params.cwd, chosen.runtime, this.hostEnv)
                      : undefined;
                  const permScopeKey = buildCodexPermissionsScopeKey(
                    spec.cwd,
                    params,
                    translatedPermCwd,
                  );
                  if (
                    !hasManagedPolicyOverride &&
                    permScopeKey &&
                    sink.evaluateAccess({
                      operation: 'other',
                      paths: [],
                      allowEmptyPaths: false,
                      scopeKey: permScopeKey,
                    }) === 'allow'
                  ) {
                    return {
                      permissions: params.permissions ?? {},
                      scope: 'turn',
                    };
                  }

                  const res = await sink.requestAction({
                    kind: 'permission',
                    title:
                      typeof params.reason === 'string'
                        ? `Codex additional sandbox permissions: ${params.reason}`
                        : 'Codex requested additional sandbox permissions',
                    toolKind: 'other',
                    operation: 'other',
                    providerRequestKey,
                    ...(permScopeKey ? { scopeKey: permScopeKey } : {}),
                    ...(translatedPermCwd ? { locations: [translatedPermCwd] } : {}),
                    options: [
                      { optionId: 'turn', label: 'Grant for current turn', kind: 'allow_once' },
                      { optionId: 'session', label: 'Grant for session', kind: 'allow_always' },
                      {
                        optionId: 'deny',
                        label: 'Deny additional permissions',
                        kind: 'reject_once',
                      },
                    ],
                    details: params,
                  });

                  if (revokedProviderKeys.has(providerRequestKey)) {
                    return SERVER_REQUEST_ALREADY_RESOLVED;
                  }

                  if (res.outcome === 'selected' && res.optionId === 'session') {
                    hasAgentSidePersistentGrant = true;
                    return {
                      permissions: params.permissions ?? {},
                      scope: 'session',
                    };
                  }
                  if (
                    (res.outcome === 'selected' && res.optionId === 'turn') ||
                    res.outcome === 'approved'
                  ) {
                    return {
                      permissions: params.permissions ?? {},
                      scope: 'turn',
                    };
                  }
                  return { permissions: {}, scope: 'turn' };
                }

                case 'item/tool/requestUserInput': {
                  const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
                  const questions: PendingActionQuestion[] = rawQuestions
                    .map((q: unknown): PendingActionQuestion | undefined => {
                      if (!q || typeof q !== 'object') return undefined;
                      const rec = q as JsonObject;
                      const opts = Array.isArray(rec.options)
                        ? rec.options
                            .map(
                              (
                                o: unknown,
                              ):
                                | { readonly label: string; readonly description?: string }
                                | undefined => {
                                if (!o || typeof o !== 'object') return undefined;
                                const ro = o as JsonObject;
                                return {
                                  label: String(ro.label ?? ''),
                                  ...(typeof ro.description === 'string'
                                    ? { description: ro.description }
                                    : {}),
                                };
                              },
                            )
                            .filter(
                              (
                                x,
                              ): x is { readonly label: string; readonly description?: string } =>
                                Boolean(x),
                            )
                        : undefined;
                      return {
                        id: String(rec.id ?? 'question'),
                        ...(typeof rec.header === 'string' ? { header: rec.header } : {}),
                        question: String(rec.question ?? ''),
                        ...(rec.isSecret === true ? { isSecret: true } : {}),
                        ...(rec.isOther === true ? { isOther: true } : {}),
                        ...(opts ? { options: opts } : {}),
                      };
                    })
                    .filter((x): x is PendingActionQuestion => x !== undefined);

                  const secretQuestions = questions.filter((q) => q.isSecret === true);
                  if (secretQuestions.length > 0) {
                    sink.emit({
                      type: 'message_segment',
                      segmentId: `security-${++turnSegSeq}`,
                      role: 'thought',
                      mode: 'replace',
                      final: true,
                      text: `[security] Declined Codex secret user-input question(s) [${secretQuestions
                        .map((q) => q.id)
                        .join(', ')}]: MCP subagent transcripts cannot safely transport secret values. Configure credentials via environment variables or native CLI authentication instead.\n`,
                    });
                    return { answers: {} };
                  }

                  const res = await sink.requestAction({
                    kind: 'user_input',
                    title: questions[0]?.question ?? 'Codex subagent asked a clarifying question',
                    providerRequestKey,
                    questions,
                    details: params,
                  });

                  if (revokedProviderKeys.has(providerRequestKey)) {
                    return SERVER_REQUEST_ALREADY_RESOLVED;
                  }

                  if (res.outcome === 'answers') {
                    const formatted: Record<string, { answers: string[] }> = {};
                    for (const [qid, val] of Object.entries(res.answers)) {
                      formatted[qid] = {
                        answers: Array.isArray(val) ? val.map(String) : [String(val)],
                      };
                    }
                    return { answers: formatted };
                  }
                  return { answers: {} };
                }

                case 'mcpServer/elicitation/request': {
                  // URL-mode elicitations cannot safely launch external OAuth flows headlessly; return `cancel`.
                  if (params.mode === 'url') {
                    return { action: 'cancel', content: null, _meta: null };
                  }
                  const res = await sink.requestAction({
                    kind: 'elicitation',
                    title:
                      typeof params.message === 'string'
                        ? params.message
                        : 'Codex MCP server requested elicitation input',
                    providerRequestKey,
                    details: params,
                  });
                  if (revokedProviderKeys.has(providerRequestKey)) {
                    return SERVER_REQUEST_ALREADY_RESOLVED;
                  }
                  if (res.outcome === 'answers') {
                    return { action: 'accept', content: res.answers, _meta: null };
                  }
                  if (res.outcome === 'approved') {
                    return { action: 'accept', content: {}, _meta: null };
                  }
                  if (res.outcome === 'denied') {
                    return { action: 'decline', content: null, _meta: null };
                  }
                  return { action: 'cancel', content: null, _meta: null };
                }

                case 'item/tool/call':
                  return {
                    success: false,
                    contentItems: [
                      {
                        type: 'inputText',
                        text: 'Dynamic client tool calls are not supported in subagent bridge mode.',
                      },
                    ],
                  };

                case 'account/chatgptAuthTokens/refresh':
                case 'attestation/generate':
                  throw new Error(`Unsupported reverse RPC "${method}" in subagent bridge mode.`);

                default:
                  throw new Error(`Unsupported Codex server request: ${method}`);
              }
            };

            peer = new CodexJsonRpcPeer(proc.stdout, proc.stdin, {
              onNotification: handleNotification,
              onServerRequest: handleServerRequest,
              onProtocolClosed: (err) => {
                const rejectFn = turnDoneRejecter;
                turnDoneResolver = undefined;
                turnDoneRejecter = undefined;
                rejectFn?.(err ?? new Error('Codex app-server closed unexpectedly'));
              },
            });

            await raceStartupHandshake({
              label: `Codex app-server (${chosen.runtime})`,
              proc,
              timeoutMs: remainingStartupMs,
              startupSignal,
              onCleanupClose: () => peer.close(),
              handshakeFn: async () => {
                await peer.request('initialize', {
                  clientInfo: {
                    name: 'codex_app_server_daemon',
                    title: 'Hagency Subagent Codex Bridge',
                    version: '0.1.0',
                  },
                  capabilities: {
                    experimentalApi: true,
                    optOutNotificationMethods: ['turn/diff/updated'],
                  },
                });
                anyInitializeSucceeded = true;
                peer.notify('initialized');

                // Query `config/read`, `configRequirements/read`, and `windowsSandbox/readiness`
                // in parallel with a tight stdio timeout so older/mock servers ignoring unknown methods never stall cold startup!
                const [cfgSettled, reqSettled, readySettled] = await Promise.allSettled([
                  peer.request('config/read', { includeLayers: false }, 350),
                  peer.request('configRequirements/read', {}, 350),
                  chosen.runtime === 'windows'
                    ? peer.request('windowsSandbox/readiness', {}, 600)
                    : Promise.resolve(undefined),
                ]);

                if (cfgSettled.status === 'fulfilled') {
                  const cfgRes = cfgSettled.value as JsonObject | undefined;
                  const cfgObj =
                    cfgRes?.config && typeof cfgRes.config === 'object'
                      ? (cfgRes.config as JsonObject)
                      : cfgRes;
                  const winObj =
                    cfgObj?.windows && typeof cfgObj.windows === 'object'
                      ? (cfgObj.windows as JsonObject)
                      : undefined;
                  if (typeof winObj?.sandbox === 'string') {
                    effectiveConfigSandbox = winObj.sandbox;
                  }
                }

                if (reqSettled.status === 'fulfilled') {
                  const reqRes = reqSettled.value as JsonObject | undefined;
                  const reqs =
                    reqRes?.requirements && typeof reqRes.requirements === 'object'
                      ? (reqRes.requirements as JsonObject)
                      : undefined;
                  if (reqs) {
                    const allowedSandboxes = Array.isArray(reqs.allowedSandboxModes)
                      ? reqs.allowedSandboxModes.filter((x): x is string => typeof x === 'string')
                      : undefined;
                    const desiredSandbox =
                      spec.accessProfile.codexSandboxMode ??
                      (spec.accessProfile.requiresReadOnlyMode
                        ? 'read-only'
                        : spec.accessProfile.autoApproveSingleAllowOnce
                          ? 'danger-full-access'
                          : 'workspace-write');
                    if (
                      allowedSandboxes &&
                      allowedSandboxes.length > 0 &&
                      !allowedSandboxes.includes(desiredSandbox)
                    ) {
                      throw new Error(
                        `Managed Codex configRequirements forbid sandbox mode "${desiredSandbox}" (allowed: ${allowedSandboxes.join(', ')}).`,
                      );
                    }
                    if (
                      Array.isArray(reqs.allowedApprovalPolicies) &&
                      reqs.allowedApprovalPolicies.length > 0
                    ) {
                      hasManagedPolicyOverride = true;
                    }
                  }
                }

                if (chosen.runtime === 'windows') {
                  if (readySettled.status === 'fulfilled') {
                    const readyRes = readySettled.value as JsonObject | undefined;
                    if (typeof readyRes?.status === 'string') {
                      readinessStatus = readyRes.status;
                    } else if (typeof readyRes?.ready === 'boolean') {
                      readinessStatus = readyRes.ready ? 'ready' : 'setup_required';
                    }
                  }

                  const effectiveWinMode = effectiveConfigSandbox ?? sandboxOverride;
                  if (
                    effectiveWinMode === 'elevated' &&
                    readinessStatus !== undefined &&
                    readinessStatus !== 'ready'
                  ) {
                    throw new Error(
                      `WINDOWS_ELEVATED_SANDBOX_NOT_READY: Codex Windows elevated sandbox reported status="${readinessStatus}".`,
                    );
                  }
                }

                const startRes = (await peer.request('thread/start', {
                  cwd: targetCwd,
                  ephemeral: true,
                  ...(spec.model ? { model: spec.model } : {}),
                  ...mapAccessProfileToThreadStartParams(spec.accessProfile, targetExtraRoots),
                })) as JsonObject;

                const threadObj =
                  startRes?.thread && typeof startRes.thread === 'object'
                    ? (startRes.thread as JsonObject)
                    : undefined;
                if (!threadObj || typeof threadObj.id !== 'string') {
                  throw new Error('Codex app-server thread/start did not return a thread.id');
                }
                threadId = threadObj.id;
                if (!currentModel && typeof startRes?.model === 'string' && startRes.model) {
                  currentModel = startRes.model;
                }
                if (
                  !currentEffort &&
                  typeof startRes?.reasoningEffort === 'string' &&
                  startRes.reasoningEffort
                ) {
                  currentEffort = startRes.reasoningEffort;
                }
              },
            });
            startupCompleted = true;

            const supportsThreadCompact =
              parsedVersion === undefined || isVersionAtLeast(parsedVersion, VERSION_0_154_0);
            if (supportsThreadCompact) {
              sink.onCommandsObserved?.([
                {
                  name: 'compact',
                  description: 'Compact conversation history to free context window',
                },
              ]);
            }

            let skillsRefreshInFlight = false;
            let skillsRefreshQueued = false;
            let skillsRefreshQueuedForce = false;
            let skillsRefreshGen = 0;
            let skillsRefreshDebounceTimer: ReturnType<typeof setTimeout> | undefined;

            const executeCodexSkillsRefresh = (forceReload: boolean): void => {
              if (isClosingHandle || !sink.onSkillsObserved) return;
              if (skillsRefreshInFlight) {
                skillsRefreshQueued = true;
                skillsRefreshQueuedForce = skillsRefreshQueuedForce || forceReload;
                return;
              }
              skillsRefreshInFlight = true;
              const myGen = ++skillsRefreshGen;
              void peer
                .request(
                  'skills/list',
                  {
                    cwds: [targetCwd],
                    ...(forceReload ? { forceReload: true } : {}),
                  },
                  4_000,
                )
                .then((rawRes) => {
                  if (isClosingHandle || myGen !== skillsRefreshGen) return;
                  if (!rawRes || typeof rawRes !== 'object') return;
                  const data = (rawRes as JsonObject).data;
                  if (!Array.isArray(data)) return;
                  const observed: ObservedAgentSkill[] = [];
                  const seen = new Set<string>();
                  const MAX_INSPECTED_SKILL_GROUPS = 64;
                  const MAX_INSPECTED_SKILL_ENTRIES = 1_024;
                  let inspectedSkillEntries = 0;
                  for (const entry of data.slice(0, MAX_INSPECTED_SKILL_GROUPS)) {
                    if (observed.length >= 256 || inspectedSkillEntries >= MAX_INSPECTED_SKILL_ENTRIES) {
                      break;
                    }
                    if (!entry || typeof entry !== 'object') continue;
                    const entrySkills = (entry as JsonObject).skills;
                    if (!Array.isArray(entrySkills)) continue;
                    for (const rawSk of entrySkills) {
                      if (
                        observed.length >= 256 ||
                        inspectedSkillEntries >= MAX_INSPECTED_SKILL_ENTRIES
                      ) {
                        break;
                      }
                      inspectedSkillEntries += 1;
                      if (!rawSk || typeof rawSk !== 'object') continue;
                      const sk = rawSk as JsonObject;
                      if (sk.enabled === false) continue;
                      const skName =
                        typeof sk.name === 'string' ? sk.name.trim().replace(/^\/+/, '') : '';
                      if (!skName) continue;
                      const key = skName.toLowerCase();
                      if (seen.has(key)) continue;
                      seen.add(key);
                      const iface =
                        sk.interface && typeof sk.interface === 'object'
                          ? (sk.interface as JsonObject)
                          : undefined;
                      const descRaw =
                        (typeof sk.shortDescription === 'string' && sk.shortDescription.trim()) ||
                        (typeof iface?.shortDescription === 'string' &&
                          iface.shortDescription.trim()) ||
                        (typeof sk.description === 'string' && sk.description.trim()) ||
                        undefined;
                      const rawPath =
                        typeof sk.path === 'string' && sk.path.trim()
                          ? translatePathFromTarget(sk.path.trim(), chosen.runtime, this.hostEnv)
                          : undefined;
                      const rawScope =
                        typeof sk.scope === 'string' ? sk.scope.trim().toLowerCase() : '';
                      const scope: ObservedAgentSkill['scope'] =
                        rawScope === 'repo' || rawScope === 'project' || rawScope === 'workspace'
                          ? 'workspace'
                          : rawScope === 'user'
                            ? 'user'
                            : 'agent';
                      observed.push({
                        name: skName,
                        ...(descRaw ? { description: descRaw.slice(0, 180) } : {}),
                        ...(rawPath ? { path: rawPath } : {}),
                        scope,
                      });
                    }
                  }
                  sink.onSkillsObserved?.(observed);
                })
                .catch(() => {})
                .finally(() => {
                  skillsRefreshInFlight = false;
                  if (!isClosingHandle && skillsRefreshQueued) {
                    const nextForce = skillsRefreshQueuedForce;
                    skillsRefreshQueued = false;
                    skillsRefreshQueuedForce = false;
                    executeCodexSkillsRefresh(nextForce);
                  }
                });
            };

            refreshCodexSkills = (forceReload = false): void => {
              if (isClosingHandle || !sink.onSkillsObserved) return;
              if (!forceReload) {
                executeCodexSkillsRefresh(false);
                return;
              }
              if (skillsRefreshDebounceTimer) {
                clearTimeout(skillsRefreshDebounceTimer);
              }
              skillsRefreshDebounceTimer = setTimeout(() => {
                skillsRefreshDebounceTimer = undefined;
                executeCodexSkillsRefresh(true);
              }, 250);
              skillsRefreshDebounceTimer.unref?.();
            };
            refreshCodexSkills(false);

            const terminateActiveTurnTerminals = async (): Promise<void> => {
              if (!threadId || activeTurnProcessIds.size === 0) return;
              const targetThreadId = threadId;
              const pids = [...activeTurnProcessIds];
              await Promise.allSettled(
                pids.map(async (processId) => {
                  await peer.request(
                    'thread/backgroundTerminals/terminate',
                    { threadId: targetThreadId, processId },
                    2_000,
                  );
                  activeTurnProcessIds.delete(processId);
                }),
              );
            };

            const handle: DriverSessionHandle = {
              nativeSessionId: threadId!,
              resolvedRuntime: chosen.runtime,
              targetId: 'codex',
              get effectiveAccessProfileId() {
                return currentProfile.profileId;
              },
              get currentModel() {
                return currentModel;
              },
              get currentEffort() {
                return currentEffort;
              },
              capabilities: {
                steer: true,
                resume: true,
              },
              validateAccessProfileChange: (nextProfile: InteractiveAccessProfile) => {
                if (
                  hasAgentSidePersistentGrant &&
                  nextProfile.privilegeRank < currentProfile.privilegeRank
                ) {
                  throw new Error(
                    `Codex session granted persistent agent-side session permissions at "${currentProfile.profileId}" and cannot safely downgrade to "${nextProfile.profileId}" in-place; close and start a new session instead.`,
                  );
                }
              },
              applySessionDefaults: async (patch) => {
                if (
                  patch.accessProfile !== undefined &&
                  patch.accessProfile.profileId !== currentProfile.profileId
                ) {
                  if (
                    hasAgentSidePersistentGrant &&
                    patch.accessProfile.privilegeRank < currentProfile.privilegeRank
                  ) {
                    throw new Error(
                      `Codex session granted persistent agent-side session permissions at "${currentProfile.profileId}" and cannot safely downgrade to "${patch.accessProfile.profileId}" in-place.`,
                    );
                  }
                  currentProfile = patch.accessProfile;
                }
                if (patch.model !== undefined) {
                  currentModel = patch.model === null ? undefined : patch.model;
                }
                if (patch.effort !== undefined) {
                  currentEffort = patch.effort === null ? undefined : patch.effort;
                }
              },
              startTurn: async (
                prompt: string,
                accessProfile: InteractiveAccessProfile,
                signal: AbortSignal,
                turnOptions?: DriverTurnOptions,
              ): Promise<DriverTurnResult> => {
                const myEpoch = ++turnEpoch;
                let thisTurnId: string | undefined;
                let interruptSent = false;
                let rejectAbortRace: ((err: Error) => void) | undefined;

                currentProfile = accessProfile;
                if (turnOptions?.model) currentModel = turnOptions.model;
                if (turnOptions?.effort) currentEffort = turnOptions.effort;

                if (activeTurnProcessIds.size > 0) {
                  void terminateActiveTurnTerminals().catch(() => {});
                }
                preAckBuffer = [];
                preAckBytes = 0;
                preAckOverflowed = false;
                preAckTurnFailed = false;
                awaitingTurnStartAck = true;
                activeTurnId = undefined;
                activeCommandMeta.clear();

                totalStreamedChars = 0;
                turnStreamTruncated = false;
                turnFinalAnswer = undefined;
                turnPartialAnswer = undefined;
                turnUnphasedAnswer = undefined;
                turnSegSeq = 0;
                fallbackAgentSegId = undefined;
                fallbackThoughtSegId = undefined;
                knownItemRoleById.clear();
                knownItemPhaseById.clear();
                streamedAssistantBySegId.clear();

                const turnCompletion = new Promise<JsonObject>((resolve, reject) => {
                  turnDoneResolver = resolve;
                  turnDoneRejecter = reject;
                });
                turnCompletion.catch(() => {});

                const sendInterruptOrDisposeOnce = (tid: string): void => {
                  if (!threadId || interruptSent) return;
                  interruptSent = true;
                  void terminateActiveTurnTerminals();
                  void peer
                    .request('turn/interrupt', { threadId, turnId: tid }, 5_000)
                    .catch(() => {
                      isClosingHandle = true;
                      void proc.dispose({ fast: true });
                    });
                };

                const onAbort = (): void => {
                  const targetTurnId =
                    thisTurnId ?? (turnEpoch === myEpoch ? activeTurnId : undefined);
                  if (targetTurnId) {
                    sendInterruptOrDisposeOnce(targetTurnId);
                  }
                  rejectAbortRace?.(new Error('Turn aborted by caller'));
                };
                const abortSignalPromise = new Promise<never>((_resolve, reject) => {
                  rejectAbortRace = reject;
                  if (signal.aborted) {
                    reject(new Error('Turn aborted by caller'));
                  }
                });
                abortSignalPromise.catch(() => {});

                signal.addEventListener('abort', onAbort, { once: true });
                if (signal.aborted) onAbort();

                const midTurnExit = new Promise<never>((_resolve, reject) => {
                  activeTurnExitRejecter = reject;
                });
                midTurnExit.catch(() => {});

                try {
                  const cleanPrompt = sanitizeUnicodeText(prompt);
                  const isCompactCommand =
                    supportsThreadCompact &&
                    cleanPrompt.trim().toLowerCase() === '/compact' &&
                    !(turnOptions?.attachments && turnOptions.attachments.length > 0);
                  if (
                    !supportsThreadCompact &&
                    cleanPrompt.trim().toLowerCase() === '/compact' &&
                    !(turnOptions?.attachments && turnOptions.attachments.length > 0)
                  ) {
                    throw new Error(
                      'This Codex version does not support /compact (thread/compact/start); upgrade Codex CLI or start a new session.',
                    );
                  }
                  const turnModel = turnOptions?.model ?? currentModel;
                  const turnEffort = turnOptions?.effort ?? currentEffort;
                  const turnInput: Array<Record<string, unknown>> = [
                    { type: 'text', text: cleanPrompt, text_elements: [] },
                  ];
                  for (const att of turnOptions?.attachments ?? []) {
                    if (att.kind === 'image' && att.targetPath) {
                      turnInput.push({ type: 'localImage', path: att.targetPath });
                    }
                  }
                  for (const sk of turnOptions?.skills ?? []) {
                    if (sk.name && sk.path) {
                      turnInput.push({ type: 'skill', name: sk.name, path: sk.path });
                    }
                  }
                  const rawTurnStart = isCompactCommand
                    ? peer.requestWithReceipt(
                        'thread/compact/start',
                        { threadId: threadId! },
                        30_000,
                      )
                    : peer.requestWithReceipt(
                        'turn/start',
                        {
                          threadId: threadId!,
                          input: turnInput,
                          ...(turnModel ? { model: turnModel } : {}),
                          ...(turnEffort ? { effort: turnEffort } : {}),
                          ...mapAccessProfileToTurnStartParams(
                            accessProfile,
                            targetCwd,
                            targetExtraRoots,
                          ),
                        },
                        30_000,
                      );

                  let turnStartTimedOut = false;
                  rawTurnStart
                    .then((res) => {
                      const obj = res && typeof res === 'object' ? (res as JsonObject) : undefined;
                      const turnObj =
                        obj?.turn && typeof obj.turn === 'object'
                          ? (obj.turn as JsonObject)
                          : undefined;
                      if (typeof turnObj?.id === 'string') {
                        thisTurnId = turnObj.id;
                        if (turnEpoch === myEpoch) {
                          adoptActiveTurnId(turnObj.id);
                        }
                        if (signal.aborted) {
                          sendInterruptOrDisposeOnce(turnObj.id);
                        }
                      } else if (!isCompactCommand) {
                        awaitingTurnStartAck = false;
                      }
                    })
                    .catch((ackErr: unknown) => {
                      awaitingTurnStartAck = false;
                      if (isCodexRpcTimeoutError(ackErr)) {
                        turnStartTimedOut = true;
                      }
                    });

                  try {
                    await Promise.race([rawTurnStart, abortSignalPromise, midTurnExit]);
                  } catch (startErr: unknown) {
                    const timedOut = turnStartTimedOut || isCodexRpcTimeoutError(startErr);
                    const explicitRpcRejection =
                      !timedOut &&
                      startErr &&
                      typeof startErr === 'object' &&
                      typeof (startErr as { code?: unknown }).code === 'number' &&
                      !isClosingHandle &&
                      thisTurnId === undefined;
                    if (timedOut && !signal.aborted) {
                      const knownTurnId =
                        thisTurnId ?? (turnEpoch === myEpoch ? activeTurnId : undefined);
                      if (knownTurnId && threadId && !interruptSent) {
                        interruptSent = true;
                        await terminateActiveTurnTerminals().catch(() => {});
                        await peer
                          .request('turn/interrupt', { threadId, turnId: knownTurnId }, 1_000)
                          .catch(() => {});
                      }
                      isClosingHandle = true;
                      peer.close();
                      await proc.dispose({ fast: true }).catch(() => {});
                    }
                    if (!signal.aborted && !isHarnessExecutionError(startErr)) {
                      const errObj =
                        startErr && typeof startErr === 'object'
                          ? (startErr as Record<string, unknown>)
                          : undefined;
                      const rpcError: ObservedRpcError | undefined =
                        typeof errObj?.code === 'number'
                          ? {
                              code: errObj.code,
                              message:
                                typeof errObj?.message === 'string'
                                  ? errObj.message
                                  : String(startErr),
                              ...(errObj?.data !== undefined ? { data: errObj.data } : {}),
                            }
                          : undefined;
                      throw new HarnessExecutionError({
                        message:
                          startErr instanceof Error ? startErr.message : String(startErr),
                        stage: 'prompt',
                        dispatchState: explicitRpcRejection
                          ? 'rejected_by_peer'
                          : 'dispatched_uncertain',
                        handleState: isClosingHandle ? 'closed' : 'usable',
                        timedOut,
                        ...(rpcError ? { rpcError } : {}),
                        stderrTail: proc.getStderrTail(),
                        redactionSecrets: builtEnv.redactionSecrets,
                        cause: startErr,
                      });
                    }
                    throw startErr;
                  }

                  const completedTurn = await Promise.race([
                    turnCompletion,
                    abortSignalPromise,
                    midTurnExit,
                  ]);
                  await sleepMs(0);
                  const settledTurnId =
                    (typeof completedTurn?.id === 'string' && completedTurn.id) ||
                    thisTurnId ||
                    undefined;
                  const turnTokenUsage = computeTurnTokenUsageDelta(settledTurnId);

                  const joinedSegments = [...streamedAssistantBySegId.values()]
                    .filter((s) => s.length > 0)
                    .join('\n\n');
                  const explicitAnswer =
                    turnFinalAnswer ?? (joinedSegments || turnPartialAnswer || turnUnphasedAnswer);
                  const usingStreamFallback =
                    turnFinalAnswer === undefined &&
                    turnPartialAnswer === undefined &&
                    turnUnphasedAnswer === undefined;
                  const fallbackText = joinedSegments;
                  const finalText =
                    usingStreamFallback && turnStreamTruncated && fallbackText.length > 0
                      ? `${fallbackText}\n\n[Output capture capped at ${fallbackText.length} of ${totalStreamedChars} chars]`
                      : (explicitAnswer ?? fallbackText) ||
                        (isCompactCommand ? 'Context compacted.' : '');
                  const terminal = classifyCodexTurnTerminal(completedTurn);
                  const diagParts = [
                    ...(terminal.diagnostic ? [terminal.diagnostic] : []),
                    ...(usingStreamFallback && turnStreamTruncated
                      ? [
                          `Codex streamed fallback output exceeded ${MAX_STREAMED_FALLBACK_CHARS} chars (${totalStreamedChars} chars streamed).`,
                        ]
                      : []),
                  ];

                  return {
                    stopReason: signal.aborted ? 'cancelled' : terminal.stopReason,
                    finalText,
                    ...(diagParts.length > 0 ? { diagnostic: diagParts.join(' ') } : {}),
                    ...(turnTokenUsage ? { tokenUsage: turnTokenUsage } : {}),
                  };
                } catch (err) {
                  if (signal.aborted) {
                    const settledCleanly = await awaitCancelSettleOrDispose({
                      turnSettlementPromise: turnCompletion.then(() => true).catch(() => false),
                      proc,
                      graceMs: CANCEL_SETTLE_GRACE_MS,
                      onForceClose: () => {
                        isClosingHandle = true;
                        peer.close();
                      },
                    });

                    const abortedText = [...streamedAssistantBySegId.values()]
                      .filter((s) => s.length > 0)
                      .join('\n\n');
                    const cancelledTurnId = thisTurnId ?? activeTurnId;
                    const cancelledTokenUsage = computeTurnTokenUsageDelta(cancelledTurnId);
                    retireTurnId(cancelledTurnId);
                    if (!settledCleanly) {
                      return {
                        stopReason: 'cancelled',
                        finalText: abortedText,
                        handleClosed: true,
                        ...(cancelledTokenUsage ? { tokenUsage: cancelledTokenUsage } : {}),
                      };
                    }
                    return {
                      stopReason: 'cancelled',
                      finalText: abortedText,
                      ...(cancelledTokenUsage ? { tokenUsage: cancelledTokenUsage } : {}),
                    };
                  }
                  if (isHarnessExecutionError(err)) {
                    throw err;
                  }
                  throw new HarnessExecutionError({
                    message: err instanceof Error ? err.message : String(err),
                    stage: 'prompt',
                    dispatchState: thisTurnId === undefined ? 'not_sent' : 'dispatched_uncertain',
                    handleState: isClosingHandle ? 'closed' : 'usable',
                    stderrTail: proc.getStderrTail(),
                    redactionSecrets: builtEnv.redactionSecrets,
                    cause: err,
                  });
                } finally {
                  awaitingTurnStartAck = false;
                  preAckBuffer = [];
                  preAckBytes = 0;
                  preAckOverflowed = false;
                  totalStreamedChars = 0;
                  turnStreamTruncated = false;
                  turnFinalAnswer = undefined;
                  turnPartialAnswer = undefined;
                  turnUnphasedAnswer = undefined;
                  fallbackAgentSegId = undefined;
                  fallbackThoughtSegId = undefined;
                  knownItemRoleById.clear();
                  knownItemPhaseById.clear();
                  streamedAssistantBySegId.clear();
                  activeTurnExitRejecter = undefined;
                  signal.removeEventListener('abort', onAbort);
                  if (turnEpoch === myEpoch) {
                    turnDoneResolver = undefined;
                    turnDoneRejecter = undefined;
                  }
                }
              },
              steerTurn: async (message: string) => {
                if (!threadId || !activeTurnId) {
                  return {
                    accepted: false,
                    reason:
                      'No active Codex turn ID available yet for turn/steer; retry in a moment.',
                  };
                }
                try {
                  await peer.request(
                    'turn/steer',
                    {
                      threadId,
                      expectedTurnId: activeTurnId,
                      input: [
                        { type: 'text', text: sanitizeUnicodeText(message), text_elements: [] },
                      ],
                    },
                    10_000,
                  );
                  return { accepted: true };
                } catch (err: unknown) {
                  return {
                    accepted: false,
                    reason: err instanceof Error ? err.message : String(err),
                  };
                }
              },
              interruptTurn: async () => {
                await terminateActiveTurnTerminals();
                if (threadId && activeTurnId) {
                  await peer
                    .request('turn/interrupt', { threadId, turnId: activeTurnId }, 5_000)
                    .catch(() => {});
                }
              },
              close: async () => {
                isClosingHandle = true;
                if (skillsRefreshDebounceTimer) {
                  clearTimeout(skillsRefreshDebounceTimer);
                  skillsRefreshDebounceTimer = undefined;
                }
                await terminateActiveTurnTerminals();
                if (threadId) {
                  await peer.request('thread/unsubscribe', { threadId }, 1_000).catch(() => {});
                }
                peer.close();
                await proc.dispose();
              },
            };

            return handle;
          },
          { deadlineAt, signal: startupSignal, maxAttempts: 4 },
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const isPreHandshakeMxcFailure =
          sandboxOverride === 'mxc' &&
          !anyInitializeSucceeded &&
          !isPermanentCodexSqliteFatalError(err);
        if (
          allowUnelevatedFallback &&
          configuredSandboxMode === 'auto' &&
          sandboxOverride !== 'unelevated' &&
          (isPreHandshakeMxcFailure || msg.includes('WINDOWS_ELEVATED_SANDBOX_NOT_READY')) &&
          !startupSignal?.aborted
        ) {
          return openWithSandboxChoice('unelevated', false);
        }
        throw err;
      }
    };

    return openWithSandboxChoice(
      windowsSandboxToApply,
      configuredSandboxMode === 'auto' && chosen.runtime === 'windows',
    );
  }
}

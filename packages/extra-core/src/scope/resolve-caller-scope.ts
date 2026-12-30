import { createHash } from 'node:crypto';
import {
  captureCallerConfigEnv,
  captureSanitizedCallerEnv,
  deriveBuiltinAcpProfileDefaults,
  getEnvCaseInsensitive,
  type AcpInteractiveDriverInput,
  type CodexInteractiveDriverInput,
  type InteractiveAccessProfile,
  type InteractiveDriverConfig,
} from '@hagency/harness-core';
import {
  resolveAgentAndEffectiveChoices,
  type ExplicitChoiceOverrides,
} from '../catalog/choice-resolver.js';
import {
  DEFAULT_SUBAGENT_CONFIG,
  loadHarnessPluginConfig,
  resolveGlobalHarnessPluginConfigPath,
  type LoadedHarnessPluginConfig,
  type SubagentGlobalConfig,
} from '../config.js';
import { assertPermissionTier, TIER_RANK } from '../pure/contracts.js';
import type { OpaqueCallerPrincipal } from '../pure/principal.js';
import type {
  EffectiveSessionChoices,
  PermissionTier,
  PreferenceScope,
  SessionRole,
  TargetModelCatalog,
} from '../types.js';

const NARROWED_SCOPE_BRAND: unique symbol = Symbol('ResolvedCallerScope');

const FULL_ACCESS_GRANULAR_APPROVAL_POLICY = {
  granular: {
    mcp_elicitations: true,
    request_permissions: false,
    rules: false,
    sandbox_approval: false,
    skill_approval: false,
  },
} as const;

export function resolveCallerScopedConfigPath(
  callerEnv: Readonly<Record<string, string | undefined>> | undefined,
  fallbackConfigPath?: string,
  explicitCallerEnvProvided = false,
): string {
  if (fallbackConfigPath && !explicitCallerEnvProvided) {
    return fallbackConfigPath;
  }
  if (
    callerEnv &&
    (getEnvCaseInsensitive(callerEnv, 'XDG_CONFIG_HOME') !== undefined ||
      getEnvCaseInsensitive(callerEnv, 'HOME') !== undefined ||
      getEnvCaseInsensitive(callerEnv, 'USERPROFILE') !== undefined)
  ) {
    return resolveGlobalHarnessPluginConfigPath(callerEnv);
  }
  return fallbackConfigPath ?? resolveGlobalHarnessPluginConfigPath(callerEnv);
}

/**
 * Single authoritative mapping from Extra-Harness `PermissionTier` + `agentId`
 * into a protocol-level `InteractiveAccessProfile` consumed by `@hagency/driver-acp`
 * and `@hagency/driver-codex`.
 */
export function buildInteractiveAccessProfile(
  rawTier: PermissionTier,
  agentId?: string,
): InteractiveAccessProfile {
  const tier = assertPermissionTier(rawTier, 'permissionTier');
  const rank = TIER_RANK[tier];
  const requiresReadOnlyMode = tier === 'read-only';
  const autoReviewEdits = tier === 'auto-review';
  const autoApproveSingleAllowOnce = tier === 'full-access';

  const codexSandboxMode =
    tier === 'read-only'
      ? 'read-only'
      : tier === 'full-access'
        ? 'danger-full-access'
        : 'workspace-write';
  const codexApprovalPolicy =
    tier === 'full-access' ? FULL_ACCESS_GRANULAR_APPROVAL_POLICY : 'on-request';
  const codexApprovalsReviewer =
    tier === 'full-access' ? undefined : tier === 'auto-review' ? 'auto_review' : 'user';

  const derived = agentId
    ? deriveBuiltinAcpProfileDefaults(agentId, {
        privilegeRank: rank,
        requiresReadOnlyMode,
        autoReviewEdits,
        autoApproveSingleAllowOnce,
      })
    : undefined;
  const launchOverrides =
    derived?.extraArgs || derived?.extraEnv
      ? {
          ...(derived.extraArgs ? { extraArgs: derived.extraArgs } : {}),
          ...(derived.extraEnv ? { extraEnv: derived.extraEnv } : {}),
        }
      : undefined;

  return {
    profileId: tier,
    privilegeRank: rank,
    ...(requiresReadOnlyMode ? { requiresReadOnlyMode: true } : {}),
    ...(autoReviewEdits ? { autoReviewEdits: true } : {}),
    ...(autoApproveSingleAllowOnce ? { autoApproveSingleAllowOnce: true } : {}),
    ...(derived?.preferredModes ? { preferredModes: derived.preferredModes } : {}),
    ...(derived?.spawnIsolationBucket !== undefined
      ? { spawnIsolationBucket: derived.spawnIsolationBucket }
      : {}),
    ...(launchOverrides ? { launchOverrides } : {}),
    codexSandboxMode,
    codexApprovalPolicy,
    ...(codexApprovalsReviewer ? { codexApprovalsReviewer } : {}),
  };
}

export interface ResolvedCallerScope {
  readonly [NARROWED_SCOPE_BRAND]: true;
  readonly principal?: OpaqueCallerPrincipal;
  readonly cwd?: string;
  readonly pluginDataDir?: string;
  readonly callerEnv: Readonly<Record<string, string>>;
  readonly configEnv: Readonly<Record<string, string>>;
  readonly globalConfigPath: string;
  readonly loadedConfig: LoadedHarnessPluginConfig;
  readonly configError?: string;
  readonly configScopeDigest: string;
  readonly acpDriverInput: AcpInteractiveDriverInput;
  readonly codexDriverInput: CodexInteractiveDriverInput;
  readonly driverConfig: InteractiveDriverConfig;
  buildAccessProfile(tier: PermissionTier, agentId?: string): InteractiveAccessProfile;
  resolveEffectiveChoices(options?: {
    readonly role?: SessionRole;
    readonly scope?: PreferenceScope;
    readonly explicit?: ExplicitChoiceOverrides;
    readonly catalog?: TargetModelCatalog;
    readonly defaultAgentFallback?: string;
  }): EffectiveSessionChoices;
}

export function isResolvedCallerScope(value: unknown): value is ResolvedCallerScope {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as Record<symbol, unknown>)[NARROWED_SCOPE_BRAND] === true,
  );
}

export function assertResolvedCallerScope(
  value: unknown,
): asserts value is ResolvedCallerScope {
  if (!isResolvedCallerScope(value)) {
    throw new Error(
      'Driver operation requires a branded ResolvedCallerScope constructed by resolveCallerScope().',
    );
  }
}

function stableSortRecord<T>(rec: Readonly<Record<string, T>>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(rec).sort()) {
    out[key] = rec[key]!;
  }
  return out;
}

export interface ResolveCallerScopeContext {
  readonly cwd?: string;
  readonly pluginDataDir?: string;
  readonly callerEnv?: Readonly<Record<string, string | undefined>>;
  readonly configEnv?: Readonly<Record<string, string | undefined>>;
  readonly explicitCallerEnvProvided?: boolean;
  readonly globalConfigPath?: string;
  readonly preloadedConfig?: LoadedHarnessPluginConfig;
  readonly preloadedMergedConfig?: SubagentGlobalConfig;
  readonly strictConfigErrors?: boolean;
}

/**
 * Single authoritative gateway converting 3-tier `harness-plugins.json` configuration
 * (Global -> Plugin -> untrusted Workspace narrowing) into narrowed driver inputs.
 */
export function resolveCallerScope(
  principal: OpaqueCallerPrincipal | undefined,
  context: ResolveCallerScopeContext = {},
): ResolvedCallerScope {
  const explicitEnvFlag =
    context.explicitCallerEnvProvided ?? context.callerEnv !== undefined;
  const sanitizedCallerEnv = captureSanitizedCallerEnv(
    (context.callerEnv ?? process.env) as NodeJS.ProcessEnv,
  );
  const configEnv = context.configEnv
    ? captureCallerConfigEnv(context.configEnv)
    : captureCallerConfigEnv(sanitizedCallerEnv);
  const globalConfigPath = resolveCallerScopedConfigPath(
    configEnv,
    context.globalConfigPath,
    explicitEnvFlag,
  );

  let loadedConfig: LoadedHarnessPluginConfig;
  let configError: string | undefined;

  if (context.preloadedConfig) {
    loadedConfig = context.preloadedConfig;
  } else if (context.preloadedMergedConfig) {
    loadedConfig = {
      merged: context.preloadedMergedConfig,
      globalPath: globalConfigPath,
      globalLayer: {},
      pluginLayer: {},
      workspaceLayer: {},
    };
  } else {
    try {
      loadedConfig = loadHarnessPluginConfig({
        ...(context.cwd ? { cwd: context.cwd } : {}),
        ...(context.pluginDataDir ? { pluginDataDir: context.pluginDataDir } : {}),
        globalConfigPath,
        env: configEnv,
      });
    } catch (err: unknown) {
      if (context.strictConfigErrors) {
        throw err;
      }
      configError = err instanceof Error ? err.message : String(err);
      loadedConfig = {
        merged: DEFAULT_SUBAGENT_CONFIG,
        globalPath: globalConfigPath,
        globalLayer: {},
        pluginLayer: {},
        workspaceLayer: {},
      };
    }
  }

  const merged = loadedConfig.merged;
  const sortedTargets = stableSortRecord(merged.acp.targets);
  const sortedCodexEnv = stableSortRecord(merged.codex.env);

  const digestPayload = JSON.stringify({
    globalConfigPath,
    pluginDataDir: context.pluginDataDir ?? '',
    acpRuntime: merged.acp.runtime,
    acpDefaultTarget: merged.acp.defaultTarget ?? null,
    acpTargets: sortedTargets,
    codexRuntime: merged.codex.runtime,
    codexCommands: merged.codex.commands,
    codexWindowsSandbox: merged.codex.windowsSandbox,
    codexSuppressNotify: merged.codex.suppressNotify,
    codexEnv: sortedCodexEnv,
  });
  const configScopeDigest = createHash('sha256')
    .update(digestPayload)
    .digest('hex')
    .slice(0, 24);

  const acpDriverInput: AcpInteractiveDriverInput = {
    runtime: merged.acp.runtime,
    ...(merged.acp.defaultTarget ? { defaultTarget: merged.acp.defaultTarget } : {}),
    targets: sortedTargets,
    configScopeDigest,
  };

  const codexDriverInput: CodexInteractiveDriverInput = {
    runtime: merged.codex.runtime,
    commands: {
      ...(merged.codex.commands.posix ? { posix: merged.codex.commands.posix } : {}),
      ...(merged.codex.commands.windows ? { windows: merged.codex.commands.windows } : {}),
    },
    windowsSandbox: merged.codex.windowsSandbox,
    suppressNotify: merged.codex.suppressNotify,
    env: sortedCodexEnv,
    configScopeDigest,
  };

  const driverConfig: InteractiveDriverConfig = {
    acp: acpDriverInput,
    codex: codexDriverInput,
  };

  return {
    [NARROWED_SCOPE_BRAND]: true,
    ...(principal ? { principal } : {}),
    ...(context.cwd ? { cwd: context.cwd } : {}),
    ...(context.pluginDataDir ? { pluginDataDir: context.pluginDataDir } : {}),
    callerEnv: sanitizedCallerEnv,
    configEnv,
    globalConfigPath,
    loadedConfig,
    ...(configError ? { configError } : {}),
    configScopeDigest,
    acpDriverInput,
    codexDriverInput,
    driverConfig,
    buildAccessProfile(tier: PermissionTier, agentId?: string): InteractiveAccessProfile {
      return buildInteractiveAccessProfile(tier, agentId);
    },
    resolveEffectiveChoices(choiceOpts = {}): EffectiveSessionChoices {
      return resolveAgentAndEffectiveChoices({
        loadedConfig,
        ...(choiceOpts.scope ? { scope: choiceOpts.scope } : {}),
        ...(choiceOpts.role ? { role: choiceOpts.role } : {}),
        ...(choiceOpts.explicit ? { explicit: choiceOpts.explicit } : {}),
        ...(choiceOpts.catalog ? { catalog: choiceOpts.catalog } : {}),
        ...(choiceOpts.defaultAgentFallback
          ? { defaultAgentFallback: choiceOpts.defaultAgentFallback }
          : {}),
      });
    },
  };
}

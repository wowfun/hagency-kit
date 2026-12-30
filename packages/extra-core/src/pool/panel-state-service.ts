import { pathToFileURL } from 'node:url';
import {
  getEnvCaseInsensitive,
  resolveCallerHomeDir,
} from '@hagency/harness-core';
import {
  augmentCatalogWithCustomChoices,
  resolveAgentAndEffectiveChoices,
  selectCompatibleEffortForModel,
} from '../catalog/choice-resolver.js';
import {
  extractRawTierValues,
  projectLayerForScope,
  writeGlobalHarnessPluginConfigPatch,
  type GlobalPreferencesPatch,
  type LoadedHarnessPluginConfig,
  type SubagentGlobalConfig,
} from '../config.js';
import { TIER_RANK } from '../pure/contracts.js';
import {
  authorizeGlobalOperation,
  type OpaqueCallerPrincipal,
} from '../pure/principal.js';
import {
  assertResolvedCallerScope,
  resolveCallerScope,
  resolveCallerScopedConfigPath,
  type ResolvedCallerScope,
} from '../scope/resolve-caller-scope.js';
import {
  buildCatalogPartitionKey,
  type CatalogCacheStore,
} from '../state/panel-stores.js';
import type {
  EffectiveSessionChoices,
  PreferenceScope,
  RuntimePreference,
  ScopePreferencesView,
  SubagentDriver,
  TargetDescriptor,
  TargetModelCatalog,
} from '../types.js';

export { resolveCallerScopedConfigPath };

export function unknownCatalog(
  driver: string,
  targetId: string,
  diagnostic?: string,
): TargetModelCatalog {
  return {
    driver,
    targetId,
    origin: 'unknown',
    supportsModelSelection: true,
    supportsEffortSelection: true,
    models: [],
    ...(diagnostic ? { diagnostic } : {}),
  };
}

export function selectDefaultAgentFromList(
  configuredDefault: string | undefined,
  agents: readonly TargetDescriptor[],
): string {
  if (configuredDefault && configuredDefault.trim().length > 0) {
    return configuredDefault.trim();
  }
  return (
    agents.find((a) => a.isDefault && a.available)?.id ??
    agents.find((a) => a.id === 'dsh' && a.available)?.id ??
    agents.find((a) => a.id === 'codex' && a.available)?.id ??
    agents.find((a) => a.available)?.id ??
    agents[0]?.id ??
    'codex'
  );
}

export interface PanelStateServiceDeps {
  readonly drivers: ReadonlyMap<string, SubagentDriver>;
  readonly globalConfigPath?: string;
  readonly catalogCacheStore: CatalogCacheStore;
  requireDriver(driverId: string): SubagentDriver;
  assertProbeCapacity(): void;
}

const AGENT_DISCOVERY_CACHE_TTL_MS = 5_000;
const MAX_AGENT_DISCOVERY_CACHE_ENTRIES = 32;

interface CachedUnifiedAgentsEntry {
  readonly expiresAt: number;
  readonly configuredDefault: string | undefined;
  readonly rawAgents: readonly TargetDescriptor[];
}

export class PanelStateService {
  private readonly inFlightProbes = new Map<string, Promise<TargetModelCatalog>>();
  private readonly discoveryCache = new Map<string, CachedUnifiedAgentsEntry>();
  private readonly inFlightDiscoveries = new Map<string, Promise<readonly TargetDescriptor[]>>();

  constructor(private readonly deps: PanelStateServiceDeps) {}

  get activeProbeCount(): number {
    return this.inFlightProbes.size;
  }

  invalidateAgentDiscoveryCache(): void {
    this.discoveryCache.clear();
  }

  private buildDiscoveryCacheKey(scope: ResolvedCallerScope): string {
    const home = resolveCallerHomeDir(scope.callerEnv);
    const pathEnv = getEnvCaseInsensitive(scope.callerEnv, 'PATH') ?? '';
    return `${scope.configScopeDigest}|${scope.cwd ?? ''}|${home}|${pathEnv}`;
  }

  private applyConfiguredDefault(
    rawAgents: readonly TargetDescriptor[],
    configuredDefault: string | undefined,
    configScopeDigest: string,
  ): readonly TargetDescriptor[] {
    const chosenDefault = selectDefaultAgentFromList(configuredDefault, rawAgents);
    return rawAgents.map((agent) => ({
      ...agent,
      catalogKey: buildCatalogPartitionKey({
        agentId: agent.id,
        binaryPath: agent.binaryPath,
        runtime: agent.runtime,
        homeDir: agent.homeDir,
        configScopeDigest,
      }),
      isDefault: agent.id === chosenDefault,
    }));
  }

  async listUnifiedAgentsForScope(scope: ResolvedCallerScope): Promise<readonly TargetDescriptor[]> {
    assertResolvedCallerScope(scope);
    const merged = scope.loadedConfig.merged;
    const configuredDefault = merged.defaultAgent ?? merged.acp.defaultTarget;

    const cacheKey = this.buildDiscoveryCacheKey(scope);
    const now = Date.now();
    const cached = this.discoveryCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      if (cached.configuredDefault === configuredDefault) {
        return cached.rawAgents;
      }
      return this.applyConfiguredDefault(
        cached.rawAgents,
        configuredDefault,
        scope.configScopeDigest,
      );
    }

    const inFlight = this.inFlightDiscoveries.get(cacheKey);
    if (inFlight) return inFlight;

    const discoveryPromise = (async () => {
      const lists = await Promise.all(
        [...this.deps.drivers.values()].map(async (drv) => {
          const items = await drv.listTargets({
            ...(scope.cwd ? { cwd: scope.cwd } : {}),
            callerEnv: scope.callerEnv,
            driverConfig: scope.driverConfig,
          });
          if (drv.driverId === 'codex') {
            if (items.length === 0) {
              return [
                {
                  id: 'codex',
                  driver: 'codex',
                  label: 'OpenAI Codex',
                  available: false,
                  runtime: 'linux' as const,
                },
              ];
            }
            const primary = items.find((t) => t.isDefault) ?? items[0]!;
            return [
              {
                ...primary,
                id: 'codex',
                driver: 'codex',
                label: primary.label || 'OpenAI Codex',
              },
            ];
          }
          return items.map((t) => ({ ...t, driver: 'acp' }));
        }),
      );

      const decorated = this.applyConfiguredDefault(
        lists.flat(),
        configuredDefault,
        scope.configScopeDigest,
      );
      if (this.discoveryCache.size >= MAX_AGENT_DISCOVERY_CACHE_ENTRIES) {
        const oldestKey = this.discoveryCache.keys().next().value;
        if (oldestKey !== undefined) this.discoveryCache.delete(oldestKey);
      }
      this.discoveryCache.set(cacheKey, {
        expiresAt: Date.now() + AGENT_DISCOVERY_CACHE_TTL_MS,
        configuredDefault,
        rawAgents: decorated,
      });
      return decorated;
    })().finally(() => {
      this.inFlightDiscoveries.delete(cacheKey);
    });

    this.inFlightDiscoveries.set(cacheKey, discoveryPromise);
    return discoveryPromise;
  }

  async listUnifiedAgents(
    cwd?: string,
    pluginDataDir?: string,
    callerEnv?: Readonly<Record<string, string>>,
    preloadedMergedConfig?: SubagentGlobalConfig,
  ): Promise<readonly TargetDescriptor[]> {
    const scope = resolveCallerScope(undefined, {
      ...(cwd ? { cwd } : {}),
      ...(pluginDataDir ? { pluginDataDir } : {}),
      ...(callerEnv ? { callerEnv } : {}),
      ...(this.deps.globalConfigPath ? { globalConfigPath: this.deps.globalConfigPath } : {}),
      ...(preloadedMergedConfig ? { preloadedMergedConfig } : {}),
    });
    return this.listUnifiedAgentsForScope(scope);
  }

  private resolveScopeFromContext(context?: {
    readonly cwd?: string;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly scope?: ResolvedCallerScope;
  }): ResolvedCallerScope | undefined {
    if (context?.scope) return context.scope;
    if (!context) return undefined;
    return resolveCallerScope(undefined, {
      ...(context.cwd ? { cwd: context.cwd } : {}),
      ...(context.pluginDataDir ? { pluginDataDir: context.pluginDataDir } : {}),
      ...(context.callerEnv ? { callerEnv: context.callerEnv } : {}),
      ...(this.deps.globalConfigPath ? { globalConfigPath: this.deps.globalConfigPath } : {}),
    });
  }

  private lookupScopeAgents(scope: ResolvedCallerScope | undefined): readonly TargetDescriptor[] | undefined {
    if (!scope) return undefined;
    const cacheKey = this.buildDiscoveryCacheKey(scope);
    const hit = this.discoveryCache.get(cacheKey);
    return hit && hit.expiresAt > Date.now() ? hit.rawAgents : undefined;
  }

  private partitionKeyForAgent(
    agentId: string,
    agents: readonly TargetDescriptor[] | undefined,
    scope?: ResolvedCallerScope,
  ): string {
    const effectiveAgents = agents ?? this.lookupScopeAgents(scope);
    const matched = effectiveAgents?.find((a) => a.id === agentId);
    return buildCatalogPartitionKey({
      agentId,
      binaryPath: matched?.binaryPath,
      runtime: matched?.runtime,
      homeDir: matched?.homeDir,
      configScopeDigest: scope?.configScopeDigest,
    });
  }

  recordObservedCatalog(
    agentId: string,
    catalog: TargetModelCatalog,
    knownAgents?: readonly TargetDescriptor[],
    context?: {
      readonly cwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly scope?: ResolvedCallerScope;
    },
  ): void {
    if (
      catalog.diagnostic ||
      catalog.origin === 'unknown' ||
      !catalog.models.some((m) => !m.isCustom)
    ) {
      return;
    }
    const scope = this.resolveScopeFromContext(context);
    const key = this.partitionKeyForAgent(agentId, knownAgents, scope);
    this.deps.catalogCacheStore.set(key, { ...catalog, catalogKey: key });
  }

  lookupCachedCatalog(
    agentId: string,
    agents?: readonly TargetDescriptor[],
    context?: {
      readonly cwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly scope?: ResolvedCallerScope;
    },
  ): TargetModelCatalog {
    const driverId = agentId === 'codex' ? 'codex' : 'acp';
    const scope = this.resolveScopeFromContext(context);
    const key = this.partitionKeyForAgent(agentId, agents, scope);
    const hit = this.deps.catalogCacheStore.get(key) ?? unknownCatalog(driverId, agentId);
    return { ...hit, catalogKey: key };
  }

  async probeCatalog(
    principal: OpaqueCallerPrincipal,
    options: {
      readonly agentId: string;
      readonly cwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
      readonly force?: boolean;
    },
  ): Promise<TargetModelCatalog> {
    authorizeGlobalOperation(principal, 'app_probe_catalog');
    const scope = resolveCallerScope(principal, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
      ...(options.callerEnv ? { callerEnv: options.callerEnv } : {}),
      ...(this.deps.globalConfigPath ? { globalConfigPath: this.deps.globalConfigPath } : {}),
    });
    assertResolvedCallerScope(scope);

    const agentId = options.agentId.trim() || 'codex';
    const driverId = agentId === 'codex' ? 'codex' : 'acp';
    const driver = this.deps.requireDriver(driverId);
    const agents = await this.listUnifiedAgentsForScope(scope);
    const key = this.partitionKeyForAgent(agentId, agents, scope);

    if (!options.force) {
      const cached = this.deps.catalogCacheStore.get(key);
      if (
        cached &&
        cached.origin !== 'unknown' &&
        cached.models.some((m) => !m.isCustom)
      ) {
        return { ...cached, catalogKey: key };
      }
    }

    const probeKey = `${key}|${options.force ? '1' : '0'}`;
    const existingProbe = this.inFlightProbes.get(probeKey);
    if (existingProbe) return existingProbe;

    this.deps.assertProbeCapacity();
    const probePromise = driver
      .probeCatalog({
        targetId: agentId,
        ...(scope.cwd ? { cwd: scope.cwd } : {}),
        callerEnv: scope.callerEnv,
        driverConfig: scope.driverConfig,
        ...(options.force !== undefined ? { force: options.force } : {}),
      })
      .then((catalog) => {
        const tagged = { ...catalog, catalogKey: key };
        if (
          !tagged.diagnostic &&
          tagged.origin !== 'unknown' &&
          tagged.models.some((m) => !m.isCustom)
        ) {
          this.deps.catalogCacheStore.set(key, tagged);
        }
        return tagged;
      })
      .finally(() => {
        this.inFlightProbes.delete(probeKey);
      });

    this.inFlightProbes.set(probeKey, probePromise);
    return probePromise;
  }

  async setGlobalPreferences(
    principal: OpaqueCallerPrincipal,
    patch: GlobalPreferencesPatch,
    options: {
      readonly agentId?: string;
      readonly cwd?: string;
      readonly pluginDataDir?: string;
      readonly callerEnv?: Readonly<Record<string, string>>;
    } = {},
  ): Promise<{
    readonly globalConfigPath: string;
    readonly knownAgents?: readonly TargetDescriptor[];
  }> {
    authorizeGlobalOperation(principal, 'app_set_global_preferences');
    const scope = resolveCallerScope(principal, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
      ...(options.callerEnv ? { callerEnv: options.callerEnv } : {}),
      ...(this.deps.globalConfigPath ? { globalConfigPath: this.deps.globalConfigPath } : {}),
    });
    const configPath = scope.globalConfigPath;
    const touchesAgentIds =
      patch.defaultAgent !== undefined ||
      patch.acp?.defaultTarget !== undefined ||
      patch.acp?.targetDefaults !== undefined ||
      patch.subagent !== undefined;
    let knownAgents: readonly TargetDescriptor[] | undefined;
    let allowedAgentIds: Set<string> | undefined;
    if (touchesAgentIds) {
      knownAgents = await this.listUnifiedAgentsForScope(scope);
      allowedAgentIds = new Set(knownAgents.map((a) => a.id));
      allowedAgentIds.add('codex');
    }

    const written = await writeGlobalHarnessPluginConfigPatch(patch, {
      globalConfigPath: configPath,
      env: options.callerEnv,
      ...(allowedAgentIds ? { allowedAgentIds } : {}),
    });
    this.invalidateAgentDiscoveryCache();

    if (knownAgents) {
      const nextDefault = written.config.defaultAgent ?? written.config.acp.defaultTarget;
      const chosenDefault = selectDefaultAgentFromList(nextDefault, knownAgents);
      knownAgents = knownAgents.map((a) => ({ ...a, isDefault: a.id === chosenDefault }));
    }

    return {
      globalConfigPath: configPath,
      ...(knownAgents ? { knownAgents } : {}),
    };
  }

  buildScopePreferencesView(
    loaded: LoadedHarnessPluginConfig,
    scope: PreferenceScope,
    agents: readonly TargetDescriptor[],
  ): ScopePreferencesView {
    const rawGlobalTier = extractRawTierValues(loaded.globalLayer, scope);
    const rawPluginTier = extractRawTierValues(loaded.pluginLayer, scope);
    const gGlobal = extractRawTierValues(loaded.globalLayer, 'global');
    const pGlobal = extractRawTierValues(loaded.pluginLayer, 'global');
    const gProjected = projectLayerForScope(loaded.globalLayer, scope);
    const wProjected = projectLayerForScope(loaded.workspaceLayer, scope);

    const configuredDefault =
      scope === 'subagent'
        ? (rawPluginTier.defaultAgent ??
          rawGlobalTier.defaultAgent ??
          pGlobal.defaultAgent ??
          gGlobal.defaultAgent)
        : (rawPluginTier.defaultAgent ?? rawGlobalTier.defaultAgent);
    const effectiveDefaultAgent = selectDefaultAgentFromList(configuredDefault, agents);
    const isCodex = effectiveDefaultAgent === 'codex';

    const resolved = resolveAgentAndEffectiveChoices({
      loadedConfig: {
        ...loaded,
        workspaceLayer: {},
      },
      scope,
      explicit: { agent: effectiveDefaultAgent },
      defaultAgentFallback: effectiveDefaultAgent,
    });

    const trustedTier = resolved.effectiveTier;
    const wsCandidateTier =
      (!isCodex
        ? wProjected.acpTargetDefaults?.[effectiveDefaultAgent]?.defaultPermissionTier
        : undefined) ?? wProjected.defaultPermissionTier;
    const workspaceNarrowedPermissionTier =
      wsCandidateTier !== undefined && TIER_RANK[wsCandidateTier] < TIER_RANK[trustedTier]
        ? wsCandidateTier
        : undefined;

    const agentOverridden = Boolean(rawGlobalTier.defaultAgent);
    const permissionTierOverridden = Boolean(
      rawGlobalTier.defaultPermissionTier !== undefined ||
        (!isCodex &&
          rawGlobalTier.acpTargetDefaults?.[effectiveDefaultAgent]?.defaultPermissionTier !==
            undefined),
    );
    const modelOverridden = isCodex
      ? Boolean(rawGlobalTier.codexDefaultModel)
      : Boolean(rawGlobalTier.acpTargetDefaults?.[effectiveDefaultAgent]?.defaultModel);
    const effortOverridden = isCodex
      ? Boolean(rawGlobalTier.codexDefaultEffort)
      : Boolean(rawGlobalTier.acpTargetDefaults?.[effectiveDefaultAgent]?.defaultEffort);

    const defaultModel = resolved.model;
    const defaultEffort = resolved.effort;
    const runtime: RuntimePreference = isCodex
      ? (loaded.globalLayer.codexRuntime ?? loaded.merged.codex.runtime)
      : (loaded.globalLayer.acpRuntime ?? loaded.merged.acp.runtime);

    return {
      scope,
      ...(rawGlobalTier.defaultAgent ? { defaultAgent: rawGlobalTier.defaultAgent } : {}),
      agentOverridden,
      effectiveDefaultAgent,
      defaultPermissionTier: trustedTier,
      permissionTierOverridden,
      ...(workspaceNarrowedPermissionTier
        ? { workspaceNarrowedPermissionTier }
        : {}),
      runtime,
      ...(defaultModel ? { defaultModel } : {}),
      modelOverridden,
      ...(defaultEffort ? { defaultEffort } : {}),
      effortOverridden,
      ...(gProjected.codexDefaultModel || gProjected.codexDefaultEffort
        ? {
            codexDefaults: {
              ...(gProjected.codexDefaultModel
                ? { defaultModel: gProjected.codexDefaultModel }
                : {}),
              ...(gProjected.codexDefaultEffort
                ? { defaultEffort: gProjected.codexDefaultEffort }
                : {}),
            },
          }
        : {}),
      ...(gProjected.acpTargetDefaults && Object.keys(gProjected.acpTargetDefaults).length > 0
        ? { targetDefaults: gProjected.acpTargetDefaults }
        : {}),
    };
  }

  async resolveWorkbenchPreferencesBundle(options: {
    readonly ownerConversationId?: string;
    readonly agentId?: string;
    readonly cwd?: string;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly knownAgents?: readonly TargetDescriptor[];
  }): Promise<{
    readonly globalConfigPath: string;
    readonly globalConfigFileUri: string;
    readonly configError?: string;
    readonly agents: readonly TargetDescriptor[];
    readonly activeAgentId: string;
    readonly catalog: TargetModelCatalog;
    readonly effectiveGlobal: EffectiveSessionChoices;
    readonly effectiveSubagent: EffectiveSessionChoices;
    readonly preferences: {
      readonly global: ScopePreferencesView;
      readonly subagent: ScopePreferencesView;
      readonly general: {
        readonly retainTranscripts: boolean;
        readonly acpRuntime: RuntimePreference;
        readonly codexRuntime: RuntimePreference;
      };
    };
  }> {
    const scope = resolveCallerScope(undefined, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
      ...(options.callerEnv ? { callerEnv: options.callerEnv } : {}),
      ...(this.deps.globalConfigPath ? { globalConfigPath: this.deps.globalConfigPath } : {}),
    });
    const loaded = scope.loadedConfig;
    const configPath = scope.globalConfigPath;
    const configError = scope.configError;

    const rawAgents = options.knownAgents ?? (await this.listUnifiedAgentsForScope(scope));
    const globalScopeView = this.buildScopePreferencesView(loaded, 'global', rawAgents);
    const subagentScopeView = this.buildScopePreferencesView(loaded, 'subagent', rawAgents);
    const agents = rawAgents.map((a) => ({
      ...a,
      isDefault: a.id === globalScopeView.effectiveDefaultAgent,
    }));

    const provisionalGlobalAgent =
      options.agentId?.trim() || globalScopeView.effectiveDefaultAgent;
    const rawGlobalCatalog = this.lookupCachedCatalog(provisionalGlobalAgent, agents, { scope });

    const rawEffectiveGlobal = scope.resolveEffectiveChoices({
      scope: 'global',
      ...(options.agentId ? { explicit: { agent: options.agentId } } : {}),
      catalog: rawGlobalCatalog,
      defaultAgentFallback: globalScopeView.effectiveDefaultAgent,
    });
    const compatGlobalEffort = selectCompatibleEffortForModel(
      rawGlobalCatalog,
      rawEffectiveGlobal.model,
      rawEffectiveGlobal.effort,
    );
    const effectiveGlobal = compatGlobalEffort.reset
      ? {
          ...rawEffectiveGlobal,
          ...(compatGlobalEffort.effort
            ? { effort: compatGlobalEffort.effort }
            : { effort: undefined }),
        }
      : rawEffectiveGlobal;

    const rawSubCatalog = this.lookupCachedCatalog(
      subagentScopeView.effectiveDefaultAgent,
      agents,
      { scope },
    );
    const effectiveSubagent = scope.resolveEffectiveChoices({
      scope: 'subagent',
      catalog: rawSubCatalog,
      defaultAgentFallback: subagentScopeView.effectiveDefaultAgent,
    });

    const catalog = augmentCatalogWithCustomChoices(
      rawGlobalCatalog,
      effectiveGlobal.model,
      effectiveGlobal.effort,
    );

    return {
      globalConfigPath: configPath,
      globalConfigFileUri: pathToFileURL(configPath).href,
      ...(configError ? { configError } : {}),
      agents,
      activeAgentId: effectiveGlobal.agentId,
      catalog,
      effectiveGlobal,
      effectiveSubagent,
      preferences: {
        global: globalScopeView,
        subagent: subagentScopeView,
        general: {
          retainTranscripts: loaded.merged.retainTranscripts,
          acpRuntime: loaded.merged.acp.runtime,
          codexRuntime: loaded.merged.codex.runtime,
        },
      },
    };
  }
}

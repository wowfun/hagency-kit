import { pathToFileURL } from 'node:url';
import {
  augmentCatalogWithCustomChoices,
  resolveEffectiveSessionChoices,
  selectCompatibleEffortForModel,
} from '../catalog/choice-resolver.js';
import {
  DEFAULT_SUBAGENT_CONFIG,
  loadHarnessPluginConfig,
  readGlobalConfigWithRevision,
  resolveGlobalHarnessPluginConfigPath,
  writeGlobalHarnessPluginConfigPatch,
  type GlobalConfigRevisionSnapshot,
  type GlobalPreferencesPatch,
  type LoadedHarnessPluginConfig,
  type SubagentGlobalConfig,
} from '../config.js';
import { getEnvCaseInsensitive } from '../process/env.js';
import {
  buildCatalogPartitionKey,
  type CatalogCacheStore,
  type ConversationDefaultsPatch,
  type ConversationDefaultsStore,
} from '../state/panel-stores.js';
import type {
  ConversationOverrideState,
  ConversationPanelSnapshot,
  GlobalPanelSnapshot,
  SessionSummary,
  SubagentDriver,
  TargetDescriptor,
  TargetModelCatalog,
} from '../types.js';

const MAX_LIVE_CATALOGS = 64;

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

export function resolveCallerScopedConfigPath(
  callerEnv: Readonly<Record<string, string | undefined>> | undefined,
  fallbackConfigPath?: string,
): string {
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

export function resolveDefaultTargetFromList(
  driverId: string,
  configuredDefaultTarget: string | undefined,
  targets: readonly TargetDescriptor[],
): string {
  if (driverId === 'codex') {
    return 'codex';
  }
  return (
    configuredDefaultTarget ??
    targets.find((t) => t.isDefault && t.available)?.id ??
    targets.find((t) => t.available)?.id ??
    targets.find((t) => t.isDefault)?.id ??
    targets[0]?.id ??
    driverId
  );
}

export function matchCatalogTargetDescriptor(
  driverId: string,
  targetId: string,
  targets?: readonly TargetDescriptor[],
): TargetDescriptor | undefined {
  if (!targets || targets.length === 0) return undefined;
  return (
    targets.find((t) => t.id === targetId) ??
    (driverId === 'codex' ? (targets.find((t) => t.isDefault) ?? targets[0]) : undefined)
  );
}

export interface IdleDefaultsApplyOutcome {
  readonly applyWarning?: string;
  readonly retiredSessionIds: readonly string[];
}

export interface PanelStateServiceDeps {
  readonly drivers: ReadonlyMap<string, SubagentDriver>;
  readonly globalConfigPath?: string;
  readonly conversationStore: ConversationDefaultsStore;
  readonly catalogCacheStore: CatalogCacheStore;
  requireDriver(driverId: string): SubagentDriver;
  listConversationSessions(callerOwnerId: string, driverId: string): SessionSummary[];
  assertProbeCapacity(): void;
  onGlobalConfigUpdated?(config: SubagentGlobalConfig, configPath: string): Promise<void> | void;
  applyIdleConversationDefaults(
    callerOwnerId: string,
    driverId: string,
    updatedOverrides: ConversationOverrideState | undefined,
  ): Promise<IdleDefaultsApplyOutcome>;
}

/**
 * Owns MCP App control-panel snapshots, CAS global preference writes, owner-scoped conversation
 * overrides, and passive/deduplicated model catalog discovery.
 */
export class PanelStateService {
  private readonly liveCatalogs = new Map<string, TargetModelCatalog>();
  private readonly inFlightProbes = new Map<string, Promise<TargetModelCatalog>>();

  constructor(private readonly deps: PanelStateServiceDeps) {}

  get activeProbeCount(): number {
    return this.inFlightProbes.size;
  }

  private buildPartitionKey(
    driverId: string,
    targetId: string,
    targets: readonly TargetDescriptor[] | undefined,
    callerEnv?: Readonly<Record<string, string>>,
    matchedDescriptorOverride?: Partial<TargetDescriptor>,
  ): string {
    const matched =
      matchedDescriptorOverride ?? matchCatalogTargetDescriptor(driverId, targetId, targets);
    const configPath = resolveCallerScopedConfigPath(callerEnv, this.deps.globalConfigPath);
    return buildCatalogPartitionKey({
      driver: driverId,
      targetId,
      binaryPath: matched?.binaryPath,
      version: matched?.version,
      runtime: matched?.runtime,
      homeDir: matched?.homeDir,
      configPath,
      callerEnv,
    });
  }

  private putLiveCatalog(partitionKey: string, catalog: TargetModelCatalog): void {
    this.liveCatalogs.delete(partitionKey);
    this.liveCatalogs.set(partitionKey, catalog);
    if (this.liveCatalogs.size > MAX_LIVE_CATALOGS) {
      const oldestKey = this.liveCatalogs.keys().next().value;
      if (oldestKey) this.liveCatalogs.delete(oldestKey);
    }
  }

  recordObservedCatalog(
    driverId: string,
    catalog: TargetModelCatalog,
    callerEnv?: Readonly<Record<string, string>>,
    knownTargets?: readonly TargetDescriptor[],
    descriptorHint?: Partial<TargetDescriptor>,
  ): void {
    const partitionKey = this.buildPartitionKey(
      driverId,
      catalog.targetId,
      knownTargets,
      callerEnv,
      descriptorHint,
    );
    this.putLiveCatalog(partitionKey, catalog);
    if (!catalog.diagnostic) {
      void this.deps.catalogCacheStore.set(partitionKey, catalog).catch(() => {});
    }
  }

  lookupPassiveOrCachedCatalog(
    driverId: string,
    targetId: string,
    targets: readonly TargetDescriptor[],
    callerEnv?: Readonly<Record<string, string>>,
  ): TargetModelCatalog {
    const partitionKey = this.buildPartitionKey(driverId, targetId, targets, callerEnv);
    const liveHit = this.liveCatalogs.get(partitionKey);
    if (liveHit) return liveHit;

    const cached = this.deps.catalogCacheStore.get(partitionKey);
    return cached ?? unknownCatalog(driverId, targetId);
  }

  private buildGlobalSnapshotFromState(params: {
    readonly driver: SubagentDriver;
    readonly expectedPath: string;
    readonly configRevision: string;
    readonly configError?: string;
    readonly globalCfg: SubagentGlobalConfig;
    readonly effectiveCfg: SubagentGlobalConfig;
    readonly targets: readonly TargetDescriptor[];
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly targetId?: string;
  }): GlobalPanelSnapshot {
    const {
      driver,
      expectedPath,
      configRevision,
      configError,
      globalCfg,
      effectiveCfg,
      targets,
      callerEnv,
    } = params;
    const defaultTarget = resolveDefaultTargetFromList(
      driver.driverId,
      effectiveCfg.acp.defaultTarget,
      targets,
    );
    const activeTargetId = params.targetId?.trim() || defaultTarget;

    const targetDefaultEntry =
      driver.driverId === 'acp' ? globalCfg.acp.targetDefaults[activeTargetId] : undefined;
    const currentModel =
      driver.driverId === 'codex' ? globalCfg.codex.defaultModel : targetDefaultEntry?.defaultModel;
    const currentEffort =
      driver.driverId === 'codex'
        ? globalCfg.codex.defaultEffort
        : targetDefaultEntry?.defaultEffort;

    const baseCatalog = this.lookupPassiveOrCachedCatalog(
      driver.driverId,
      activeTargetId,
      targets,
      callerEnv,
    );
    const catalog = augmentCatalogWithCustomChoices(baseCatalog, currentModel, currentEffort);

    return {
      scopeMode: 'global',
      driver: driver.driverId,
      globalConfigPath: expectedPath,
      globalConfigFileUri: pathToFileURL(expectedPath).href,
      configRevision,
      ...(configError ? { configError } : {}),
      defaultPermissionTier: globalCfg.defaultPermissionTier,
      maxPermissionTier: effectiveCfg.maxPermissionTier,
      globalMaxPermissionTier: globalCfg.maxPermissionTier,
      retainTranscripts: globalCfg.retainTranscripts,
      runtime: driver.driverId === 'codex' ? globalCfg.codex.runtime : globalCfg.acp.runtime,
      ...(driver.driverId === 'acp' && globalCfg.acp.defaultTarget
        ? { defaultTarget: globalCfg.acp.defaultTarget }
        : {}),
      ...(currentModel ? { defaultModel: currentModel } : {}),
      ...(currentEffort ? { defaultEffort: currentEffort } : {}),
      ...(driver.driverId === 'acp' && Object.keys(globalCfg.acp.targetDefaults).length > 0
        ? { targetDefaults: globalCfg.acp.targetDefaults }
        : {}),
      targets,
      activeTargetId,
      catalog,
    };
  }

  async getGlobalPanelState(params: {
    readonly driver: string;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly targetId?: string;
  }): Promise<GlobalPanelSnapshot> {
    const driver = this.deps.requireDriver(params.driver);
    const expectedPath = resolveCallerScopedConfigPath(params.callerEnv, this.deps.globalConfigPath);

    let configRevision = 'absent';
    let configError: string | undefined;
    let globalCfg = DEFAULT_SUBAGENT_CONFIG;
    let effectiveCfg = DEFAULT_SUBAGENT_CONFIG;

    try {
      const revSnap = readGlobalConfigWithRevision({
        globalConfigPath: expectedPath,
        ...(params.callerEnv ? { env: params.callerEnv } : {}),
      });
      configRevision = revSnap.revision;
      globalCfg = revSnap.config;
      effectiveCfg = params.pluginDataDir
        ? loadHarnessPluginConfig({
            pluginDataDir: params.pluginDataDir,
            globalConfigPath: expectedPath,
            ...(params.callerEnv ? { env: params.callerEnv } : {}),
          }).merged
        : globalCfg;
    } catch (err: unknown) {
      configError = err instanceof Error ? err.message : String(err);
    }

    const targets = await driver.listTargets(undefined, params.pluginDataDir, params.callerEnv);
    return this.buildGlobalSnapshotFromState({
      driver,
      expectedPath,
      configRevision,
      configError,
      globalCfg,
      effectiveCfg,
      targets,
      callerEnv: params.callerEnv,
      targetId: params.targetId,
    });
  }

  async getConversationPanelState(params: {
    readonly driver: string;
    readonly callerOwnerId: string;
    readonly cwd?: string;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly targetId?: string;
    readonly applyOutcome?: IdleDefaultsApplyOutcome;
  }): Promise<ConversationPanelSnapshot> {
    if (!params.callerOwnerId || params.callerOwnerId.trim().length === 0) {
      throw new Error('ownerConversationId is required for conversation panel state.');
    }
    const driver = this.deps.requireDriver(params.driver);
    const expectedPath = resolveCallerScopedConfigPath(params.callerEnv, this.deps.globalConfigPath);

    let configRevision = 'absent';
    let configError: string | undefined;
    let globalCfg = DEFAULT_SUBAGENT_CONFIG;
    let loadedConfig: LoadedHarnessPluginConfig = {
      merged: DEFAULT_SUBAGENT_CONFIG,
      globalPath: expectedPath,
      globalLayer: {},
      pluginLayer: {},
      workspaceLayer: {},
    };

    try {
      const revSnap = readGlobalConfigWithRevision({
        globalConfigPath: expectedPath,
        ...(params.callerEnv ? { env: params.callerEnv } : {}),
      });
      configRevision = revSnap.revision;
      globalCfg = revSnap.config;
      loadedConfig = loadHarnessPluginConfig({
        cwd: params.cwd,
        pluginDataDir: params.pluginDataDir,
        globalConfigPath: expectedPath,
        ...(params.callerEnv ? { env: params.callerEnv } : {}),
      });
    } catch (err: unknown) {
      configError = err instanceof Error ? err.message : String(err);
    }

    const targets = await driver.listTargets(params.cwd, params.pluginDataDir, params.callerEnv);
    const globalBase = this.buildGlobalSnapshotFromState({
      driver,
      expectedPath,
      configRevision,
      configError,
      globalCfg,
      effectiveCfg: loadedConfig.merged,
      targets,
      callerEnv: params.callerEnv,
      targetId: params.targetId,
    });

    const convOverrides = this.deps.conversationStore.get(params.callerOwnerId, driver.driverId);
    const discoveredDefaultTarget = resolveDefaultTargetFromList(
      driver.driverId,
      loadedConfig.merged.acp.defaultTarget,
      targets,
    );
    const preliminaryEffective = resolveEffectiveSessionChoices({
      driverId: driver.driverId,
      loadedConfig,
      conversationOverrides: convOverrides,
      defaultTargetFallback: discoveredDefaultTarget,
    });

    const activeTargetId =
      params.targetId?.trim() || preliminaryEffective.targetId || discoveredDefaultTarget;
    const rawCatalog = this.lookupPassiveOrCachedCatalog(
      driver.driverId,
      activeTargetId,
      targets,
      params.callerEnv,
    );
    const effective = resolveEffectiveSessionChoices({
      driverId: driver.driverId,
      loadedConfig,
      conversationOverrides: convOverrides,
      explicit: params.targetId ? { target: activeTargetId } : undefined,
      catalog: rawCatalog,
      defaultTargetFallback: discoveredDefaultTarget,
    });
    const catalog = augmentCatalogWithCustomChoices(
      rawCatalog,
      effective.model,
      effective.effort,
    );

    const sessions = this.deps.listConversationSessions(params.callerOwnerId, driver.driverId);
    const effectiveCwd = params.cwd ?? sessions[0]?.cwd;

    return {
      ...globalBase,
      scopeMode: 'conversation',
      ...(configError ? { configError } : {}),
      ownerConversationId: params.callerOwnerId,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(convOverrides ? { conversationOverrides: convOverrides } : {}),
      activeTargetId,
      maxPermissionTier: effective.effectiveMaxTier,
      effective,
      catalog,
      sessions,
      ...(params.applyOutcome?.applyWarning
        ? { applyWarning: params.applyOutcome.applyWarning }
        : {}),
      ...(params.applyOutcome && params.applyOutcome.retiredSessionIds.length > 0
        ? { retiredSessionIds: params.applyOutcome.retiredSessionIds }
        : {}),
    };
  }

  async setConversationDefaults(params: {
    readonly driver: string;
    readonly callerOwnerId: string;
    readonly patch: ConversationDefaultsPatch;
    readonly cwd?: string;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly targetId?: string;
    readonly changingModel?: boolean;
  }): Promise<ConversationPanelSnapshot> {
    if (!params.callerOwnerId || params.callerOwnerId.trim().length === 0) {
      throw new Error('ownerConversationId is required to update conversation overrides.');
    }
    const driver = this.deps.requireDriver(params.driver);
    let updatedOverrides = await this.deps.conversationStore.patch(
      params.callerOwnerId,
      driver.driverId,
      params.patch,
    );

    if (params.changingModel && updatedOverrides) {
      const targets = await driver.listTargets(params.cwd, params.pluginDataDir, params.callerEnv);
      for (const [tId, override] of Object.entries(updatedOverrides.targetOverrides)) {
        if (override.model && override.effort) {
          const cat = this.lookupPassiveOrCachedCatalog(
            driver.driverId,
            tId,
            targets,
            params.callerEnv,
          );
          const compat = selectCompatibleEffortForModel(cat, override.model, override.effort);
          if (compat.reset) {
            updatedOverrides = await this.deps.conversationStore.patch(
              params.callerOwnerId,
              driver.driverId,
              {
                targetOverrides: {
                  [tId]: {
                    effort: compat.effort ?? null,
                  },
                },
              },
            );
          }
        }
      }
    }

    const applyOutcome = await this.deps.applyIdleConversationDefaults(
      params.callerOwnerId,
      driver.driverId,
      updatedOverrides,
    );

    return this.getConversationPanelState({
      driver: params.driver,
      callerOwnerId: params.callerOwnerId,
      cwd: params.cwd,
      pluginDataDir: params.pluginDataDir,
      callerEnv: params.callerEnv,
      targetId: params.targetId,
      applyOutcome,
    });
  }

  async setGlobalPreferences(params: {
    readonly driver: string;
    readonly expectedRevision: string;
    readonly patch: GlobalPreferencesPatch;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly targetId?: string;
  }): Promise<GlobalPanelSnapshot> {
    const driver = this.deps.requireDriver(params.driver);
    const expectedPath = resolveCallerScopedConfigPath(params.callerEnv, this.deps.globalConfigPath);
    let allowedAcpTargetIds: Set<string> | undefined;
    if (driver.driverId === 'acp' || params.patch.acp !== undefined) {
      const acpDriver = this.deps.drivers.get('acp');
      if (acpDriver) {
        const acpTargets = await acpDriver.listTargets(
          undefined,
          params.pluginDataDir,
          params.callerEnv,
        );
        allowedAcpTargetIds = new Set(acpTargets.map((t) => t.id));
      }
    }

    const writeResult: GlobalConfigRevisionSnapshot = await writeGlobalHarnessPluginConfigPatch(
      params.patch,
      {
        expectedRevision: params.expectedRevision,
        globalConfigPath: expectedPath,
        ...(params.callerEnv ? { env: params.callerEnv } : {}),
        ...(allowedAcpTargetIds ? { allowedAcpTargetIds } : {}),
      },
    );

    await this.deps.onGlobalConfigUpdated?.(writeResult.config, writeResult.path);

    const effectiveCfg = params.pluginDataDir
      ? loadHarnessPluginConfig({
          pluginDataDir: params.pluginDataDir,
          globalConfigPath: writeResult.path,
          ...(params.callerEnv ? { env: params.callerEnv } : {}),
        }).merged
      : writeResult.config;
    const targets = await driver.listTargets(undefined, params.pluginDataDir, params.callerEnv);

    return this.buildGlobalSnapshotFromState({
      driver,
      expectedPath: writeResult.path,
      configRevision: writeResult.revision,
      globalCfg: writeResult.config,
      effectiveCfg,
      targets,
      callerEnv: params.callerEnv,
      targetId: params.targetId,
    });
  }

  async probeCatalog(params: {
    readonly driver: string;
    readonly targetId?: string;
    readonly cwd?: string;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly force?: boolean;
  }): Promise<TargetModelCatalog> {
    const driver = this.deps.requireDriver(params.driver);
    const targets = await driver.listTargets(params.cwd, params.pluginDataDir, params.callerEnv);
    const effectiveTargetId =
      params.targetId?.trim() || resolveDefaultTargetFromList(driver.driverId, undefined, targets);

    if (!params.force) {
      return this.lookupPassiveOrCachedCatalog(
        driver.driverId,
        effectiveTargetId,
        targets,
        params.callerEnv,
      );
    }

    const partitionKey = this.buildPartitionKey(
      driver.driverId,
      effectiveTargetId,
      targets,
      params.callerEnv,
    );
    const existingInFlight = this.inFlightProbes.get(partitionKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    this.deps.assertProbeCapacity();

    const probeTask = (async (): Promise<TargetModelCatalog> => {
      try {
        const catalog = await driver.probeCatalog({
          targetId: effectiveTargetId,
          cwd: params.cwd,
          pluginDataDir: params.pluginDataDir,
          callerEnv: params.callerEnv,
          force: true,
        });
        this.recordObservedCatalog(driver.driverId, catalog, params.callerEnv, targets);
        return catalog;
      } catch (err: unknown) {
        const diag = err instanceof Error ? err.message : String(err);
        const failedCatalog: TargetModelCatalog = {
          driver: driver.driverId,
          targetId: effectiveTargetId,
          origin: 'probed',
          fetchedAt: Date.now(),
          supportsModelSelection: true,
          supportsEffortSelection: true,
          models: [],
          diagnostic: diag,
        };
        this.putLiveCatalog(partitionKey, failedCatalog);
        return failedCatalog;
      }
    })().finally(() => {
      if (this.inFlightProbes.get(partitionKey) === probeTask) {
        this.inFlightProbes.delete(partitionKey);
      }
    });

    this.inFlightProbes.set(partitionKey, probeTask);
    return probeTask;
  }
}

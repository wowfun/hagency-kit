import {
  assertEffortIdentifier,
  assertRuntimePreference,
} from '@hagency/harness-core';
import {
  DEFAULT_SUBAGENT_CONFIG,
  extractRawTierValues,
  projectLayerForScope,
  type LoadedHarnessPluginConfig,
} from '../config.js';
import {
  assertPermissionTier,
  assertTurnIntent,
  minPermissionTier,
  TIER_RANK,
} from '../pure/contracts.js';
import type {
  ChoiceProvenance,
  EffectiveSessionChoices,
  EffortOptionDescriptor,
  ModelOptionDescriptor,
  PermissionTier,
  PreferenceScope,
  RuntimePreference,
  SessionRole,
  TargetModelCatalog,
  TurnIntent,
} from '../types.js';

export interface ExplicitChoiceOverrides {
  readonly agent?: string;
  readonly runtime?: RuntimePreference;
  readonly permissionTier?: PermissionTier;
  readonly model?: string;
  readonly effort?: string;
  readonly intent?: TurnIntent;
  readonly reviewLocked?: boolean;
}

export interface ResolveAgentAndChoicesInput {
  readonly loadedConfig: LoadedHarnessPluginConfig;
  readonly scope?: PreferenceScope;
  readonly role?: SessionRole;
  readonly explicit?: ExplicitChoiceOverrides;
  readonly catalog?: TargetModelCatalog;
  readonly defaultAgentFallback?: string;
}

export function selectCompatibleEffortForModel(
  catalog: TargetModelCatalog | undefined,
  modelId: string | undefined,
  candidateEffort: string | undefined,
): { readonly effort: string | undefined; readonly reset: boolean } {
  if (!candidateEffort || !catalog) {
    return { effort: candidateEffort, reset: false };
  }
  const modelDesc = modelId ? catalog.models.find((m) => m.id === modelId) : undefined;
  const supportedEfforts =
    modelDesc && modelDesc.efforts.length > 0
      ? modelDesc.efforts
      : (catalog.standaloneEfforts ?? []);
  if (supportedEfforts.length === 0 || supportedEfforts.some((e) => e.id === candidateEffort)) {
    return { effort: candidateEffort, reset: false };
  }
  const fallback = modelDesc?.defaultEffort ?? catalog.defaultEffort;
  if (fallback && supportedEfforts.some((e) => e.id === fallback)) {
    return { effort: fallback, reset: true };
  }
  return { effort: undefined, reset: true };
}

/**
 * Single authoritative resolver mapping an extra agent ID (`"codex"` -> `driver-codex`,
 * ACP presets and custom `acp.targets` -> `driver-acp`) alongside effective runtime,
 * permission tier, model, and effort choices under two-tier (`global` + `subagent` override) truth rules.
 *
 * Non-empty fields in `subagent` override same-named `global` fields across trusted layers.
 */
export function resolveAgentAndEffectiveChoices(
  input: ResolveAgentAndChoicesInput,
): EffectiveSessionChoices {
  const { loadedConfig, explicit, catalog, defaultAgentFallback } = input;
  const effectiveScope: PreferenceScope =
    input.scope ?? (input.role === 'side_chat' ? 'global' : 'subagent');
  const { globalLayer, pluginLayer, workspaceLayer } = loadedConfig;

  const gGlobal = extractRawTierValues(globalLayer, 'global');
  const pGlobal = extractRawTierValues(pluginLayer, 'global');
  const gSub = effectiveScope === 'subagent' ? extractRawTierValues(globalLayer, 'subagent') : {};
  const pSub = effectiveScope === 'subagent' ? extractRawTierValues(pluginLayer, 'subagent') : {};
  const w = projectLayerForScope(workspaceLayer, effectiveScope);

  const trustedFallbackAgent = defaultAgentFallback?.trim() || 'codex';
  const trustedAgentId =
    pSub.defaultAgent ??
    gSub.defaultAgent ??
    pGlobal.defaultAgent ??
    gGlobal.defaultAgent ??
    trustedFallbackAgent;

  // 1. Unified Extra Agent & Driver routing (`subagent` override -> `global` -> fallback)
  let agentId: string;
  let targetProvenance: ChoiceProvenance;
  const explicitAgent = explicit?.agent?.trim();
  if (explicitAgent) {
    agentId = explicitAgent;
    targetProvenance = 'explicit';
  } else if (w.defaultAgent) {
    agentId = w.defaultAgent;
    targetProvenance = 'workspace';
  } else if (pSub.defaultAgent) {
    agentId = pSub.defaultAgent;
    targetProvenance = 'plugin';
  } else if (gSub.defaultAgent) {
    agentId = gSub.defaultAgent;
    targetProvenance = 'global';
  } else if (pGlobal.defaultAgent) {
    agentId = pGlobal.defaultAgent;
    targetProvenance = 'plugin';
  } else if (gGlobal.defaultAgent) {
    agentId = gGlobal.defaultAgent;
    targetProvenance = 'global';
  } else {
    agentId = trustedFallbackAgent;
    targetProvenance = 'built-in';
  }

  const isCodex = agentId === 'codex';
  const driverId: 'acp' | 'codex' = isCodex ? 'codex' : 'acp';
  const targetId = agentId;

  // 2. Runtime resolution
  let runtime: RuntimePreference = 'auto';
  let runtimeProvenance: ChoiceProvenance = 'built-in';
  const wsRuntime = isCodex ? workspaceLayer.codexRuntime : workspaceLayer.acpRuntime;
  const plugRuntime = isCodex ? pluginLayer.codexRuntime : pluginLayer.acpRuntime;
  const globRuntime = isCodex ? globalLayer.codexRuntime : globalLayer.acpRuntime;

  if (explicit?.runtime !== undefined) {
    runtime = assertRuntimePreference(explicit.runtime, 'runtime');
    runtimeProvenance = 'explicit';
  } else if (wsRuntime !== undefined) {
    runtime = wsRuntime;
    runtimeProvenance = 'workspace';
  } else if (plugRuntime !== undefined) {
    runtime = plugRuntime;
    runtimeProvenance = 'plugin';
  } else if (globRuntime !== undefined) {
    runtime = globRuntime;
    runtimeProvenance = 'global';
  }

  // 3. Trusted tier helper for any agent A (`subagent` non-empty fields override `global`)
  const resolveTrustedTierForAgent = (
    candidateAgentId: string,
  ): { readonly tier: PermissionTier; readonly provenance: ChoiceProvenance } => {
    const candidateIsCodex = candidateAgentId === 'codex';
    const pSubTargetTier = !candidateIsCodex
      ? pSub.acpTargetDefaults?.[candidateAgentId]?.defaultPermissionTier
      : undefined;
    const gSubTargetTier = !candidateIsCodex
      ? gSub.acpTargetDefaults?.[candidateAgentId]?.defaultPermissionTier
      : undefined;
    const pGlobalTargetTier = !candidateIsCodex
      ? pGlobal.acpTargetDefaults?.[candidateAgentId]?.defaultPermissionTier
      : undefined;
    const gGlobalTargetTier = !candidateIsCodex
      ? gGlobal.acpTargetDefaults?.[candidateAgentId]?.defaultPermissionTier
      : undefined;

    if (pSubTargetTier !== undefined) {
      return { tier: pSubTargetTier, provenance: 'plugin' };
    }
    if (gSubTargetTier !== undefined) {
      return { tier: gSubTargetTier, provenance: 'global-target' };
    }
    if (pSub.defaultPermissionTier !== undefined) {
      return { tier: pSub.defaultPermissionTier, provenance: 'plugin' };
    }
    if (gSub.defaultPermissionTier !== undefined) {
      return { tier: gSub.defaultPermissionTier, provenance: 'global' };
    }
    if (pGlobalTargetTier !== undefined) {
      return { tier: pGlobalTargetTier, provenance: 'plugin' };
    }
    if (gGlobalTargetTier !== undefined) {
      return { tier: gGlobalTargetTier, provenance: 'global-target' };
    }
    if (pGlobal.defaultPermissionTier !== undefined) {
      return { tier: pGlobal.defaultPermissionTier, provenance: 'plugin' };
    }
    if (gGlobal.defaultPermissionTier !== undefined) {
      return { tier: gGlobal.defaultPermissionTier, provenance: 'global' };
    }
    return { tier: DEFAULT_SUBAGENT_CONFIG.defaultPermissionTier, provenance: 'built-in' };
  };

  // 4. Permission ceiling truth table (untrusted workspace can never widen above trustedBaselineTier!)
  const selectedTrusted = resolveTrustedTierForAgent(agentId);
  const wsTargetTier = !isCodex
    ? w.acpTargetDefaults?.[targetId]?.defaultPermissionTier
    : undefined;
  const wsCandidateTier = wsTargetTier ?? w.defaultPermissionTier;

  let trustedCeiling = selectedTrusted.tier;
  let trustedCeilingProvenance = selectedTrusted.provenance;
  if (targetProvenance === 'workspace') {
    const baselineTrusted = resolveTrustedTierForAgent(trustedAgentId);
    if (TIER_RANK[baselineTrusted.tier] < TIER_RANK[trustedCeiling]) {
      trustedCeiling = minPermissionTier(baselineTrusted.tier, trustedCeiling);
      trustedCeilingProvenance = baselineTrusted.provenance;
    }
  }

  let workspaceDefaultTier = trustedCeiling;
  let workspaceTierProvenance: ChoiceProvenance = trustedCeilingProvenance;
  if (
    wsCandidateTier !== undefined &&
    TIER_RANK[wsCandidateTier] < TIER_RANK[trustedCeiling]
  ) {
    workspaceDefaultTier = wsCandidateTier;
    workspaceTierProvenance = 'workspace';
  }

  // 5. Review lock / explicit / tier default
  const intent = explicit?.intent !== undefined ? assertTurnIntent(explicit.intent) : undefined;
  const isReview = explicit?.reviewLocked === true || intent === 'review';
  const requestedTier = isReview
    ? 'read-only'
    : explicit?.permissionTier !== undefined
      ? assertPermissionTier(explicit.permissionTier, 'permissionTier')
      : undefined;

  let effectiveTier: PermissionTier;
  let tierProvenance: ChoiceProvenance;
  if (isReview) {
    effectiveTier = 'read-only';
    tierProvenance = 'review-enforced';
  } else if (explicit?.permissionTier !== undefined) {
    effectiveTier = assertPermissionTier(explicit.permissionTier, 'permissionTier');
    tierProvenance = 'explicit';
  } else {
    effectiveTier = workspaceDefaultTier;
    tierProvenance = workspaceTierProvenance;
  }

  // 6. Model resolution (`subagent` override -> `global` -> catalog)
  let model: string | undefined;
  let modelProvenance: ChoiceProvenance | undefined;

  const wsModel = isCodex ? w.codexDefaultModel : w.acpTargetDefaults?.[targetId]?.defaultModel;
  const pSubModel = isCodex
    ? pSub.codexDefaultModel
    : pSub.acpTargetDefaults?.[targetId]?.defaultModel;
  const gSubTargetModel = !isCodex
    ? gSub.acpTargetDefaults?.[targetId]?.defaultModel
    : undefined;
  const gSubModel = isCodex ? gSub.codexDefaultModel : undefined;
  const pGlobalModel = isCodex
    ? pGlobal.codexDefaultModel
    : pGlobal.acpTargetDefaults?.[targetId]?.defaultModel;
  const gGlobalTargetModel = !isCodex
    ? gGlobal.acpTargetDefaults?.[targetId]?.defaultModel
    : undefined;
  const gGlobalModel = isCodex ? gGlobal.codexDefaultModel : undefined;

  if (explicit?.model && explicit.model.trim().length > 0) {
    model = explicit.model.trim();
    modelProvenance = 'explicit';
  } else if (wsModel) {
    model = wsModel;
    modelProvenance = 'workspace';
  } else if (pSubModel) {
    model = pSubModel;
    modelProvenance = 'plugin';
  } else if (gSubTargetModel) {
    model = gSubTargetModel;
    modelProvenance = 'global-target';
  } else if (gSubModel) {
    model = gSubModel;
    modelProvenance = 'global';
  } else if (pGlobalModel) {
    model = pGlobalModel;
    modelProvenance = 'plugin';
  } else if (gGlobalTargetModel) {
    model = gGlobalTargetModel;
    modelProvenance = 'global-target';
  } else if (gGlobalModel) {
    model = gGlobalModel;
    modelProvenance = 'global';
  } else if (catalog?.defaultModel) {
    model = catalog.defaultModel;
    modelProvenance = 'built-in';
  }

  // 7. Effort resolution (`subagent` override -> `global` -> catalog)
  let effort: string | undefined;
  let effortProvenance: ChoiceProvenance | undefined;

  const wsEffort = isCodex ? w.codexDefaultEffort : w.acpTargetDefaults?.[targetId]?.defaultEffort;
  const pSubEffort = isCodex
    ? pSub.codexDefaultEffort
    : pSub.acpTargetDefaults?.[targetId]?.defaultEffort;
  const gSubTargetEffort = !isCodex
    ? gSub.acpTargetDefaults?.[targetId]?.defaultEffort
    : undefined;
  const gSubEffort = isCodex ? gSub.codexDefaultEffort : undefined;
  const pGlobalEffort = isCodex
    ? pGlobal.codexDefaultEffort
    : pGlobal.acpTargetDefaults?.[targetId]?.defaultEffort;
  const gGlobalTargetEffort = !isCodex
    ? gGlobal.acpTargetDefaults?.[targetId]?.defaultEffort
    : undefined;
  const gGlobalEffort = isCodex ? gGlobal.codexDefaultEffort : undefined;
  const catalogModelDescriptor =
    model && catalog ? catalog.models.find((m) => m.id === model) : undefined;

  if (explicit?.effort && explicit.effort.trim().length > 0) {
    effort = assertEffortIdentifier(explicit.effort, 'effort');
    effortProvenance = 'explicit';
  } else if (wsEffort) {
    effort = wsEffort;
    effortProvenance = 'workspace';
  } else if (pSubEffort) {
    effort = pSubEffort;
    effortProvenance = 'plugin';
  } else if (gSubTargetEffort) {
    effort = gSubTargetEffort;
    effortProvenance = 'global-target';
  } else if (gSubEffort) {
    effort = gSubEffort;
    effortProvenance = 'global';
  } else if (pGlobalEffort) {
    effort = pGlobalEffort;
    effortProvenance = 'plugin';
  } else if (gGlobalTargetEffort) {
    effort = gGlobalTargetEffort;
    effortProvenance = 'global-target';
  } else if (gGlobalEffort) {
    effort = gGlobalEffort;
    effortProvenance = 'global';
  } else if (catalogModelDescriptor?.defaultEffort ?? catalog?.defaultEffort) {
    effort = catalogModelDescriptor?.defaultEffort ?? catalog?.defaultEffort;
    effortProvenance = 'built-in';
  }

  return {
    agentId,
    driverId,
    targetId,
    targetProvenance,
    runtime,
    runtimeProvenance,
    ...(requestedTier ? { requestedTier } : {}),
    effectiveTier,
    tierProvenance,
    ...(model ? { model, ...(modelProvenance ? { modelProvenance } : {}) } : {}),
    ...(effort ? { effort, ...(effortProvenance ? { effortProvenance } : {}) } : {}),
  };
}

export function augmentCatalogWithCustomChoices(
  catalog: TargetModelCatalog,
  currentModel?: string,
  currentEffort?: string,
): TargetModelCatalog {
  const trimmedModel = currentModel?.trim() ?? '';
  const trimmedEffort = currentEffort?.trim() ?? '';
  if (!trimmedModel && !trimmedEffort) {
    return catalog;
  }
  const existingIdx = trimmedModel
    ? catalog.models.findIndex((m) => m.id === trimmedModel)
    : -1;
  const needsCustomModel = Boolean(trimmedModel) && existingIdx < 0;
  const needsCustomModelEffort =
    !needsCustomModel &&
    existingIdx >= 0 &&
    Boolean(trimmedEffort) &&
    catalog.models[existingIdx]!.efforts.length > 0 &&
    !catalog.models[existingIdx]!.efforts.some((e) => e.id === trimmedEffort);
  const needsCustomStandaloneEffort =
    Boolean(trimmedEffort) &&
    Boolean(catalog.standaloneEfforts && catalog.standaloneEfforts.length > 0) &&
    !catalog.standaloneEfforts!.some((e) => e.id === trimmedEffort);

  if (!needsCustomModel && !needsCustomModelEffort && !needsCustomStandaloneEffort) {
    return catalog;
  }

  const customSuffix = catalog.origin === 'unknown' ? '' : ' (Custom)';
  let models = [...catalog.models];
  let standaloneEfforts = catalog.standaloneEfforts ? [...catalog.standaloneEfforts] : undefined;

  if (currentModel && currentModel.trim().length > 0) {
    const trimmedModel = currentModel.trim();
    const existingIdx = models.findIndex((m) => m.id === trimmedModel);
    if (existingIdx < 0) {
      const customEfforts: EffortOptionDescriptor[] =
        currentEffort && currentEffort.trim().length > 0
          ? [
              {
                id: currentEffort.trim(),
                label: `${currentEffort.trim()}${customSuffix}`,
                isCustom: true,
              },
            ]
          : [];
      const customModel: ModelOptionDescriptor = {
        id: trimmedModel,
        label: `${trimmedModel}${customSuffix}`,
        isCustom: true,
        status: 'custom',
        efforts: customEfforts,
      };
      models = [customModel, ...models];
    } else if (currentEffort && currentEffort.trim().length > 0) {
      const trimmedEffort = currentEffort.trim();
      const targetModel = models[existingIdx]!;
      if (
        targetModel.efforts.length > 0 &&
        !targetModel.efforts.some((e) => e.id === trimmedEffort)
      ) {
        models[existingIdx] = {
          ...targetModel,
          efforts: [
            {
              id: trimmedEffort,
              label: `${trimmedEffort}${customSuffix}`,
              isCustom: true,
            },
            ...targetModel.efforts,
          ],
        };
      }
    }
  }

  if (
    currentEffort &&
    currentEffort.trim().length > 0 &&
    standaloneEfforts &&
    standaloneEfforts.length > 0 &&
    !standaloneEfforts.some((e) => e.id === currentEffort.trim())
  ) {
    standaloneEfforts = [
      {
        id: currentEffort.trim(),
        label: `${currentEffort.trim()}${customSuffix}`,
        isCustom: true,
      },
      ...standaloneEfforts,
    ];
  }

  return {
    ...catalog,
    models,
    ...(standaloneEfforts ? { standaloneEfforts } : {}),
  };
}

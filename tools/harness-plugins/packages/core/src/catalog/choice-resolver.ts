import { DEFAULT_SUBAGENT_CONFIG, type LoadedHarnessPluginConfig } from '../config.js';
import {
  assertEffortIdentifier,
  assertPermissionTier,
  assertRuntimePreference,
  assertTurnIntent,
  minPermissionTier,
  TIER_RANK,
} from '../permissions/policy.js';
import type {
  ChoiceProvenance,
  ConversationOverrideState,
  EffectiveSessionChoices,
  EffortOptionDescriptor,
  ModelOptionDescriptor,
  PermissionTier,
  RuntimePreference,
  TargetModelCatalog,
  TurnIntent,
} from '../types.js';

export interface ExplicitChoiceOverrides {
  readonly target?: string;
  readonly runtime?: RuntimePreference;
  readonly permissionTier?: PermissionTier;
  readonly model?: string;
  readonly effort?: string;
  readonly intent?: TurnIntent;
}

export interface ResolveEffectiveChoicesInput {
  readonly driverId: string;
  readonly loadedConfig: LoadedHarnessPluginConfig;
  readonly conversationOverrides?: ConversationOverrideState;
  readonly explicit?: ExplicitChoiceOverrides;
  readonly catalog?: TargetModelCatalog;
  readonly defaultTargetFallback?: string;
}

/**
 * Checks whether `candidateEffort` is supported by `modelId` in `catalog`. When incompatible,
 * returns the newly selected model's default effort (or `undefined` when none is advertised).
 */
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

export function resolveEffectiveSessionChoices(
  input: ResolveEffectiveChoicesInput,
): EffectiveSessionChoices {
  const {
    driverId,
    loadedConfig,
    conversationOverrides,
    explicit,
    catalog,
    defaultTargetFallback,
  } = input;

  const { globalLayer, pluginLayer, workspaceLayer } = loadedConfig;
  const isCodex = driverId === 'codex';

  // 1. Target resolution
  let targetId: string | undefined;
  let targetProvenance: ChoiceProvenance | undefined;
  if (isCodex) {
    if (explicit?.target && explicit.target.trim().length > 0) {
      targetId = explicit.target.trim();
      targetProvenance = 'explicit';
    } else {
      targetId = defaultTargetFallback ?? 'codex';
      targetProvenance = 'built-in';
    }
  } else {
    if (explicit?.target && explicit.target.trim().length > 0) {
      targetId = explicit.target.trim();
      targetProvenance = 'explicit';
    } else if (conversationOverrides?.defaultTarget) {
      targetId = conversationOverrides.defaultTarget;
      targetProvenance = 'conversation';
    } else if (workspaceLayer.acpDefaultTarget) {
      targetId = workspaceLayer.acpDefaultTarget;
      targetProvenance = 'workspace';
    } else if (pluginLayer.acpDefaultTarget) {
      targetId = pluginLayer.acpDefaultTarget;
      targetProvenance = 'plugin';
    } else if (globalLayer.acpDefaultTarget) {
      targetId = globalLayer.acpDefaultTarget;
      targetProvenance = 'global';
    } else if (defaultTargetFallback) {
      targetId = defaultTargetFallback;
      targetProvenance = 'built-in';
    }
  }

  // 2. Runtime resolution
  let runtime: RuntimePreference = 'auto';
  let runtimeProvenance: ChoiceProvenance = 'built-in';
  const wsRuntime = isCodex ? workspaceLayer.codexRuntime : workspaceLayer.acpRuntime;
  const plugRuntime = isCodex ? pluginLayer.codexRuntime : pluginLayer.acpRuntime;
  const globRuntime = isCodex ? globalLayer.codexRuntime : globalLayer.acpRuntime;

  if (explicit?.runtime !== undefined) {
    runtime = assertRuntimePreference(explicit.runtime, 'runtime');
    runtimeProvenance = 'explicit';
  } else if (conversationOverrides?.runtime !== undefined) {
    runtime = assertRuntimePreference(conversationOverrides.runtime, 'conversation.runtime');
    runtimeProvenance = 'conversation';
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

  // 3. Mandatory ceiling (`effectiveMaxTier`: explicit global caps plugin; plugin/workspace only narrow)
  let effectiveMaxTier: PermissionTier = DEFAULT_SUBAGENT_CONFIG.maxPermissionTier;
  let maxTierProvenance: ChoiceProvenance = 'built-in';
  if (globalLayer.maxPermissionTier !== undefined) {
    effectiveMaxTier = globalLayer.maxPermissionTier;
    maxTierProvenance = 'global';
  }
  if (pluginLayer.maxPermissionTier !== undefined) {
    if (globalLayer.maxPermissionTier === undefined) {
      effectiveMaxTier = pluginLayer.maxPermissionTier;
      maxTierProvenance = 'plugin';
    } else if (TIER_RANK[pluginLayer.maxPermissionTier] < TIER_RANK[effectiveMaxTier]) {
      effectiveMaxTier = pluginLayer.maxPermissionTier;
      maxTierProvenance = 'plugin';
    }
  }
  if (
    workspaceLayer.maxPermissionTier !== undefined &&
    TIER_RANK[workspaceLayer.maxPermissionTier] < TIER_RANK[effectiveMaxTier]
  ) {
    effectiveMaxTier = workspaceLayer.maxPermissionTier;
    maxTierProvenance = 'workspace';
  }

  // 4. Trusted default tier (`Plugin Target` -> `Global Target` -> `Plugin` -> `Global` -> `Built-in`)
  let trustedDefaultTier: PermissionTier = DEFAULT_SUBAGENT_CONFIG.defaultPermissionTier;
  let trustedTierProvenance: ChoiceProvenance = 'built-in';

  const pluginTargetTier =
    !isCodex && targetId
      ? pluginLayer.acpTargetDefaults?.[targetId]?.defaultPermissionTier
      : undefined;
  const globalTargetTier =
    !isCodex && targetId
      ? globalLayer.acpTargetDefaults?.[targetId]?.defaultPermissionTier
      : undefined;

  if (pluginTargetTier !== undefined) {
    trustedDefaultTier = pluginTargetTier;
    trustedTierProvenance = 'plugin';
  } else if (globalTargetTier !== undefined) {
    trustedDefaultTier = globalTargetTier;
    trustedTierProvenance = 'global-target';
  } else if (pluginLayer.defaultPermissionTier !== undefined) {
    trustedDefaultTier = pluginLayer.defaultPermissionTier;
    trustedTierProvenance = 'plugin';
  } else if (globalLayer.defaultPermissionTier !== undefined) {
    trustedDefaultTier = globalLayer.defaultPermissionTier;
    trustedTierProvenance = 'global';
  }
  trustedDefaultTier = minPermissionTier(trustedDefaultTier, effectiveMaxTier);

  // 5. Workspace-narrowed default (workspace can only narrow `trustedDefaultTier`, never raise)
  let workspaceDefaultTier = trustedDefaultTier;
  let workspaceTierProvenance: ChoiceProvenance = trustedTierProvenance;
  const wsTargetTier =
    !isCodex && targetId
      ? workspaceLayer.acpTargetDefaults?.[targetId]?.defaultPermissionTier
      : undefined;
  const wsCandidateTier = wsTargetTier ?? workspaceLayer.defaultPermissionTier;
  if (
    wsCandidateTier !== undefined &&
    TIER_RANK[wsCandidateTier] < TIER_RANK[trustedDefaultTier]
  ) {
    workspaceDefaultTier = minPermissionTier(wsCandidateTier, effectiveMaxTier);
    workspaceTierProvenance = 'workspace';
  }

  // 6. Conversation & explicit / review override
  const intent = explicit?.intent !== undefined ? assertTurnIntent(explicit.intent) : undefined;
  const requestedTier =
    explicit?.permissionTier !== undefined
      ? assertPermissionTier(explicit.permissionTier, 'permissionTier')
      : conversationOverrides?.permissionTier;

  let effectiveTier: PermissionTier;
  let tierProvenance: ChoiceProvenance;
  if (intent === 'review') {
    effectiveTier = 'read-only';
    tierProvenance = 'review-enforced';
  } else if (explicit?.permissionTier !== undefined) {
    effectiveTier = minPermissionTier(
      assertPermissionTier(explicit.permissionTier, 'permissionTier'),
      effectiveMaxTier,
    );
    tierProvenance = 'explicit';
  } else if (conversationOverrides?.permissionTier !== undefined) {
    effectiveTier = minPermissionTier(
      assertPermissionTier(conversationOverrides.permissionTier, 'conversation.permissionTier'),
      effectiveMaxTier,
    );
    tierProvenance = 'conversation';
  } else {
    effectiveTier = workspaceDefaultTier;
    tierProvenance = workspaceTierProvenance;
  }

  // 7. Model resolution
  const convTargetOverride = targetId
    ? conversationOverrides?.targetOverrides?.[targetId]
    : undefined;
  let model: string | undefined;
  let modelProvenance: ChoiceProvenance | undefined;

  const wsModel = isCodex
    ? workspaceLayer.codexDefaultModel
    : targetId
      ? workspaceLayer.acpTargetDefaults?.[targetId]?.defaultModel
      : undefined;
  const plugModel = isCodex
    ? pluginLayer.codexDefaultModel
    : targetId
      ? pluginLayer.acpTargetDefaults?.[targetId]?.defaultModel
      : undefined;
  const globTargetModel =
    !isCodex && targetId ? globalLayer.acpTargetDefaults?.[targetId]?.defaultModel : undefined;
  const globModel = isCodex ? globalLayer.codexDefaultModel : undefined;

  if (explicit?.model && explicit.model.trim().length > 0) {
    model = explicit.model.trim();
    modelProvenance = 'explicit';
  } else if (convTargetOverride?.model) {
    model = convTargetOverride.model;
    modelProvenance = 'conversation';
  } else if (wsModel) {
    model = wsModel;
    modelProvenance = 'workspace';
  } else if (plugModel) {
    model = plugModel;
    modelProvenance = 'plugin';
  } else if (globTargetModel) {
    model = globTargetModel;
    modelProvenance = 'global-target';
  } else if (globModel) {
    model = globModel;
    modelProvenance = 'global';
  } else if (catalog?.defaultModel) {
    model = catalog.defaultModel;
    modelProvenance = 'built-in';
  }

  // 8. Effort resolution
  let effort: string | undefined;
  let effortProvenance: ChoiceProvenance | undefined;

  const wsEffort = isCodex
    ? workspaceLayer.codexDefaultEffort
    : targetId
      ? workspaceLayer.acpTargetDefaults?.[targetId]?.defaultEffort
      : undefined;
  const plugEffort = isCodex
    ? pluginLayer.codexDefaultEffort
    : targetId
      ? pluginLayer.acpTargetDefaults?.[targetId]?.defaultEffort
      : undefined;
  const globTargetEffort =
    !isCodex && targetId ? globalLayer.acpTargetDefaults?.[targetId]?.defaultEffort : undefined;
  const globEffort = isCodex ? globalLayer.codexDefaultEffort : undefined;

  const catalogModelDescriptor =
    model && catalog ? catalog.models.find((m) => m.id === model) : undefined;

  if (explicit?.effort && explicit.effort.trim().length > 0) {
    effort = assertEffortIdentifier(explicit.effort, 'effort');
    effortProvenance = 'explicit';
  } else if (convTargetOverride?.effort) {
    effort = convTargetOverride.effort;
    effortProvenance = 'conversation';
  } else if (wsEffort) {
    effort = wsEffort;
    effortProvenance = 'workspace';
  } else if (plugEffort) {
    effort = plugEffort;
    effortProvenance = 'plugin';
  } else if (globTargetEffort) {
    effort = globTargetEffort;
    effortProvenance = 'global-target';
  } else if (globEffort) {
    effort = globEffort;
    effortProvenance = 'global';
  } else if (catalogModelDescriptor?.defaultEffort ?? catalog?.defaultEffort) {
    effort = catalogModelDescriptor?.defaultEffort ?? catalog?.defaultEffort;
    effortProvenance = 'built-in';
  }

  return {
    ...(targetId ? { targetId, ...(targetProvenance ? { targetProvenance } : {}) } : {}),
    runtime,
    runtimeProvenance,
    ...(requestedTier ? { requestedTier } : {}),
    effectiveMaxTier,
    maxTierProvenance,
    effectiveTier,
    tierProvenance,
    ...(model ? { model, ...(modelProvenance ? { modelProvenance } : {}) } : {}),
    ...(effort ? { effort, ...(effortProvenance ? { effortProvenance } : {}) } : {}),
  };
}

/**
 * Preserves custom user-configured model/effort strings as explicit selectable options
 * so opening the panel never clobbers custom model IDs.
 */
export function augmentCatalogWithCustomChoices(
  catalog: TargetModelCatalog,
  currentModel?: string,
  currentEffort?: string,
): TargetModelCatalog {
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
                label: `${currentEffort.trim()} (Custom)`,
                isCustom: true,
              },
            ]
          : [];
      const customModel: ModelOptionDescriptor = {
        id: trimmedModel,
        label: `${trimmedModel} (Custom)`,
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
              label: `${trimmedEffort} (Custom)`,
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
        label: `${currentEffort.trim()} (Custom)`,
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

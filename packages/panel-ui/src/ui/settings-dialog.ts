import {
  DisposeBag,
  getDialogRoot,
  getOwnerDocument,
  isComposingKeyEvent,
  type Destroyable,
} from "@pretty-aui/core/dom";
import { bindMenuBehavior } from "@pretty-aui/core/overlays";
import type { SessionConfigOption } from "@pretty-aui/session/store";
import { mountChoiceGrid, type ChoiceOptionItem } from "./choice-grid.js";
import { mountDialog } from "./dialog.js";
import { createIcon, setButtonIcon } from "./icons.js";
import { mountModelPicker, type ModelPickerField } from "./model-picker.js";

export type SettingsSectionId = "general" | "agent";
export type SettingsScopeId = "subagent";

const INHERIT_GLOBAL_AGENT_ID = "__inherit_global__";

export interface SettingsSelectChoice {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly disabled?: boolean;
}

export interface SettingsModelChoice {
  readonly id: string;
  readonly label: string;
  readonly group?: string;
  readonly description?: string;
  readonly efforts?: readonly SettingsSelectChoice[];
  readonly defaultEffort?: string;
}

export interface SettingsScopeData {
  readonly agentId: string;
  readonly agentOverridden?: boolean;
  readonly modelId?: string;
  readonly modelOverridden?: boolean;
  readonly effortId?: string;
  readonly effortOverridden?: boolean;
  readonly supportsModelSelection?: boolean;
  readonly supportsEffortSelection?: boolean;
  readonly models: readonly SettingsModelChoice[];
  readonly standaloneEfforts?: readonly SettingsSelectChoice[];
  readonly permissionTier: string;
  readonly permissionTierOverridden?: boolean;
  readonly permissionChoices?: readonly ChoiceOptionItem[];
  readonly workspaceNarrowedTo?: string;
}

export interface SettingsGeneralData {
  readonly retainTranscripts: boolean;
  readonly codexRuntime: string;
  readonly acpRuntime: string;
  readonly runtimeChoices: readonly SettingsSelectChoice[];
  readonly configPath?: string;
  readonly configError?: string;
}

export interface SettingsDialogData {
  readonly agents: readonly SettingsSelectChoice[];
  readonly permissionChoices: readonly ChoiceOptionItem[];
  readonly globalAgentId: string;
  readonly subagent: SettingsScopeData;
  readonly general: SettingsGeneralData;
}

export interface SettingsScopeChange {
  readonly scope: SettingsScopeId;
  readonly agentId?: string | null;
  readonly modelId?: string | null;
  readonly effortId?: string | null;
  readonly permissionTier?: string | null;
}

export interface SettingsGeneralChange {
  readonly retainTranscripts?: boolean;
  readonly codexRuntime?: string;
  readonly acpRuntime?: string;
}

export interface SettingsDialogLabels {
  readonly dialogTitle?: string;
  readonly closeDialog?: string;
  readonly sectionGeneral?: string;
  readonly sectionAgent?: string;
  readonly tierSubagent?: string;
  readonly inheritGlobalAgent?: (globalAgentLabel: string) => string;
  readonly defaultAgent?: string;
  readonly defaultModel?: string;
  readonly defaultEffort?: string;
  readonly defaultPermissions?: string;
  readonly resetToInherited?: string;
  readonly workspaceNarrowedNotice?: (tier: string) => string;
  readonly retainTranscripts?: string;
  readonly codexRuntime?: string;
  readonly acpRuntime?: string;
  readonly configFile?: string;
  readonly openConfigFile?: string;
  readonly searchModels?: string;
  readonly modelSettings?: string;
  readonly noMatchingModels?: string;
  readonly loadingModels?: string;
  readonly defaultModelPlaceholder?: string;
}

export interface MountSettingsDialogOptions {
  readonly doc?: Document;
  readonly overlayParent?: ParentNode | null;
  readonly initialSection?: SettingsSectionId;
  readonly initialData?: SettingsDialogData;
  readonly labels?: SettingsDialogLabels;
  readonly onInspectAgentCatalog?: (
    scope: SettingsScopeId,
    agentId: string,
  ) => void | Promise<void>;
  readonly onChangeScope: (change: SettingsScopeChange) => void | Promise<void>;
  readonly onChangeGeneral: (
    change: SettingsGeneralChange,
  ) => void | Promise<void>;
  readonly onOpenConfigFile?: () => void;
}

export interface MountedSettingsDialog extends Destroyable {
  readonly dialog: HTMLDialogElement;
  readonly isOpen: boolean;
  readonly activeSection: SettingsSectionId;
  open(section?: SettingsSectionId, opener?: HTMLElement | null): void;
  close(): void;
  setSection(section: SettingsSectionId): void;
  update(data: SettingsDialogData): void;
}

interface AdaptiveSelectHandle extends Destroyable {
  readonly root: HTMLElement;
  readonly trigger: HTMLButtonElement;
  update(
    choices: readonly SettingsSelectChoice[],
    selectedId: string,
    busy: boolean,
  ): void;
}

function createAdaptiveMenuSelect(params: {
  readonly doc: Document;
  readonly mountHost: HTMLElement;
  readonly ariaLabel: string;
  readonly onSelect: (id: string) => void;
}): AdaptiveSelectHandle {
  const { doc, mountHost } = params;
  const root = doc.createElement("div");
  root.className = "aui-composer__select aui-settings__select";
  const trigger = doc.createElement("button");
  trigger.type = "button";
  trigger.className = "aui-btn aui-btn--ghost aui-composer__select-trigger";
  const labelEl = doc.createElement("span");
  labelEl.className = "aui-composer__select-label";
  const chevron = createIcon({ doc, name: "chevron-down", size: 12 });
  trigger.append(labelEl, chevron);
  root.appendChild(trigger);

  const menu = doc.createElement("div");
  menu.className = "aui-root aui-menu";
  menu.setAttribute("focusgroup", "menu nomemory");
  menu.setAttribute("aria-label", params.ariaLabel);
  menu.hidden = true;
  mountHost.appendChild(menu);

  let currentValue = "";
  let isBusy = false;

  const behavior = bindMenuBehavior({
    trigger,
    menu,
    side: "bottom",
    align: "start",
    sheetOnCoarsePointer: false,
    onSelect(selectedEl) {
      if (isBusy) return;
      const next = selectedEl.dataset["value"];
      if (next && next !== currentValue) {
        params.onSelect(next);
      }
    },
  });

  let lastMenuSignature = "";
  let lastSelectedForDom = "";

  return {
    root,
    trigger,
    update(choices, selectedId, busy) {
      currentValue = selectedId;
      isBusy = busy;
      trigger.disabled = busy || choices.length === 0;
      const selectedChoice = choices.find((c) => c.id === selectedId);
      const display = selectedChoice?.label ?? selectedId;
      if (labelEl.textContent !== display) {
        labelEl.textContent = display;
      }
      const nextAria = `${params.ariaLabel}: ${display}`;
      if (trigger.getAttribute("aria-label") !== nextAria) {
        trigger.setAttribute("aria-label", nextAria);
      }
      const nextTitle = selectedChoice?.description
        ? `${display} — ${selectedChoice.description}`
        : nextAria;
      if (trigger.title !== nextTitle) {
        trigger.title = nextTitle;
      }

      const nextSignature = choices
        .map(
          (c) =>
            `${c.id}\u0000${c.label}\u0000${c.description ?? ""}\u0000${Boolean(c.disabled)}`,
        )
        .join("\u0001");
      if (nextSignature !== lastMenuSignature) {
        lastMenuSignature = nextSignature;
        lastSelectedForDom = selectedId;
        menu.replaceChildren(
          ...choices.map((choice) => {
            const item = doc.createElement("button");
            item.type = "button";
            item.className = "aui-menu__item";
            item.dataset["value"] = choice.id;
            const labelSpan = doc.createElement("span");
            labelSpan.className = "aui-menu__label";
            labelSpan.textContent = choice.label;
            item.append(
              labelSpan,
              createIcon({ doc, name: "check", size: 14 }),
            );
            item.disabled = Boolean(choice.disabled);
            item.setAttribute("role", "menuitemradio");
            item.setAttribute("aria-checked", String(choice.id === selectedId));
            if (choice.description) item.title = choice.description;
            return item;
          }),
        );
      } else if (lastSelectedForDom !== selectedId) {
        lastSelectedForDom = selectedId;
        for (const child of Array.from(menu.children)) {
          if (
            child instanceof doc.defaultView!.HTMLElement ||
            "dataset" in child
          ) {
            const btn = child as HTMLButtonElement;
            btn.setAttribute(
              "aria-checked",
              String(btn.dataset["value"] === selectedId),
            );
          }
        }
      }
    },
    destroy() {
      behavior.destroy();
      menu.remove();
    },
  };
}

export function mountSettingsDialog(
  options: MountSettingsDialogOptions,
): MountedSettingsDialog {
  const doc =
    options.doc ??
    (options.overlayParent
      ? getOwnerDocument(options.overlayParent)
      : document);
  const bag = new DisposeBag();
  const labels = options.labels;

  let activeSection: SettingsSectionId = options.initialSection ?? "general";
  let data: SettingsDialogData | null = options.initialData ?? null;
  let busy = false;

  const dialog = doc.createElement("dialog");
  dialog.className = "aui-root aui-dialog aui-settings";
  dialog.setAttribute("closedby", "any");

  const header = doc.createElement("header");
  header.className = "aui-dialog__header";
  const titleEl = doc.createElement("h2");
  titleEl.id = "aui-settings-title";
  titleEl.className = "aui-dialog__title";
  titleEl.textContent = labels?.dialogTitle ?? "Extra Harness Settings";
  dialog.setAttribute("aria-labelledby", titleEl.id);
  const closeBtn = doc.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "aui-btn aui-btn--ghost";
  setButtonIcon(closeBtn, "close", labels?.closeDialog ?? "Close");
  header.append(titleEl, closeBtn);

  const body = doc.createElement("div");
  body.className = "aui-dialog__body aui-settings__body";

  const navRail = doc.createElement("nav");
  navRail.className = "aui-settings__nav";
  navRail.setAttribute("role", "tablist");
  navRail.setAttribute("aria-orientation", "vertical");
  navRail.setAttribute(
    "aria-label",
    labels?.dialogTitle ?? "Extra Harness Settings",
  );

  // Order: General first, Agent below General
  const sectionDefs: ReadonlyArray<{
    readonly id: SettingsSectionId;
    readonly label: string;
  }> = [
    { id: "general", label: labels?.sectionGeneral ?? "General" },
    { id: "agent", label: labels?.sectionAgent ?? "Agent" },
  ];

  const tabButtons = new Map<SettingsSectionId, HTMLButtonElement>();
  for (const def of sectionDefs) {
    const tab = doc.createElement("button");
    tab.type = "button";
    tab.className = "aui-btn aui-btn--ghost aui-settings__tab";
    tab.setAttribute("role", "tab");
    tab.id = `aui-settings-tab-${def.id}`;
    tab.dataset["section"] = def.id;
    tab.textContent = def.label;
    tab.addEventListener("click", () => {
      setSection(def.id);
    });
    navRail.appendChild(tab);
    tabButtons.set(def.id, tab);
  }

  const contentColumn = doc.createElement("div");
  contentColumn.className = "aui-settings__content";

  const errorBanner = doc.createElement("div");
  errorBanner.className = "aui-banner";
  errorBanner.dataset["tone"] = "error";
  errorBanner.setAttribute("role", "alert");
  errorBanner.hidden = true;
  contentColumn.appendChild(errorBanner);

  const setError = (msg: string | null) => {
    errorBanner.hidden = !msg;
    errorBanner.textContent = msg ?? "";
  };

  const runMutation = async (
    fn: () => void | Promise<void>,
  ): Promise<boolean> => {
    if (busy) return false;
    busy = true;
    setError(null);
    renderSections();
    try {
      await fn();
      return true;
    } catch (err) {
      if (!bag.isDestroyed) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      busy = false;
      if (!bag.isDestroyed) {
        renderSections();
      }
    }
  };

  // Build Subagent override tier inside `Agent` tab (unset fields inherit from live chat controls)
  const buildSubagentTierGroup = (headingText: string) => {
    const scope: SettingsScopeId = "subagent";
    const group = doc.createElement("section");
    group.className = "aui-settings__tier-group";
    const headingId = "aui-settings-tier-subagent";
    group.setAttribute("aria-labelledby", headingId);
    group.dataset["scopePane"] = scope;

    const heading = doc.createElement("h3");
    heading.id = headingId;
    heading.className = "aui-settings__tier-title";
    heading.textContent = headingText;

    // 1. Default extra agent
    const agentGroup = doc.createElement("div");
    agentGroup.className = "aui-settings__field";
    const agentHeader = doc.createElement("div");
    agentHeader.className = "aui-settings__field-header";
    const agentLabel = doc.createElement("span");
    agentLabel.className = "aui-settings__label";
    agentLabel.textContent = labels?.defaultAgent ?? "Default extra agent";
    const agentResetBtn = doc.createElement("button");
    agentResetBtn.type = "button";
    agentResetBtn.className = "aui-btn aui-btn--ghost aui-settings__reset";
    agentResetBtn.textContent = labels?.resetToInherited ?? "Reset";
    agentResetBtn.addEventListener("click", () => {
      void runMutation(() => options.onChangeScope({ scope, agentId: null }));
    });
    agentHeader.append(agentLabel, agentResetBtn);
    const agentSelect = createAdaptiveMenuSelect({
      doc,
      mountHost: dialog,
      ariaLabel: `${headingText} ${labels?.defaultAgent ?? "Default extra agent"}`,
      onSelect(nextAgentId) {
        if (nextAgentId === INHERIT_GLOBAL_AGENT_ID) {
          void runMutation(() =>
            options.onChangeScope({ scope: "subagent", agentId: null }),
          );
          return;
        }
        void runMutation(async () => {
          await options.onChangeScope({ scope, agentId: nextAgentId });
          await options.onInspectAgentCatalog?.(scope, nextAgentId);
        });
      },
    });
    bag.add(agentSelect);
    agentGroup.append(agentHeader, agentSelect.root);

    // 2. Default model & effort (reusing upstream `mountModelPicker`)
    const modelGroup = doc.createElement("div");
    modelGroup.className = "aui-settings__field";
    const modelHeader = doc.createElement("div");
    modelHeader.className = "aui-settings__field-header";
    const modelLabel = doc.createElement("span");
    modelLabel.className = "aui-settings__label";
    modelLabel.textContent = labels?.defaultModel ?? "Default model";
    const modelResetBtn = doc.createElement("button");
    modelResetBtn.type = "button";
    modelResetBtn.className = "aui-btn aui-btn--ghost aui-settings__reset";
    modelResetBtn.textContent = labels?.resetToInherited ?? "Reset";
    modelResetBtn.addEventListener("click", () => {
      void runMutation(() =>
        options.onChangeScope({ scope, modelId: null, effortId: null }),
      );
    });
    modelHeader.append(modelLabel, modelResetBtn);
    let currentScopeData: SettingsScopeData | null = null;
    const modelPicker = mountModelPicker(
      doc,
      {
        ...(labels?.modelSettings
          ? { modelSettings: labels.modelSettings }
          : {}),
        ...(labels?.searchModels ? { searchModels: labels.searchModels } : {}),
        ...(labels?.noMatchingModels
          ? { noMatchingModels: labels.noMatchingModels }
          : {}),
        ...(labels?.loadingModels
          ? { loadingModels: labels.loadingModels }
          : {}),
      },
      (fieldId, val) =>
        runMutation(() =>
          options.onChangeScope(
            fieldId === "model"
              ? { scope, modelId: val || null }
              : { scope, effortId: val || null },
          ),
        ),
      {
        onOpen: () => {
          if (currentScopeData?.agentId && options.onInspectAgentCatalog) {
            return options.onInspectAgentCatalog(
              scope,
              currentScopeData.agentId,
            );
          }
          return undefined;
        },
      },
    );
    bag.add(modelPicker);
    modelGroup.append(modelHeader, modelPicker.element);

    // 3. Default permissions (`mountChoiceGrid`) + optional read-only workspace ceiling badge
    const permGroup = doc.createElement("div");
    permGroup.className = "aui-settings__field";
    const permHeader = doc.createElement("div");
    permHeader.className = "aui-settings__field-header";
    const permLabel = doc.createElement("span");
    permLabel.className = "aui-settings__label";
    permLabel.textContent = labels?.defaultPermissions ?? "Default permissions";
    const permMeta = doc.createElement("div");
    permMeta.className = "aui-session__controls";
    const narrowedBadge = doc.createElement("span");
    narrowedBadge.className = "aui-badge";
    narrowedBadge.hidden = true;
    const permResetBtn = doc.createElement("button");
    permResetBtn.type = "button";
    permResetBtn.className = "aui-btn aui-btn--ghost aui-settings__reset";
    permResetBtn.textContent = labels?.resetToInherited ?? "Reset";
    permResetBtn.addEventListener("click", () => {
      void runMutation(() =>
        options.onChangeScope({ scope, permissionTier: null }),
      );
    });
    permMeta.append(narrowedBadge, permResetBtn);
    permHeader.append(permLabel, permMeta);

    const gridHost = doc.createElement("div");
    const permGrid = mountChoiceGrid({
      container: gridHost,
      ariaLabel: `${headingText} ${labels?.defaultPermissions ?? "Default permissions"}`,
      mode: "single",
      activationMode: "manual",
      options: options.initialData?.permissionChoices ?? [],
      onSelect(tierId) {
        void runMutation(() =>
          options.onChangeScope({ scope, permissionTier: tierId }),
        );
      },
    });
    bag.add(permGrid);
    permGroup.append(permHeader, gridHost);

    group.append(heading, agentGroup, modelGroup, permGroup);

    const sync = (
      scopeData: SettingsScopeData,
      agents: readonly SettingsSelectChoice[],
      defaultPermChoices: readonly ChoiceOptionItem[],
      globalAgentId: string,
    ) => {
      currentScopeData = scopeData;
      const globalAgentLabel =
        agents.find((a) => a.id === globalAgentId)?.label ?? globalAgentId;
      const inheritLabel = labels?.inheritGlobalAgent
        ? labels.inheritGlobalAgent(globalAgentLabel)
        : `Global (${globalAgentLabel})`;
      const agentChoices = [
        { id: INHERIT_GLOBAL_AGENT_ID, label: inheritLabel },
        ...agents,
      ];
      const selectedAgentValue = scopeData.agentOverridden
        ? scopeData.agentId
        : INHERIT_GLOBAL_AGENT_ID;

      agentSelect.update(agentChoices, selectedAgentValue, busy);
      agentResetBtn.hidden = !scopeData.agentOverridden;
      agentResetBtn.disabled = busy;

      const pickerFields: ModelPickerField[] = [];
      if (scopeData.supportsModelSelection !== false) {
        const currentModel = scopeData.modelId ?? scopeData.models[0]?.id ?? "";
        const modelOptions =
          scopeData.models.length > 0
            ? scopeData.models.map((m) => ({
                id: m.id,
                name: m.label,
                ...(m.group ? { group: m.group } : {}),
                ...(m.description ? { description: m.description } : {}),
              }))
            : currentModel
              ? [{ id: currentModel, name: currentModel }]
              : [
                  {
                    id: "",
                    name: labels?.defaultModelPlaceholder ?? "Default model",
                  },
                ];
        if (
          currentModel &&
          !modelOptions.some((opt) => opt.id === currentModel)
        ) {
          modelOptions.unshift({ id: currentModel, name: currentModel });
        }
        const modelCfg: SessionConfigOption = {
          id: "model",
          name: labels?.defaultModel ?? "Model",
          category: "model",
          type: "select",
          currentValue: currentModel || modelOptions[0]!.id,
          options: modelOptions,
        };
        pickerFields.push({
          config: modelCfg,
          label: labels?.defaultModel ?? "Model",
          value: currentModel || modelOptions[0]!.id,
          isModel: true,
        });

        const matchedModel = scopeData.models.find(
          (m) => m.id === currentModel,
        );
        const effortOpts =
          matchedModel?.efforts && matchedModel.efforts.length > 0
            ? matchedModel.efforts
            : (scopeData.standaloneEfforts ?? []);
        if (scopeData.supportsEffortSelection && effortOpts.length > 0) {
          const currentEffort =
            scopeData.effortId ??
            matchedModel?.defaultEffort ??
            effortOpts[0]?.id ??
            "";
          const effortCfg: SessionConfigOption = {
            id: "effort",
            name: labels?.defaultEffort ?? "Effort",
            category: "thought_level",
            type: "select",
            currentValue: currentEffort,
            options: effortOpts.map((e) => ({
              id: e.id,
              name: e.label,
              ...(e.description ? { description: e.description } : {}),
            })),
          };
          pickerFields.push({
            config: effortCfg,
            label: labels?.defaultEffort ?? "Effort",
            value: currentEffort,
            isModel: false,
          });
        }
      } else if (
        scopeData.supportsEffortSelection &&
        scopeData.standaloneEfforts &&
        scopeData.standaloneEfforts.length > 0
      ) {
        const currentEffort =
          scopeData.effortId ?? scopeData.standaloneEfforts[0]!.id;
        pickerFields.push({
          config: {
            id: "effort",
            name: labels?.defaultEffort ?? "Effort",
            category: "thought_level",
            type: "select",
            currentValue: currentEffort,
            options: scopeData.standaloneEfforts.map((e) => ({
              id: e.id,
              name: e.label,
              ...(e.description ? { description: e.description } : {}),
            })),
          },
          label: labels?.defaultEffort ?? "Effort",
          value: currentEffort,
          isModel: false,
        });
      }

      modelPicker.update(pickerFields, busy);
      modelGroup.hidden = pickerFields.length === 0;
      modelResetBtn.hidden =
        !scopeData.modelOverridden && !scopeData.effortOverridden;
      modelResetBtn.disabled = busy;

      const permChoices = scopeData.permissionChoices ?? defaultPermChoices;
      permGrid.update(
        permChoices.map((c) => ({
          ...c,
          disabled: Boolean(c.disabled) || busy,
        })),
        scopeData.permissionTier,
      );
      permResetBtn.hidden = !scopeData.permissionTierOverridden;
      permResetBtn.disabled = busy;

      if (scopeData.workspaceNarrowedTo) {
        narrowedBadge.hidden = false;
        narrowedBadge.textContent = labels?.workspaceNarrowedNotice
          ? labels.workspaceNarrowedNotice(scopeData.workspaceNarrowedTo)
          : `Workspace default: ${scopeData.workspaceNarrowedTo}`;
      } else {
        narrowedBadge.hidden = true;
      }
    };

    return { group, closePopovers: () => modelPicker.close(), sync };
  };

  // 1. General tabpanel (top tab: Global config file)
  const generalPane = doc.createElement("section");
  generalPane.className = "aui-settings__pane";
  generalPane.setAttribute("role", "tabpanel");
  generalPane.setAttribute("aria-labelledby", "aui-settings-tab-general");
  generalPane.dataset["sectionPane"] = "general";

  const cfgGroup = doc.createElement("div");
  cfgGroup.className = "aui-settings__field";
  const cfgHeader = doc.createElement("div");
  cfgHeader.className = "aui-settings__field-header";
  const cfgLabel = doc.createElement("span");
  cfgLabel.className = "aui-settings__label";
  cfgLabel.textContent = labels?.configFile ?? "Global config file";
  const openCfgBtn = doc.createElement("button");
  openCfgBtn.type = "button";
  openCfgBtn.className = "aui-btn aui-btn--ghost aui-settings__reset";
  openCfgBtn.textContent = labels?.openConfigFile ?? "Open";
  openCfgBtn.hidden = !options.onOpenConfigFile;
  openCfgBtn.addEventListener("click", () => {
    options.onOpenConfigFile?.();
  });
  cfgHeader.append(cfgLabel, openCfgBtn);
  const cfgPathCode = doc.createElement("code");
  cfgPathCode.className = "aui-settings__config-path";
  cfgGroup.append(cfgHeader, cfgPathCode);
  generalPane.appendChild(cfgGroup);

  // 2. Agent tabpanel (second tab: Subagent override tier + Runtime & transcript controls)
  const agentPane = doc.createElement("section");
  agentPane.className = "aui-settings__pane";
  agentPane.setAttribute("role", "tabpanel");
  agentPane.setAttribute("aria-labelledby", "aui-settings-tab-agent");
  agentPane.dataset["sectionPane"] = "agent";

  const subagentTierGroup = buildSubagentTierGroup(
    labels?.tierSubagent ?? "Subagent",
  );

  const runtimeGroup = doc.createElement("div");
  runtimeGroup.className = "aui-settings__tier-group";
  runtimeGroup.dataset["scopePane"] = "runtime";

  const runtimeRow = doc.createElement("div");
  runtimeRow.className = "aui-settings__runtime-row";

  const codexRtGroup = doc.createElement("div");
  codexRtGroup.className = "aui-settings__field";
  const codexRtLabel = doc.createElement("span");
  codexRtLabel.className = "aui-settings__label";
  codexRtLabel.textContent = labels?.codexRuntime ?? "Codex runtime";
  const codexRtSelect = createAdaptiveMenuSelect({
    doc,
    mountHost: dialog,
    ariaLabel: codexRtLabel.textContent,
    onSelect(rt) {
      void runMutation(() => options.onChangeGeneral({ codexRuntime: rt }));
    },
  });
  bag.add(codexRtSelect);
  codexRtGroup.append(codexRtLabel, codexRtSelect.root);

  const acpRtGroup = doc.createElement("div");
  acpRtGroup.className = "aui-settings__field";
  const acpRtLabel = doc.createElement("span");
  acpRtLabel.className = "aui-settings__label";
  acpRtLabel.textContent = labels?.acpRuntime ?? "ACP runtime";
  const acpRtSelect = createAdaptiveMenuSelect({
    doc,
    mountHost: dialog,
    ariaLabel: acpRtLabel.textContent,
    onSelect(rt) {
      void runMutation(() => options.onChangeGeneral({ acpRuntime: rt }));
    },
  });
  bag.add(acpRtSelect);
  acpRtGroup.append(acpRtLabel, acpRtSelect.root);

  runtimeRow.append(codexRtGroup, acpRtGroup);

  const retainField = doc.createElement("label");
  retainField.className = "aui-settings__toggle-row";
  const retainCheckbox = doc.createElement("input");
  retainCheckbox.type = "checkbox";
  const retainLabel = doc.createElement("span");
  retainLabel.className = "aui-settings__label";
  retainLabel.textContent =
    labels?.retainTranscripts ?? "Retain session transcripts on disk";
  retainField.append(retainCheckbox, retainLabel);
  bag.listen(retainCheckbox, "change", () => {
    void runMutation(() =>
      options.onChangeGeneral({ retainTranscripts: retainCheckbox.checked }),
    );
  });

  runtimeGroup.append(runtimeRow, retainField);

  agentPane.append(subagentTierGroup.group, runtimeGroup);

  contentColumn.append(generalPane, agentPane);
  body.append(navRail, contentColumn);
  dialog.append(header, body);
  const resolveMountHost = (opener?: HTMLElement | null) =>
    getDialogRoot(opener?.isConnected ? opener : doc, options.overlayParent);
  resolveMountHost().appendChild(dialog);

  const inspectActiveAgentCatalogs = () => {
    if (activeSection !== "agent" || !data || !options.onInspectAgentCatalog) {
      return;
    }
    if (data.subagent.agentId) {
      void options.onInspectAgentCatalog("subagent", data.subagent.agentId);
    }
  };

  const renderSections = () => {
    for (const [id, tab] of tabButtons.entries()) {
      const selected = id === activeSection;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    generalPane.hidden = activeSection !== "general";
    agentPane.hidden = activeSection !== "agent";

    if (!data) return;

    if (data.general.configError && !errorBanner.textContent) {
      setError(data.general.configError);
    }

    subagentTierGroup.sync(
      data.subagent,
      data.agents,
      data.permissionChoices,
      data.globalAgentId,
    );

    retainCheckbox.checked = data.general.retainTranscripts;
    retainCheckbox.disabled = busy;
    codexRtSelect.update(
      data.general.runtimeChoices,
      data.general.codexRuntime,
      busy,
    );
    acpRtSelect.update(
      data.general.runtimeChoices,
      data.general.acpRuntime,
      busy,
    );
    cfgGroup.hidden = !data.general.configPath;
    cfgPathCode.textContent = data.general.configPath ?? "";
  };

  function setSection(next: SettingsSectionId) {
    if (next === activeSection) return;
    subagentTierGroup.closePopovers();
    activeSection = next;
    renderSections();
    inspectActiveAgentCatalogs();
  }

  bag.listen(navRail, "keydown", (event: KeyboardEvent) => {
    if (isComposingKeyEvent(event)) return;
    const ids = sectionDefs.map((s) => s.id);
    const curIdx = ids.indexOf(activeSection);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const nextIdx =
        event.key === "ArrowDown"
          ? (curIdx + 1) % ids.length
          : (curIdx - 1 + ids.length) % ids.length;
      const nextId = ids[nextIdx]!;
      setSection(nextId);
      tabButtons.get(nextId)?.focus();
    }
  });

  const dialogBehavior = mountDialog(dialog, {
    resolveMountHost,
    contentHost: body,
    closeButtons: [closeBtn],
    closeOnBackdrop: true,
    closeOnEscape: false,
    onOpenChange(isOpen) {
      if (!isOpen) {
        subagentTierGroup.closePopovers();
        setError(null);
      } else {
        renderSections();
      }
    },
  });
  bag.add(dialogBehavior);

  bag.listen(dialog, "keydown", (event: KeyboardEvent) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      isComposingKeyEvent(event)
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    dialogBehavior.close("escape");
  });

  renderSections();

  return {
    dialog,
    get isOpen() {
      return dialogBehavior.isOpen;
    },
    get activeSection() {
      return activeSection;
    },
    open(section?: SettingsSectionId, opener?: HTMLElement | null) {
      if (section) {
        activeSection = section;
      }
      renderSections();
      dialogBehavior.open(opener ?? undefined);
      inspectActiveAgentCatalogs();
    },
    close() {
      dialogBehavior.close("programmatic");
    },
    setSection,
    update(nextData: SettingsDialogData) {
      data = nextData;
      renderSections();
    },
    destroy() {
      bag.destroy();
      dialog.remove();
    },
  };
}

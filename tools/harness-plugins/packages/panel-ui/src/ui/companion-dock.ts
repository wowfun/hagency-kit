import {
  DisposeBag,
  getOwnerDocument,
  isComposingKeyEvent,
  type Destroyable,
} from "@pretty-aui/core/dom";
import {
  bindTabsBehavior,
  type TabsBehaviorHandle,
} from "@pretty-aui/core/overlays";
import { createIcon, setButtonIcon, type IconName } from "./icons.js";
import {
  createMenu,
  type MenuEntryDescriptor,
  type MountedMenu,
} from "./menu.js";

export type CompanionDockTabStatus =
  "idle" | "running" | "requires_action" | "attention";

export interface CompanionDockTabDescriptor {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly title?: string;
  readonly icon?: IconName;
  readonly closable?: boolean;
  readonly dirty?: boolean;
  readonly pinned?: boolean;
  readonly status?: CompanionDockTabStatus;
  readonly content: HTMLElement;
}

export interface CompanionDockTabPatch {
  readonly label?: string;
  readonly description?: string;
  readonly title?: string;
  readonly icon?: IconName;
  readonly closable?: boolean;
  readonly dirty?: boolean;
  readonly pinned?: boolean;
  readonly status?: CompanionDockTabStatus;
}

export interface CompanionDockLabels {
  readonly tablistAria?: string;
  readonly addTab?: string;
  readonly closeTab?: (label: string) => string;
  readonly closeDock?: string;
  readonly enterFullscreen?: string;
  readonly exitFullscreen?: string;
  readonly closeAction?: string;
  readonly closeOthersAction?: string;
  readonly closeToRightAction?: string;
  readonly dirtyIndicator?: string;
  readonly pinnedIndicator?: string;
  readonly statusRunning?: string;
  readonly statusRequiresAction?: string;
  readonly statusAttention?: string;
}

export interface MountCompanionDockOptions {
  readonly container: HTMLElement;
  readonly doc?: Document;
  readonly labels?: CompanionDockLabels;
  readonly onActiveTabChange?: (tabId: string | null) => void;
  readonly onRequestAddTab?: () => void;
  readonly onRequestCloseTab?: (tabId: string) => void | Promise<void>;
  readonly onRequestCloseDock?: () => void;
  readonly onRequestToggleFullscreen?: () => void;
  readonly getTabContextMenuItems?: (
    tabId: string,
  ) => readonly MenuEntryDescriptor[];
  readonly onTabContextMenuAction?: (
    tabId: string,
    actionId: string,
  ) => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
}

export interface MountedCompanionDock extends Destroyable {
  readonly root: HTMLElement;
  readonly stripEl: HTMLElement;
  readonly tablistEl: HTMLElement;
  readonly addTabBtn: HTMLButtonElement;
  readonly stripActionsEl: HTMLElement;
  readonly fullscreenBtn: HTMLButtonElement;
  readonly closeDockBtn: HTMLButtonElement;
  readonly panelsEl: HTMLElement;
  upsertTab(
    tab: CompanionDockTabDescriptor,
    options?: { readonly activate?: boolean },
  ): void;
  updateTab(tabId: string, patch: CompanionDockTabPatch): void;
  removeTab(tabId: string): boolean;
  selectTab(tabId: string): void;
  flashActivePane(): void;
  getActiveTabId(): string | null;
  getTabIds(): readonly string[];
  setAddTabVisible(visible: boolean): void;
  setCloseDockLabel(label: string): void;
  setFullscreenState(
    fullscreen: boolean,
    options?: { readonly hidden?: boolean },
  ): void;
}

interface DockTabEntry {
  readonly id: string;
  readonly chipEl: HTMLDivElement;
  readonly tabBtn: HTMLButtonElement;
  readonly iconSlot: HTMLSpanElement;
  readonly labelSpan: HTMLSpanElement;
  readonly descSpan: HTMLSpanElement;
  readonly descBdi: HTMLElement;
  readonly statusDot: HTMLSpanElement;
  readonly tabEndEl: HTMLSpanElement;
  readonly pinBadge: HTMLSpanElement;
  readonly tabActionEl: HTMLSpanElement;
  readonly dirtyDot: HTMLSpanElement;
  readonly closeBtn: HTMLButtonElement;
  readonly panelEl: HTMLDivElement;
  content: HTMLElement;
  label: string;
  description: string;
  title: string;
  icon: IconName | undefined;
  renderedIcon: IconName | undefined | null;
  closable: boolean;
  dirty: boolean;
  pinned: boolean;
  status: CompanionDockTabStatus;
}

const DOCK_FLASH_DURATION_MS = 500;
let dockUidCounter = 0;

export function mountCompanionDock(
  options: MountCompanionDockOptions,
): MountedCompanionDock {
  const doc = options.doc ?? getOwnerDocument(options.container);
  const bag = new DisposeBag();
  const labels = options.labels;
  const uidPrefix = `aui-dock-${++dockUidCounter}`;
  let tabSeq = 0;

  const root = doc.createElement("div");
  root.className = "aui-root aui-dock";

  const stripEl = doc.createElement("div");
  stripEl.className = "aui-dock__strip";

  const tablistEl = doc.createElement("div");
  tablistEl.className = "aui-dock__tablist";
  tablistEl.setAttribute("role", "tablist");
  tablistEl.setAttribute("aria-orientation", "horizontal");
  tablistEl.setAttribute("focusgroup", "tablist nomemory");
  tablistEl.setAttribute("aria-label", labels?.tablistAria ?? "Companion tabs");

  const addTabBtn = doc.createElement("button");
  addTabBtn.type = "button";
  addTabBtn.className =
    "aui-btn aui-btn--ghost aui-btn--quiet-icon aui-dock__add-tab";
  addTabBtn.dataset["dockAction"] = "add-tab";
  const addTabLabel = labels?.addTab ?? "New tab";
  setButtonIcon(addTabBtn, "plus", addTabLabel);
  addTabBtn.title = addTabLabel;
  addTabBtn.hidden = !options.onRequestAddTab;
  bag.listen(addTabBtn, "click", () => {
    options.onRequestAddTab?.();
  });

  const stripFillEl = doc.createElement("div");
  stripFillEl.className = "aui-dock__strip-fill";
  stripFillEl.setAttribute("aria-hidden", "true");

  const stripActionsEl = doc.createElement("div");
  stripActionsEl.className = "aui-dock__strip-actions";

  const fullscreenBtn = doc.createElement("button");
  fullscreenBtn.type = "button";
  fullscreenBtn.className =
    "aui-btn aui-btn--ghost aui-btn--quiet-icon aui-dock__fullscreen";
  fullscreenBtn.dataset["dockAction"] = "toggle-fullscreen";
  fullscreenBtn.setAttribute("aria-pressed", "false");
  const enterFsLabel = labels?.enterFullscreen ?? "Full screen";
  const exitFsLabel = labels?.exitFullscreen ?? "Exit full screen";
  setButtonIcon(fullscreenBtn, "maximize", enterFsLabel);
  fullscreenBtn.title = enterFsLabel;
  fullscreenBtn.hidden = !options.onRequestToggleFullscreen;
  bag.listen(fullscreenBtn, "click", () => {
    options.onRequestToggleFullscreen?.();
  });

  const closeDockBtn = doc.createElement("button");
  closeDockBtn.type = "button";
  closeDockBtn.className =
    "aui-btn aui-btn--ghost aui-btn--quiet-icon aui-dock__close-dock";
  setButtonIcon(closeDockBtn, "close", labels?.closeDock ?? "Close panel");
  closeDockBtn.title = labels?.closeDock ?? "Close panel";
  closeDockBtn.hidden = !options.onRequestCloseDock;
  bag.listen(closeDockBtn, "click", () => {
    options.onRequestCloseDock?.();
  });

  stripActionsEl.append(fullscreenBtn, closeDockBtn);
  stripEl.append(tablistEl, addTabBtn, stripFillEl, stripActionsEl);

  const panelsEl = doc.createElement("div");
  panelsEl.className = "aui-dock__panels";

  root.append(stripEl, panelsEl);
  options.container.appendChild(root);

  const entries = new Map<string, DockTabEntry>();
  const tabOrder: string[] = [];
  let activeTabId: string | null = null;
  let activeMenu: MountedMenu | null = null;
  let flashTimer: ReturnType<typeof setTimeout> | null = null;

  const closeContextMenu = () => {
    const menu = activeMenu;
    activeMenu = null;
    menu?.destroy();
  };
  bag.add(closeContextMenu);

  const clearFlashTimer = () => {
    if (flashTimer !== null) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
  };
  bag.add(clearFlashTimer);

  const syncChipActiveStates = (
    resolvedActiveId: string | null,
    scrollIntoView: boolean,
  ) => {
    activeTabId = resolvedActiveId;
    for (const entry of entries.values()) {
      const isSelected = entry.id === resolvedActiveId;
      entry.chipEl.dataset["active"] = String(isSelected);
      entry.panelEl.dataset["active"] = String(isSelected);
    }
    if (scrollIntoView && resolvedActiveId) {
      entries.get(resolvedActiveId)?.chipEl.scrollIntoView?.({
        block: "nearest",
        inline: "nearest",
      });
    }
  };

  const tabsBehavior: TabsBehaviorHandle = bindTabsBehavior({
    tablist: tablistEl,
    tabs: [],
    panels: [],
    orientation: "horizontal",
    activationMode: "automatic",
    panelHideMode: "hidden",
    onValueChange(nextVal) {
      const resolved = nextVal || null;
      const changed = resolved !== activeTabId;
      syncChipActiveStates(resolved, changed);
      options.onActiveTabChange?.(resolved);
    },
  });
  bag.add(tabsBehavior);

  const syncBehavior = (nextActive?: string) => {
    const orderedTabs: HTMLButtonElement[] = [];
    const orderedPanels: HTMLDivElement[] = [];
    for (const id of tabOrder) {
      const entry = entries.get(id);
      if (!entry) continue;
      orderedTabs.push(entry.tabBtn);
      orderedPanels.push(entry.panelEl);
    }
    const prevActive = activeTabId;
    tabsBehavior.sync(orderedTabs, orderedPanels, nextActive);
    const resolved = tabsBehavior.value || null;
    const changed = resolved !== prevActive;
    syncChipActiveStates(resolved, changed);
    if (changed) {
      options.onActiveTabChange?.(resolved);
    }
  };

  const reportError = (err: unknown) => {
    if (!bag.isDestroyed) {
      options.onError?.(err);
    }
  };

  const requestCloseSingle = (tabId: string): Promise<void> => {
    const entry = entries.get(tabId);
    if (!entry || !entry.closable) return Promise.resolve();
    if (options.onRequestCloseTab) {
      return Promise.resolve(options.onRequestCloseTab(tabId))
        .then(() => {})
        .catch(reportError);
    }
    removeTab(tabId);
    return Promise.resolve();
  };

  const requestCloseBatch = async (ids: readonly string[]) => {
    for (const id of ids) {
      if (bag.isDestroyed) return;
      if (!entries.has(id)) continue;
      await requestCloseSingle(id);
    }
  };

  const openTabContextMenu = (entry: DockTabEntry) => {
    closeContextMenu();
    const index = tabOrder.indexOf(entry.id);
    const otherClosableIds = tabOrder.filter((id) => {
      if (id === entry.id) return false;
      return entries.get(id)?.closable === true;
    });
    const rightClosableIds =
      index >= 0
        ? tabOrder
            .slice(index + 1)
            .filter((id) => entries.get(id)?.closable === true)
        : [];

    const customItems = options.getTabContextMenuItems?.(entry.id) ?? [];
    const menuItems: MenuEntryDescriptor[] = [];
    if (customItems.length > 0) {
      menuItems.push(...customItems, { kind: "separator" });
    }
    menuItems.push(
      {
        id: "close",
        label: labels?.closeAction ?? "Close",
        disabled: !entry.closable,
      },
      {
        id: "close-others",
        label: labels?.closeOthersAction ?? "Close others",
        disabled: otherClosableIds.length === 0,
      },
      {
        id: "close-right",
        label: labels?.closeToRightAction ?? "Close to the right",
        disabled: rightClosableIds.length === 0,
      },
    );

    const menu = createMenu({
      trigger: entry.tabBtn,
      items: menuItems,
      bindTriggerEvents: false,
      onOpenChange(isOpen) {
        if (!isOpen) {
          queueMicrotask(() => {
            if (activeMenu === menu) {
              activeMenu = null;
              menu.destroy();
            }
          });
        }
      },
      onAction(actionId) {
        queueMicrotask(() => {
          if (bag.isDestroyed) return;
          if (actionId === "close") {
            void requestCloseSingle(entry.id);
          } else if (actionId === "close-others") {
            void requestCloseBatch(otherClosableIds);
          } else if (actionId === "close-right") {
            void requestCloseBatch(rightClosableIds);
          } else if (options.onTabContextMenuAction) {
            void Promise.resolve(
              options.onTabContextMenuAction(entry.id, actionId),
            ).catch(reportError);
          }
        });
      },
    });
    activeMenu = menu;
    menu.behavior.open();
  };

  const applyEntryVisuals = (entry: DockTabEntry) => {
    entry.labelSpan.textContent = entry.label;
    if (entry.descBdi.textContent !== entry.description) {
      entry.descBdi.textContent = entry.description;
    }
    entry.descSpan.hidden = !entry.description;
    entry.chipEl.dataset["hasDescription"] = entry.description
      ? "true"
      : "false";
    entry.tabBtn.title = entry.title || entry.label;
    entry.chipEl.dataset["closable"] = String(entry.closable);
    entry.chipEl.dataset["dirty"] = String(entry.dirty);
    entry.chipEl.dataset["pinned"] = String(entry.pinned);
    entry.chipEl.dataset["status"] = entry.status;
    entry.pinBadge.hidden = !entry.pinned;
    entry.dirtyDot.hidden = !entry.dirty;
    entry.tabActionEl.hidden = !entry.closable && !entry.dirty;
    entry.tabEndEl.hidden = !entry.closable && !entry.pinned && !entry.dirty;
    if (entry.status === "idle") {
      entry.statusDot.hidden = true;
      delete entry.statusDot.dataset["status"];
      entry.statusDot.removeAttribute("aria-label");
    } else {
      entry.statusDot.hidden = false;
      entry.statusDot.dataset["status"] = entry.status;
      const statusLabel =
        entry.status === "running"
          ? (labels?.statusRunning ?? "Running")
          : entry.status === "requires_action"
            ? (labels?.statusRequiresAction ?? "Awaiting user")
            : (labels?.statusAttention ?? "Updated");
      entry.statusDot.setAttribute("aria-label", statusLabel);
    }
    entry.closeBtn.hidden = !entry.closable;
    const closeAria = labels?.closeTab
      ? labels.closeTab(entry.label)
      : `Close ${entry.label}`;
    setButtonIcon(entry.closeBtn, "close", closeAria);
    if (entry.renderedIcon !== entry.icon) {
      entry.renderedIcon = entry.icon;
      if (entry.icon) {
        entry.iconSlot.hidden = false;
        entry.iconSlot.replaceChildren(
          createIcon({ doc, name: entry.icon, size: 14 }),
        );
      } else {
        entry.iconSlot.hidden = true;
        entry.iconSlot.replaceChildren();
      }
    }
  };

  const upsertTab = (
    tab: CompanionDockTabDescriptor,
    upsertOptions?: { readonly activate?: boolean },
  ) => {
    const existing = entries.get(tab.id);
    if (existing) {
      updateTab(tab.id, tab);
      if (existing.content !== tab.content) {
        existing.panelEl.replaceChildren(tab.content);
        existing.content = tab.content;
      } else if (tab.content.parentNode !== existing.panelEl) {
        existing.panelEl.appendChild(tab.content);
      }
      if (upsertOptions?.activate) {
        selectTab(tab.id);
      }
      return;
    }

    const seq = ++tabSeq;
    const tabDomId = `${uidPrefix}-tab-${seq}`;
    const panelDomId = `${uidPrefix}-panel-${seq}`;

    const chipEl = doc.createElement("div");
    chipEl.className = "aui-dock__chip";
    chipEl.dataset["tabId"] = tab.id;

    const tabBtn = doc.createElement("button");
    tabBtn.type = "button";
    tabBtn.className = "aui-dock__tab";
    tabBtn.id = tabDomId;
    tabBtn.dataset["value"] = tab.id;
    tabBtn.setAttribute("role", "tab");
    tabBtn.setAttribute("aria-controls", panelDomId);

    const iconSlot = doc.createElement("span");
    iconSlot.className = "aui-dock__tab-icon";
    iconSlot.setAttribute("aria-hidden", "true");

    const labelSpan = doc.createElement("span");
    labelSpan.className = "aui-dock__tab-label";

    const descSpan = doc.createElement("span");
    descSpan.className = "aui-dock__tab-desc";
    descSpan.hidden = true;
    const descBdi = doc.createElement("bdi");
    descSpan.appendChild(descBdi);

    const statusDot = doc.createElement("span");
    statusDot.className = "aui-dock__tab-status";
    statusDot.setAttribute("role", "img");
    statusDot.hidden = true;

    tabBtn.append(iconSlot, labelSpan, descSpan, statusDot);

    const tabEndEl = doc.createElement("span");
    tabEndEl.className = "aui-dock__tab-end";

    const pinBadge = doc.createElement("span");
    pinBadge.className = "aui-dock__tab-pin";
    pinBadge.setAttribute("role", "img");
    pinBadge.setAttribute("aria-label", labels?.pinnedIndicator ?? "Pinned");
    pinBadge.appendChild(createIcon({ doc, name: "pin", size: 13 }));
    pinBadge.hidden = true;

    const tabActionEl = doc.createElement("span");
    tabActionEl.className = "aui-dock__tab-action";

    const dirtyDot = doc.createElement("span");
    dirtyDot.className = "aui-dock__tab-dirty";
    dirtyDot.setAttribute("role", "img");
    dirtyDot.setAttribute(
      "aria-label",
      labels?.dirtyIndicator ?? "Unsaved changes",
    );
    dirtyDot.hidden = true;

    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "aui-btn aui-btn--ghost aui-dock__tab-close";
    closeBtn.tabIndex = -1;
    closeBtn.setAttribute("focusgroup", "none");
    closeBtn.dataset["tabClose"] = tab.id;

    tabActionEl.append(dirtyDot, closeBtn);
    tabEndEl.append(pinBadge, tabActionEl);
    chipEl.append(tabBtn, tabEndEl);

    const panelEl = doc.createElement("div");
    panelEl.className = "aui-dock__panel";
    panelEl.id = panelDomId;
    panelEl.dataset["value"] = tab.id;
    panelEl.setAttribute("role", "tabpanel");
    panelEl.setAttribute("aria-labelledby", tabDomId);
    panelEl.appendChild(tab.content);

    const entry: DockTabEntry = {
      id: tab.id,
      chipEl,
      tabBtn,
      iconSlot,
      labelSpan,
      descSpan,
      descBdi,
      statusDot,
      tabEndEl,
      pinBadge,
      tabActionEl,
      dirtyDot,
      closeBtn,
      panelEl,
      content: tab.content,
      label: tab.label,
      description: tab.description ?? "",
      title: tab.title ?? tab.label,
      icon: tab.icon,
      renderedIcon: null,
      closable: tab.closable !== false,
      dirty: Boolean(tab.dirty),
      pinned: Boolean(tab.pinned),
      status: tab.status ?? "idle",
    };
    applyEntryVisuals(entry);

    closeBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      void requestCloseSingle(entry.id);
    });
    tabBtn.addEventListener("keydown", (event: KeyboardEvent) => {
      if (isComposingKeyEvent(event)) return;
      if (event.key === "Delete" && entry.closable) {
        event.preventDefault();
        event.stopPropagation();
        void requestCloseSingle(entry.id);
        return;
      }
      if (
        event.key === "ContextMenu" ||
        (event.shiftKey && event.key === "F10")
      ) {
        event.preventDefault();
        event.stopPropagation();
        openTabContextMenu(entry);
      }
    });
    chipEl.addEventListener("mousedown", (event: MouseEvent) => {
      if (event.button === 1 && entry.closable) {
        event.preventDefault();
      }
    });
    chipEl.addEventListener("auxclick", (event: MouseEvent) => {
      if (event.button === 1 && entry.closable) {
        event.preventDefault();
        void requestCloseSingle(entry.id);
      }
    });
    chipEl.addEventListener("contextmenu", (event: MouseEvent) => {
      event.preventDefault();
      openTabContextMenu(entry);
    });

    entries.set(tab.id, entry);
    tabOrder.push(tab.id);
    tablistEl.appendChild(chipEl);
    panelsEl.appendChild(panelEl);

    const nextActive =
      upsertOptions?.activate || activeTabId === null ? tab.id : activeTabId;
    syncBehavior(nextActive);
  };

  const updateTab = (tabId: string, patch: CompanionDockTabPatch) => {
    const entry = entries.get(tabId);
    if (!entry) return;
    if (patch.label !== undefined) entry.label = patch.label;
    if (patch.description !== undefined) entry.description = patch.description;
    if (patch.title !== undefined) entry.title = patch.title;
    if (patch.icon !== undefined) entry.icon = patch.icon;
    if (patch.closable !== undefined) entry.closable = patch.closable;
    if (patch.dirty !== undefined) entry.dirty = patch.dirty;
    if (patch.pinned !== undefined) entry.pinned = patch.pinned;
    if (patch.status !== undefined) entry.status = patch.status;
    applyEntryVisuals(entry);
  };

  const removeTab = (tabId: string): boolean => {
    const entry = entries.get(tabId);
    if (!entry) return false;
    closeContextMenu();
    const activeEl = doc.activeElement;
    const heldFocus =
      activeEl !== null &&
      (entry.chipEl.contains(activeEl) || entry.panelEl.contains(activeEl));
    const idx = tabOrder.indexOf(tabId);
    if (idx !== -1) tabOrder.splice(idx, 1);
    entries.delete(tabId);

    entry.chipEl.remove();
    // Detach panel without destroying caller-managed content (callers may park it).
    if (entry.content.parentNode === entry.panelEl) {
      entry.content.remove();
    }
    entry.panelEl.remove();

    let nextActive: string | undefined;
    if (activeTabId === tabId) {
      nextActive =
        tabOrder[idx] ?? (idx > 0 ? tabOrder[idx - 1] : undefined) ?? "";
    } else {
      nextActive = activeTabId ?? "";
    }
    syncBehavior(nextActive);
    if (heldFocus) {
      const nextEntry = activeTabId ? entries.get(activeTabId) : undefined;
      if (nextEntry) {
        nextEntry.tabBtn.focus({ preventScroll: true });
      } else if (!addTabBtn.hidden) {
        addTabBtn.focus({ preventScroll: true });
      } else if (!closeDockBtn.hidden) {
        closeDockBtn.focus({ preventScroll: true });
      }
    }
    return true;
  };

  const selectTab = (tabId: string) => {
    if (!entries.has(tabId)) return;
    const alreadyActive = activeTabId === tabId;
    tabsBehavior.select(tabId);
    if (alreadyActive) {
      syncChipActiveStates(tabId, true);
    }
  };

  const flashActivePane = () => {
    clearFlashTimer();
    delete panelsEl.dataset["flash"];
    panelsEl.style.setProperty(
      "--aui-dock-flash-duration",
      `${DOCK_FLASH_DURATION_MS}ms`,
    );
    panelsEl.dataset["flash"] = "true";
    flashTimer = setTimeout(() => {
      flashTimer = null;
      delete panelsEl.dataset["flash"];
    }, DOCK_FLASH_DURATION_MS);
  };

  return {
    root,
    stripEl,
    tablistEl,
    addTabBtn,
    stripActionsEl,
    fullscreenBtn,
    closeDockBtn,
    panelsEl,
    upsertTab,
    updateTab,
    removeTab,
    selectTab,
    flashActivePane,
    getActiveTabId() {
      return activeTabId;
    },
    getTabIds() {
      return tabOrder.slice();
    },
    setAddTabVisible(visible: boolean) {
      addTabBtn.hidden = !visible || !options.onRequestAddTab;
    },
    setCloseDockLabel(label: string) {
      setButtonIcon(closeDockBtn, "close", label);
      closeDockBtn.title = label;
    },
    setFullscreenState(
      fullscreen: boolean,
      fsOptions?: { readonly hidden?: boolean },
    ) {
      const nextLabel = fullscreen ? exitFsLabel : enterFsLabel;
      setButtonIcon(
        fullscreenBtn,
        fullscreen ? "minimize" : "maximize",
        nextLabel,
      );
      fullscreenBtn.title = nextLabel;
      fullscreenBtn.setAttribute("aria-pressed", String(fullscreen));
      fullscreenBtn.dataset["fullscreen"] = String(fullscreen);
      if (fsOptions?.hidden !== undefined) {
        fullscreenBtn.hidden =
          fsOptions.hidden || !options.onRequestToggleFullscreen;
      }
    },
    destroy() {
      bag.destroy();
      for (const entry of entries.values()) {
        if (entry.content.parentNode === entry.panelEl) {
          entry.content.remove();
        }
      }
      entries.clear();
      tabOrder.length = 0;
      root.remove();
    },
  };
}

export interface CompanionGuideEntry {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly icon?: IconName;
}

export interface MountCompanionGuideOptions {
  readonly container: HTMLElement;
  readonly doc?: Document;
  readonly entries: readonly CompanionGuideEntry[];
  readonly ariaLabel?: string;
  readonly heroIcon?: IconName;
  readonly onSelect: (entryId: string) => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
}

export interface MountedCompanionGuide extends Destroyable {
  readonly root: HTMLElement;
  setEntries(entries: readonly CompanionGuideEntry[]): void;
}

const MAX_DESCRIBED_GUIDE_ENTRIES = 4;

export function mountCompanionGuide(
  options: MountCompanionGuideOptions,
): MountedCompanionGuide {
  const doc = options.doc ?? getOwnerDocument(options.container);
  let destroyed = false;

  const root = doc.createElement("div");
  root.className = "aui-dock-guide";
  root.setAttribute("role", "region");
  root.setAttribute("aria-label", options.ariaLabel ?? "Right panel start");

  const hero = doc.createElement("span");
  hero.className = "aui-dock-guide__hero";
  hero.setAttribute("aria-hidden", "true");
  const heroSvg = createIcon({
    doc,
    name: options.heroIcon ?? "compass",
    size: 56,
  });
  heroSvg.setAttribute("stroke-width", "1.1");
  hero.appendChild(heroSvg);

  const listEl = doc.createElement("div");
  listEl.className = "aui-dock-guide__list";

  root.append(hero, listEl);
  options.container.appendChild(root);

  const renderEntries = (entries: readonly CompanionGuideEntry[]) => {
    const showDescriptions = entries.length <= MAX_DESCRIBED_GUIDE_ENTRIES;
    const frag = doc.createDocumentFragment();
    for (const entry of entries) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "aui-dock-guide__entry";
      btn.dataset["guideEntry"] = entry.id;

      const descText = showDescriptions ? entry.description : undefined;

      const iconWrap = doc.createElement("span");
      iconWrap.className = "aui-dock-guide__entry-icon";
      iconWrap.setAttribute("aria-hidden", "true");
      iconWrap.appendChild(
        createIcon({
          doc,
          name: entry.icon ?? "compass",
          size: descText ? 22 : 20,
        }),
      );

      const textWrap = doc.createElement("span");
      textWrap.className = "aui-dock-guide__entry-text";

      const titleSpan = doc.createElement("span");
      titleSpan.className = "aui-dock-guide__entry-title";
      titleSpan.textContent = entry.title;
      textWrap.appendChild(titleSpan);

      if (descText) {
        const descSpan = doc.createElement("span");
        descSpan.className = "aui-dock-guide__entry-desc";
        descSpan.textContent = descText;
        textWrap.appendChild(descSpan);
      }

      btn.append(iconWrap, textWrap);
      btn.addEventListener("click", () => {
        void Promise.resolve(options.onSelect(entry.id)).catch((err) => {
          if (!destroyed) options.onError?.(err);
        });
      });
      frag.appendChild(btn);
    }
    listEl.replaceChildren(frag);
  };

  renderEntries(options.entries);

  return {
    root,
    setEntries(nextEntries) {
      if (destroyed) return;
      renderEntries(nextEntries);
    },
    destroy() {
      destroyed = true;
      root.remove();
    },
  };
}

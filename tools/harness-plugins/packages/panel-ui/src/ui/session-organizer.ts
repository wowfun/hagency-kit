import {
  DisposeBag,
  getOwnerDocument,
  getOwnerWindow,
  isComposingKeyEvent,
  type Destroyable,
} from "@pretty-aui/core/dom";
import type { SessionPhase } from "@pretty-aui/session/store";
import { copyTextWithFallback } from "./button.js";
import { mountDialog } from "./dialog.js";
import { createIcon, setButtonIcon, type IconName } from "./icons.js";
import {
  createMenu,
  type MenuEntryDescriptor,
  type MountedMenu,
} from "./menu.js";
import { createStateDot, type MountedStateDot } from "./state-dot.js";

export interface SessionOrganizerRow {
  readonly id: string;
  readonly copyId?: string;
  readonly title?: string;
  readonly subtitle?: string;
  readonly groupKey?: string;
  readonly badges?: readonly string[];
  readonly canOpenInSplit?: boolean;
  readonly phase?: SessionPhase;
  readonly pendingInteractionCount?: number;
  readonly updatedAt?: number;
  readonly pinned?: boolean;
  readonly archived?: boolean;
  readonly active?: boolean;
  readonly closable?: boolean;
  readonly deletable?: boolean;
  readonly renamable?: boolean;
  readonly pinnable?: boolean;
  readonly archivable?: boolean;
}

export interface SessionOrganizerGroup {
  readonly key: string;
  readonly label: string;
  readonly fullPath?: string;
  readonly distinguishingSuffix?: string;
  readonly runningCount?: number;
  readonly pendingInteractionCount?: number;
  readonly hasMore?: boolean;
  readonly canCreateSession?: boolean;
  readonly canHideGroup?: boolean;
  readonly rows: readonly SessionOrganizerRow[];
}

export interface SessionOrganizerFilterToggle {
  readonly label: string;
  readonly active: boolean;
  readonly defaultActive?: boolean;
  readonly count?: number;
}

export interface SessionOrganizerNativeRow {
  readonly nativeSessionId: string;
  readonly agentId: string;
  readonly agentLabel?: string;
  readonly title?: string;
  readonly updatedAt?: number;
  readonly cwd?: string;
}

export interface SessionOrganizerData {
  readonly activeId?: string | null;
  readonly activeGroupKey?: string | null;
  readonly activeTitle?: string;
  readonly activeBadges?: readonly string[];
  readonly filterKey?: string;
  readonly readOnly?: boolean;
  readonly hideTrigger?: boolean;
  readonly rows: readonly SessionOrganizerRow[];
  readonly groups?: readonly SessionOrganizerGroup[];
  readonly searchQuery?: string;
  readonly filterToggle?: SessionOrganizerFilterToggle;
  readonly hasMore?: boolean;
  readonly nativeRows?: readonly SessionOrganizerNativeRow[];
  readonly nativeScopeHint?: string;
  readonly nativeHasMore?: boolean;
  readonly includeDeletedNative?: boolean;
}

export interface SessionOrganizerLabels {
  readonly dialogTitle?: string;
  readonly historyButton?: string;
  readonly archivedToggle?: string;
  readonly closeDialog?: string;
  readonly untitledSession?: string;
  readonly renameSession?: string;
  readonly renameTitleAria?: (title: string) => string;
  readonly renameHintTitle?: (title: string) => string;
  readonly save?: string;
  readonly cancel?: string;
  readonly pinSession?: string;
  readonly unpinSession?: string;
  readonly pinnedBadge?: string;
  readonly archiveSession?: string;
  readonly restoreSession?: string;
  readonly closeSession?: string;
  readonly deleteSession?: string;
  readonly confirmDelete?: (title: string) => string;
  readonly confirmDeleteAction?: string;
  readonly rowActionsAria?: (title: string) => string;
  readonly loadMore?: string;
  readonly emptyActive?: string;
  readonly emptyArchived?: string;
  readonly emptySearch?: string;
  readonly awaitingUser?: string;
  readonly pendingInteractions?: (count: number) => string;
  readonly phaseLabel?: (phase: string) => string;
  readonly importHeading?: string;
  readonly importButton?: string;
  readonly emptyImport?: string;
  readonly includeDeletedNative?: string;
  readonly searchPlaceholder?: string;
  readonly workspacesHeading?: string;
  readonly searchToggle?: string;
  readonly clearSearch?: string;
  readonly viewOptions?: string;
  readonly addWorkspace?: string;
  readonly newInGroup?: (label: string) => string;
  readonly hideGroup?: string;
  readonly groupActionsAria?: (label: string) => string;
  readonly openInSplit?: string;
  readonly copySessionId?: string;
  readonly copiedSessionId?: string;
  readonly showMoreInGroup?: string;
  readonly ageNow?: string;
  readonly ageMinute?: (minutes: number) => string;
  readonly ageHour?: (hours: number) => string;
  readonly ageDay?: (days: number) => string;
  readonly ageMonth?: (months: number) => string;
  readonly ageYear?: (years: number) => string;
  readonly actionFailed?: (detail: string) => string;
}

export interface SessionOrganizerUiState {
  readonly dialogOpen: boolean;
  readonly showArchived: boolean;
  readonly activeRenameRowId: string | null;
  readonly inlineIdentityEditing: boolean;
  readonly openMenuRowId: string | null;
  readonly pendingRowIds: ReadonlySet<string>;
  readonly loadingMore: boolean;
  readonly importingNativeKey: string | null;
  readonly bannerError: string | null;
}

export interface MountSessionOrganizerOptions {
  readonly doc?: Document;
  readonly layout?: "dialog" | "tree";
  readonly treeHost?: HTMLElement | null;
  readonly initialGroupWatermark?: number;
  readonly dialogHost?: HTMLElement;
  readonly identityHost: HTMLElement;
  readonly triggerHost?: HTMLElement | null;
  readonly initialData?: SessionOrganizerData;
  readonly readOnly?: boolean;
  readonly hideTrigger?: boolean;
  readonly labels?: SessionOrganizerLabels;
  readonly onOpen?: () => void | Promise<void>;
  readonly onSelect: (id: string) => void | Promise<void>;
  readonly onRename?: (id: string, nextTitle: string) => void | Promise<void>;
  readonly onTogglePin?: (
    id: string,
    nextPinned: boolean,
  ) => void | Promise<void>;
  readonly onToggleArchive?: (
    id: string,
    nextArchived: boolean,
  ) => void | Promise<void>;
  readonly onClose?: (id: string) => void | Promise<void>;
  readonly onDelete?: (id: string, title: string) => void | Promise<void>;
  readonly confirmDelete?: (
    id: string,
    title: string,
  ) => boolean | Promise<boolean>;
  readonly onLoadMore?: () => void | Promise<void>;
  readonly onSearchChange?: (query: string) => void;
  readonly onToggleFilter?: (nextActive: boolean) => void;
  readonly onToggleShowArchived?: (
    showArchived: boolean,
  ) => void | Promise<void>;
  readonly onAddWorkspace?: (
    trigger: HTMLButtonElement,
  ) => void | Promise<void>;
  readonly onNewInGroup?: (groupKey: string) => void | Promise<void>;
  readonly onHideGroup?: (groupKey: string) => void | Promise<void>;
  readonly onLoadMoreGroup?: (groupKey: string) => void | Promise<void>;
  readonly onOpenInSplit?: (id: string) => void | Promise<void>;
  readonly copySessionId?: boolean;
  readonly onCopySessionId?: (
    id: string,
    copiedValue: string,
    copied: boolean,
  ) => void | Promise<void>;
  readonly onImportNative?: (
    nativeRow: SessionOrganizerNativeRow,
  ) => void | Promise<void>;
  readonly onLoadNativeSessions?: () => void | Promise<void>;
  readonly onLoadMoreNativeSessions?: () => void | Promise<void>;
  readonly onToggleIncludeDeletedNative?: (
    includeDeleted: boolean,
  ) => void | Promise<void>;
  readonly onReportError?: (message: string) => void;
}

export interface MountedSessionOrganizer extends Destroyable {
  readonly dialog: HTMLDialogElement;
  readonly trigger: HTMLButtonElement;
  readonly treeRoot: HTMLElement | null;
  update(data: SessionOrganizerData): void;
  open(): void;
  close(): void;
  getState(): SessionOrganizerUiState;
}

function createElement<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = doc.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function formatRelativeAge(
  timestampMs: number,
  labels: SessionOrganizerLabels | undefined,
  nowMs = Date.now(),
): string {
  const minutes = Math.max(0, Math.floor((nowMs - timestampMs) / 60_000));
  if (minutes === 0) return labels?.ageNow ?? "now";
  if (minutes < 60) {
    return labels?.ageMinute ? labels.ageMinute(minutes) : `${minutes}min`;
  }
  if (minutes < 1_440) {
    const hours = Math.floor(minutes / 60);
    return labels?.ageHour ? labels.ageHour(hours) : `${hours}h`;
  }
  const days = Math.floor(minutes / 1_440);
  if (days < 30) {
    return labels?.ageDay ? labels.ageDay(days) : `${days}d`;
  }
  if (days < 365) {
    const months = Math.floor(days / 30);
    return labels?.ageMonth ? labels.ageMonth(months) : `${months}mo`;
  }
  const years = Math.floor(days / 365);
  return labels?.ageYear ? labels.ageYear(years) : `${years}y`;
}

function findSessionRowElement(
  containerEl: HTMLElement,
  rowId: string,
): HTMLElement | undefined {
  for (const el of containerEl.querySelectorAll<HTMLElement>(
    "[data-session-id]",
  )) {
    if (el.dataset["sessionId"] === rowId) return el;
  }
  return undefined;
}

function findGroupToggleElement(
  containerEl: HTMLElement,
  groupKey: string,
): HTMLButtonElement | undefined {
  for (const btn of containerEl.querySelectorAll<HTMLButtonElement>(
    ".aui-organizer__group-toggle",
  )) {
    if (btn.dataset["groupKey"] === groupKey) return btn;
  }
  return undefined;
}

function sortSessionRows(
  rows: readonly SessionOrganizerRow[],
): SessionOrganizerRow[] {
  return rows
    .slice()
    .sort(
      (a, b) =>
        Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
        (b.updatedAt ?? -Number.MAX_VALUE) - (a.updatedAt ?? -Number.MAX_VALUE),
    );
}

export function mountSessionOrganizer(
  options: MountSessionOrganizerOptions,
): MountedSessionOrganizer {
  const doc = options.doc ?? getOwnerDocument(options.identityHost);
  const win = getOwnerWindow(options.identityHost);
  const bag = new DisposeBag();
  const labels = options.labels;
  const baseWatermark = Math.max(1, options.initialGroupWatermark ?? 5);

  const createGhostButton = (
    label: string,
    onClick: () => void,
    icon?: IconName,
  ): HTMLButtonElement => {
    const btn = createElement(doc, "button", "aui-btn aui-btn--ghost");
    btn.type = "button";
    if (icon) setButtonIcon(btn, icon, label);
    else btn.textContent = label;
    btn.addEventListener("click", onClick);
    return btn;
  };

  // Transient UI state machine
  let data: SessionOrganizerData = options.initialData ?? { rows: [] };
  let readOnly = Boolean(options.readOnly ?? data.readOnly);
  let hideTrigger = Boolean(options.hideTrigger ?? data.hideTrigger);
  let showArchived = false;
  let searchDraft = data.searchQuery ?? "";
  let activeRenameRowId: string | null = null;
  let renameDraftText = "";
  let inlineIdentityEditing = false;
  let openMenuRowId: string | null = null;
  let openMenuSurface: "dialog" | "tree" | null = null;
  let openMenuStructuralSig: string | null = null;
  let activeMenu: MountedMenu | null = null;
  let deferredRenderOnMenuClose = false;
  let lastFilterKey: string | undefined = data.filterKey;
  const pendingRowIds = new Set<string>();
  const collapsedGroupKeys = new Set<string>();
  const groupWatermarks = new Map<string, number>();
  const loadingGroupKeys = new Set<string>();
  let loadingMore = false;
  let loadingMoreNative = false;
  let loadMoreNativeOpSeq = 0;
  let activeLoadMoreNativeOpId = 0;
  let importingNativeKey: string | null = null;
  let importOpSeq = 0;
  let activeImportOpId = 0;
  let activeImportSurface: "dialog" | "tree" | null = null;
  let bannerError: string | null = null;
  let ageTimer: ReturnType<typeof setInterval> | null = null;
  let openGeneration = 0;
  let confirmDialogEl: HTMLDialogElement | null = null;
  let confirmDialogBehavior: ReturnType<typeof mountDialog> | null = null;
  let confirmMessageEl: HTMLParagraphElement | null = null;
  let pendingConfirmSurface: "dialog" | "tree" | null = null;
  let pendingConfirmResolve: ((confirmed: boolean) => void) | null = null;

  const settlePendingConfirm = (confirmed: boolean) => {
    const resolve = pendingConfirmResolve;
    pendingConfirmResolve = null;
    pendingConfirmSurface = null;
    resolve?.(confirmed);
  };

  const hasTreeSurface = Boolean(options.treeHost || options.layout === "tree");

  // Identity header host (`slots.sessionIdentity`)
  const identityHost = options.identityHost;
  identityHost.classList.add("aui-organizer-identity");
  const titleButton = createElement(
    doc,
    "button",
    "aui-organizer-identity__title",
  );
  titleButton.type = "button";
  const staticTitle = createElement(
    doc,
    "span",
    "aui-organizer-identity__static",
  );
  const badgesHost = createElement(
    doc,
    "span",
    "aui-organizer-identity__badges",
  );

  // Trigger button (`slots.beforeNewSession`)
  const trigger: HTMLButtonElement =
    options.triggerHost instanceof win.HTMLButtonElement
      ? options.triggerHost
      : createElement(doc, "button", "aui-btn aui-btn--ghost");
  trigger.type = "button";
  trigger.classList.add("aui-btn", "aui-btn--ghost");
  setButtonIcon(trigger, "history", labels?.historyButton ?? "Session history");
  trigger.setAttribute("aria-haspopup", "dialog");
  trigger.hidden = hideTrigger;
  if (options.triggerHost && options.triggerHost !== trigger) {
    options.triggerHost.replaceChildren(trigger);
  }

  // Modal dialog
  const dialog = createElement(doc, "dialog", "aui-organizer");
  dialog.setAttribute("closedby", "any");
  const header = createElement(doc, "header", "aui-dialog__header");
  const heading = createElement(
    doc,
    "h2",
    "aui-dialog__title",
    labels?.dialogTitle ?? "Sessions",
  );
  const headerControls = createElement(doc, "div", "aui-session__controls");
  const dialogFilterToggle = createGhostButton(
    "Filter",
    () => {
      if (!data.filterToggle || !options.onToggleFilter) return;
      options.onToggleFilter(!data.filterToggle.active);
    },
    "sliders",
  );
  dialogFilterToggle.dataset["dialogAction"] = "filter-toggle";
  dialogFilterToggle.hidden = true;
  const archivedToggle = createGhostButton(
    labels?.archivedToggle ?? "Archived",
    () => {
      showArchived = !showArchived;
      activeRenameRowId = null;
      closeRowMenu();
      if (options.onToggleShowArchived) {
        void Promise.resolve(options.onToggleShowArchived(showArchived)).catch(
          (err: unknown) => {
            if (!bag.isDestroyed) reportActionError(err);
          },
        );
      }
      renderActiveSurfaces();
    },
    "archive",
  );
  const closeBtn = createElement(doc, "button", "aui-btn aui-btn--ghost");
  closeBtn.type = "button";
  setButtonIcon(closeBtn, "close", labels?.closeDialog ?? "Close");
  closeBtn.autofocus = true;
  headerControls.append(dialogFilterToggle, archivedToggle, closeBtn);
  header.append(heading, headerControls);

  const errorBanner = createElement(doc, "div", "aui-banner");
  errorBanner.dataset["tone"] = "error";
  errorBanner.setAttribute("role", "alert");
  errorBanner.hidden = true;

  const body = createElement(
    doc,
    "div",
    "aui-dialog__body aui-organizer__body",
  );
  const rowsHost = createElement(doc, "div", "aui-organizer__list");
  const loadMoreBtn = createGhostButton(
    labels?.loadMore ?? "Load more",
    () => {
      if (loadingMore || !options.onLoadMore) return;
      const ticket = openGeneration;
      loadingMore = true;
      setBannerError(null);
      syncFooterControls();
      void Promise.resolve(options.onLoadMore())
        .catch((err: unknown) => {
          if (ticket === openGeneration && !bag.isDestroyed) {
            reportActionError(err);
          }
        })
        .finally(() => {
          if (!bag.isDestroyed) {
            loadingMore = false;
            syncFooterControls();
          }
        });
    },
    "chevron-down",
  );
  loadMoreBtn.classList.add("aui-organizer__more");

  const buildImportDisclosure = (): {
    readonly detailsEl: HTMLDetailsElement;
    readonly listEl: HTMLElement;
    readonly deletedCheckbox: HTMLInputElement | null;
  } => {
    const detailsEl = createElement(doc, "details", "aui-organizer__import");
    const summaryEl = createElement(
      doc,
      "summary",
      "aui-organizer__import-summary",
      labels?.importHeading ?? "Import existing CLI sessions",
    );
    detailsEl.appendChild(summaryEl);

    let deletedCheckbox: HTMLInputElement | null = null;
    if (options.onToggleIncludeDeletedNative) {
      const toggleRow = createElement(
        doc,
        "label",
        "aui-organizer__import-deleted",
      );
      deletedCheckbox = createElement(doc, "input");
      deletedCheckbox.type = "checkbox";
      deletedCheckbox.checked = Boolean(data.includeDeletedNative);
      const caption = createElement(
        doc,
        "span",
        undefined,
        labels?.includeDeletedNative ?? "Include deleted native records",
      );
      toggleRow.append(deletedCheckbox, caption);
      bag.listen(deletedCheckbox, "change", () => {
        const nextChecked = Boolean(deletedCheckbox?.checked);
        void Promise.resolve(
          options.onToggleIncludeDeletedNative?.(nextChecked),
        ).catch((err: unknown) => {
          if (!bag.isDestroyed) reportActionError(err);
        });
      });
      detailsEl.appendChild(toggleRow);
    }

    const listEl = createElement(doc, "div", "aui-organizer__import-list");
    detailsEl.appendChild(listEl);
    detailsEl.hidden = !options.onImportNative;
    bag.listen(detailsEl, "toggle", () => {
      if (detailsEl.open && options.onLoadNativeSessions) {
        const ticket = openGeneration;
        void Promise.resolve(options.onLoadNativeSessions()).catch(
          (err: unknown) => {
            if (ticket === openGeneration && !bag.isDestroyed) {
              reportActionError(err);
            }
          },
        );
      }
    });
    return { detailsEl, listEl, deletedCheckbox };
  };

  const dialogImport = buildImportDisclosure();
  body.append(errorBanner, rowsHost, loadMoreBtn, dialogImport.detailsEl);
  dialog.append(header, body);
  const hostRoot = options.dialogHost ?? doc.body;
  const liveStatusEl = createElement(doc, "span", "aui-sr-only");
  liveStatusEl.setAttribute("role", "status");
  liveStatusEl.setAttribute("aria-live", "polite");
  hostRoot.append(dialog, liveStatusEl);

  // Optional persistent left-rail workspace-grouped tree surface (`layout: "tree"` / `treeHost`)
  let treeRoot: HTMLElement | null = null;
  let treeHeader: HTMLElement | null = null;
  let treeHeadingEl: HTMLElement | null = null;
  let treeHeaderActions: HTMLElement | null = null;
  let treeSearchToggleBtn: HTMLButtonElement | null = null;
  let treeViewOptionsBtn: HTMLButtonElement | null = null;
  let treeAddWorkspaceBtn: HTMLButtonElement | null = null;
  let treeSearchBox: HTMLElement | null = null;
  let treeSearchInput: HTMLInputElement | null = null;
  let treeSearchExpanded = Boolean(searchDraft.trim());
  let treeErrorBanner: HTMLElement | null = null;
  let treeGroupsHost: HTMLElement | null = null;
  let treeImport: ReturnType<typeof buildImportDisclosure> | null = null;

  const syncTreeHeaderChrome = () => {
    if (!treeHeader) return;
    treeHeader.dataset["searchOpen"] = String(treeSearchExpanded);
    if (treeHeadingEl) treeHeadingEl.hidden = treeSearchExpanded;
    if (treeHeaderActions) treeHeaderActions.hidden = treeSearchExpanded;
    if (treeSearchBox) treeSearchBox.hidden = !treeSearchExpanded;
    if (treeSearchToggleBtn) {
      treeSearchToggleBtn.setAttribute(
        "aria-expanded",
        String(treeSearchExpanded),
      );
    }
  };

  const setTreeSearchExpanded = (
    nextOpen: boolean,
    focusTarget?: "input" | "toggle",
  ) => {
    treeSearchExpanded = nextOpen;
    syncTreeHeaderChrome();
    if (focusTarget === "input") {
      treeSearchInput?.focus({ preventScroll: true });
    } else if (focusTarget === "toggle") {
      treeSearchToggleBtn?.focus({ preventScroll: true });
    }
  };

  const getTreeFallbackControl = (): HTMLElement | null =>
    treeSearchExpanded ? treeSearchInput : treeViewOptionsBtn;

  if (hasTreeSurface) {
    treeRoot = createElement(doc, "div", "aui-organizer-tree");
    treeHeader = createElement(doc, "div", "aui-organizer-tree__header");
    treeHeadingEl = createElement(
      doc,
      "span",
      "aui-organizer-tree__heading",
      labels?.workspacesHeading ?? "Workspaces",
    );

    treeHeaderActions = createElement(
      doc,
      "div",
      "aui-organizer-tree__header-actions",
    );
    treeSearchToggleBtn = createGhostButton(
      labels?.searchToggle ?? "Search sessions",
      () => {
        closeRowMenu();
        setTreeSearchExpanded(true, "input");
      },
      "search",
    );
    treeSearchToggleBtn.dataset["treeAction"] = "search";

    treeViewOptionsBtn = createGhostButton(
      labels?.viewOptions ?? "View options",
      () => {
        if (activeMenu?.behavior.isOpen && openMenuRowId === "view-options") {
          activeMenu.behavior.close("trigger-toggle");
          closeRowMenu();
          return;
        }
        closeRowMenu();
        const viewItems: MenuEntryDescriptor[] = [];
        if (data.filterToggle && options.onToggleFilter) {
          const ft = data.filterToggle;
          const ftLabel =
            ft.count && ft.count > 0 ? `${ft.label} (${ft.count})` : ft.label;
          viewItems.push({
            id: "filter-toggle",
            label: ftLabel,
            checked: Boolean(ft.active),
          });
        }
        viewItems.push({
          id: "archived",
          label: labels?.archivedToggle ?? "Archived",
          checked: showArchived,
        });
        openMenuRowId = "view-options";
        activeMenu = createMenu({
          trigger: treeViewOptionsBtn!,
          items: viewItems,
          align: "end",
          onOpenChange(isOpen) {
            if (!isOpen && openMenuRowId === "view-options") {
              openMenuRowId = null;
              if (deferredRenderOnMenuClose) {
                deferredRenderOnMenuClose = false;
                renderActiveSurfaces();
              }
            }
          },
          onAction(actionId) {
            queueMicrotask(() => {
              if (bag.isDestroyed) return;
              if (actionId === "filter-toggle") {
                if (!data.filterToggle || !options.onToggleFilter) return;
                options.onToggleFilter(!data.filterToggle.active);
              } else if (actionId === "archived") {
                showArchived = !showArchived;
                activeRenameRowId = null;
                closeRowMenu();
                if (options.onToggleShowArchived) {
                  void Promise.resolve(
                    options.onToggleShowArchived(showArchived),
                  ).catch((err: unknown) => {
                    if (!bag.isDestroyed) reportActionError(err);
                  });
                }
                renderActiveSurfaces();
              }
            });
          },
        });
        activeMenu.behavior.open();
      },
      "sliders",
    );
    treeViewOptionsBtn.dataset["treeAction"] = "view-options";
    treeViewOptionsBtn.setAttribute("aria-haspopup", "menu");

    treeAddWorkspaceBtn = createGhostButton(
      labels?.addWorkspace ?? "Add workspace",
      () => {
        if (!options.onAddWorkspace || !treeAddWorkspaceBtn) return;
        closeRowMenu();
        void Promise.resolve(options.onAddWorkspace(treeAddWorkspaceBtn)).catch(
          (err: unknown) => {
            if (!bag.isDestroyed) reportActionError(err);
          },
        );
      },
      "folder-plus",
    );
    treeAddWorkspaceBtn.dataset["treeAction"] = "add-workspace";
    treeAddWorkspaceBtn.hidden = !options.onAddWorkspace;

    treeHeaderActions.append(
      treeSearchToggleBtn,
      treeViewOptionsBtn,
      treeAddWorkspaceBtn,
    );

    treeSearchBox = createElement(doc, "div", "aui-organizer-tree__search-box");
    const searchGlyph = createIcon({ doc, name: "search", size: 13 });
    treeSearchInput = createElement(
      doc,
      "input",
      "aui-input aui-organizer-tree__search",
    );
    treeSearchInput.type = "text";
    treeSearchInput.dataset["auiFocusSuppress"] = "true";
    const searchLabel = labels?.searchPlaceholder ?? "Search sessions";
    treeSearchInput.placeholder = searchLabel;
    treeSearchInput.setAttribute("aria-label", searchLabel);
    treeSearchInput.value = searchDraft;

    const clearAndCollapseTreeSearch = () => {
      const hadDraft = searchDraft.length > 0;
      searchDraft = "";
      if (treeSearchInput) treeSearchInput.value = "";
      setTreeSearchExpanded(false, "toggle");
      if (hadDraft) {
        options.onSearchChange?.("");
        renderTreeRows();
      }
    };

    const treeSearchClearBtn = createGhostButton(
      labels?.clearSearch ?? "Clear search",
      clearAndCollapseTreeSearch,
      "close",
    );
    treeSearchClearBtn.classList.add("aui-organizer-tree__search-clear");
    treeSearchClearBtn.dataset["treeAction"] = "clear-search";

    bag.listen(treeSearchInput, "input", () => {
      searchDraft = treeSearchInput?.value ?? "";
      options.onSearchChange?.(searchDraft);
      renderTreeRows();
    });
    bag.listen(treeSearchInput, "keydown", (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isComposingKeyEvent(event)) {
        event.preventDefault();
        event.stopPropagation();
        clearAndCollapseTreeSearch();
      }
    });
    bag.listen(doc, "pointerdown", (event: PointerEvent) => {
      if (
        !treeSearchExpanded ||
        searchDraft.trim().length > 0 ||
        !(event.target instanceof Node) ||
        treeHeader?.contains(event.target)
      ) {
        return;
      }
      setTreeSearchExpanded(false);
    });

    treeSearchBox.append(searchGlyph, treeSearchInput, treeSearchClearBtn);
    treeHeader.append(treeHeadingEl, treeHeaderActions, treeSearchBox);
    syncTreeHeaderChrome();

    treeErrorBanner = createElement(doc, "div", "aui-banner");
    treeErrorBanner.dataset["tone"] = "error";
    treeErrorBanner.setAttribute("role", "alert");
    treeErrorBanner.hidden = true;

    treeGroupsHost = createElement(doc, "div", "aui-organizer-tree__groups");
    treeGroupsHost.setAttribute("role", "list");

    treeImport = buildImportDisclosure();
    treeRoot.append(
      treeHeader,
      treeErrorBanner,
      treeGroupsHost,
      treeImport.detailsEl,
    );
    if (options.treeHost) {
      options.treeHost.appendChild(treeRoot);
    }

    bag.listen(treeGroupsHost, "keydown", (event: KeyboardEvent) => {
      if (isComposingKeyEvent(event)) return;
      const winTarget = event.target as HTMLElement | null;
      if (winTarget?.tagName === "INPUT") return;
      if (!treeGroupsHost) return;

      if (event.key === "Escape" && activeMenu?.behavior.isOpen) {
        event.preventDefault();
        event.stopPropagation();
        activeMenu.behavior.close("escape");
        closeRowMenu();
        return;
      }

      const navStops = Array.from(
        treeGroupsHost.querySelectorAll<HTMLButtonElement>(
          ".aui-organizer__group-toggle, .aui-organizer__row-select, .aui-organizer-tree__more",
        ),
      ).filter((el) => !el.disabled && !el.closest("[hidden]"));
      if (navStops.length === 0) return;

      const curIdx = navStops.indexOf(doc.activeElement as HTMLButtonElement);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const nextIdx =
          event.key === "ArrowDown"
            ? curIdx + 1
            : (curIdx < 0 ? navStops.length : curIdx) - 1;
        navStops[(nextIdx + navStops.length) % navStops.length]?.focus();
        return;
      }
      if (event.key === "Home") {
        event.preventDefault();
        navStops[0]?.focus();
        return;
      }
      if (event.key === "End") {
        event.preventDefault();
        navStops[navStops.length - 1]?.focus();
        return;
      }
      const activeToggle = (
        doc.activeElement as HTMLElement | null
      )?.closest<HTMLButtonElement>(".aui-organizer__group-toggle");
      if (activeToggle) {
        const groupKey = activeToggle.dataset["groupKey"];
        if (!groupKey) return;
        const isCollapsed = collapsedGroupKeys.has(groupKey);
        if (event.key === "ArrowLeft" && !isCollapsed) {
          event.preventDefault();
          collapsedGroupKeys.add(groupKey);
          renderTreeRows();
          findGroupToggleElement(treeGroupsHost, groupKey)?.focus({
            preventScroll: true,
          });
        } else if (event.key === "ArrowRight" && isCollapsed) {
          event.preventDefault();
          collapsedGroupKeys.delete(groupKey);
          renderTreeRows();
          findGroupToggleElement(treeGroupsHost, groupKey)?.focus({
            preventScroll: true,
          });
        }
      }
    });
  }

  const closeRowMenu = () => {
    deferredRenderOnMenuClose = false;
    const menu = activeMenu;
    activeMenu = null;
    openMenuRowId = null;
    openMenuSurface = null;
    openMenuStructuralSig = null;
    menu?.destroy();
  };

  const setBannerError = (message: string | null) => {
    bannerError = message;
    errorBanner.hidden = !message;
    errorBanner.textContent = message ?? "";
    if (treeErrorBanner) {
      treeErrorBanner.hidden = !message || Boolean(options.onReportError);
      treeErrorBanner.textContent = message ?? "";
    }
  };

  const reportActionError = (err: unknown) => {
    const detail =
      err instanceof Error && err.message ? err.message : String(err);
    const formatted = labels?.actionFailed
      ? labels.actionFailed(detail)
      : `Session action failed: ${detail}`;
    if (dialogBehavior.isOpen || !options.onReportError) {
      setBannerError(formatted);
    } else {
      options.onReportError(formatted);
    }
  };

  const clearAgeTimer = () => {
    if (ageTimer !== null) {
      clearInterval(ageTimer);
      ageTimer = null;
    }
  };

  const refreshVisibleRelativeTimes = () => {
    if (doc.hidden) return;
    const hosts: HTMLElement[] = [];
    if (dialogBehavior.isOpen) hosts.push(rowsHost);
    if (treeGroupsHost && !treeRoot?.closest("[hidden]")) {
      hosts.push(treeGroupsHost);
    }
    for (const host of hosts) {
      for (const time of host.querySelectorAll("time")) {
        const parsed = Date.parse(time.dateTime);
        if (Number.isFinite(parsed)) {
          const nextText = formatRelativeAge(parsed, labels);
          if (time.textContent !== nextText) {
            time.textContent = nextText;
          }
        }
      }
    }
  };

  const dialogBehavior = mountDialog(dialog, {
    contentHost: body,
    triggers: [trigger],
    closeButtons: [closeBtn],
    closeOnBackdrop: true,
    closeOnEscape: false,
    onOpenChange(isOpen) {
      openGeneration += 1;
      if (isOpen) {
        if (inlineIdentityEditing) {
          inlineIdentityEditing = false;
          syncIdentity();
        }
        showArchived = false;
        activeRenameRowId = null;
        setBannerError(null);
        renderDialogRows();
        if (ageTimer === null) {
          ageTimer = setInterval(refreshVisibleRelativeTimes, 60_000);
        }
        if (options.onOpen) {
          const ticket = openGeneration;
          void Promise.resolve(options.onOpen()).catch((err: unknown) => {
            if (ticket === openGeneration && !bag.isDestroyed) {
              reportActionError(err);
            }
          });
        }
      } else {
        if (!treeRoot) clearAgeTimer();
        activeRenameRowId = null;
        loadingMore = false;
        if (activeImportSurface === "dialog") {
          importOpSeq += 1;
          activeImportOpId = 0;
          importingNativeKey = null;
          activeImportSurface = null;
        }
        closeRowMenu();
        if (
          pendingConfirmSurface === "dialog" &&
          confirmDialogBehavior?.isOpen
        ) {
          confirmDialogBehavior.close("programmatic");
        }
        if (treeRoot) renderTreeRows();
      }
    },
  });
  bag.add(dialogBehavior);

  const promptBuiltInDeleteConfirm = (
    promptMessage: string,
    opener: HTMLElement | null,
    surface: "dialog" | "tree",
  ): Promise<boolean> => {
    if (bag.isDestroyed) return Promise.resolve(false);
    if (pendingConfirmResolve) {
      settlePendingConfirm(false);
    }
    if (!confirmDialogEl || !confirmDialogBehavior || !confirmMessageEl) {
      confirmDialogEl = createElement(doc, "dialog", "aui-organizer-confirm");
      confirmDialogEl.setAttribute("closedby", "any");
      const confirmHeader = createElement(doc, "header", "aui-dialog__header");
      const confirmHeading = createElement(
        doc,
        "h2",
        "aui-dialog__title",
        labels?.deleteSession ?? "Delete session",
      );
      confirmHeader.appendChild(confirmHeading);

      const confirmBody = createElement(
        doc,
        "div",
        "aui-dialog__body aui-organizer__confirm-body",
      );
      confirmMessageEl = createElement(doc, "p", "aui-organizer__confirm-text");
      const confirmActions = createElement(
        doc,
        "div",
        "aui-organizer__confirm-actions",
      );
      const confirmCancelBtn = createElement(
        doc,
        "button",
        "aui-btn",
        labels?.cancel ?? "Cancel",
      );
      confirmCancelBtn.type = "button";
      confirmCancelBtn.autofocus = true;
      confirmCancelBtn.dataset["confirmAction"] = "cancel";

      const confirmDeleteBtn = createElement(
        doc,
        "button",
        "aui-btn aui-btn--danger",
        labels?.confirmDeleteAction ?? "Delete",
      );
      confirmDeleteBtn.type = "button";
      confirmDeleteBtn.dataset["confirmAction"] = "delete";
      bag.listen(confirmDeleteBtn, "click", () => {
        const resolve = pendingConfirmResolve;
        pendingConfirmResolve = null;
        pendingConfirmSurface = null;
        confirmDialogBehavior?.close("selection");
        resolve?.(true);
      });

      confirmActions.append(confirmCancelBtn, confirmDeleteBtn);
      confirmBody.append(confirmMessageEl, confirmActions);
      confirmDialogEl.append(confirmHeader, confirmBody);
      (options.dialogHost ?? doc.body).appendChild(confirmDialogEl);

      confirmDialogBehavior = mountDialog(confirmDialogEl, {
        contentHost: confirmBody,
        closeButtons: [confirmCancelBtn],
        closeOnBackdrop: true,
        closeOnEscape: true,
        initialFocus: confirmCancelBtn,
        onOpenChange(isOpen) {
          if (!isOpen) {
            settlePendingConfirm(false);
          }
        },
      });
      bag.add(confirmDialogBehavior);
    } else if (confirmDialogBehavior.isOpen) {
      confirmDialogBehavior.close("programmatic");
    }

    confirmMessageEl.textContent = promptMessage;
    return new Promise<boolean>((resolve) => {
      pendingConfirmSurface = surface;
      pendingConfirmResolve = resolve;
      confirmDialogBehavior!.open(opener);
    });
  };

  bag.listen(dialog, "keydown", (event: KeyboardEvent) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      isComposingKeyEvent(event)
    ) {
      return;
    }
    if (activeMenu?.behavior.isOpen) {
      event.preventDefault();
      event.stopPropagation();
      activeMenu.behavior.close("escape");
      closeRowMenu();
      return;
    }
    if (activeRenameRowId !== null) {
      event.preventDefault();
      event.stopPropagation();
      const restoredId = activeRenameRowId;
      activeRenameRowId = null;
      renderDialogRows();
      focusRowControl(restoredId, rowsHost, archivedToggle);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    dialogBehavior.close("escape");
  });

  const buildInlineEditForm = (
    initialValue: string,
    onSubmitTitle: (nextTitle: string, form: HTMLFormElement) => void,
    onCancelEdit: () => void,
  ): HTMLFormElement => {
    const form = createElement(doc, "form", "aui-organizer__rename-form");
    form.dataset["open"] = "true";
    const input = createElement(doc, "input", "aui-input");
    input.type = "text";
    input.maxLength = 256;
    input.value = initialValue;
    input.setAttribute("aria-label", labels?.renameSession ?? "Rename session");
    const submitBtn = createElement(doc, "button", "aui-btn aui-btn--ghost");
    submitBtn.type = "submit";
    setButtonIcon(submitBtn, "check", labels?.save ?? "Save");
    const cancelBtn = createGhostButton(
      labels?.cancel ?? "Cancel",
      onCancelEdit,
      "close",
    );
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!form.inert) onSubmitTitle(input.value.trim(), form);
    });
    form.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !isComposingKeyEvent(event)) {
        event.preventDefault();
        event.stopPropagation();
        onCancelEdit();
      }
    });
    form.append(input, submitBtn, cancelBtn);
    return form;
  };

  const collectAllKnownRows = (): SessionOrganizerRow[] => {
    const seen = new Set<string>();
    const out: SessionOrganizerRow[] = [];
    for (const row of data.rows) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        out.push(row);
      }
    }
    for (const group of data.groups ?? []) {
      for (const row of group.rows) {
        if (!seen.has(row.id)) {
          seen.add(row.id);
          out.push(row);
        }
      }
    }
    return out;
  };

  const resolveActiveRow = (): SessionOrganizerRow | undefined => {
    const allRows = collectAllKnownRows();
    if (data.activeId) {
      const byId = allRows.find((r) => r.id === data.activeId);
      if (byId) return byId;
    }
    return allRows.find((r) => r.active);
  };

  const resolveDisplayTitle = (row?: SessionOrganizerRow): string => {
    const candidate =
      row?.title?.trim() ||
      (row && row.id === data.activeId ? data.activeTitle?.trim() : "") ||
      data.activeTitle?.trim();
    return candidate || (labels?.untitledSession ?? "Untitled session");
  };

  const syncIdentity = () => {
    if (inlineIdentityEditing) return;
    const activeRow = resolveActiveRow();
    const activeId = data.activeId ?? activeRow?.id ?? "";
    identityHost.dataset["sessionId"] = activeId;
    const displayTitle = resolveDisplayTitle(activeRow);

    badgesHost.replaceChildren(
      ...(data.activeBadges ?? []).map((b) =>
        createElement(doc, "span", "aui-badge", b),
      ),
    );
    badgesHost.hidden = !(data.activeBadges && data.activeBadges.length > 0);

    const canEditIdentity =
      !readOnly &&
      Boolean(options.onRename) &&
      Boolean(activeId) &&
      activeRow?.renamable !== false;

    if (!canEditIdentity) {
      staticTitle.textContent = displayTitle;
      staticTitle.title = displayTitle;
      identityHost.replaceChildren(
        staticTitle,
        ...(badgesHost.hidden ? [] : [badgesHost]),
      );
      return;
    }

    if (titleButton.textContent !== displayTitle) {
      titleButton.textContent = displayTitle;
      const aria = labels?.renameTitleAria
        ? labels.renameTitleAria(displayTitle)
        : `Rename ${displayTitle}`;
      const hint = labels?.renameHintTitle
        ? labels.renameHintTitle(displayTitle)
        : `${displayTitle} — double-click to rename`;
      titleButton.setAttribute("aria-label", aria);
      titleButton.title = hint;
    }
    titleButton.disabled = !activeId;
    identityHost.replaceChildren(
      titleButton,
      ...(badgesHost.hidden ? [] : [badgesHost]),
    );
  };

  const beginIdentityEdit = () => {
    if (readOnly || !options.onRename || inlineIdentityEditing) return;
    const activeRow = resolveActiveRow();
    const activeId = data.activeId ?? activeRow?.id;
    if (!activeId || activeRow?.renamable === false) return;

    inlineIdentityEditing = true;
    const currentRaw =
      activeRow?.title?.trim() || data.activeTitle?.trim() || "";
    const finishIdentityEdit = () => {
      inlineIdentityEditing = false;
      syncIdentity();
      if (titleButton.isConnected) titleButton.focus({ preventScroll: true });
    };
    const form = buildInlineEditForm(
      currentRaw,
      (nextTitle, formEl) => {
        formEl.inert = true;
        void Promise.resolve(options.onRename!(activeId, nextTitle))
          .then(() => {
            if (!bag.isDestroyed) finishIdentityEdit();
          })
          .catch((err: unknown) => {
            formEl.inert = false;
            if (!bag.isDestroyed) {
              reportActionError(err);
              formEl.querySelector("input")?.focus();
            }
          });
      },
      finishIdentityEdit,
    );
    identityHost.replaceChildren(form);
    const input = form.querySelector("input");
    input?.focus();
    input?.select();
  };

  bag.listen(titleButton, "dblclick", beginIdentityEdit);
  bag.listen(titleButton, "click", (event: MouseEvent) => {
    if (event.detail === 0) beginIdentityEdit();
  });
  bag.listen(titleButton, "keydown", (event: KeyboardEvent) => {
    if (event.key === "F2") {
      event.preventDefault();
      beginIdentityEdit();
    }
  });

  const focusRowControl = (
    rowId: string,
    containerEl: HTMLElement,
    fallbackEl: HTMLElement | null,
  ) => {
    const rowEl = findSessionRowElement(containerEl, rowId);
    const target =
      rowEl?.querySelector<HTMLElement>("form input") ??
      rowEl?.querySelector<HTMLElement>('[aria-haspopup="menu"]') ??
      rowEl?.querySelector<HTMLElement>(".aui-organizer__row-select") ??
      containerEl.querySelector<HTMLElement>(".aui-organizer__row-select");
    (target ?? fallbackEl)?.focus({ preventScroll: true });
  };

  const syncRowPendingDom = (rowId: string) => {
    const isPending = pendingRowIds.has(rowId);
    const targets: HTMLElement[] = [];
    for (const host of [rowsHost, treeGroupsHost]) {
      if (!host) continue;
      const found = findSessionRowElement(host, rowId);
      if (found) targets.push(found);
    }
    for (const rowEl of targets) {
      rowEl.inert = isPending;
      if (isPending) rowEl.setAttribute("aria-busy", "true");
      else rowEl.removeAttribute("aria-busy");
    }
  };

  const runRowMutation = (
    rowId: string,
    operation: () => void | Promise<void>,
    optionsAfter?: {
      readonly closeOnSuccess?: boolean;
      readonly focusAfter?: boolean;
      readonly surface?: "dialog" | "tree";
    },
  ) => {
    if (pendingRowIds.has(rowId)) return;
    const ticket = openGeneration;
    pendingRowIds.add(rowId);
    setBannerError(null);
    syncRowPendingDom(rowId);
    let invocation: Promise<void>;
    try {
      invocation = Promise.resolve(operation());
    } catch (err) {
      invocation = Promise.reject(err);
    }
    void invocation
      .then(() => {
        if (bag.isDestroyed) return;
        pendingRowIds.delete(rowId);
        if (
          optionsAfter?.closeOnSuccess &&
          optionsAfter.surface === "dialog" &&
          ticket === openGeneration &&
          dialogBehavior.isOpen
        ) {
          dialogBehavior.close("selection");
          return;
        }
        renderActiveSurfaces();
        if (optionsAfter?.focusAfter) {
          if (dialogBehavior.isOpen) {
            focusRowControl(rowId, rowsHost, archivedToggle);
          } else if (treeGroupsHost) {
            focusRowControl(rowId, treeGroupsHost, getTreeFallbackControl());
          }
        }
      })
      .catch((err: unknown) => {
        pendingRowIds.delete(rowId);
        if (!bag.isDestroyed) {
          syncRowPendingDom(rowId);
          reportActionError(err);
        }
      });
  };

  const syncFooterControls = () => {
    const ft = data.filterToggle;
    const showFilterToggle = Boolean(ft && options.onToggleFilter);
    dialogFilterToggle.hidden = !showFilterToggle;
    if (ft && showFilterToggle) {
      const ftLabel =
        ft.count && ft.count > 0 ? `${ft.label} (${ft.count})` : ft.label;
      if (dialogFilterToggle.getAttribute("aria-label") !== ftLabel) {
        setButtonIcon(dialogFilterToggle, "sliders", ftLabel);
        dialogFilterToggle.title = ftLabel;
      }
      dialogFilterToggle.setAttribute(
        "aria-pressed",
        String(Boolean(ft.active)),
      );
    }
    archivedToggle.setAttribute("aria-pressed", String(showArchived));
    loadMoreBtn.hidden = !options.onLoadMore || !data.hasMore || showArchived;
    loadMoreBtn.disabled = loadingMore;
    dialogImport.detailsEl.hidden = !options.onImportNative;
    if (dialogImport.deletedCheckbox) {
      dialogImport.deletedCheckbox.checked = Boolean(data.includeDeletedNative);
    }
    if (treeViewOptionsBtn) {
      const filterDiffersFromDefault = ft
        ? Boolean(ft.active) !== Boolean(ft.defaultActive)
        : false;
      const hasActiveFilter = showArchived || filterDiffersFromDefault;
      treeViewOptionsBtn.dataset["filtered"] = String(hasActiveFilter);
    }
    if (treeAddWorkspaceBtn) {
      treeAddWorkspaceBtn.hidden = !options.onAddWorkspace;
    }
    if (treeImport) {
      treeImport.detailsEl.hidden = !options.onImportNative;
      if (treeImport.deletedCheckbox) {
        treeImport.deletedCheckbox.checked = Boolean(data.includeDeletedNative);
      }
    }
  };

  const formatNativeRowKey = (row: SessionOrganizerNativeRow): string =>
    `${row.agentId.length}:${row.agentId}:${row.nativeSessionId}`;

  interface CachedNativeRowDom {
    readonly rowEl: HTMLElement;
    readonly titleSpan: HTMLSpanElement;
    readonly metaEl: HTMLSpanElement;
    badgeEl: HTMLSpanElement | null;
    timeEl: HTMLTimeElement | null;
    readonly importBtn: HTMLButtonElement;
    nativeRow: SessionOrganizerNativeRow;
    lastTitle: string;
    lastBadge: string;
    lastAge: string;
    lastUpdatedAt: number | undefined;
  }

  interface NativeListCacheState {
    rowsRef: readonly SessionOrganizerNativeRow[] | null;
    scopeHint: string;
    hasMore: boolean;
    loadingMore: boolean;
    importingKey: string | null;
    scopeEl: HTMLParagraphElement | null;
    emptyEl: HTMLParagraphElement | null;
    moreBtn: HTMLButtonElement | null;
    readonly rowMap: Map<string, CachedNativeRowDom>;
  }

  const nativeListCache = new WeakMap<HTMLElement, NativeListCacheState>();

  const populateNativeList = (
    targetListEl: HTMLElement,
    closeDialogAfterImport: boolean,
  ) => {
    if (!options.onImportNative) return;
    const nativeRows = data.nativeRows ?? [];
    const scopeHint = data.nativeScopeHint?.trim() ?? "";
    const hasMoreNative = Boolean(
      data.nativeHasMore && options.onLoadMoreNativeSessions,
    );

    let state = nativeListCache.get(targetListEl);
    if (!state) {
      state = {
        rowsRef: null,
        scopeHint: "",
        hasMore: false,
        loadingMore: false,
        importingKey: null,
        scopeEl: null,
        emptyEl: null,
        moreBtn: null,
        rowMap: new Map(),
      };
      nativeListCache.set(targetListEl, state);
    }

    if (
      state.rowsRef === nativeRows &&
      state.scopeHint === scopeHint &&
      state.hasMore === hasMoreNative &&
      state.loadingMore === loadingMoreNative &&
      state.importingKey === importingNativeKey
    ) {
      return;
    }
    state.rowsRef = nativeRows;
    state.scopeHint = scopeHint;
    state.hasMore = hasMoreNative;
    state.loadingMore = loadingMoreNative;
    state.importingKey = importingNativeKey;

    const focusedNativeKey =
      targetListEl.contains(doc.activeElement) &&
      doc.activeElement instanceof HTMLElement
        ? (doc.activeElement.closest<HTMLElement>("[data-native-key]")?.dataset[
            "nativeKey"
          ] ?? null)
        : null;

    const desiredChildren: HTMLElement[] = [];

    if (scopeHint) {
      state.scopeEl ??= createElement(doc, "p", "aui-organizer__native-scope");
      if (state.scopeEl.textContent !== scopeHint) {
        state.scopeEl.textContent = scopeHint;
      }
      desiredChildren.push(state.scopeEl);
    }

    if (nativeRows.length === 0) {
      for (const cached of state.rowMap.values()) cached.rowEl.remove();
      state.rowMap.clear();
      state.emptyEl ??= createElement(doc, "p", "aui-organizer__empty");
      const emptyText = labels?.emptyImport ?? "No extra CLI sessions found.";
      if (state.emptyEl.textContent !== emptyText) {
        state.emptyEl.textContent = emptyText;
      }
      desiredChildren.push(state.emptyEl);
      reconcileDomChildren(targetListEl, desiredChildren);
      return;
    }

    const keepKeys = new Set<string>();
    const surface: "dialog" | "tree" = closeDialogAfterImport
      ? "dialog"
      : "tree";

    for (const nativeRow of nativeRows) {
      const key = formatNativeRowKey(nativeRow);
      keepKeys.add(key);
      let cached = state.rowMap.get(key);
      if (!cached) {
        const rowEl = createElement(
          doc,
          "div",
          "aui-organizer__row aui-organizer__row--native",
        );
        rowEl.dataset["nativeKey"] = key;
        const titleSpan = createElement(
          doc,
          "span",
          "aui-organizer__native-title",
        );
        const metaEl = createElement(doc, "span", "aui-organizer__meta");
        const importBtn = createElement(
          doc,
          "button",
          "aui-btn",
          labels?.importButton ?? "Import",
        );
        importBtn.type = "button";
        rowEl.append(titleSpan, metaEl, importBtn);

        const created: CachedNativeRowDom = {
          rowEl,
          titleSpan,
          metaEl,
          badgeEl: null,
          timeEl: null,
          importBtn,
          nativeRow,
          lastTitle: "",
          lastBadge: "",
          lastAge: "",
          lastUpdatedAt: undefined,
        };
        importBtn.addEventListener("click", () => {
          if (importingNativeKey !== null || !options.onImportNative) return;
          const ticket = openGeneration;
          const opId = ++importOpSeq;
          activeImportOpId = opId;
          activeImportSurface = surface;
          importingNativeKey = key;
          setBannerError(null);
          renderNativeLists();
          void Promise.resolve(options.onImportNative(created.nativeRow))
            .then(() => {
              if (bag.isDestroyed || opId !== activeImportOpId) return;
              activeImportOpId = 0;
              activeImportSurface = null;
              importingNativeKey = null;
              if (
                closeDialogAfterImport &&
                dialogBehavior.isOpen &&
                ticket === openGeneration
              ) {
                dialogBehavior.close("selection");
              } else {
                renderNativeLists();
              }
            })
            .catch((err: unknown) => {
              if (bag.isDestroyed || opId !== activeImportOpId) return;
              activeImportOpId = 0;
              activeImportSurface = null;
              importingNativeKey = null;
              renderNativeLists();
              reportActionError(err);
            });
        });
        cached = created;
        state.rowMap.set(key, cached);
      }

      cached.nativeRow = nativeRow;
      const isBusy = importingNativeKey === key;
      if (cached.rowEl.inert !== isBusy) cached.rowEl.inert = isBusy;
      if (cached.importBtn.disabled !== isBusy) {
        cached.importBtn.disabled = isBusy;
      }
      const importBtnText = labels?.importButton ?? "Import";
      if (cached.importBtn.textContent !== importBtnText) {
        cached.importBtn.textContent = importBtnText;
      }

      const title =
        nativeRow.title?.trim() ||
        `${nativeRow.agentLabel ?? nativeRow.agentId} · ${nativeRow.nativeSessionId.slice(0, 12)}`;
      if (cached.lastTitle !== title) {
        cached.lastTitle = title;
        cached.titleSpan.textContent = title;
      }

      const badgeText = nativeRow.agentLabel ?? nativeRow.agentId ?? "";
      if (badgeText) {
        if (!cached.badgeEl) {
          cached.badgeEl = createElement(doc, "span", "aui-badge", badgeText);
          cached.lastBadge = badgeText;
          cached.metaEl.prepend(cached.badgeEl);
        } else if (cached.lastBadge !== badgeText) {
          cached.lastBadge = badgeText;
          cached.badgeEl.textContent = badgeText;
        }
      } else if (cached.badgeEl) {
        cached.badgeEl.remove();
        cached.badgeEl = null;
        cached.lastBadge = "";
      }

      if (nativeRow.updatedAt !== undefined) {
        const ageText = formatRelativeAge(nativeRow.updatedAt, labels);
        if (!cached.timeEl) {
          cached.timeEl = createElement(doc, "time", undefined, ageText);
          cached.metaEl.appendChild(cached.timeEl);
        } else if (cached.lastAge !== ageText) {
          cached.timeEl.textContent = ageText;
        }
        cached.lastAge = ageText;
        if (cached.lastUpdatedAt !== nativeRow.updatedAt) {
          cached.lastUpdatedAt = nativeRow.updatedAt;
          cached.timeEl.dateTime = new Date(nativeRow.updatedAt).toISOString();
        }
      } else if (cached.timeEl) {
        cached.timeEl.remove();
        cached.timeEl = null;
        cached.lastAge = "";
        cached.lastUpdatedAt = undefined;
      }

      desiredChildren.push(cached.rowEl);
    }

    for (const [k, cached] of state.rowMap) {
      if (!keepKeys.has(k)) {
        cached.rowEl.remove();
        state.rowMap.delete(k);
      }
    }

    if (hasMoreNative && options.onLoadMoreNativeSessions) {
      if (!state.moreBtn) {
        const moreNativeBtn = createElement(
          doc,
          "button",
          "aui-btn aui-btn--ghost aui-organizer__native-more",
          labels?.showMoreInGroup ?? "Show more",
        );
        moreNativeBtn.type = "button";
        moreNativeBtn.addEventListener("click", () => {
          if (loadingMoreNative || !options.onLoadMoreNativeSessions) return;
          const loadOp = ++loadMoreNativeOpSeq;
          activeLoadMoreNativeOpId = loadOp;
          loadingMoreNative = true;
          renderNativeLists();
          void Promise.resolve(options.onLoadMoreNativeSessions())
            .catch((err: unknown) => {
              if (!bag.isDestroyed && loadOp === activeLoadMoreNativeOpId) {
                reportActionError(err);
              }
            })
            .finally(() => {
              if (loadOp === activeLoadMoreNativeOpId) {
                activeLoadMoreNativeOpId = 0;
                loadingMoreNative = false;
                if (!bag.isDestroyed) renderNativeLists();
              }
            });
        });
        state.moreBtn = moreNativeBtn;
      }
      state.moreBtn.disabled = loadingMoreNative;
      const moreText = labels?.showMoreInGroup ?? "Show more";
      if (state.moreBtn.textContent !== moreText) {
        state.moreBtn.textContent = moreText;
      }
      desiredChildren.push(state.moreBtn);
    }

    reconcileDomChildren(targetListEl, desiredChildren);

    if (focusedNativeKey && keepKeys.has(focusedNativeKey)) {
      const targetRow = state.rowMap.get(focusedNativeKey);
      if (
        targetRow &&
        !targetRow.importBtn.disabled &&
        doc.activeElement !== targetRow.importBtn
      ) {
        targetRow.importBtn.focus({ preventScroll: true });
      }
    }
  };

  const renderNativeLists = () => {
    if (dialogBehavior.isOpen) {
      populateNativeList(dialogImport.listEl, true);
    }
    if (treeImport) {
      populateNativeList(treeImport.listEl, false);
    }
  };

  interface PreservedRenameSelection {
    readonly start: number | null;
    readonly end: number | null;
    readonly hadFocus: boolean;
  }

  interface PreservedSurfaceFocus {
    readonly rowId?: string;
    readonly rowAction?: string;
    readonly groupKey?: string;
    readonly groupControl?: "toggle" | "new" | "more" | "show-more";
  }

  const captureFocusedSurfaceControl = (
    hostEl: HTMLElement,
  ): PreservedSurfaceFocus | null => {
    if (activeRenameRowId !== null) return null;
    const active = doc.activeElement;
    if (!(active instanceof HTMLElement) || !hostEl.contains(active)) {
      return null;
    }
    const rowEl = active.closest<HTMLElement>("[data-session-id]");
    if (rowEl?.dataset["sessionId"]) {
      return {
        rowId: rowEl.dataset["sessionId"],
        rowAction: active.dataset["rowAction"] ?? "select",
      };
    }
    const groupEl = active.closest<HTMLElement>(
      ".aui-organizer__group[data-group-key]",
    );
    if (groupEl?.dataset["groupKey"]) {
      const groupKey = groupEl.dataset["groupKey"];
      const groupControl = active.classList.contains("aui-organizer-tree__more")
        ? "show-more"
        : active.dataset["groupAction"] === "new"
          ? "new"
          : active.dataset["groupAction"] === "more"
            ? "more"
            : "toggle";
      return { groupKey, groupControl };
    }
    return null;
  };

  const restoreFocusedSurfaceControl = (
    hostEl: HTMLElement,
    preserved: PreservedSurfaceFocus | null,
  ) => {
    if (!preserved || activeRenameRowId !== null) return;
    if (preserved.rowId) {
      const rowEl = lookupSessionRowElement(hostEl, preserved.rowId);
      if (!rowEl) return;
      const target =
        (preserved.rowAction && preserved.rowAction !== "select"
          ? rowEl.querySelector<HTMLElement>(
              `[data-row-action="${preserved.rowAction}"]`,
            )
          : null) ??
        rowEl.querySelector<HTMLElement>(".aui-organizer__row-select");
      target?.focus({ preventScroll: true });
      return;
    }
    if (preserved.groupKey) {
      const toggle = lookupGroupToggleElement(hostEl, preserved.groupKey);
      const groupEl = toggle?.closest<HTMLElement>(".aui-organizer__group");
      if (!groupEl) return;
      const target =
        preserved.groupControl === "new"
          ? groupEl.querySelector<HTMLElement>('[data-group-action="new"]')
          : preserved.groupControl === "more"
            ? groupEl.querySelector<HTMLElement>('[data-group-action="more"]')
            : preserved.groupControl === "show-more"
              ? (groupEl.querySelector<HTMLElement>(
                  ".aui-organizer-tree__more",
                ) ?? toggle)
              : toggle;
      target?.focus({ preventScroll: true });
    }
  };

  const captureRenameSelection = (
    hostEl: HTMLElement,
  ): PreservedRenameSelection | null => {
    if (activeRenameRowId === null) return null;
    const rowEl = lookupSessionRowElement(hostEl, activeRenameRowId);
    const activeInput = rowEl?.querySelector<HTMLInputElement>("form input");
    if (!activeInput) return null;
    renameDraftText = activeInput.value;
    return {
      start: activeInput.selectionStart,
      end: activeInput.selectionEnd,
      hadFocus: doc.activeElement === activeInput,
    };
  };

  const restoreRenameInputFocus = (
    hostEl: HTMLElement,
    preservedRenameSelection: PreservedRenameSelection | null,
  ) => {
    if (activeRenameRowId === null) return;
    const rowEl = lookupSessionRowElement(hostEl, activeRenameRowId);
    const input = rowEl?.querySelector<HTMLInputElement>("form input");
    if (!input) return;
    if (preservedRenameSelection) {
      if (preservedRenameSelection.hadFocus) {
        input.focus({ preventScroll: true });
      }
      if (
        preservedRenameSelection.start !== null &&
        preservedRenameSelection.end !== null
      ) {
        input.setSelectionRange(
          preservedRenameSelection.start,
          preservedRenameSelection.end,
        );
      }
    } else {
      input.focus({ preventScroll: true });
      input.select();
    }
  };

  interface CachedRowDom {
    readonly rowEl: HTMLElement;
    readonly dot: MountedStateDot;
    readonly selectBtn: HTMLButtonElement;
    readonly titleSpan: HTMLSpanElement;
    readonly subtitleEl: HTMLElement | null;
    readonly detailsEl: HTMLSpanElement;
    readonly moreBtn: HTMLButtonElement | null;
    structuralSig: string;
    metaSig: string;
    row: SessionOrganizerRow;
    label: string;
  }

  interface CachedTreeGroupDom {
    readonly groupSection: HTMLElement;
    readonly groupHeader: HTMLElement;
    readonly groupToggle: HTMLButtonElement;
    readonly iconSlot: HTMLSpanElement;
    readonly folderOpenSvg: SVGSVGElement;
    readonly folderClosedSvg: SVGSVGElement;
    readonly nameSpan: HTMLSpanElement;
    readonly collapsedPendingDot: MountedStateDot;
    readonly groupRowsEl: HTMLDivElement;
    readonly emptyEl: HTMLParagraphElement;
    showMoreBtn: HTMLButtonElement | null;
    actionsSig: string;
    displayGroupName: string;
    group: SessionOrganizerGroup;
  }

  const treeRowCache = new Map<string, CachedRowDom>();
  const dialogRowCache = new Map<string, CachedRowDom>();
  const treeGroupCache = new Map<string, CachedTreeGroupDom>();
  let treeEmptyEl: HTMLParagraphElement | null = null;
  let dialogEmptyEl: HTMLParagraphElement | null = null;

  const lookupSessionRowElement = (
    hostEl: HTMLElement,
    rowId: string,
  ): HTMLElement | undefined => {
    const primaryCache = hostEl === rowsHost ? dialogRowCache : treeRowCache;
    const hit = primaryCache.get(rowId)?.rowEl;
    if (hit && hostEl.contains(hit)) return hit;
    return findSessionRowElement(hostEl, rowId);
  };

  const lookupGroupToggleElement = (
    hostEl: HTMLElement,
    groupKey: string,
  ): HTMLButtonElement | undefined => {
    const hit = treeGroupCache.get(groupKey)?.groupToggle;
    if (hit && hostEl.contains(hit)) return hit;
    return findGroupToggleElement(hostEl, groupKey);
  };

  const reconcileDomChildren = (
    parent: HTMLElement,
    children: readonly HTMLElement[],
  ): void => {
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index]!;
      const current = parent.children.item(index);
      if (child !== current) {
        parent.insertBefore(child, current);
      }
    }
    while (parent.children.length > children.length) {
      parent.lastElementChild?.remove();
    }
  };

  const pruneCacheMap = <
    V extends {
      readonly rowEl?: HTMLElement;
      readonly groupSection?: HTMLElement;
    },
  >(
    cache: Map<string, V>,
    keepKeys: ReadonlySet<string>,
  ): void => {
    for (const [k, v] of cache) {
      if (!keepKeys.has(k)) {
        v.rowEl?.remove();
        v.groupSection?.remove();
        cache.delete(k);
      }
    }
  };

  const syncCachedRow = (
    cached: CachedRowDom,
    row: SessionOrganizerRow,
    activeId: string | null,
    surface: "dialog" | "tree",
  ): void => {
    const id = row.id;
    const label =
      row.title?.trim() || (labels?.untitledSession ?? "Untitled session");
    cached.row = row;
    cached.label = label;
    const { rowEl, dot, selectBtn, titleSpan, subtitleEl, detailsEl, moreBtn } =
      cached;

    if (showArchived) {
      rowEl.dataset["archived"] = "true";
    } else {
      delete rowEl.dataset["archived"];
    }
    if (id === activeId || row.active) {
      rowEl.setAttribute("aria-current", "true");
    } else {
      rowEl.removeAttribute("aria-current");
    }
    const isRowPending = pendingRowIds.has(id);
    rowEl.inert = isRowPending;
    if (isRowPending) {
      rowEl.setAttribute("aria-busy", "true");
    } else {
      rowEl.removeAttribute("aria-busy");
    }

    const pendingCount = row.pendingInteractionCount ?? 0;
    const effectivePhase = pendingCount > 0 ? "requires_action" : row.phase;
    const showStatusDot =
      !showArchived &&
      effectivePhase !== undefined &&
      effectivePhase !== "idle" &&
      effectivePhase !== "closed";
    dot.update(effectivePhase ?? "idle");
    dot.element.hidden = !showStatusDot;
    if (showStatusDot && effectivePhase) {
      const phaseDesc =
        effectivePhase === "requires_action"
          ? (labels?.awaitingUser ?? "Awaiting user")
          : (labels?.phaseLabel?.(effectivePhase) ?? effectivePhase);
      dot.element.removeAttribute("aria-hidden");
      dot.element.setAttribute("role", "img");
      dot.element.setAttribute("aria-label", phaseDesc);
      dot.element.title = phaseDesc;
    } else {
      dot.element.removeAttribute("role");
      dot.element.removeAttribute("aria-label");
      dot.element.removeAttribute("title");
      dot.element.setAttribute("aria-hidden", "true");
    }

    const nextSelectTitle = row.subtitle ? `${label} · ${row.subtitle}` : label;
    if (selectBtn.title !== nextSelectTitle) selectBtn.title = nextSelectTitle;
    if (titleSpan.textContent !== label) titleSpan.textContent = label;
    if (subtitleEl && surface === "dialog") {
      const subText = row.subtitle ?? "";
      if (subtitleEl.textContent !== subText) subtitleEl.textContent = subText;
      subtitleEl.hidden = !subText;
    }
    if (moreBtn) {
      const moreLabel = labels?.rowActionsAria
        ? labels.rowActionsAria(label)
        : `Actions for ${label}`;
      if (moreBtn.getAttribute("aria-label") !== moreLabel) {
        moreBtn.setAttribute("aria-label", moreLabel);
        moreBtn.title = moreLabel;
      }
    }

    const showPendingText =
      !showArchived &&
      (pendingCount > 0 || effectivePhase === "requires_action");
    const ageLabel =
      row.updatedAt !== undefined && !showPendingText
        ? formatRelativeAge(row.updatedAt, labels)
        : "";
    const badgesKey = row.badges?.join("\0") ?? "";
    const nextMetaSig = `${badgesKey}|${showPendingText}|${pendingCount}|${ageLabel}|${Boolean(row.pinned && !showArchived)}`;
    if (cached.metaSig !== nextMetaSig) {
      cached.metaSig = nextMetaSig;
      detailsEl.replaceChildren();
      if (row.badges && row.badges.length > 0) {
        for (const b of row.badges) {
          detailsEl.appendChild(createElement(doc, "span", "aui-badge", b));
        }
      }
      if (row.updatedAt !== undefined && !showPendingText) {
        const time = createElement(doc, "time", undefined, ageLabel);
        time.dateTime = new Date(row.updatedAt).toISOString();
        time.title = new Date(row.updatedAt).toLocaleString();
        detailsEl.appendChild(time);
      }
      if (showPendingText) {
        const pendingSpan = createElement(
          doc,
          "span",
          "aui-organizer__pending",
          pendingCount > 1
            ? (labels?.pendingInteractions?.(pendingCount) ??
                `${pendingCount} pending interactions`)
            : (labels?.awaitingUser ?? "Awaiting user"),
        );
        detailsEl.appendChild(pendingSpan);
      }
      if (row.pinned && !showArchived) {
        const pinMarker = createElement(doc, "span", "aui-organizer__pinned");
        pinMarker.setAttribute("role", "img");
        const pinTitle = labels?.pinnedBadge ?? "Pinned";
        pinMarker.title = pinTitle;
        pinMarker.setAttribute("aria-label", pinTitle);
        pinMarker.appendChild(createIcon({ doc, name: "pin", size: 14 }));
        detailsEl.appendChild(pinMarker);
      }
    } else if (row.updatedAt !== undefined && !showPendingText) {
      const timeEl = detailsEl.querySelector("time");
      if (timeEl) {
        const iso = new Date(row.updatedAt).toISOString();
        if (timeEl.dateTime !== iso) {
          timeEl.dateTime = iso;
          timeEl.title = new Date(row.updatedAt).toLocaleString();
        }
      }
    }
  };

  const computeRowStructuralSig = (
    row: SessionOrganizerRow,
    surface: "dialog" | "tree",
  ): string => {
    const allowSplitOpen =
      Boolean(options.onOpenInSplit) && row.canOpenInSplit !== false;
    const allowCopyId = options.copySessionId !== false;
    const canPinRow = row.pinnable !== false;
    const canArchiveRow = row.archivable !== false;
    const canDeleteRow = row.deletable !== false;
    const canRenameRow = row.renamable !== false;
    const canCloseRow = Boolean(row.closable);
    return `${showArchived}|${allowSplitOpen}|${allowCopyId}|${Boolean(row.pinned)}|${canCloseRow}|${canDeleteRow}|${canRenameRow}|${canPinRow}|${canArchiveRow}|${Boolean(row.subtitle && surface === "dialog")}`;
  };

  const buildOrUpdateRowElement = (
    row: SessionOrganizerRow,
    activeId: string | null,
    surface: "dialog" | "tree",
  ): HTMLElement => {
    const id = row.id;
    const cache = surface === "dialog" ? dialogRowCache : treeRowCache;
    const surfaceContainer =
      surface === "dialog" ? rowsHost : (treeGroupsHost ?? rowsHost);
    const surfaceFallback =
      surface === "dialog" ? archivedToggle : getTreeFallbackControl();

    if (activeRenameRowId === id && options.onRename) {
      cache.delete(id);
      const rowEl = createElement(doc, "div", "aui-organizer__row");
      rowEl.dataset["sessionId"] = id;
      if (showArchived) rowEl.dataset["archived"] = "true";
      if (id === activeId || row.active) {
        rowEl.setAttribute("aria-current", "true");
      }
      const cancelRowRename = () => {
        activeRenameRowId = null;
        if (surface === "dialog") renderDialogRows();
        else renderTreeRows();
        focusRowControl(id, surfaceContainer, surfaceFallback);
      };
      const form = buildInlineEditForm(
        renameDraftText,
        (nextTitle) => {
          activeRenameRowId = null;
          runRowMutation(id, () => options.onRename!(id, nextTitle), {
            focusAfter: true,
            surface,
          });
        },
        cancelRowRename,
      );
      rowEl.appendChild(form);
      return rowEl;
    }

    const allowSplitOpen =
      Boolean(options.onOpenInSplit) && row.canOpenInSplit !== false;
    const allowCopyId = options.copySessionId !== false;
    const canPinRow = row.pinnable !== false;
    const canArchiveRow = row.archivable !== false;
    const structuralSig = computeRowStructuralSig(row, surface);
    const existing = cache.get(id);
    if (existing && existing.structuralSig === structuralSig) {
      syncCachedRow(existing, row, activeId, surface);
      return existing.rowEl;
    }

    const label =
      row.title?.trim() || (labels?.untitledSession ?? "Untitled session");
    const rowEl = createElement(doc, "div", "aui-organizer__row");
    rowEl.dataset["sessionId"] = id;
    const leading = createElement(doc, "span", "aui-organizer__status");
    const dot = createStateDot({ doc, state: "idle" });
    leading.appendChild(dot.element);

    const selectBtn = createGhostButton(label, () => {
      if (activeMenu?.behavior.isOpen && openMenuRowId === id) return;
      runRowMutation(id, () => options.onSelect(id), {
        closeOnSuccess: surface === "dialog",
        surface,
      });
    });
    selectBtn.classList.add("aui-organizer__row-select");
    const clip = createElement(doc, "span", "aui-organizer__title-clip");
    const titleSpan = createElement(doc, "span", undefined, label);
    clip.appendChild(titleSpan);
    let subtitleEl: HTMLElement | null = null;
    if (row.subtitle && surface === "dialog") {
      subtitleEl = createElement(
        doc,
        "small",
        "aui-organizer__subtitle",
        row.subtitle,
      );
      clip.appendChild(subtitleEl);
    }
    selectBtn.replaceChildren(clip);

    const detailsEl = createElement(doc, "span", "aui-organizer__meta");
    const controls = createElement(doc, "span", "aui-organizer__actions");
    const menuActions = new Map<string, () => void>();
    const menuEntries: MenuEntryDescriptor[] = [];

    let cachedEntry!: CachedRowDom;

    if (allowSplitOpen) {
      const splitLabel = labels?.openInSplit ?? "Open in Extra Side Chat";
      const doOpenSplit = () =>
        runRowMutation(id, () => options.onOpenInSplit!(id), { surface });
      menuEntries.push({ id: "open-split", label: splitLabel });
      menuActions.set("open-split", doOpenSplit);
      if (surface === "tree") {
        const splitBtn = createGhostButton(
          splitLabel,
          doOpenSplit,
          "panel-right",
        );
        splitBtn.classList.add("aui-organizer__quick");
        controls.appendChild(splitBtn);
      }
    }

    if (allowCopyId) {
      const copyIdLabel = labels?.copySessionId ?? "Copy session ID";
      const copiedLabel = labels?.copiedSessionId ?? "Session ID copied.";
      menuEntries.push({ id: "copy-id", label: copyIdLabel });
      menuActions.set("copy-id", () => {
        const targetId = cachedEntry.row.copyId?.trim() || id;
        void copyTextWithFallback(targetId, doc).then((copied) => {
          if (bag.isDestroyed) return;
          if (copied) {
            liveStatusEl.textContent = "";
            queueMicrotask(() => {
              if (!bag.isDestroyed) liveStatusEl.textContent = copiedLabel;
            });
            const triggerBtn = cachedEntry.moreBtn;
            if (triggerBtn) {
              const prevAria =
                triggerBtn.getAttribute("aria-label") ?? "More actions";
              setButtonIcon(triggerBtn, "check", copiedLabel);
              triggerBtn.dataset["copied"] = "true";
              setTimeout(() => {
                if (!bag.isDestroyed && triggerBtn.isConnected) {
                  delete triggerBtn.dataset["copied"];
                  setButtonIcon(triggerBtn, "more", prevAria);
                  triggerBtn.title = prevAria;
                }
              }, 1400);
            }
          }
          void options.onCopySessionId?.(id, targetId, copied);
        });
      });
    }

    const pinLabel = row.pinned
      ? (labels?.unpinSession ?? "Unpin session")
      : (labels?.pinSession ?? "Pin session");
    const archiveLabel = showArchived
      ? (labels?.restoreSession ?? "Restore session")
      : (labels?.archiveSession ?? "Archive session");

    if (!showArchived && options.onTogglePin && canPinRow) {
      const doPin = () =>
        runRowMutation(
          id,
          () => options.onTogglePin!(id, !Boolean(cachedEntry.row.pinned)),
          { focusAfter: true, surface },
        );
      menuEntries.push({ id: "pin", label: pinLabel });
      menuActions.set("pin", doPin);
    }
    if (options.onToggleArchive && canArchiveRow) {
      const doArchive = () =>
        runRowMutation(id, () => options.onToggleArchive!(id, !showArchived), {
          focusAfter: true,
          surface,
        });
      menuEntries.push({ id: "archive", label: archiveLabel });
      menuActions.set("archive", doArchive);
    }
    if (options.onRename && row.renamable !== false) {
      const doRename = () => {
        activeRenameRowId = id;
        renameDraftText = cachedEntry.row.title?.trim() ?? "";
        if (surface === "dialog") renderDialogRows();
        else renderTreeRows();
      };
      menuEntries.push({
        id: "rename",
        label: labels?.renameSession ?? "Rename session",
      });
      menuActions.set("rename", doRename);
    }
    if (options.onClose && row.closable) {
      const doClose = () =>
        runRowMutation(id, () => options.onClose!(id), {
          focusAfter: true,
          surface,
        });
      menuEntries.push({
        id: "close",
        label: labels?.closeSession ?? "Close active driver",
      });
      menuActions.set("close", doClose);
    }
    if (options.onDelete && row.deletable !== false) {
      const confirmRowDeletion = (): boolean | Promise<boolean> => {
        const curLabel = cachedEntry.label;
        if (options.confirmDelete) {
          return options.confirmDelete(id, curLabel);
        }
        const promptMessage = labels?.confirmDelete
          ? labels.confirmDelete(curLabel)
          : `Delete "${curLabel}"?`;
        const liveRow = lookupSessionRowElement(surfaceContainer, id);
        const opener =
          liveRow?.querySelector<HTMLElement>('[data-row-action="more"]') ??
          liveRow?.querySelector<HTMLElement>(".aui-organizer__row-select") ??
          (surfaceFallback?.isConnected ? surfaceFallback : identityHost);
        return promptBuiltInDeleteConfirm(promptMessage, opener, surface);
      };
      const doDelete = () => {
        const capturedShowArchived = showArchived;
        const capturedFilterKey = lastFilterKey;
        const capturedGeneration = surface === "dialog" ? openGeneration : null;
        void Promise.resolve(confirmRowDeletion()).then((confirmed) => {
          if (!confirmed || bag.isDestroyed) return;
          if (
            !options.onDelete ||
            showArchived !== capturedShowArchived ||
            lastFilterKey !== capturedFilterKey ||
            (capturedGeneration !== null &&
              (!dialogBehavior.isOpen || openGeneration !== capturedGeneration))
          ) {
            return;
          }
          const currentRow = collectAllKnownRows().find((r) => r.id === id);
          if (
            !currentRow ||
            Boolean(currentRow.archived) !== capturedShowArchived ||
            currentRow.deletable === false
          ) {
            return;
          }
          const liveLabel =
            currentRow.title?.trim() ||
            (labels?.untitledSession ?? "Untitled session");
          runRowMutation(id, () => options.onDelete!(id, liveLabel), {
            focusAfter: true,
            surface,
          });
        });
      };
      menuEntries.push({
        id: "delete",
        label: labels?.deleteSession ?? "Delete session",
      });
      menuActions.set("delete", doDelete);
    }

    let moreBtn: HTMLButtonElement | null = null;
    if (menuEntries.length > 0) {
      const moreLabel = labels?.rowActionsAria
        ? labels.rowActionsAria(label)
        : `Actions for ${label}`;
      const btn = createGhostButton(moreLabel, openMenu, "more");
      moreBtn = btn;
      btn.dataset["rowAction"] = "more";
      btn.setAttribute("aria-haspopup", "menu");
      function openMenu() {
        if (activeMenu?.behavior.isOpen && openMenuRowId === id) return;
        closeRowMenu();
        openMenuRowId = id;
        openMenuSurface = surface;
        openMenuStructuralSig = cachedEntry.structuralSig;
        activeMenu = createMenu({
          trigger: btn,
          items: menuEntries,
          onOpenChange(isOpen) {
            if (!isOpen && openMenuRowId === id) {
              openMenuRowId = null;
              openMenuSurface = null;
              openMenuStructuralSig = null;
              if (deferredRenderOnMenuClose) {
                deferredRenderOnMenuClose = false;
                renderActiveSurfaces();
              }
            }
          },
          onAction(actionId) {
            queueMicrotask(() => {
              menuActions.get(actionId)?.();
            });
          },
        });
        activeMenu.behavior.open();
      }
      controls.appendChild(btn);
      rowEl.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        openMenu();
      });
      let holdTimer: ReturnType<typeof setTimeout> | undefined;
      selectBtn.addEventListener("pointerdown", (event: PointerEvent) => {
        clearTimeout(holdTimer);
        if (event.pointerType !== "touch" || !event.isPrimary) return;
        const { clientX, clientY } = event;
        holdTimer = setTimeout(() => {
          const surfaceActive =
            surface === "dialog" ? dialogBehavior.isOpen : true;
          if (surfaceActive && selectBtn.isConnected && !rowEl.inert) {
            openMenu();
          }
        }, 500);
        selectBtn.onpointermove = (move: PointerEvent) => {
          if (Math.hypot(move.clientX - clientX, move.clientY - clientY) > 8) {
            clearTimeout(holdTimer);
          }
        };
      });
      const clearHold = () => {
        clearTimeout(holdTimer);
        selectBtn.onpointermove = null;
      };
      selectBtn.addEventListener("pointerup", clearHold);
      selectBtn.addEventListener("pointercancel", clearHold);
      selectBtn.addEventListener("lostpointercapture", clearHold);
    }

    if (surface === "dialog") {
      if (options.onToggleArchive && canArchiveRow) {
        const archiveBtn = createGhostButton(
          archiveLabel,
          () => menuActions.get("archive")?.(),
          showArchived ? "unarchive" : "archive",
        );
        archiveBtn.classList.add("aui-organizer__quick");
        archiveBtn.dataset["rowAction"] = "archive";
        controls.appendChild(archiveBtn);
      }
      if (!showArchived && options.onTogglePin && canPinRow) {
        const pinBtn = createGhostButton(
          pinLabel,
          () => menuActions.get("pin")?.(),
          "pin",
        );
        pinBtn.setAttribute("aria-pressed", String(Boolean(row.pinned)));
        pinBtn.classList.add("aui-organizer__quick");
        pinBtn.dataset["rowAction"] = "pin";
        controls.appendChild(pinBtn);
      }
    }

    rowEl.append(leading, selectBtn, detailsEl, controls);
    cachedEntry = {
      rowEl,
      dot,
      selectBtn,
      titleSpan,
      subtitleEl,
      detailsEl,
      moreBtn,
      structuralSig,
      metaSig: "",
      row,
      label,
    };
    cache.set(id, cachedEntry);
    syncCachedRow(cachedEntry, row, activeId, surface);
    return rowEl;
  };

  const renderDialogRows = () => {
    syncFooterControls();
    populateNativeList(dialogImport.listEl, true);
    closeRowMenu();

    const preservedRename = captureRenameSelection(rowsHost);
    const preservedFocus = captureFocusedSurfaceControl(rowsHost);
    const activeId = data.activeId ?? resolveActiveRow()?.id ?? null;
    const filtered = sortSessionRows(
      collectAllKnownRows().filter((r) => Boolean(r.archived) === showArchived),
    );

    if (filtered.length === 0) {
      activeRenameRowId = null;
      pruneCacheMap(dialogRowCache, new Set());
      dialogEmptyEl ??= createElement(doc, "p", "aui-organizer__empty");
      dialogEmptyEl.textContent = showArchived
        ? (labels?.emptyArchived ?? "No archived sessions")
        : (labels?.emptyActive ?? "No sessions yet");
      reconcileDomChildren(rowsHost, [dialogEmptyEl]);
      return;
    }

    if (
      activeRenameRowId !== null &&
      !filtered.some((r) => r.id === activeRenameRowId)
    ) {
      activeRenameRowId = null;
    }

    const keepRowIds = new Set<string>();
    const nextRows: HTMLElement[] = [];
    for (const row of filtered) {
      keepRowIds.add(row.id);
      nextRows.push(buildOrUpdateRowElement(row, activeId, "dialog"));
    }
    pruneCacheMap(dialogRowCache, keepRowIds);
    reconcileDomChildren(rowsHost, nextRows);
    restoreRenameInputFocus(rowsHost, preservedRename);
    restoreFocusedSurfaceControl(rowsHost, preservedFocus);
  };

  const resolveTreeGroups = (): readonly SessionOrganizerGroup[] => {
    if (data.groups && data.groups.length > 0) {
      return data.groups;
    }
    const grouped = new Map<string, SessionOrganizerRow[]>();
    for (const row of data.rows) {
      const key = row.groupKey ?? "__default__";
      const list = grouped.get(key);
      if (list) list.push(row);
      else grouped.set(key, [row]);
    }
    return Array.from(grouped.entries()).map(([key, rows]) => ({
      key,
      label: key === "__default__" ? (labels?.dialogTitle ?? "Sessions") : key,
      rows,
    }));
  };

  const renderTreeRows = () => {
    if (!treeGroupsHost) return;
    syncFooterControls();
    if (treeImport) {
      populateNativeList(treeImport.listEl, false);
    }
    if (!dialogBehavior.isOpen) {
      closeRowMenu();
    }

    const preservedRename = !dialogBehavior.isOpen
      ? captureRenameSelection(treeGroupsHost)
      : null;
    const preservedFocus = !dialogBehavior.isOpen
      ? captureFocusedSurfaceControl(treeGroupsHost)
      : null;

    const activeId = data.activeId ?? resolveActiveRow()?.id ?? null;
    const activeGroupKey = data.activeGroupKey ?? null;
    const query = searchDraft.trim().toLowerCase();
    const terms = query ? query.split(/\s+/).filter(Boolean) : [];
    const groups = resolveTreeGroups();

    const keepGroupKeys = new Set<string>();
    const keepRowIds = new Set<string>();
    const nextGroupSections: HTMLElement[] = [];

    for (const group of groups) {
      const matchingRows = sortSessionRows(
        group.rows.filter((row) => {
          if (Boolean(row.archived) !== showArchived) return false;
          if (terms.length === 0) return true;
          const haystack = [
            row.id,
            row.copyId ?? "",
            row.title ?? "",
            row.subtitle ?? "",
            group.label,
            group.distinguishingSuffix ?? "",
            group.fullPath ?? "",
          ]
            .join(" ")
            .toLowerCase();
          return terms.every((t) => haystack.includes(t));
        }),
      );

      // Keep empty registered workspaces visible in the active non-search view so users can hit `+` or `Hide from list`
      if (
        matchingRows.length === 0 &&
        (showArchived || terms.length > 0 || !data.groups)
      ) {
        continue;
      }

      keepGroupKeys.add(group.key);
      const isCollapsed = collapsedGroupKeys.has(group.key);
      const displayGroupName = group.distinguishingSuffix ?? group.label;
      const isGroupActive =
        (activeGroupKey !== null && group.key === activeGroupKey) ||
        (activeId !== null &&
          group.rows.some((r) => r.id === activeId || Boolean(r.active)));
      const actionsSig = `${Boolean(options.onNewInGroup && group.canCreateSession !== false)}|${Boolean(options.onHideGroup && group.canHideGroup !== false)}`;

      let gDom = treeGroupCache.get(group.key);
      if (!gDom || gDom.actionsSig !== actionsSig) {
        const groupSection = createElement(
          doc,
          "section",
          "aui-organizer__group",
        );
        groupSection.dataset["groupKey"] = group.key;
        groupSection.setAttribute("role", "listitem");

        const groupHeader = createElement(
          doc,
          "div",
          "aui-organizer__group-header",
        );
        const groupToggle = createElement(
          doc,
          "button",
          "aui-btn aui-btn--ghost aui-organizer__group-toggle",
        );
        groupToggle.type = "button";
        groupToggle.dataset["groupKey"] = group.key;

        const iconSlot = createElement(
          doc,
          "span",
          "aui-organizer__group-icon",
        );
        const folderOpenSvg = createIcon({
          doc,
          name: "folder-open",
          size: 16,
          className: "aui-organizer__group-folder",
        });
        const folderClosedSvg = createIcon({
          doc,
          name: "folder",
          size: 16,
          className: "aui-organizer__group-folder",
        });
        const chevron = createIcon({
          doc,
          name: "triangle-right-fill",
          size: 14,
          className: "aui-organizer__group-chevron",
        });
        iconSlot.append(folderOpenSvg, folderClosedSvg, chevron);

        const nameSpan = createElement(
          doc,
          "span",
          "aui-organizer__group-label",
          displayGroupName,
        );
        const collapsedPendingDot = createStateDot({
          doc,
          state: "requires_action",
          ariaLabel: labels?.awaitingUser ?? "Awaiting user",
        });
        collapsedPendingDot.element.hidden = true;
        groupToggle.append(iconSlot, nameSpan, collapsedPendingDot.element);

        const groupKey = group.key;
        groupToggle.addEventListener("click", () => {
          if (collapsedGroupKeys.has(groupKey)) {
            collapsedGroupKeys.delete(groupKey);
          } else {
            collapsedGroupKeys.add(groupKey);
          }
          renderTreeRows();
        });

        const groupActions = createElement(
          doc,
          "span",
          "aui-organizer__group-actions",
        );
        let createdGroupDom!: CachedTreeGroupDom;
        if (options.onNewInGroup && group.canCreateSession !== false) {
          const newLabel = labels?.newInGroup
            ? labels.newInGroup(displayGroupName)
            : `New session in ${displayGroupName}`;
          const newBtn = createGhostButton(
            newLabel,
            () => {
              void Promise.resolve(options.onNewInGroup!(groupKey)).catch(
                (err: unknown) => {
                  if (!bag.isDestroyed) reportActionError(err);
                },
              );
            },
            "plus",
          );
          newBtn.dataset["groupAction"] = "new";
          groupActions.appendChild(newBtn);
        }
        if (options.onHideGroup && group.canHideGroup !== false) {
          const menuId = `group:${groupKey}`;
          const groupMoreLabel = labels?.groupActionsAria
            ? labels.groupActionsAria(displayGroupName)
            : `Workspace actions for ${displayGroupName}`;
          const groupMoreBtn = createGhostButton(
            groupMoreLabel,
            () => {
              if (activeMenu?.behavior.isOpen && openMenuRowId === menuId)
                return;
              closeRowMenu();
              openMenuRowId = menuId;
              activeMenu = createMenu({
                trigger: groupMoreBtn,
                items: [
                  {
                    id: "hide",
                    label: labels?.hideGroup ?? "Hide from list",
                  },
                ],
                onOpenChange(isOpen) {
                  if (!isOpen && openMenuRowId === menuId) {
                    openMenuRowId = null;
                    if (deferredRenderOnMenuClose) {
                      deferredRenderOnMenuClose = false;
                      renderActiveSurfaces();
                    }
                  }
                },
                onAction(actionId) {
                  if (actionId === "hide") {
                    queueMicrotask(() => {
                      void Promise.resolve(
                        options.onHideGroup!(groupKey),
                      ).catch((err: unknown) => {
                        if (!bag.isDestroyed) reportActionError(err);
                      });
                    });
                  }
                },
              });
              activeMenu.behavior.open();
            },
            "more",
          );
          groupMoreBtn.dataset["groupAction"] = "more";
          groupMoreBtn.setAttribute("aria-haspopup", "menu");
          groupActions.appendChild(groupMoreBtn);
        }

        groupHeader.append(groupToggle, groupActions);
        const groupRowsEl = createElement(
          doc,
          "div",
          "aui-organizer__group-rows",
        );
        const emptyEl = createElement(
          doc,
          "p",
          "aui-organizer__group-empty",
          labels?.emptyActive ?? "No sessions yet",
        );
        groupSection.append(groupHeader, groupRowsEl);

        createdGroupDom = {
          groupSection,
          groupHeader,
          groupToggle,
          iconSlot,
          folderOpenSvg,
          folderClosedSvg,
          nameSpan,
          collapsedPendingDot,
          groupRowsEl,
          emptyEl,
          showMoreBtn: null,
          actionsSig,
          displayGroupName,
          group,
        };
        gDom = createdGroupDom;
        treeGroupCache.set(group.key, gDom);
      }

      gDom.group = group;
      gDom.displayGroupName = displayGroupName;
      gDom.groupToggle.setAttribute("aria-expanded", String(!isCollapsed));
      const nextGroupTitle = group.fullPath ?? group.label;
      if (gDom.groupToggle.title !== nextGroupTitle) {
        gDom.groupToggle.title = nextGroupTitle;
      }
      if (gDom.nameSpan.textContent !== displayGroupName) {
        gDom.nameSpan.textContent = displayGroupName;
      }
      gDom.iconSlot.dataset["active"] = String(isGroupActive);
      gDom.folderOpenSvg.toggleAttribute("hidden", isCollapsed);
      gDom.folderClosedSvg.toggleAttribute("hidden", !isCollapsed);

      const pendingInGroup =
        group.pendingInteractionCount ??
        matchingRows.reduce(
          (acc, r) =>
            acc +
            ((r.pendingInteractionCount ?? 0) > 0 ||
            r.phase === "requires_action"
              ? 1
              : 0),
          0,
        );
      // No running blue dot on workspace headers; show pending-action dot ONLY when collapsed so blocked approvals stay discoverable!
      const showCollapsedPending =
        isCollapsed && !showArchived && pendingInGroup > 0;
      gDom.collapsedPendingDot.element.hidden = !showCollapsedPending;

      gDom.groupRowsEl.hidden = isCollapsed;
      if (!isCollapsed) {
        const watermark = groupWatermarks.get(group.key) ?? baseWatermark;
        let visibleSlice: SessionOrganizerRow[];
        if (terms.length > 0) {
          visibleSlice = matchingRows;
        } else {
          // Pin pending-approval rows into the visible slice so approvals are never buried under "Show more"!
          const urgentRows = matchingRows.filter(
            (r) =>
              (r.pendingInteractionCount ?? 0) > 0 ||
              r.phase === "requires_action",
          );
          const regularRows = matchingRows.filter(
            (r) =>
              (r.pendingInteractionCount ?? 0) === 0 &&
              r.phase !== "requires_action",
          );
          const remainingSlots = Math.max(0, watermark - urgentRows.length);
          visibleSlice = [
            ...urgentRows,
            ...regularRows.slice(0, remainingSlots),
          ];
        }

        const rowChildren: HTMLElement[] = [];
        if (visibleSlice.length === 0) {
          gDom.emptyEl.textContent = labels?.emptyActive ?? "No sessions yet";
          rowChildren.push(gDom.emptyEl);
        } else {
          for (const row of visibleSlice) {
            keepRowIds.add(row.id);
            rowChildren.push(buildOrUpdateRowElement(row, activeId, "tree"));
          }
        }

        const hasHiddenLocal =
          terms.length === 0 && matchingRows.length > visibleSlice.length;
        const canFetchMore =
          Boolean(group.hasMore) && Boolean(options.onLoadMoreGroup);
        if (hasHiddenLocal || canFetchMore) {
          const groupKey = group.key;
          if (!gDom.showMoreBtn) {
            const btn = createElement(
              doc,
              "button",
              "aui-btn aui-btn--ghost aui-organizer-tree__more",
              labels?.showMoreInGroup ?? "Show more",
            );
            btn.type = "button";
            const boundGroupDom = gDom;
            btn.addEventListener("click", () => {
              const curWatermark =
                groupWatermarks.get(groupKey) ?? baseWatermark;
              const nextWatermark = curWatermark + 10;
              groupWatermarks.set(groupKey, nextWatermark);
              const curGroup = boundGroupDom.group;
              if (
                curGroup.rows.length <= nextWatermark &&
                curGroup.hasMore &&
                options.onLoadMoreGroup &&
                !loadingGroupKeys.has(groupKey)
              ) {
                loadingGroupKeys.add(groupKey);
                renderTreeRows();
                void Promise.resolve(options.onLoadMoreGroup(groupKey))
                  .catch((err: unknown) => {
                    if (!bag.isDestroyed) reportActionError(err);
                  })
                  .finally(() => {
                    loadingGroupKeys.delete(groupKey);
                    if (!bag.isDestroyed) renderTreeRows();
                  });
              } else {
                renderTreeRows();
              }
            });
            gDom.showMoreBtn = btn;
          }
          gDom.showMoreBtn.disabled = loadingGroupKeys.has(group.key);
          gDom.showMoreBtn.textContent = labels?.showMoreInGroup ?? "Show more";
          rowChildren.push(gDom.showMoreBtn);
        }

        reconcileDomChildren(gDom.groupRowsEl, rowChildren);
      }

      nextGroupSections.push(gDom.groupSection);
    }

    pruneCacheMap(treeRowCache, keepRowIds);
    pruneCacheMap(treeGroupCache, keepGroupKeys);

    if (nextGroupSections.length === 0) {
      treeEmptyEl ??= createElement(doc, "p", "aui-organizer__empty");
      treeEmptyEl.textContent =
        terms.length > 0
          ? (labels?.emptySearch ?? "No matching sessions")
          : showArchived
            ? (labels?.emptyArchived ?? "No archived sessions")
            : (labels?.emptyActive ?? "No sessions yet");
      reconcileDomChildren(treeGroupsHost, [treeEmptyEl]);
    } else {
      reconcileDomChildren(treeGroupsHost, nextGroupSections);
    }

    if (!dialogBehavior.isOpen) {
      restoreRenameInputFocus(treeGroupsHost, preservedRename);
      restoreFocusedSurfaceControl(treeGroupsHost, preservedFocus);
    }
  };

  const renderActiveSurfaces = () => {
    if (dialogBehavior.isOpen) {
      renderDialogRows();
    }
    if (treeRoot) {
      renderTreeRows();
    }
  };

  bag.listen(doc, "visibilitychange", () => {
    if (!doc.hidden && (dialogBehavior.isOpen || treeRoot)) {
      refreshVisibleRelativeTimes();
    }
  });
  syncIdentity();
  if (treeRoot) {
    renderTreeRows();
    if (ageTimer === null) {
      ageTimer = setInterval(refreshVisibleRelativeTimes, 60_000);
    }
  }

  return {
    dialog,
    trigger,
    treeRoot,
    update(nextData: SessionOrganizerData) {
      const filterChanged =
        nextData.filterKey !== undefined &&
        nextData.filterKey !== lastFilterKey;
      if (nextData.filterKey !== undefined) {
        lastFilterKey = nextData.filterKey;
      }
      if (filterChanged) {
        loadingMore = false;
        loadingMoreNative = false;
        loadMoreNativeOpSeq += 1;
        activeLoadMoreNativeOpId = 0;
        importOpSeq += 1;
        activeImportOpId = 0;
        activeImportSurface = null;
        importingNativeKey = null;
        groupWatermarks.clear();
        loadingGroupKeys.clear();
      }
      data = nextData;
      if (
        nextData.searchQuery !== undefined &&
        treeSearchInput &&
        doc.activeElement !== treeSearchInput
      ) {
        searchDraft = nextData.searchQuery;
        treeSearchInput.value = searchDraft;
        if (searchDraft.trim() && !treeSearchExpanded) {
          setTreeSearchExpanded(true);
        }
      }
      if (nextData.readOnly !== undefined) readOnly = nextData.readOnly;
      if (nextData.hideTrigger !== undefined) {
        hideTrigger = nextData.hideTrigger;
        trigger.hidden = hideTrigger;
      }
      syncIdentity();

      const allRowsNow = collectAllKnownRows();
      const openMenuTargetRow =
        openMenuRowId !== null &&
        openMenuRowId !== "view-options" &&
        !openMenuRowId.startsWith("group:")
          ? allRowsNow.find((row) => row.id === openMenuRowId)
          : undefined;
      const menuStillValid =
        activeMenu?.behavior.isOpen === true &&
        openMenuRowId !== null &&
        !filterChanged &&
        (openMenuRowId === "view-options" ||
          (openMenuRowId.startsWith("group:")
            ? (data.groups ?? []).some(
                (g) =>
                  `group:${g.key}` === openMenuRowId &&
                  g.canHideGroup !== false,
              )
            : openMenuTargetRow !== undefined &&
              Boolean(openMenuTargetRow.archived) === showArchived &&
              computeRowStructuralSig(
                openMenuTargetRow,
                openMenuSurface ?? "dialog",
              ) === openMenuStructuralSig));

      if (menuStillValid && (dialogBehavior.isOpen || treeRoot)) {
        deferredRenderOnMenuClose = true;
        syncFooterControls();
        return;
      }

      renderActiveSurfaces();
    },
    open() {
      dialogBehavior.open(trigger);
    },
    close() {
      dialogBehavior.close("programmatic");
    },
    getState(): SessionOrganizerUiState {
      return {
        dialogOpen: dialogBehavior.isOpen,
        showArchived,
        activeRenameRowId,
        inlineIdentityEditing,
        openMenuRowId: activeMenu?.behavior.isOpen ? openMenuRowId : null,
        pendingRowIds: new Set(pendingRowIds),
        loadingMore,
        importingNativeKey,
        bannerError,
      };
    },
    destroy() {
      clearAgeTimer();
      openGeneration += 1;
      importOpSeq += 1;
      activeImportOpId = 0;
      activeImportSurface = null;
      loadMoreNativeOpSeq += 1;
      activeLoadMoreNativeOpId = 0;
      settlePendingConfirm(false);
      closeRowMenu();
      bag.destroy();
      confirmDialogEl?.remove();
      dialog.remove();
      liveStatusEl.remove();
      treeRoot?.remove();
      treeRowCache.clear();
      dialogRowCache.clear();
      treeGroupCache.clear();
      identityHost.replaceChildren();
    },
  };
}

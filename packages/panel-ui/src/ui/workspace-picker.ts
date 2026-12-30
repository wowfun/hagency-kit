import {
  DisposeBag,
  getOverlayRoot,
  getActiveElementInScope,
  getOwnerDocument,
  isComposingKeyEvent,
  type Destroyable,
} from "@pretty-aui/core/dom";
import { bindPopoverBehavior } from "@pretty-aui/core/overlays";
import { createIcon } from "./icons.js";

export interface WorkspacePickerItem {
  readonly id: string;
  readonly path: string;
  readonly label?: string;
}

export interface DistinguishedWorkspaceItem {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly distinguishingSuffix?: string;
}

export interface WorkspacePickerLabels {
  readonly selectWorkspace?: string;
  readonly searchWorkspaces?: string;
  readonly noMatchingWorkspaces?: string;
  readonly addWorkspace?: string;
}

export interface MountWorkspacePickerOptions {
  readonly container?: HTMLElement;
  /** Parent that owns the popover surface; defaults to the trigger's dialog, shadow root, or document body. */
  readonly overlayParent?: ParentNode | null;
  readonly doc?: Document;
  readonly items?: readonly WorkspacePickerItem[];
  readonly selectedPath?: string | null;
  readonly readOnly?: boolean;
  readonly caseInsensitivePaths?: boolean;
  readonly side?: "top" | "bottom";
  readonly align?: "start" | "end";
  readonly labels?: WorkspacePickerLabels;
  readonly onSelect: (item: WorkspacePickerItem) => void | Promise<void>;
  readonly onAddWorkspace?: () => void | Promise<void>;
}

export interface MountedWorkspacePicker extends Destroyable {
  readonly element: HTMLElement;
  readonly trigger: HTMLButtonElement;
  close(): void;
  update(state: {
    readonly items: readonly WorkspacePickerItem[];
    readonly selectedPath?: string | null;
    readonly readOnly?: boolean;
  }): void;
}

interface ParsedPathSegments {
  readonly segments: readonly string[];
  readonly isWindowsLike: boolean;
}

function parseWorkspaceSegments(rawPath: string): ParsedPathSegments {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { segments: [""], isWindowsLike: false };
  }
  const isUnc = /^\\\\[^\\]+\\[^\\]+/.test(trimmed);
  const isDrive = /^[a-zA-Z]:(?:[/\\]|$)/.test(trimmed);
  const isWindowsLike = isUnc || isDrive || trimmed.includes("\\");

  if (isUnc) {
    const normalized = trimmed.replace(/\//g, "\\").replace(/\\+$/, "");
    const parts = normalized.replace(/^\\\\/, "").split(/\\+/).filter(Boolean);
    if (parts.length <= 2) {
      const root = `\\\\${parts.join("\\")}`;
      return { segments: [root], isWindowsLike: true };
    }
    const shareRoot = `\\\\${parts[0]}\\${parts[1]}`;
    return {
      segments: [shareRoot, ...parts.slice(2)],
      isWindowsLike: true,
    };
  }

  if (isDrive) {
    const drive = `${trimmed.slice(0, 2).toUpperCase()}\\`;
    const rest = trimmed
      .slice(2)
      .replace(/^[/\\]+/, "")
      .replace(/[/\\]+$/, "");
    if (!rest) {
      return { segments: [drive], isWindowsLike: true };
    }
    return {
      segments: [drive, ...rest.split(/[/\\]+/).filter(Boolean)],
      isWindowsLike: true,
    };
  }

  const cleanPosix = trimmed.replace(/\/+$/, "");
  if (!cleanPosix) {
    return { segments: ["/"], isWindowsLike: false };
  }
  const parts = cleanPosix.split(/\/+/).filter(Boolean);
  if (cleanPosix.startsWith("/")) {
    return {
      segments: parts.length > 0 ? ["/", ...parts] : ["/"],
      isWindowsLike: false,
    };
  }
  return {
    segments: parts.length > 0 ? parts : [cleanPosix],
    isWindowsLike,
  };
}

function formatTrailingSegments(
  segments: readonly string[],
  depth: number,
): string {
  const start = Math.max(0, segments.length - depth);
  const slice = segments.slice(start);
  if (slice.length === 0) return "";
  if (slice[0] === "/") {
    return slice.length === 1 ? "/" : `/${slice.slice(1).join("/")}`;
  }
  if (/^[A-Z]:\\$/.test(slice[0]!)) {
    return slice.length === 1
      ? slice[0]!
      : `${slice[0]}${slice.slice(1).join("/")}`;
  }
  return slice.join("/");
}

export function distinguishingPathSuffixes(
  items: readonly WorkspacePickerItem[],
  options?: { readonly caseInsensitive?: boolean },
): DistinguishedWorkspaceItem[] {
  const parsed = items.map((item) => {
    const info = parseWorkspaceSegments(item.path);
    const leaf =
      item.label?.trim() ||
      info.segments[info.segments.length - 1] ||
      item.path;
    return {
      item,
      segments: info.segments,
      isWindowsLike: info.isWindowsLike,
      name: leaf,
    };
  });

  const fold = (value: string, ci: boolean): string =>
    ci ? value.toLowerCase() : value;

  const anyCaseInsensitive =
    Boolean(options?.caseInsensitive) || parsed.some((p) => p.isWindowsLike);

  const groupsByLeaf = new Map<string, number[]>();
  parsed.forEach((entry, idx) => {
    const key = fold(entry.name, anyCaseInsensitive);
    const bucket = groupsByLeaf.get(key);
    if (bucket) bucket.push(idx);
    else groupsByLeaf.set(key, [idx]);
  });

  const suffixes = new Array<string | undefined>(parsed.length);

  for (const indices of groupsByLeaf.values()) {
    if (indices.length <= 1) continue;
    const maxSegs = Math.max(...indices.map((i) => parsed[i]!.segments.length));
    const unresolved = new Set<number>(indices);

    for (let depth = 2; depth <= maxSegs && unresolved.size > 0; depth += 1) {
      const counts = new Map<string, number>();
      const candidateByIdx = new Map<number, string>();
      for (const idx of indices) {
        const display = formatTrailingSegments(parsed[idx]!.segments, depth);
        const key = fold(display, anyCaseInsensitive);
        candidateByIdx.set(idx, display);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      for (const idx of [...unresolved]) {
        const display = candidateByIdx.get(idx)!;
        const key = fold(display, anyCaseInsensitive);
        if ((counts.get(key) ?? 0) === 1 || depth === maxSegs) {
          suffixes[idx] = display;
          unresolved.delete(idx);
        }
      }
    }
  }

  return parsed.map((entry, idx) => ({
    id: entry.item.id,
    path: entry.item.path,
    name: entry.name,
    ...(suffixes[idx] !== undefined
      ? { distinguishingSuffix: suffixes[idx] }
      : {}),
  }));
}

export function mountWorkspacePicker(
  options: MountWorkspacePickerOptions,
): MountedWorkspacePicker {
  const doc =
    options.doc ??
    (options.container ? getOwnerDocument(options.container) : document);
  const bag = new DisposeBag();
  const labels = options.labels;

  const element = doc.createElement("div");
  element.className = "aui-composer__select aui-workspace-picker";

  const trigger = doc.createElement("button");
  trigger.type = "button";
  trigger.className =
    "aui-btn aui-btn--ghost aui-composer__select-trigger aui-workspace-picker__trigger";
  trigger.setAttribute("aria-haspopup", "dialog");
  const folderIcon = createIcon({ doc, name: "folder", size: 14 });
  const labelSpan = doc.createElement("span");
  labelSpan.className = "aui-composer__select-label";
  const chevronIcon = createIcon({ doc, name: "chevron-down", size: 12 });
  trigger.append(folderIcon, labelSpan, chevronIcon);

  const readOnlyBadge = doc.createElement("span");
  readOnlyBadge.className =
    "aui-badge aui-composer__readonly-pill aui-workspace-picker__readonly";
  readOnlyBadge.dataset["readonly"] = "true";
  readOnlyBadge.hidden = true;
  const roFolder = createIcon({ doc, name: "folder", size: 13 });
  const roText = doc.createElement("span");
  readOnlyBadge.append(roFolder, roText);

  const popover = doc.createElement("div");
  popover.className = "aui-root aui-popover aui-workspace-picker__popover";
  popover.setAttribute("role", "dialog");
  popover.setAttribute(
    "aria-label",
    labels?.selectWorkspace ?? "Select workspace",
  );
  popover.hidden = true;

  element.append(trigger, readOnlyBadge);
  if (options.container) {
    options.container.appendChild(element);
  }
  const resolveMountHost = () => getOverlayRoot(trigger, options.overlayParent);
  resolveMountHost().appendChild(popover);

  interface NormalizedWorkspaceEntry {
    readonly entry: DistinguishedWorkspaceItem;
    readonly item: WorkspacePickerItem;
    readonly normalizedPath: string;
    readonly searchHaystack: string;
  }

  let items: readonly WorkspacePickerItem[] = options.items ?? [];
  let distinguished: readonly DistinguishedWorkspaceItem[] = [];
  let normalizedEntries: readonly NormalizedWorkspaceEntry[] = [];
  let selectedPath: string | null = options.selectedPath ?? null;
  let readOnly = Boolean(options.readOnly);
  let query = "";
  let syncOpenList: (() => void) | null = null;

  const normalizeComparePath = (raw: string | null | undefined): string => {
    if (!raw) return "";
    const trimmed = raw.trim().replace(/[/\\]+$/, "") || raw.trim();
    const ci =
      Boolean(options.caseInsensitivePaths) ||
      /^[a-zA-Z]:[/\\]|^\\\\/.test(trimmed);
    return ci ? trimmed.replace(/\\/g, "/").toLowerCase() : trimmed;
  };

  const overlay = bindPopoverBehavior({
    trigger,
    surface: popover,
    resolveMountHost,
    side: options.side ?? "top",
    align: options.align ?? "start",
    closeOnEscape: false,
    initialFocus: "none",
    onOpenChange(isOpen) {
      query = "";
      if (isOpen) {
        renderPopover();
      } else {
        syncOpenList = null;
      }
    },
  });
  bag.add(() => {
    overlay.destroy();
    popover.remove();
  });

  function findSelectedEntry(): DistinguishedWorkspaceItem | undefined {
    const target = normalizeComparePath(selectedPath);
    if (!target) return undefined;
    return normalizedEntries.find((record) => record.normalizedPath === target)
      ?.entry;
  }

  function syncTrigger() {
    distinguished = distinguishingPathSuffixes(
      items,
      options.caseInsensitivePaths !== undefined
        ? { caseInsensitive: options.caseInsensitivePaths }
        : undefined,
    );
    normalizedEntries = distinguished.map((entry, idx) => ({
      entry,
      item: items[idx] ?? { id: entry.id, path: entry.path },
      normalizedPath: normalizeComparePath(entry.path),
      searchHaystack:
        `${entry.name} ${entry.distinguishingSuffix ?? ""} ${entry.path}`.toLowerCase(),
    }));
    const active = findSelectedEntry();
    let displayText = labels?.selectWorkspace ?? "Choose workspace";
    let fullPathTitle = displayText;
    if (active) {
      displayText = active.distinguishingSuffix ?? active.name;
      fullPathTitle = active.path;
    } else if (selectedPath) {
      const fallback = distinguishingPathSuffixes([
        { id: selectedPath, path: selectedPath },
      ])[0];
      if (fallback) {
        displayText = fallback.name;
        fullPathTitle = selectedPath;
      }
    }

    labelSpan.textContent = displayText;
    roText.textContent = displayText;
    const aria = `${labels?.selectWorkspace ?? "Workspace"}: ${displayText}`;
    trigger.setAttribute("aria-label", aria);
    trigger.title = fullPathTitle;
    readOnlyBadge.setAttribute("aria-label", aria);
    readOnlyBadge.title = fullPathTitle;

    trigger.hidden = readOnly;
    readOnlyBadge.hidden = !readOnly;
    if (readOnly && overlay.isOpen) {
      overlay.close();
    }
  }

  function renderPopover() {
    popover.replaceChildren();

    let searchInput: HTMLInputElement | undefined;
    const list = doc.createElement("div");
    list.className = "aui-picker-choices aui-workspace-picker__list";
    list.setAttribute("role", "listbox");
    list.setAttribute(
      "aria-label",
      labels?.selectWorkspace ?? "Select workspace",
    );

    const empty = doc.createElement("div");
    empty.className = "aui-picker-provider";
    empty.setAttribute("role", "status");
    empty.textContent =
      labels?.noMatchingWorkspaces ?? "No matching workspaces";
    empty.hidden = true;

    const drawList = () => {
      const activeNorm = normalizeComparePath(selectedPath);
      const focusedPath = (
        getActiveElementInScope(popover) as HTMLElement | null
      )?.dataset["workspacePath"];
      list.replaceChildren();
      const needle = query.trim().toLowerCase();
      const terms = needle ? needle.split(/\s+/).filter(Boolean) : [];
      const matches =
        terms.length === 0
          ? normalizedEntries
          : normalizedEntries.filter((record) =>
              terms.every((t) => record.searchHaystack.includes(t)),
            );

      const optionEls: HTMLButtonElement[] = [];
      let focusedOpt: HTMLButtonElement | undefined;
      let selectedOpt: HTMLButtonElement | undefined;

      for (const record of matches) {
        const { entry, item: rawItem, normalizedPath } = record;
        const isSelected = Boolean(activeNorm) && normalizedPath === activeNorm;
        const rowBtn = doc.createElement("button");
        rowBtn.type = "button";
        rowBtn.className = "aui-menu__item aui-workspace-picker__option";
        rowBtn.setAttribute("role", "option");
        rowBtn.setAttribute("aria-selected", String(isSelected));
        rowBtn.dataset["workspacePath"] = entry.path;
        rowBtn.title = entry.path;

        const lead = createIcon({ doc, name: "folder", size: 14 });
        const nameEl = doc.createElement("span");
        nameEl.className = "aui-picker-name";
        nameEl.textContent = entry.name;
        rowBtn.append(lead, nameEl);

        if (entry.distinguishingSuffix) {
          const suffixEl = doc.createElement("small");
          suffixEl.className = "aui-workspace-picker__suffix";
          suffixEl.textContent = entry.distinguishingSuffix;
          rowBtn.appendChild(suffixEl);
        }
        if (isSelected) {
          rowBtn.appendChild(createIcon({ doc, name: "check", size: 14 }));
          selectedOpt ??= rowBtn;
        }
        if (focusedPath && entry.path === focusedPath) {
          focusedOpt ??= rowBtn;
        }

        rowBtn.addEventListener("click", () => {
          overlay.close("selection");
          void options.onSelect(rawItem);
        });
        list.appendChild(rowBtn);
        optionEls.push(rowBtn);
      }

      const activeOpt = focusedOpt ?? selectedOpt ?? optionEls[0];
      for (const opt of optionEls) {
        opt.tabIndex = opt === activeOpt ? 0 : -1;
      }
      focusedOpt?.focus({ preventScroll: true });
      const hasMatches = list.childElementCount > 0;
      list.hidden = !hasMatches;
      empty.hidden = hasMatches;
    };
    syncOpenList = drawList;

    list.addEventListener("focusin", (event: FocusEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target?.tagName === "BUTTON" &&
        target.getAttribute("role") === "option"
      ) {
        for (const opt of Array.from(
          list.querySelectorAll<HTMLButtonElement>('button[role="option"]'),
        )) {
          opt.tabIndex = opt === target ? 0 : -1;
        }
      }
    });

    if (items.length >= 2) {
      searchInput = doc.createElement("input");
      searchInput.type = "search";
      searchInput.className = "aui-input aui-picker-search";
      searchInput.dataset["auiFocusSuppress"] = "true";
      searchInput.placeholder = labels?.searchWorkspaces ?? "Search workspaces";
      searchInput.setAttribute("aria-label", searchInput.placeholder);
      searchInput.value = query;
      searchInput.addEventListener("input", () => {
        query = searchInput!.value;
        drawList();
      });
      popover.appendChild(searchInput);
    }

    popover.append(list, empty);

    let addBtn: HTMLButtonElement | undefined;
    if (options.onAddWorkspace) {
      if (items.length > 0) {
        const sep = doc.createElement("hr");
        sep.className = "aui-menu__separator";
        sep.setAttribute("aria-hidden", "true");
        popover.appendChild(sep);
      }
      addBtn = doc.createElement("button");
      addBtn.type = "button";
      addBtn.className = "aui-menu__item aui-workspace-picker__add";
      const plusIcon = createIcon({ doc, name: "folder-plus", size: 14 });
      const addLabel = doc.createElement("span");
      addLabel.className = "aui-picker-name";
      addLabel.textContent = labels?.addWorkspace ?? "Add workspace…";
      addBtn.append(plusIcon, addLabel);
      addBtn.addEventListener("click", () => {
        overlay.close("selection");
        void options.onAddWorkspace?.();
      });
      popover.appendChild(addBtn);
    }

    drawList();

    const firstTarget =
      searchInput ??
      list.querySelector<HTMLElement>('[aria-selected="true"]') ??
      list.querySelector<HTMLElement>("button") ??
      addBtn;
    firstTarget?.focus({ preventScroll: true });
    overlay.updatePosition();
  }

  bag.listen(popover, "keydown", (event: KeyboardEvent) => {
    if (isComposingKeyEvent(event)) return;
    const win = doc.defaultView;
    const inSearch =
      win && event.target instanceof win.HTMLInputElement
        ? true
        : (event.target as HTMLElement | null)?.tagName === "INPUT";

    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      overlay.close("escape");
      trigger.focus({ preventScroll: true });
      return;
    }

    const focusables = Array.from(
      popover.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
    ).filter((b) => !b.closest("[hidden]"));
    if (focusables.length === 0) return;

    if (inSearch && event.key === "Enter") {
      event.preventDefault();
      const firstOption = popover.querySelector<HTMLButtonElement>(
        '.aui-workspace-picker__list button[role="option"]',
      );
      (firstOption ?? focusables[0])?.focus();
      return;
    }

    const currentIdx = focusables.indexOf(
      getActiveElementInScope(popover) as HTMLButtonElement,
    );
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next =
        event.key === "ArrowDown"
          ? currentIdx + 1
          : (currentIdx < 0 ? focusables.length : currentIdx) - 1;
      focusables[(next + focusables.length) % focusables.length]?.focus();
    } else if (!inSearch && event.key === "Home") {
      event.preventDefault();
      focusables[0]?.focus();
    } else if (!inSearch && event.key === "End") {
      event.preventDefault();
      focusables[focusables.length - 1]?.focus();
    }
  });

  syncTrigger();

  return {
    element,
    trigger,
    close: () => overlay.close(),
    update(next) {
      const sameItems =
        items.length === next.items.length &&
        items.every(
          (prev, idx) =>
            prev.id === next.items[idx]?.id &&
            prev.path === next.items[idx]?.path &&
            prev.label === next.items[idx]?.label,
        );
      const nextSelected =
        next.selectedPath !== undefined ? next.selectedPath : selectedPath;
      const sameSelected =
        normalizeComparePath(selectedPath) ===
        normalizeComparePath(nextSelected);
      const nextReadOnly =
        next.readOnly !== undefined ? next.readOnly : readOnly;
      const sameReadOnly = readOnly === nextReadOnly;

      items = next.items;
      selectedPath = nextSelected;
      readOnly = nextReadOnly;
      syncTrigger();
      if (overlay.isOpen && (!sameItems || !sameSelected || !sameReadOnly)) {
        const hadSearch = Boolean(
          popover.querySelector<HTMLInputElement>(".aui-picker-search"),
        );
        const wantsSearch = items.length >= 2;
        if (syncOpenList && hadSearch === wantsSearch) {
          syncOpenList();
          overlay.updatePosition();
        } else {
          renderPopover();
        }
      }
    },
    destroy() {
      bag.destroy();
      element.remove();
    },
  };
}

import {
  DisposeBag,
  getActiveElementInScope,
  getOwnerDocument,
  getOwnerWindow,
  isComposingKeyEvent,
  reconcileChildren,
  type Destroyable,
} from "@pretty-aui/core/dom";
import { copyTextWithFallback } from "./button.js";
import { createConfirmDialog, type MountedConfirmDialog } from "./dialog.js";
import {
  createWorkspaceFileTreeController,
  formatPathLabelParts,
  getTreeParentRelativePath,
  isBlockedTreeLink as isBlocked,
  isValidTreeMoveTarget,
  joinWorkspaceAbsolutePath,
  normalizeTreeRelativePath,
  resolveTreeMoveTarget,
  validateExclusionRulePattern,
  type FileTreeEntryKind,
  type FileTreeNode,
  type FileTreeTextSearchMatch,
  type WorkspaceFileTreeController,
  type WorkspaceFileTreeControllerOptions,
  type WorkspaceFileTreeState,
} from "./file-tree-controller.js";
import { classifyFileIcon, createIcon, setButtonIcon } from "./icons.js";
import {
  createMenu,
  type MenuEntryDescriptor,
  type MountedMenu,
} from "./menu.js";
import { createPopover, type MountedPopover } from "./popover.js";

let nextDescriptionId = 0;
const MAX_RENDERED_TREE_ROWS = 1_500;

function isApplePlatform(win: Window | null): boolean {
  const nav = win?.navigator;
  if (!nav) return false;
  const platform =
    (nav as Navigator & { readonly userAgentData?: { platform?: string } })
      .userAgentData?.platform ??
    nav.platform ??
    nav.userAgent ??
    "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

export type FileNavigatorMode = "page" | "push" | "overlay" | "fill";

export interface FileTreeLabels {
  readonly treeAria?: string;
  readonly searchPlaceholder?: string;
  readonly findInFolder?: string;
  readonly searchResultsAria?: string;
  readonly searchTextPlaceholder?: string;
  readonly searchResultsHint?: string;
  readonly exitFolderSearch?: string;
  readonly partialSearch?: string;
  readonly searchToggle?: string;
  readonly clearSearch?: string;
  readonly searchSettings?: string;
  readonly showHiddenFiles?: string;
  readonly hideHiddenFiles?: string;
  readonly respectGitignore?: string;
  readonly exclusionsHeading?: string;
  readonly exclusionInputPlaceholder?: string;
  readonly addExclusion?: string;
  readonly removeExclusion?: (pattern: string) => string;
  readonly reload?: string;
  readonly retry?: string;
  readonly loading?: string;
  readonly searching?: string;
  readonly emptyDirectory?: string;
  readonly emptySearch?: string;
  readonly emptyTextSearch?: string;
  readonly emptySearchFilterHint?: string;
  readonly directoryTruncated?: string;
  readonly searchTruncated?: string;
  readonly searchIndexTruncated?: string;
  readonly matchCount?: (count: number) => string;
  readonly pinFile?: string;
  readonly unpinFile?: string;
  readonly openFile?: string;
  readonly linked?: string;
  readonly brokenLink?: string;
  readonly circularLink?: string;
  readonly unavailableLink?: string;
  readonly readOnlyEntry?: string;
  readonly removeLink?: string;
  readonly removedLink?: (name: string) => string;
  readonly entryNotWritable?: string;
  readonly entryChanged?: string;
  readonly confirmRemoveLink?: (name: string, relativePath: string) => string;
  readonly newFile?: string;
  readonly newFolder?: string;
  readonly newFilePlaceholder?: string;
  readonly newFolderPlaceholder?: string;
  readonly revealInFileManager?: string;
  readonly copyPath?: string;
  readonly copyAbsolutePath?: string;
  readonly copyRelativePath?: string;
  readonly copiedPath?: string;
  readonly rename?: string;
  readonly renameAria?: (name: string) => string;
  readonly delete?: string;
  readonly deletePermanently?: string;
  readonly confirmDeleteTitle?: string;
  readonly confirmDeleteFile?: (name: string, relativePath: string) => string;
  readonly confirmDeleteFolder?: (name: string, relativePath: string) => string;
  readonly cancel?: string;
  readonly deletedItem?: (name: string) => string;
  readonly movedItem?: (name: string, targetDir: string) => string;
  readonly rowActionsAria?: (name: string) => string;
  readonly resizeNavigator?: string;
  readonly invalidCharacters?: string;
  readonly emptyName?: string;
  readonly relativeNameRequired?: string;
  readonly invalidPathSegment?: string;
  readonly singleNameWithoutSlashes?: string;
  readonly duplicateExclusionRule?: string;
  readonly exclusionEmpty?: string;
  readonly exclusionWildcardsUnsupported?: string;
  readonly exclusionInvalidSegment?: string;
  readonly searchFailed?: string;
  readonly loadDirectoryFailed?: string;
}

export type FileTreeDeleteOptions =
  | { readonly permanent: boolean; readonly linkOnly?: false }
  | { readonly permanent: true; readonly linkOnly: true };

export interface FileTreeMutationCallbacks {
  readonly onTogglePinFile?: (
    relativePath: string,
    nextPinned: boolean,
  ) => void | Promise<void>;
  readonly onCopyPath?: (
    copiedPath: string,
    copied: boolean,
    kind?: "relative" | "absolute",
  ) => void;
  readonly onCreateFile?: (
    parentRelativePath: string,
    name: string,
  ) => void | string | Promise<void | string>;
  readonly onCreateFolder?: (
    parentRelativePath: string,
    name: string,
  ) => void | string | Promise<void | string>;
  readonly onRename?: (
    oldRelativePath: string,
    newRelativePath: string,
    kind: FileTreeEntryKind,
  ) => void | string | Promise<void | string>;
  readonly onMove?: (
    sourceRelativePath: string,
    destinationRelativePath: string,
    kind: FileTreeEntryKind,
  ) => void | string | Promise<void | string>;
  readonly supportsTrash?: boolean;
  readonly onDelete?: (
    relativePath: string,
    kind: FileTreeEntryKind,
    options: FileTreeDeleteOptions,
  ) => void | Promise<void>;
  readonly confirmPermanentDelete?: (
    relativePath: string,
    kind: FileTreeEntryKind,
    name: string,
    options: FileTreeDeleteOptions,
  ) => boolean | Promise<boolean>;
  readonly onRevealInFileManager?: (
    relativePath: string,
    kind: FileTreeEntryKind | "root",
  ) => void | Promise<void>;
}

export interface MountFileTreeOptions extends FileTreeMutationCallbacks {
  readonly onFindInFolder?: (folder: string) => void;
  /** Navigation only, without row actions or context menus. */
  readonly picker?: boolean;
  readonly container: HTMLElement;
  /** Optional host container for the inline open/mutation error alert. */
  readonly errorHost?: HTMLElement;
  readonly doc?: Document;
  readonly controller: WorkspaceFileTreeController;
  readonly activeRelativePath?: string | null;
  readonly pinnedPaths?: ReadonlySet<string>;
  readonly readOnly?: boolean;
  readonly labels?: FileTreeLabels;
  readonly onSelectFile: (
    relativePath: string,
    line?: number,
  ) => void | Promise<void>;
}

export interface MountedFileTree extends Destroyable {
  readonly root: HTMLElement;
  setController(nextController: WorkspaceFileTreeController): void;
  setActivePath(relativePath: string | null): void;
  setPinnedPaths(pinnedPaths: ReadonlySet<string>): void;
  setSupportsTrash(supported: boolean): void;
  focus(): void;
  focusPath(relativePath: string): void;
  openFile(relativePath: string, line?: number): Promise<void>;
  resetOpenState(): void;
  startCreate(kind: "file" | "directory", parentRelativePath?: string): void;
  startRename(relativePath: string): void;
  openRootContextMenu(triggerEl?: HTMLElement): void;
  syncNow(): void;
}

export interface MountFileNavigatorOptions extends FileTreeMutationCallbacks {
  readonly container: HTMLElement;
  readonly doc?: Document;
  readonly controller: WorkspaceFileTreeController;
  readonly workspaceControl?: HTMLElement;
  readonly page?: boolean;
  readonly searchBarVisible?: boolean;
  readonly showHiddenToggle?: boolean;
  readonly activeRelativePath?: string | null;
  readonly pinnedPaths?: ReadonlySet<string>;
  readonly readOnly?: boolean;
  readonly initialWidthPx?: number;
  readonly labels?: FileTreeLabels;
  readonly onSelectFile: (
    relativePath: string,
    line?: number,
  ) => void | Promise<void>;
  readonly onClose?: () => void;
  readonly onModeChange?: (mode: FileNavigatorMode) => void;
  readonly onWidthChange?: (widthPx: number) => void;
  readonly getReturnFocusTarget?: () => HTMLElement | null;
}

export interface MountedFileNavigator extends Destroyable {
  readonly root: HTMLElement;
  readonly tree: MountedFileTree;
  readonly searchInput: HTMLInputElement;
  setController(nextController: WorkspaceFileTreeController): void;
  setActivePath(relativePath: string | null): void;
  setPinnedPaths(pinnedPaths: ReadonlySet<string>): void;
  setSupportsTrash(supported: boolean): void;
  setSearchBarVisible(visible: boolean): void;
  focusSearch(): void;
  focusPath(relativePath: string): void;
  getMode(): FileNavigatorMode;
  measureLayout(overrideRowWidthPx?: number): FileNavigatorMode;
  syncNow(): void;
}

export interface MountFilesPageOptions extends FileTreeMutationCallbacks {
  readonly container: HTMLElement;
  readonly doc?: Document;
  readonly controller: WorkspaceFileTreeController;
  readonly workspaceControl?: HTMLElement;
  readonly showHiddenToggle?: boolean;
  readonly activeRelativePath?: string | null;
  readonly pinnedPaths?: ReadonlySet<string>;
  readonly readOnly?: boolean;
  readonly labels?: FileTreeLabels;
  readonly onSelectFile: MountFileNavigatorOptions["onSelectFile"];
}

export interface MountedFilesPage extends Destroyable {
  readonly root: HTMLElement;
  readonly headerEl: HTMLElement;
  readonly navigator: MountedFileNavigator;
  setController(nextController: WorkspaceFileTreeController): void;
  setActivePath(relativePath: string | null): void;
  setPinnedPaths(pinnedPaths: ReadonlySet<string>): void;
  setSupportsTrash(supported: boolean): void;
  revealPath(relativePath: string): Promise<void>;
  syncNow(): void;
}

interface FileTreeSharedOptions extends FileTreeMutationCallbacks {
  readonly activeRelativePath?: string | null;
  readonly pinnedPaths?: ReadonlySet<string>;
  readonly readOnly?: boolean;
  readonly labels?: FileTreeLabels;
  readonly onSelectFile: MountFileNavigatorOptions["onSelectFile"];
}

function pickFileTreeSharedOptions(
  options: FileTreeSharedOptions,
): FileTreeSharedOptions {
  return {
    activeRelativePath: options.activeRelativePath ?? null,
    onSelectFile: options.onSelectFile,
    ...(options.pinnedPaths ? { pinnedPaths: options.pinnedPaths } : {}),
    ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
    ...(options.labels ? { labels: options.labels } : {}),
    ...(options.onTogglePinFile
      ? { onTogglePinFile: options.onTogglePinFile }
      : {}),
    ...(options.onCopyPath ? { onCopyPath: options.onCopyPath } : {}),
    ...(options.onCreateFile ? { onCreateFile: options.onCreateFile } : {}),
    ...(options.onCreateFolder
      ? { onCreateFolder: options.onCreateFolder }
      : {}),
    ...(options.onRename ? { onRename: options.onRename } : {}),
    ...(options.onMove ? { onMove: options.onMove } : {}),
    ...(options.supportsTrash !== undefined
      ? { supportsTrash: options.supportsTrash }
      : {}),
    ...(options.onDelete ? { onDelete: options.onDelete } : {}),
    ...(options.confirmPermanentDelete
      ? { confirmPermanentDelete: options.confirmPermanentDelete }
      : {}),
    ...(options.onRevealInFileManager
      ? { onRevealInFileManager: options.onRevealInFileManager }
      : {}),
  };
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function createPathLabel(doc: Document, path: string): HTMLSpanElement {
  const el = doc.createElement("span");
  el.className = "aui-path-label";
  const dirSpan = doc.createElement("span");
  dirSpan.className = "aui-path-label__dir";
  const dirBdi = doc.createElement("bdi");
  dirSpan.appendChild(dirBdi);
  const nameSpan = doc.createElement("span");
  nameSpan.className = "aui-path-label__name";
  el.append(dirSpan, nameSpan);
  updatePathLabel(el, path);
  return el;
}

export function updatePathLabel(el: HTMLElement, path: string): void {
  const parts = formatPathLabelParts(path);
  const dirSpan = el.querySelector<HTMLElement>(".aui-path-label__dir");
  const nameSpan = el.querySelector<HTMLElement>(".aui-path-label__name");
  el.title = parts.fullPath;
  if (dirSpan) {
    const dirBdi = dirSpan.firstElementChild;
    if (dirBdi && dirBdi.tagName === "BDI") {
      dirBdi.textContent = parts.dirPrefix;
    } else {
      dirSpan.textContent = parts.dirPrefix;
    }
    dirSpan.hidden = !parts.dirPrefix;
  }
  if (nameSpan) {
    nameSpan.textContent = parts.fileName;
  }
}

function renderHighlightedName(
  doc: Document,
  target: HTMLElement,
  name: string,
  ranges?: readonly (readonly [number, number])[],
): void {
  if (!ranges || ranges.length === 0) {
    if (target.childElementCount > 0 || target.textContent !== name) {
      target.textContent = name;
    }
    return;
  }
  const frag = doc.createDocumentFragment();
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) {
      frag.appendChild(doc.createTextNode(name.slice(cursor, start)));
    }
    const mark = doc.createElement("mark");
    mark.className = "aui-file-tree__mark";
    mark.textContent = name.slice(start, end);
    frag.appendChild(mark);
    cursor = end;
  }
  if (cursor < name.length) {
    frag.appendChild(doc.createTextNode(name.slice(cursor)));
  }
  target.replaceChildren(frag);
}

function validateCreatePathInput(
  raw: string,
  labels?: FileTreeLabels,
):
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly reason: string } {
  if (raw.includes("\0")) {
    return {
      ok: false,
      reason: labels?.invalidCharacters ?? "Name contains invalid characters.",
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: labels?.emptyName ?? "Name cannot be empty." };
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    return {
      ok: false,
      reason:
        labels?.relativeNameRequired ??
        "Enter a relative name inside this folder.",
    };
  }
  const rawSegments = trimmed.replace(/\\/g, "/").split("/");
  const clean: string[] = [];
  for (const seg of rawSegments) {
    const s = seg.trim();
    if (!s || s === "." || s === "..") {
      return {
        ok: false,
        reason: labels?.invalidPathSegment ?? "Invalid path segment.",
      };
    }
    clean.push(s);
  }
  return { ok: true, normalized: clean.join("/") };
}

function validateRenameInput(
  raw: string,
  labels?: FileTreeLabels,
):
  | { readonly ok: true; readonly name: string }
  | { readonly ok: false; readonly reason: string } {
  if (raw.includes("\0")) {
    return {
      ok: false,
      reason: labels?.invalidCharacters ?? "Name contains invalid characters.",
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: labels?.emptyName ?? "Name cannot be empty." };
  }
  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
  ) {
    return {
      ok: false,
      reason:
        labels?.singleNameWithoutSlashes ??
        "Enter a single valid name without slashes.",
    };
  }
  return { ok: true, name: trimmed };
}

function isNameSearch(state: WorkspaceFileTreeState): boolean {
  return state.searchFolder === null && Boolean(state.query.trim());
}

function pickInlineEditSelectionRange(
  name: string,
  kind: FileTreeEntryKind,
): readonly [number, number] {
  if (kind === "directory") return [0, name.length];
  const dot = name.lastIndexOf(".");
  if (dot > 0) return [0, dot];
  return [0, name.length];
}

export function mountFileTree(options: MountFileTreeOptions): MountedFileTree {
  const doc = options.doc ?? getOwnerDocument(options.container);
  const win = getOwnerWindow(options.container);
  const bag = new DisposeBag();
  const labels = options.labels;
  const navigationOnly = Boolean(options.picker);
  const readOnly = Boolean(options.readOnly || navigationOnly);
  let supportsTrash = Boolean(options.supportsTrash);

  const root = doc.createElement("div");
  root.className = "aui-file-tree";

  const liveStatus = doc.createElement("span");
  liveStatus.className = "aui-sr-only";
  liveStatus.setAttribute("role", "status");
  liveStatus.setAttribute("aria-live", "polite");

  const actionErrorEl = doc.createElement("p");
  actionErrorEl.className = "aui-file-tree__error";
  actionErrorEl.setAttribute("role", "alert");
  actionErrorEl.hidden = true;

  let openSequence = 0;
  const clearActionError = () => {
    if (!actionErrorEl.hidden) {
      actionErrorEl.hidden = true;
      actionErrorEl.textContent = "";
    }
  };
  const resetOpenState = () => {
    openSequence += 1;
    clearActionError();
  };
  const showActionError = (err: unknown) => {
    if (bag.isDestroyed) return;
    const message =
      typeof err === "string"
        ? err
        : err instanceof Error && err.message
          ? err.message
          : String(err);
    actionErrorEl.textContent = message;
    actionErrorEl.hidden = false;
  };
  const openFile = async (path: string, line?: number) => {
    resetOpenState();
    const sequence = openSequence;
    try {
      if (line === undefined) await options.onSelectFile(path);
      else await options.onSelectFile(path, line);
    } catch (error) {
      if (sequence === openSequence) showActionError(error);
    }
  };

  const listEl = doc.createElement("div");
  listEl.className = "aui-file-tree__list";
  listEl.setAttribute("role", "tree");
  listEl.tabIndex = -1;
  listEl.setAttribute("aria-label", labels?.treeAria ?? "Workspace files");

  if (options.errorHost) {
    options.errorHost.appendChild(actionErrorEl);
    bag.add(() => actionErrorEl.remove());
  } else {
    root.append(actionErrorEl);
  }
  root.append(listEl, liveStatus);
  options.container.appendChild(root);

  const canMove = !readOnly && Boolean(options.onMove || options.onRename);
  const isWritable = (node: FileTreeNode) =>
    !readOnly && !node.readOnly && !isBlocked(node);
  const canTogglePin = (node: FileTreeNode) =>
    !readOnly &&
    node.kind !== "directory" &&
    !isBlocked(node) &&
    (!node.readOnly ||
      pinnedPaths.has(node.canonicalRelativePath ?? node.relativePath));
  const canRemove = (node: FileTreeNode) =>
    !readOnly &&
    Boolean(options.onDelete) &&
    (node.linkState ? Boolean(node.canUnlink) : isWritable(node));
  // Share the few possible descriptions between rows, including off-screen siblings.
  const descriptionIds = new Map<string, string>();
  const describeAccess = (status: string) => {
    const existing = descriptionIds.get(status);
    if (existing) return existing;
    const description = doc.createElement("span");
    description.id = "aui-tree-access-" + ++nextDescriptionId;
    description.hidden = true;
    description.textContent = status;
    root.append(description);
    descriptionIds.set(status, description.id);
    return description.id;
  };
  const linkLabels = {
    resolved: labels?.linked ?? "Link",
    broken: labels?.brokenLink ?? "Broken link",
    cycle: labels?.circularLink ?? "Circular link",
    unavailable: labels?.unavailableLink ?? "Link unavailable",
  };
  const DRAG_EXPAND_DELAY_MS = 550;

  let controller = options.controller;
  let unsubscribeController: (() => void) | null = null;
  let activeRelativePath: string | null = options.activeRelativePath ?? null;
  let focusedTreePath: string | null = activeRelativePath;
  let pinnedPaths: ReadonlySet<string> = options.pinnedPaths ?? new Set();
  let activeMenu: MountedMenu | null = null;
  let cleanupMenuModifiers: (() => void) | null = null;
  let dirty = false;

  interface ActiveInlineEdit {
    readonly mode: "create-file" | "create-folder" | "rename";
    readonly parentRelativePath: string;
    readonly targetRelativePath?: string;
    readonly targetKind?: FileTreeEntryKind;
    readonly originalName?: string;
    readonly depth: number;
    readonly wrapperEl: HTMLDivElement;
    readonly iconSlot: HTMLSpanElement;
    readonly input: HTMLInputElement;
    readonly errorEl: HTMLParagraphElement;
    committing: boolean;
    cancelling: boolean;
  }

  let inlineEdit: ActiveInlineEdit | null = null;

  interface ActiveTreeDrag {
    readonly relativePath: string;
    readonly kind: FileTreeEntryKind;
  }
  let activeDrag: ActiveTreeDrag | null = null;
  let dropHighlightRowEl: HTMLElement | null = null;
  let autoExpandTimer: ReturnType<typeof setTimeout> | null = null;
  let autoExpandTargetDir: string | null = null;
  let moveInFlight = false;

  const clearAutoExpandTimer = () => {
    if (autoExpandTimer !== null) {
      clearTimeout(autoExpandTimer);
      autoExpandTimer = null;
    }
    autoExpandTargetDir = null;
  };

  const clearDropFeedback = () => {
    if (dropHighlightRowEl) {
      delete dropHighlightRowEl.dataset["dropTarget"];
      dropHighlightRowEl = null;
    }
    if (root.dataset["dropTarget"]) {
      delete root.dataset["dropTarget"];
    }
    clearAutoExpandTimer();
  };

  const clearDragState = () => {
    clearDropFeedback();
    for (const cached of rowCache.values()) {
      if (cached.rowEl.dataset["dragging"]) {
        delete cached.rowEl.dataset["dragging"];
      }
    }
    activeDrag = null;
  };
  bag.add(clearDragState);

  const setDropFeedback = (
    targetDir: string,
    directDirRow: CachedTreeRow | null,
  ) => {
    let nextRowEl: HTMLElement | null = null;
    if (targetDir) {
      if (directDirRow && directDirRow.node.relativePath === targetDir) {
        nextRowEl = directDirRow.rowEl;
      } else {
        const direct = rowCache.get(`browse:${targetDir}`);
        if (direct?.isDir) {
          nextRowEl = direct.rowEl;
        }
      }
    }

    if (dropHighlightRowEl && dropHighlightRowEl !== nextRowEl) {
      delete dropHighlightRowEl.dataset["dropTarget"];
      dropHighlightRowEl = null;
    }
    if (nextRowEl) {
      if (root.dataset["dropTarget"]) delete root.dataset["dropTarget"];
      nextRowEl.dataset["dropTarget"] = "true";
      dropHighlightRowEl = nextRowEl;
    } else {
      root.dataset["dropTarget"] = "root";
    }

    if (directDirRow && directDirRow.isDir && !directDirRow.node.expanded) {
      const expandPath = directDirRow.node.relativePath;
      if (autoExpandTargetDir !== expandPath) {
        clearAutoExpandTimer();
        autoExpandTargetDir = expandPath;
        autoExpandTimer = setTimeout(() => {
          autoExpandTimer = null;
          if (bag.isDestroyed || !activeDrag) return;
          void controller.setDirectoryExpanded(expandPath, true);
        }, DRAG_EXPAND_DELAY_MS);
      }
    } else {
      clearAutoExpandTimer();
    }
  };

  const writableDestination = (targetDir: string) => {
    if (!targetDir) return !readOnly;
    const target = rowCache.get(`browse:${targetDir}`)?.node;
    return target?.kind === "directory" && isWritable(target);
  };

  const performTreeMove = async (
    sourceRelativePath: string,
    sourceKind: FileTreeEntryKind,
    targetDir: string,
  ): Promise<void> => {
    const source = rowCache.get(`browse:${sourceRelativePath}`)?.node;
    if (
      bag.isDestroyed ||
      moveInFlight ||
      !source ||
      !isWritable(source) ||
      !writableDestination(targetDir)
    )
      return;
    const resolved = resolveTreeMoveTarget(
      sourceRelativePath,
      sourceKind,
      targetDir,
    );
    if (!resolved.valid) return;
    const handler = options.onMove ?? options.onRename;
    if (!handler) return;

    clearActionError();
    moveInFlight = true;
    try {
      const returned = await handler(
        resolved.sourceRelativePath,
        resolved.destinationRelativePath,
        sourceKind,
      );
      moveInFlight = false;
      if (bag.isDestroyed) return;
      const finalPath =
        typeof returned === "string" && returned
          ? returned
          : resolved.destinationRelativePath;
      const movedName =
        finalPath.split("/").at(-1) || resolved.sourceRelativePath;
      announce(
        labels?.movedItem
          ? labels.movedItem(movedName, resolved.targetDir)
          : resolved.targetDir
            ? `Moved ${movedName} to ${resolved.targetDir}.`
            : `Moved ${movedName} to workspace root.`,
      );
      render();
      const oldParent = getTreeParentRelativePath(resolved.sourceRelativePath);
      const newParent = getTreeParentRelativePath(finalPath);
      const treeState = controller.getState();
      const sourceStillCached =
        treeState.dirCache
          .get(oldParent)
          ?.entries.some(
            (entry) => entry.relativePath === resolved.sourceRelativePath,
          ) ?? false;
      const destMissingInLoadedParent =
        newParent !== oldParent &&
        treeState.dirCache.has(newParent) &&
        !(
          treeState.dirCache
            .get(newParent)
            ?.entries.some((entry) => entry.relativePath === finalPath) ?? false
        );
      if (sourceStillCached || destMissingInLoadedParent) {
        if (sourceKind === "directory") {
          controller.renameDirectoryPrefix(
            resolved.sourceRelativePath,
            finalPath,
          );
        }
        if (sourceStillCached) {
          await controller.loadDirectory(oldParent, { force: true });
        }
        if (destMissingInLoadedParent && !bag.isDestroyed) {
          await controller.loadDirectory(newParent, { force: true });
        }
        if (bag.isDestroyed) return;
        render();
      }
      focusPathNow(finalPath);
    } catch (err) {
      showActionError(err);
    } finally {
      moveInFlight = false;
    }
  };

  const closeMenu = () => {
    cleanupMenuModifiers?.();
    cleanupMenuModifiers = null;
    const menu = activeMenu;
    activeMenu = null;
    menu?.destroy();
  };
  bag.add(closeMenu);

  const isVisibleInDom = (): boolean =>
    root.isConnected && !root.closest("[hidden]");

  interface CachedTreeRow {
    readonly rowEl: HTMLDivElement;
    readonly selectBtn: HTMLButtonElement;
    readonly chevronSlot: HTMLSpanElement;
    readonly iconSlot: HTMLSpanElement;
    readonly nameSpan: HTMLSpanElement;
    readonly statusSpan: HTMLSpanElement;
    pinBtn: HTMLButtonElement | null;
    moreBtn: HTMLButtonElement | null;
    node: FileTreeNode;
    iconName: string;
    nameSig: string;
    statusSig: string;
    depth: number;
    isDir: boolean;
    pinned: boolean;
  }

  const rowCache = new Map<string, CachedTreeRow>();
  const rowByElement = new WeakMap<HTMLElement, CachedTreeRow>();
  let renderedItemButtons: HTMLButtonElement[] = [];
  let overflowNoticeEl: HTMLDivElement | null = null;
  let activeRovingBtn: HTMLButtonElement | null = null;

  const visibleNode = (path: string) => {
    const state = controller.getState();
    return rowCache.get(`${isNameSearch(state) ? "search" : "browse"}:${path}`)
      ?.node;
  };

  const hasVisiblePath = (relativePath: string): boolean => {
    if (!relativePath) return false;
    return (
      rowCache.has(`browse:${relativePath}`) ||
      rowCache.has(`search:${relativePath}`)
    );
  };

  const setRovingTabStop = (targetBtn: HTMLButtonElement) => {
    if (activeRovingBtn && activeRovingBtn !== targetBtn) {
      activeRovingBtn.tabIndex = -1;
    }
    targetBtn.tabIndex = 0;
    activeRovingBtn = targetBtn;
    focusedTreePath = targetBtn.dataset["path"] ?? null;
  };

  const focusTreeItem = (targetBtn: HTMLButtonElement | undefined) => {
    if (!targetBtn) return;
    setRovingTabStop(targetBtn);
    targetBtn.focus({ preventScroll: true });
    if (navigationOnly)
      targetBtn.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };

  const focusTree = () => {
    if (dirty) render();
    const fallback =
      (activeRovingBtn?.isConnected ? activeRovingBtn : undefined) ??
      renderedItemButtons[0];
    if (fallback) {
      focusTreeItem(fallback);
    } else {
      listEl.focus({ preventScroll: true });
    }
  };

  const focusPathNow = (relativePath: string) => {
    if (dirty) render();
    const button = renderedItemButtons.find(
      (item) => item.dataset["path"] === relativePath,
    );
    if (!button) return;
    focusTreeItem(button);
    if (!navigationOnly)
      button.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };

  const announce = (msg: string) => {
    liveStatus.textContent = "";
    queueMicrotask(() => {
      if (!bag.isDestroyed) liveStatus.textContent = msg;
    });
  };

  const removeLinkLabel = labels?.removeLink ?? "Remove Link";
  const permanentLabel = labels?.deletePermanently ?? "Delete Permanently";
  const deleteOptions = (
    node: FileTreeNode,
    shift: boolean,
  ): FileTreeDeleteOptions =>
    node.linkState
      ? { permanent: true, linkOnly: true }
      : { permanent: !supportsTrash || shift };
  let confirmDialog: MountedConfirmDialog | null = null;

  const promptBuiltInPermanentDeleteConfirm = (
    node: FileTreeNode,
    opener: HTMLElement | null,
  ): Promise<boolean> => {
    if (bag.isDestroyed) return Promise.resolve(false);
    if (!confirmDialog) {
      confirmDialog = createConfirmDialog({
        doc,
        title: labels?.confirmDeleteTitle ?? permanentLabel,
        dialogClassName: "aui-file-tree__confirm-dialog",
        textClassName: "aui-file-tree__confirm-text",
        cancelValue: "cancel",
        actions: [
          {
            id: "cancel",
            label: labels?.cancel ?? "Cancel",
            isCancel: true,
          },
          {
            id: "delete",
            label: permanentLabel,
            tone: "danger",
          },
        ],
      });
      bag.add(confirmDialog);
    }

    const isDir = node.kind === "directory";
    const pathSuffix =
      node.relativePath && node.relativePath !== node.name
        ? ` (${node.relativePath})`
        : "";
    const message = node.linkState
      ? (labels?.confirmRemoveLink?.(node.name, node.relativePath) ??
        `Permanently remove the link "${node.name}"${pathSuffix}? The target will be kept.`)
      : isDir
        ? labels?.confirmDeleteFolder
          ? labels.confirmDeleteFolder(node.name, node.relativePath)
          : `Permanently delete folder "${node.name}"${pathSuffix} and all of its contents? This action cannot be undone.`
        : labels?.confirmDeleteFile
          ? labels.confirmDeleteFile(node.name, node.relativePath)
          : `Permanently delete "${node.name}"${pathSuffix}? This action cannot be undone.`;

    const title = node.linkState
      ? removeLinkLabel
      : (labels?.confirmDeleteTitle ?? permanentLabel);
    confirmDialog.getActionButton("delete")!.textContent = node.linkState
      ? removeLinkLabel
      : permanentLabel;
    return confirmDialog
      .prompt({ title, message, opener: opener?.isConnected ? opener : root })
      .then((choice) => choice === "delete");
  };

  const requestDeleteNode = async (
    node: FileTreeNode,
    permanent: boolean,
    opener: HTMLElement | null,
  ): Promise<void> => {
    if (bag.isDestroyed || !canRemove(node) || !options.onDelete) return;
    const intent = deleteOptions(node, permanent);
    try {
      if (intent.permanent) {
        const origin = controller;
        const confirmed = options.confirmPermanentDelete
          ? await options.confirmPermanentDelete(
              node.relativePath,
              node.kind,
              node.name,
              intent,
            )
          : await promptBuiltInPermanentDeleteConfirm(node, opener);
        if (!confirmed || bag.isDestroyed || origin !== controller) return;
      }
      const current = visibleNode(node.relativePath);
      if (
        !current ||
        !canRemove(current) ||
        current.kind !== node.kind ||
        current.linkState !== node.linkState ||
        current.canonicalRelativePath !== node.canonicalRelativePath
      ) {
        showActionError(
          labels?.entryChanged ??
            "This entry changed. Review it before deleting.",
        );
        return;
      }
      clearActionError();
      await options.onDelete(node.relativePath, node.kind, intent);
      if (bag.isDestroyed) return;
      announce(
        intent.linkOnly
          ? (labels?.removedLink?.(node.name) ?? `Removed link ${node.name}.`)
          : (labels?.deletedItem?.(node.name) ?? `Deleted ${node.name}.`),
      );
    } catch (err) {
      showActionError(err);
    }
  };

  const cancelInlineEdit = (restoreFocus = false) => {
    const current = inlineEdit;
    if (!current) return;
    current.cancelling = true;
    inlineEdit = null;
    const returnPath =
      current.targetRelativePath ?? (current.parentRelativePath || null);
    current.wrapperEl.remove();
    render();
    if (restoreFocus && returnPath) {
      focusPathNow(returnPath);
    }
  };
  bag.add(() => cancelInlineEdit(false));

  const setInlineEditError = (edit: ActiveInlineEdit, message: string) => {
    edit.errorEl.textContent = message;
    edit.errorEl.hidden = false;
    edit.input.setAttribute("aria-invalid", "true");
    edit.input.focus({ preventScroll: true });
  };

  const clearInlineEditError = (edit: ActiveInlineEdit) => {
    if (!edit.errorEl.hidden) {
      edit.errorEl.hidden = true;
      edit.errorEl.textContent = "";
    }
    edit.input.removeAttribute("aria-invalid");
  };

  const commitInlineEdit = async (edit: ActiveInlineEdit): Promise<void> => {
    if (
      bag.isDestroyed ||
      inlineEdit !== edit ||
      edit.committing ||
      edit.cancelling
    ) {
      return;
    }
    const affectedPath = edit.targetRelativePath ?? edit.parentRelativePath;
    const current = visibleNode(affectedPath);
    if (affectedPath && (!current || !isWritable(current))) {
      cancelInlineEdit(true);
      showActionError(
        labels?.entryNotWritable ?? "This entry is no longer writable.",
      );
      return;
    }
    const rawVal = edit.input.value;

    if (edit.mode === "rename") {
      if (!rawVal.trim() || rawVal.trim() === edit.originalName) {
        cancelInlineEdit(true);
        return;
      }
      const checked = validateRenameInput(rawVal, labels);
      if (checked.ok === false) {
        setInlineEditError(edit, checked.reason);
        return;
      }
      const oldRel = edit.targetRelativePath!;
      const newRel = edit.parentRelativePath
        ? `${edit.parentRelativePath}/${checked.name}`
        : checked.name;
      if (!options.onRename) {
        cancelInlineEdit(true);
        return;
      }
      edit.committing = true;
      edit.input.disabled = true;
      clearInlineEditError(edit);
      try {
        const returned = await options.onRename(
          oldRel,
          newRel,
          edit.targetKind ?? "file",
        );
        if (bag.isDestroyed) return;
        const resolvedPath =
          typeof returned === "string" && returned ? returned : newRel;
        if (inlineEdit === edit) {
          edit.cancelling = true;
          inlineEdit = null;
          edit.wrapperEl.remove();
        }
        render();
        const hadActiveSearch = Boolean(controller.getState().query.trim());
        if (!hasVisiblePath(resolvedPath) || hadActiveSearch) {
          const oldParent = getTreeParentRelativePath(oldRel);
          const newParent = getTreeParentRelativePath(resolvedPath);
          if (edit.targetKind === "directory") {
            controller.renameDirectoryPrefix(oldRel, resolvedPath);
          }
          await controller.loadDirectory(oldParent, { force: true });
          if (newParent !== oldParent) {
            await controller.loadDirectory(newParent, { force: true });
          }
          if (bag.isDestroyed) return;
          if (hadActiveSearch) {
            controller.retrySearch();
          }
          render();
        }
        if (hasVisiblePath(resolvedPath)) {
          focusPathNow(resolvedPath);
        } else {
          focusPathNow(getTreeParentRelativePath(resolvedPath));
        }
      } catch (err) {
        if (bag.isDestroyed || inlineEdit !== edit) return;
        edit.committing = false;
        edit.input.disabled = false;
        const msg =
          err instanceof Error && err.message ? err.message : String(err);
        setInlineEditError(edit, msg);
      }
      return;
    }

    const checked = validateCreatePathInput(rawVal, labels);
    if (checked.ok === false) {
      setInlineEditError(edit, checked.reason);
      return;
    }
    const handler =
      edit.mode === "create-file"
        ? options.onCreateFile
        : options.onCreateFolder;
    if (!handler) {
      cancelInlineEdit(true);
      return;
    }
    edit.committing = true;
    edit.input.disabled = true;
    clearInlineEditError(edit);
    try {
      const returned = await handler(
        edit.parentRelativePath,
        checked.normalized,
      );
      if (bag.isDestroyed) return;
      const expectedPath = edit.parentRelativePath
        ? `${edit.parentRelativePath}/${checked.normalized}`
        : checked.normalized;
      const resolvedPath =
        typeof returned === "string" && returned ? returned : expectedPath;
      if (inlineEdit === edit) {
        edit.cancelling = true;
        inlineEdit = null;
        edit.wrapperEl.remove();
      }
      render();
      if (!hasVisiblePath(resolvedPath)) {
        await controller.loadDirectory(edit.parentRelativePath, {
          force: true,
        });
        if (bag.isDestroyed) return;
        render();
      }
      if (hasVisiblePath(resolvedPath)) {
        focusPathNow(resolvedPath);
      } else {
        focusPathNow(edit.parentRelativePath);
      }
    } catch (err) {
      if (bag.isDestroyed || inlineEdit !== edit) return;
      edit.committing = false;
      edit.input.disabled = false;
      const msg =
        err instanceof Error && err.message ? err.message : String(err);
      setInlineEditError(edit, msg);
    }
  };

  const buildInlineEditWidget = (params: {
    readonly mode: "create-file" | "create-folder" | "rename";
    readonly parentRelativePath: string;
    readonly targetRelativePath?: string;
    readonly targetKind?: FileTreeEntryKind;
    readonly originalName?: string;
    readonly depth: number;
  }): ActiveInlineEdit => {
    const wrapperEl = doc.createElement("div");
    wrapperEl.className = "aui-file-tree__edit-wrap";
    wrapperEl.dataset["editMode"] = params.mode;
    wrapperEl.style.setProperty("--aui-tree-depth", String(params.depth));

    const editRowEl = doc.createElement("div");
    editRowEl.className = "aui-file-tree__row aui-file-tree__row--editing";
    editRowEl.setAttribute("role", "none");

    const chevronSlot = doc.createElement("span");
    chevronSlot.className = "aui-file-tree__chevron";
    chevronSlot.setAttribute("aria-hidden", "true");

    const iconSlot = doc.createElement("span");
    iconSlot.className = "aui-file-tree__icon";
    iconSlot.setAttribute("aria-hidden", "true");
    const initialIcon =
      params.mode === "create-folder" || params.targetKind === "directory"
        ? "folder"
        : params.originalName
          ? classifyFileIcon(params.originalName)
          : "file";
    iconSlot.appendChild(createIcon({ doc, name: initialIcon, size: 15 }));

    const form = doc.createElement("form");
    form.className = "aui-file-tree__edit-form";

    const input = doc.createElement("input");
    input.type = "text";
    input.className = "aui-input aui-file-tree__edit-input";
    input.dataset["auiFocusSuppress"] = "true";
    input.dataset["treeEditInput"] = params.mode;
    input.spellcheck = false;
    input.autocomplete = "off";
    if (params.mode === "rename" && params.originalName) {
      input.value = params.originalName;
      input.setAttribute(
        "aria-label",
        labels?.renameAria
          ? labels.renameAria(params.originalName)
          : `Rename ${params.originalName}`,
      );
    } else if (params.mode === "create-file") {
      const ph = labels?.newFilePlaceholder ?? "File name";
      input.placeholder = ph;
      input.setAttribute("aria-label", ph);
    } else {
      const ph = labels?.newFolderPlaceholder ?? "Folder name";
      input.placeholder = ph;
      input.setAttribute("aria-label", ph);
    }

    const errorEl = doc.createElement("p");
    errorEl.className = "aui-file-tree__edit-error";
    errorEl.setAttribute("role", "alert");
    errorEl.hidden = true;

    form.appendChild(input);
    editRowEl.append(chevronSlot, iconSlot, form);
    wrapperEl.append(editRowEl, errorEl);

    const edit: ActiveInlineEdit = {
      mode: params.mode,
      parentRelativePath: params.parentRelativePath,
      ...(params.targetRelativePath !== undefined
        ? { targetRelativePath: params.targetRelativePath }
        : {}),
      ...(params.targetKind !== undefined
        ? { targetKind: params.targetKind }
        : {}),
      ...(params.originalName !== undefined
        ? { originalName: params.originalName }
        : {}),
      depth: params.depth,
      wrapperEl,
      iconSlot,
      input,
      errorEl,
      committing: false,
      cancelling: false,
    };

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void commitInlineEdit(edit);
    });

    input.addEventListener("input", () => {
      clearInlineEditError(edit);
      if (edit.mode === "create-file" || edit.targetKind === "file") {
        const nextIcon = input.value.trim()
          ? classifyFileIcon(input.value.trim())
          : "file";
        iconSlot.replaceChildren(createIcon({ doc, name: nextIcon, size: 15 }));
      }
    });

    input.addEventListener("keydown", (event: KeyboardEvent) => {
      if (isComposingKeyEvent(event)) return;
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        void commitInlineEdit(edit);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancelInlineEdit(true);
      }
    });

    input.addEventListener("blur", () => {
      if (
        bag.isDestroyed ||
        inlineEdit !== edit ||
        edit.committing ||
        edit.cancelling
      ) {
        return;
      }
      if (edit.mode !== "rename") {
        cancelInlineEdit(false);
        return;
      }
      const trimmed = input.value.trim();
      if (!trimmed || trimmed === edit.originalName) {
        cancelInlineEdit(false);
        return;
      }
      void commitInlineEdit(edit);
    });

    return edit;
  };

  const startCreate = (
    kind: "file" | "directory",
    rawParentRelativePath = "",
  ) => {
    if (bag.isDestroyed || readOnly) return;
    if (kind === "file" && !options.onCreateFile) return;
    if (kind === "directory" && !options.onCreateFolder) return;
    closeMenu();
    cancelInlineEdit(false);

    const parentRel = normalizeTreeRelativePath(rawParentRelativePath);
    const launch = async () => {
      const selectedParent = visibleNode(parentRel);
      if (selectedParent && !isWritable(selectedParent)) return;
      const current = controller;
      await current.revealPath(parentRel);
      if (
        bag.isDestroyed ||
        current !== controller ||
        current.getState().query.trim()
      )
        return;
      const parentNode = visibleNode(parentRel);
      if (
        parentRel &&
        (parentNode?.kind !== "directory" || !isWritable(parentNode))
      ) {
        showActionError(
          labels?.entryNotWritable ?? "This entry is no longer writable.",
        );
        return;
      }
      const depth = parentNode ? parentNode.depth + 1 : 0;
      inlineEdit = buildInlineEditWidget({
        mode: kind === "file" ? "create-file" : "create-folder",
        parentRelativePath: parentRel,
        depth,
      });
      render();
      inlineEdit.input.focus({ preventScroll: true });
      inlineEdit.wrapperEl.scrollIntoView?.({
        block: "nearest",
        inline: "nearest",
      });
    };
    void launch();
  };

  const startRename = (rawRelativePath: string) => {
    if (bag.isDestroyed || readOnly || !options.onRename) return;
    const rel = normalizeTreeRelativePath(rawRelativePath);
    if (!rel) return;
    closeMenu();
    cancelInlineEdit(false);

    const targetNode = visibleNode(rel);
    if (!targetNode || !isWritable(targetNode)) return;

    inlineEdit = buildInlineEditWidget({
      mode: "rename",
      parentRelativePath: getTreeParentRelativePath(rel),
      targetRelativePath: rel,
      targetKind: targetNode.kind,
      originalName: targetNode.name,
      depth: targetNode.depth,
    });
    render();
    inlineEdit.input.focus({ preventScroll: true });
    const [selStart, selEnd] = pickInlineEditSelectionRange(
      targetNode.name,
      targetNode.kind,
    );
    inlineEdit.input.setSelectionRange(selStart, selEnd);
    inlineEdit.wrapperEl.scrollIntoView?.({
      block: "nearest",
      inline: "nearest",
    });
  };

  const copyPathToClipboard = (
    pathToCopy: string,
    kind: "relative" | "absolute",
  ) => {
    void copyTextWithFallback(pathToCopy, doc).then((copied) => {
      if (bag.isDestroyed) return;
      if (copied) {
        announce(labels?.copiedPath ?? "Path copied.");
      }
      options.onCopyPath?.(pathToCopy, copied, kind);
    });
  };

  const canFindInFolder = (node?: FileTreeNode) =>
    !navigationOnly &&
    controller.canSearchText &&
    options.onFindInFolder &&
    (!node ||
      (node.kind === "directory" && !node.readOnly && !isBlocked(node)));

  const appendFolderSearch = (
    items: MenuEntryDescriptor[],
    node?: FileTreeNode,
  ) => {
    if (!canFindInFolder(node)) return;
    if (items.length) items.push({ kind: "separator" });
    items.push({
      id: "find-in-folder",
      label: labels?.findInFolder ?? "Find in Folder…",
      shortcut: isApplePlatform(win) ? "⇧⌥F" : "Shift+Alt+F",
    });
  };

  const openNodeContextMenu = (
    cached: CachedTreeRow,
    triggerEl?: HTMLElement,
    initialShiftKey = false,
  ) => {
    closeMenu();
    const node = cached.node;
    const relPath = node.relativePath;
    const isDir = node.kind === "directory";
    const createParentRel = isDir
      ? relPath
      : getTreeParentRelativePath(relPath);
    const items: MenuEntryDescriptor[] = [];

    const writable = isWritable(node);
    const pinPath = node.canonicalRelativePath ?? relPath;
    if (!isDir && !isBlocked(node)) {
      items.push({ id: "open", label: labels?.openFile ?? "Open" });
      if (canTogglePin(node) && options.onTogglePinFile) {
        const isPinned = pinnedPaths.has(pinPath);
        items.push({
          id: "pin",
          label: isPinned
            ? (labels?.unpinFile ?? "Unpin")
            : (labels?.pinFile ?? "Pin"),
        });
      }
    }

    const canCreateFile = writable && Boolean(options.onCreateFile);
    const canCreateFolder = writable && Boolean(options.onCreateFolder);
    if (canCreateFile || canCreateFolder) {
      if (items.length > 0) items.push({ kind: "separator" });
      if (canCreateFile) {
        items.push({ id: "new-file", label: labels?.newFile ?? "New File…" });
      }
      if (canCreateFolder) {
        items.push({
          id: "new-folder",
          label: labels?.newFolder ?? "New Folder…",
        });
      }
    }

    if (!node.readOnly && !isBlocked(node) && options.onRevealInFileManager) {
      if (items.length > 0) items.push({ kind: "separator" });
      items.push({
        id: "reveal-in-file-manager",
        label: labels?.revealInFileManager ?? "Reveal in File Manager",
      });
    }

    appendFolderSearch(items, node);
    if (items.length > 0) items.push({ kind: "separator" });
    items.push(
      {
        id: "copy-absolute-path",
        label: labels?.copyAbsolutePath ?? "Copy Path",
      },
      {
        id: "copy-relative-path",
        label:
          labels?.copyRelativePath ?? labels?.copyPath ?? "Copy Relative Path",
      },
    );

    const canRename = writable && Boolean(options.onRename);
    const canDelete = canRemove(node);
    let shiftHeld = Boolean(initialShiftKey);
    let clickShiftHeld = false;
    const isDeletePermanent = () => deleteOptions(node, shiftHeld).permanent;
    const deleteTrashLabel = labels?.delete ?? "Delete";
    const deletePermanentLabel = node.linkState
      ? removeLinkLabel
      : permanentLabel;

    if (canRename || canDelete) {
      items.push({ kind: "separator" });
      if (canRename) {
        items.push({ id: "rename", label: labels?.rename ?? "Rename" });
      }
      if (canDelete) {
        items.push({
          id: "delete",
          label: isDeletePermanent() ? deletePermanentLabel : deleteTrashLabel,
        });
      }
    }

    const menuTrigger = triggerEl ?? cached.moreBtn ?? cached.selectBtn;
    const menu = createMenu({
      trigger: menuTrigger,
      items,
      bindTriggerEvents: false,
      onOpenChange(isOpen) {
        if (!isOpen) {
          cleanupMenuModifiers?.();
          cleanupMenuModifiers = null;
          queueMicrotask(() => {
            if (activeMenu === menu) {
              activeMenu = null;
              menu.destroy();
            }
          });
        }
      },
      onAction(actionId) {
        const permanentAtAction = shiftHeld || clickShiftHeld;
        queueMicrotask(() => {
          if (bag.isDestroyed) return;
          if (actionId === "open") {
            void openFile(relPath);
          } else if (actionId === "pin" && options.onTogglePinFile) {
            clearActionError();
            void Promise.resolve(
              options.onTogglePinFile(pinPath, !pinnedPaths.has(pinPath)),
            ).catch(showActionError);
          } else if (actionId === "new-file") {
            startCreate("file", createParentRel);
          } else if (actionId === "new-folder") {
            startCreate("directory", createParentRel);
          } else if (
            actionId === "reveal-in-file-manager" &&
            options.onRevealInFileManager
          ) {
            clearActionError();
            void Promise.resolve(
              options.onRevealInFileManager(relPath, node.kind),
            ).catch(showActionError);
          } else if (actionId === "find-in-folder") {
            options.onFindInFolder?.(relPath);
          } else if (actionId === "copy-absolute-path") {
            const absPath = joinWorkspaceAbsolutePath(
              controller.getState().workspaceCwd,
              relPath,
            );
            copyPathToClipboard(absPath, "absolute");
          } else if (actionId === "copy-relative-path") {
            copyPathToClipboard(relPath, "relative");
          } else if (actionId === "rename") {
            startRename(relPath);
          } else if (actionId === "delete" && options.onDelete) {
            void requestDeleteNode(node, permanentAtAction, menuTrigger);
          }
        });
      },
    });
    activeMenu = menu;

    if (canDelete) {
      const deleteBtn = activeMenu.menu.querySelector<HTMLButtonElement>(
        '[data-menu-id="delete"]',
      );
      if (deleteBtn) {
        const syncDeleteItem = () => {
          const perm = isDeletePermanent();
          deleteBtn.dataset["deleteMode"] = perm ? "permanent" : "trash";
          const nextText = perm ? deletePermanentLabel : deleteTrashLabel;
          if (deleteBtn.textContent !== nextText) {
            deleteBtn.textContent = nextText;
          }
        };
        syncDeleteItem();

        const menuEl = activeMenu.menu;
        const onDeletePointerDown = (ev: MouseEvent) => {
          clickShiftHeld = ev.shiftKey;
        };
        const onMenuClickCapture = (ev: MouseEvent) => {
          const target = ev.target as HTMLElement | null;
          if (target?.closest('[data-menu-id="delete"]')) {
            clickShiftHeld = ev.shiftKey;
          }
        };
        deleteBtn.addEventListener("pointerdown", onDeletePointerDown);
        menuEl.addEventListener("click", onMenuClickCapture, true);

        if (supportsTrash && !node.linkState) {
          const onShiftKeyDown = (ev: KeyboardEvent) => {
            if (ev.key === "Shift" && !shiftHeld) {
              shiftHeld = true;
              syncDeleteItem();
            }
          };
          const onShiftKeyUp = (ev: KeyboardEvent) => {
            if (ev.key === "Shift" && shiftHeld) {
              shiftHeld = false;
              syncDeleteItem();
            }
          };
          const onWinBlur = () => {
            if (shiftHeld) {
              shiftHeld = false;
              syncDeleteItem();
            }
          };
          win.addEventListener("keydown", onShiftKeyDown);
          win.addEventListener("keyup", onShiftKeyUp);
          win.addEventListener("blur", onWinBlur);
          cleanupMenuModifiers = () => {
            deleteBtn.removeEventListener("pointerdown", onDeletePointerDown);
            menuEl.removeEventListener("click", onMenuClickCapture, true);
            win.removeEventListener("keydown", onShiftKeyDown);
            win.removeEventListener("keyup", onShiftKeyUp);
            win.removeEventListener("blur", onWinBlur);
          };
        } else {
          cleanupMenuModifiers = () => {
            deleteBtn.removeEventListener("pointerdown", onDeletePointerDown);
            menuEl.removeEventListener("click", onMenuClickCapture, true);
          };
        }
      }
    }

    activeMenu.behavior.open();
  };

  const openRootContextMenu = (triggerEl?: HTMLElement) => {
    closeMenu();
    const items: MenuEntryDescriptor[] = [];
    if (!readOnly && options.onCreateFile) {
      items.push({ id: "new-file", label: labels?.newFile ?? "New File…" });
    }
    if (!readOnly && options.onCreateFolder) {
      items.push({
        id: "new-folder",
        label: labels?.newFolder ?? "New Folder…",
      });
    }
    if (options.onRevealInFileManager) {
      if (items.length > 0) items.push({ kind: "separator" });
      items.push({
        id: "reveal-in-file-manager",
        label: labels?.revealInFileManager ?? "Reveal in File Manager",
      });
    }
    appendFolderSearch(items);
    if (items.length > 0) items.push({ kind: "separator" });
    items.push({
      id: "copy-absolute-path",
      label: labels?.copyAbsolutePath ?? "Copy Path",
    });

    const menu = createMenu({
      trigger: triggerEl ?? root,
      items,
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
          if (actionId === "new-file") {
            startCreate("file", "");
          } else if (actionId === "new-folder") {
            startCreate("directory", "");
          } else if (
            actionId === "reveal-in-file-manager" &&
            options.onRevealInFileManager
          ) {
            clearActionError();
            void Promise.resolve(
              options.onRevealInFileManager("", "root"),
            ).catch(showActionError);
          } else if (actionId === "find-in-folder") {
            options.onFindInFolder?.("");
          } else if (actionId === "copy-absolute-path") {
            copyPathToClipboard(controller.getState().workspaceCwd, "absolute");
          }
        });
      },
    });
    activeMenu = menu;
    menu.behavior.open();
  };

  const buildOrUpdateRow = (
    node: FileTreeNode,
    hasActiveQuery: boolean,
  ): CachedTreeRow => {
    const isDir = node.kind === "directory";
    const writable = isWritable(node);
    const isPinned =
      !isDir &&
      pinnedPaths.has(node.canonicalRelativePath ?? node.relativePath);
    const isActive =
      (!isDir || navigationOnly) &&
      activeRelativePath !== null &&
      activeRelativePath === node.relativePath;
    const iconName = isDir
      ? node.expanded
        ? "folder-open"
        : "folder"
      : classifyFileIcon(node.name);

    let cached = rowCache.get(node.key);
    let createdFresh = false;
    if (
      !cached ||
      cached.node.kind !== node.kind ||
      cached.node.linkState !== node.linkState ||
      cached.node.readOnly !== node.readOnly ||
      Boolean(cached.pinBtn) !==
        Boolean(options.onTogglePinFile && canTogglePin(node))
    ) {
      createdFresh = true;
      const rowEl = doc.createElement("div");
      rowEl.className = "aui-file-tree__row";
      rowEl.setAttribute("role", "none");
      rowEl.dataset["path"] = node.relativePath;
      rowEl.dataset["kind"] = node.kind;

      const selectBtn = doc.createElement("button");
      selectBtn.type = "button";
      selectBtn.className = "aui-file-tree__item";
      selectBtn.setAttribute("role", "treeitem");
      selectBtn.tabIndex = -1;
      selectBtn.dataset["path"] = node.relativePath;
      selectBtn.dataset["kind"] = node.kind;

      const chevronSlot = doc.createElement("span");
      chevronSlot.className = "aui-file-tree__chevron";
      chevronSlot.setAttribute("aria-hidden", "true");
      if (isDir) {
        chevronSlot.appendChild(
          createIcon({ doc, name: "chevron-right", size: 12 }),
        );
      }

      const iconSlot = doc.createElement("span");
      iconSlot.className = "aui-file-tree__icon";
      iconSlot.setAttribute("aria-hidden", "true");
      iconSlot.appendChild(createIcon({ doc, name: iconName, size: 15 }));
      if (node.linkState) {
        iconSlot.appendChild(
          createIcon({
            doc,
            name: "link",
            size: 11,
            className: "aui-file-tree__link",
          }),
        );
        rowEl.dataset["linkState"] = node.linkState;
      }
      if (isBlocked(node)) selectBtn.setAttribute("aria-disabled", "true");
      const status = [
        node.linkState && linkLabels[node.linkState],
        node.readOnly &&
          !isBlocked(node) &&
          (labels?.readOnlyEntry ?? "Read-only"),
      ]
        .filter(Boolean)
        .join(" · ");
      if (status)
        selectBtn.setAttribute("aria-describedby", describeAccess(status));
      selectBtn.title = status
        ? `${node.relativePath} · ${status}`
        : node.relativePath;

      const nameSpan = doc.createElement("span");
      nameSpan.className = "aui-file-tree__name";

      const statusSpan = doc.createElement("span");
      statusSpan.className = "aui-file-tree__status";
      statusSpan.hidden = true;

      selectBtn.append(chevronSlot, iconSlot, nameSpan, statusSpan);
      if (node.readOnly && !isBlocked(node)) {
        selectBtn.append(
          createIcon({
            doc,
            name: "lock",
            size: 13,
            className: "aui-file-tree__readonly",
          }),
        );
      }

      let pinBtn: HTMLButtonElement | null = null;
      let moreBtn: HTMLButtonElement | null = null;
      rowEl.appendChild(selectBtn);
      if (!navigationOnly) {
        const actionsEl = doc.createElement("span");
        actionsEl.className = "aui-file-tree__actions";
        actionsEl.setAttribute("role", "none");

        if (canTogglePin(node) && options.onTogglePinFile) {
          pinBtn = doc.createElement("button");
          pinBtn.type = "button";
          pinBtn.tabIndex = -1;
          pinBtn.className = "aui-btn aui-btn--ghost aui-file-tree__pin-btn";
          pinBtn.dataset["treeAction"] = "pin";
          actionsEl.appendChild(pinBtn);
        }

        moreBtn = doc.createElement("button");
        moreBtn.type = "button";
        moreBtn.tabIndex = -1;
        moreBtn.className = "aui-btn aui-btn--ghost aui-file-tree__more-btn";
        moreBtn.dataset["treeAction"] = "more";
        moreBtn.setAttribute("aria-haspopup", "menu");
        setButtonIcon(
          moreBtn,
          "more",
          labels?.rowActionsAria
            ? labels.rowActionsAria(node.name)
            : `Actions for ${node.name}`,
        );
        actionsEl.appendChild(moreBtn);

        rowEl.appendChild(actionsEl);
      }
      cached = {
        rowEl,
        selectBtn,
        chevronSlot,
        iconSlot,
        nameSpan,
        statusSpan,
        pinBtn,
        moreBtn,
        node,
        iconName,
        nameSig: "",
        statusSig: "",
        depth: -1,
        isDir,
        pinned: isPinned,
      };
      rowCache.set(node.key, cached);
      rowByElement.set(rowEl, cached);
    }

    cached.node = node;
    const isRowDraggable =
      canMove && writable && !inlineEdit && !hasActiveQuery;
    if (cached.rowEl.draggable !== isRowDraggable) {
      cached.rowEl.draggable = isRowDraggable;
    }
    if (cached.depth !== node.depth) {
      cached.depth = node.depth;
      cached.rowEl.style.setProperty("--aui-tree-depth", String(node.depth));
      cached.selectBtn.setAttribute("aria-level", String(node.depth + 1));
    }
    const hiddenStr = String(node.hidden);
    if (cached.rowEl.dataset["hiddenEntry"] !== hiddenStr) {
      cached.rowEl.dataset["hiddenEntry"] = hiddenStr;
    }
    const pinnedStr = String(isPinned);
    if (cached.rowEl.dataset["pinned"] !== pinnedStr) {
      cached.rowEl.dataset["pinned"] = pinnedStr;
    }
    const activeStr = String(isActive);
    if (cached.rowEl.dataset["active"] !== activeStr) {
      cached.rowEl.dataset["active"] = activeStr;
    }

    if (isDir) {
      const expandedStr = String(Boolean(node.expanded));
      if (cached.rowEl.dataset["expanded"] !== expandedStr) {
        cached.rowEl.dataset["expanded"] = expandedStr;
        cached.selectBtn.setAttribute("aria-expanded", expandedStr);
      }
    } else if (cached.selectBtn.hasAttribute("aria-expanded")) {
      cached.selectBtn.removeAttribute("aria-expanded");
      delete cached.rowEl.dataset["expanded"];
    }

    if (isActive) {
      if (cached.selectBtn.getAttribute("aria-current") !== "page") {
        cached.selectBtn.setAttribute("aria-current", "page");
      }
    } else if (cached.selectBtn.hasAttribute("aria-current")) {
      cached.selectBtn.removeAttribute("aria-current");
    }

    if (cached.iconName !== iconName) {
      cached.iconName = iconName;
      cached.iconSlot.firstElementChild?.replaceWith(
        createIcon({ doc, name: iconName, size: 15 }),
      );
    }

    const nextNameSig =
      node.matchRanges && node.matchRanges.length > 0
        ? `${node.name}\0${node.matchRanges.map((r) => `${r[0]}:${r[1]}`).join(",")}`
        : node.name;
    if (createdFresh || cached.nameSig !== nextNameSig) {
      cached.nameSig = nextNameSig;
      renderHighlightedName(doc, cached.nameSpan, node.name, node.matchRanges);
    }

    const nextStatusSig =
      isDir && node.loading
        ? `loading:${labels?.loading ?? "Loading"}`
        : isDir && node.error
          ? `error:${node.error}`
          : isDir && node.truncated
            ? `trunc:${labels?.directoryTruncated ?? "Directory listing truncated"}`
            : "";
    if (cached.statusSig !== nextStatusSig) {
      cached.statusSig = nextStatusSig;
      if (isDir && node.loading) {
        const msg = labels?.loading ?? "Loading";
        cached.statusSpan.hidden = false;
        cached.statusSpan.textContent = "…";
        cached.statusSpan.title = msg;
        cached.statusSpan.setAttribute("aria-label", msg);
      } else if (isDir && node.error) {
        cached.statusSpan.hidden = false;
        cached.statusSpan.textContent = "!";
        cached.statusSpan.title = node.error;
        cached.statusSpan.setAttribute("aria-label", node.error);
      } else if (isDir && node.truncated) {
        const msg = labels?.directoryTruncated ?? "Directory listing truncated";
        cached.statusSpan.hidden = false;
        cached.statusSpan.textContent = "…";
        cached.statusSpan.title = msg;
        cached.statusSpan.setAttribute("aria-label", msg);
      } else if (!cached.statusSpan.hidden) {
        cached.statusSpan.hidden = true;
        cached.statusSpan.textContent = "";
        cached.statusSpan.removeAttribute("title");
        cached.statusSpan.removeAttribute("aria-label");
      }
    }

    if (cached.pinBtn && (createdFresh || cached.pinned !== isPinned)) {
      cached.pinned = isPinned;
      const pinAria = isPinned
        ? (labels?.unpinFile ?? "Unpin file")
        : (labels?.pinFile ?? "Pin file");
      cached.pinBtn.setAttribute("aria-pressed", String(isPinned));
      setButtonIcon(cached.pinBtn, isPinned ? "pin-filled" : "pin", pinAria);
    } else {
      cached.pinned = isPinned;
    }

    return cached;
  };

  const render = () => {
    if (bag.isDestroyed) return;
    if (!isVisibleInDom()) {
      dirty = true;
      return;
    }
    dirty = false;

    const active = getActiveElementInScope(root);
    const focusedPath = root.contains(active)
      ? (active?.closest<HTMLElement>("[data-path]")?.dataset["path"] ?? null)
      : null;

    const state = controller.getState();
    const hasActiveQuery = isNameSearch(state);
    const keepKeys = new Set<string>();
    const nextRows: CachedTreeRow[] = [];

    const totalVisible = state.visibleNodes.length;
    const renderCount = Math.min(totalVisible, MAX_RENDERED_TREE_ROWS);
    for (let i = 0; i < renderCount; i += 1) {
      const node = state.visibleNodes[i]!;
      keepKeys.add(node.key);
      nextRows.push(buildOrUpdateRow(node, hasActiveQuery));
    }

    for (const [key, cached] of rowCache) {
      if (!keepKeys.has(key)) {
        if (activeRovingBtn === cached.selectBtn) {
          activeRovingBtn = null;
        }
        cached.rowEl.remove();
        rowCache.delete(key);
      }
    }

    const nextElements: HTMLElement[] = [];
    let insertedInlineEdit = false;

    if (
      inlineEdit &&
      inlineEdit.mode !== "rename" &&
      inlineEdit.parentRelativePath === ""
    ) {
      nextElements.push(inlineEdit.wrapperEl);
      insertedInlineEdit = true;
    }

    for (const row of nextRows) {
      if (
        inlineEdit &&
        inlineEdit.mode === "rename" &&
        inlineEdit.targetRelativePath === row.node.relativePath
      ) {
        nextElements.push(inlineEdit.wrapperEl);
        insertedInlineEdit = true;
        continue;
      }
      nextElements.push(row.rowEl);
      if (
        inlineEdit &&
        inlineEdit.mode !== "rename" &&
        !insertedInlineEdit &&
        row.node.kind === "directory" &&
        row.node.relativePath === inlineEdit.parentRelativePath
      ) {
        nextElements.push(inlineEdit.wrapperEl);
        insertedInlineEdit = true;
      }
    }

    if (inlineEdit && !insertedInlineEdit) {
      if (inlineEdit.mode === "rename") {
        // Target node vanished from visible list
        inlineEdit.cancelling = true;
        inlineEdit.wrapperEl.remove();
        inlineEdit = null;
      } else {
        nextElements.unshift(inlineEdit.wrapperEl);
      }
    }

    if (totalVisible > MAX_RENDERED_TREE_ROWS) {
      if (!overflowNoticeEl) {
        overflowNoticeEl = doc.createElement("div");
        overflowNoticeEl.className = "aui-file-tree__empty";
        overflowNoticeEl.setAttribute("role", "status");
      }
      overflowNoticeEl.textContent = `Showing first ${MAX_RENDERED_TREE_ROWS} of ${totalVisible} items. Use search to narrow results.`;
      nextElements.push(overflowNoticeEl);
    } else if (overflowNoticeEl) {
      overflowNoticeEl.remove();
    }

    reconcileChildren(listEl, nextElements);
    renderedItemButtons = nextRows.map((r) => r.selectBtn);

    // Maintain a single roving tab stop across the entire tree.
    let tabbableRow: CachedTreeRow | null = null;
    const preferredPath = focusedPath ?? focusedTreePath ?? activeRelativePath;
    if (preferredPath) {
      tabbableRow =
        nextRows.find((r) => r.node.relativePath === preferredPath) ?? null;
    }
    if (!tabbableRow && focusedPath) {
      // Walk up ancestor directories if the previously focused node vanished (e.g., deleted or collapsed).
      let ancestor = getTreeParentRelativePath(focusedPath);
      while (ancestor && !tabbableRow) {
        tabbableRow =
          nextRows.find((r) => r.node.relativePath === ancestor) ?? null;
        ancestor = getTreeParentRelativePath(ancestor);
      }
    }
    if (!tabbableRow && nextRows.length > 0) {
      tabbableRow = nextRows[0]!;
    }
    if (tabbableRow) {
      setRovingTabStop(tabbableRow.selectBtn);
    } else {
      if (activeRovingBtn) {
        activeRovingBtn.tabIndex = -1;
        activeRovingBtn = null;
      }
      focusedTreePath = null;
    }

    if (focusedPath && !inlineEdit) {
      const exactTarget =
        nextRows.find((r) => r.node.relativePath === focusedPath)?.selectBtn ??
        null;
      const fallbackTarget = exactTarget ?? tabbableRow?.selectBtn ?? null;
      if (fallbackTarget && getActiveElementInScope(root) !== fallbackTarget) {
        fallbackTarget.focus({ preventScroll: true });
      }
    }
  };

  // Delegated row interactions (click, contextmenu, HTML5 drag-and-drop) avoid per-row listener churn.
  const lookupRowFromTarget = (
    target: EventTarget | null,
  ): CachedTreeRow | null => {
    const el = target instanceof Element ? target : null;
    const rowEl = el?.closest<HTMLElement>(".aui-file-tree__row");
    return rowEl ? (rowByElement.get(rowEl) ?? null) : null;
  };

  bag.listen(listEl, "click", (event: MouseEvent) => {
    const targetEl = event.target instanceof Element ? event.target : null;
    const cached = lookupRowFromTarget(targetEl);
    if (!cached) return;
    const pinBtn = targetEl?.closest<HTMLButtonElement>(
      '[data-tree-action="pin"]',
    );
    if (pinBtn && canTogglePin(cached.node) && options.onTogglePinFile) {
      event.stopPropagation();
      clearActionError();
      const rel = cached.node.canonicalRelativePath ?? cached.node.relativePath;
      void Promise.resolve(
        options.onTogglePinFile(rel, !pinnedPaths.has(rel)),
      ).catch(showActionError);
      return;
    }
    const moreBtn = targetEl?.closest<HTMLButtonElement>(
      '[data-tree-action="more"]',
    );
    if (moreBtn) {
      event.stopPropagation();
      openNodeContextMenu(cached, moreBtn, event.shiftKey);
      return;
    }
    if (targetEl?.closest(".aui-file-tree__item")) {
      setRovingTabStop(cached.selectBtn);
      if (isBlocked(cached.node)) return clearActionError();
      if (cached.isDir) {
        clearActionError();
        void controller.toggleDirectory(cached.node.relativePath);
      } else {
        void openFile(cached.node.relativePath);
      }
    }
  });

  bag.listen(listEl, "contextmenu", (event: MouseEvent) => {
    if (navigationOnly) return;
    const cached = lookupRowFromTarget(event.target);
    if (!cached) return;
    event.preventDefault();
    event.stopPropagation();
    clearActionError();
    openNodeContextMenu(cached, undefined, event.shiftKey);
  });

  bag.listen(listEl, "dragstart", (event: DragEvent) => {
    const targetEl = event.target instanceof Element ? event.target : null;
    const cached = lookupRowFromTarget(targetEl);
    if (!cached) return;
    if (
      !canMove ||
      !isWritable(cached.node) ||
      moveInFlight ||
      inlineEdit ||
      controller.getState().query.trim().length > 0 ||
      targetEl?.closest(".aui-file-tree__actions")
    ) {
      event.preventDefault();
      return;
    }
    closeMenu();
    clearActionError();
    activeDrag = {
      relativePath: cached.node.relativePath,
      kind: cached.node.kind,
    };
    cached.rowEl.dataset["dragging"] = "true";
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      try {
        event.dataTransfer.setData(
          "application/x-pretty-aui-tree-path",
          cached.node.relativePath,
        );
        event.dataTransfer.setData("text/plain", cached.node.relativePath);
      } catch {
        // Synthetic DragEvent in JSDOM
      }
    }
  });

  bag.listen(listEl, "dragend", () => {
    clearDragState();
  });

  bag.listen(listEl, "dragover", (event: DragEvent) => {
    if (!activeDrag || moveInFlight || inlineEdit) return;
    const cached = lookupRowFromTarget(event.target);
    if (!cached) return;
    event.stopPropagation();
    const targetDir = cached.isDir
      ? cached.node.relativePath
      : getTreeParentRelativePath(cached.node.relativePath);
    if (
      !writableDestination(targetDir) ||
      !isValidTreeMoveTarget(
        activeDrag.relativePath,
        activeDrag.kind,
        targetDir,
      )
    ) {
      clearDropFeedback();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    setDropFeedback(targetDir, cached.isDir ? cached : null);
  });

  bag.listen(listEl, "drop", (event: DragEvent) => {
    if (!activeDrag || moveInFlight || inlineEdit) return;
    const cached = lookupRowFromTarget(event.target);
    if (!cached) return;
    event.stopPropagation();
    const drag = activeDrag;
    const targetDir = cached.isDir
      ? cached.node.relativePath
      : getTreeParentRelativePath(cached.node.relativePath);
    clearDragState();
    if (
      !writableDestination(targetDir) ||
      !isValidTreeMoveTarget(drag.relativePath, drag.kind, targetDir)
    ) {
      return;
    }
    event.preventDefault();
    void performTreeMove(drag.relativePath, drag.kind, targetDir);
  });

  bag.listen(listEl, "focusin", (event: FocusEvent) => {
    const target = event.target as HTMLElement | null;
    const itemBtn = target?.closest<HTMLButtonElement>(".aui-file-tree__item");
    if (itemBtn && listEl.contains(itemBtn)) {
      setRovingTabStop(itemBtn);
    }
  });

  bag.listen(root, "contextmenu", (event: MouseEvent) => {
    if (navigationOnly) return;
    const target = event.target as HTMLElement | null;
    if (
      target?.closest(".aui-file-tree__row") ||
      target?.closest(".aui-file-tree__edit-wrap")
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    clearActionError();
    openRootContextMenu(root);
  });

  bag.listen(root, "dragover", (event: DragEvent) => {
    if (!activeDrag || moveInFlight || inlineEdit) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest(".aui-file-tree__row")) return;
    if (!isValidTreeMoveTarget(activeDrag.relativePath, activeDrag.kind, "")) {
      clearDropFeedback();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    setDropFeedback("", null);
  });

  bag.listen(root, "dragleave", (event: DragEvent) => {
    if (!activeDrag) return;
    const related = event.relatedTarget as Node | null;
    if (!related || !root.contains(related)) {
      clearDropFeedback();
    }
  });

  bag.listen(root, "drop", (event: DragEvent) => {
    if (!activeDrag || moveInFlight || inlineEdit) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest(".aui-file-tree__row")) return;
    const drag = activeDrag;
    clearDragState();
    if (!isValidTreeMoveTarget(drag.relativePath, drag.kind, "")) return;
    event.preventDefault();
    event.stopPropagation();
    void performTreeMove(drag.relativePath, drag.kind, "");
  });

  bag.listen(listEl, "keydown", (event: KeyboardEvent) => {
    if (isComposingKeyEvent(event)) return;
    if (inlineEdit && inlineEdit.wrapperEl.contains(event.target as Node)) {
      return;
    }
    if (
      event.shiftKey &&
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      (event.code === "KeyF" || event.key.toLowerCase() === "f")
    ) {
      const row = lookupRowFromTarget(event.target);
      if (row && canFindInFolder(row.node)) {
        event.preventDefault();
        event.stopPropagation();
        options.onFindInFolder?.(row.node.relativePath);
      }
      return;
    }
    const isContextMenuKey =
      event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
    const isRenameKey = event.key === "F2";
    const isDeleteKey = event.key === "Delete";
    if (
      !isContextMenuKey &&
      !isRenameKey &&
      !isDeleteKey &&
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp" &&
      event.key !== "Home" &&
      event.key !== "End" &&
      event.key !== "ArrowRight" &&
      event.key !== "ArrowLeft"
    ) {
      return;
    }

    const activeEl = getActiveElementInScope(listEl);
    const itemBtn = activeEl?.closest<HTMLButtonElement>(
      ".aui-file-tree__item",
    );
    if (!itemBtn || !listEl.contains(itemBtn)) return;

    if (isDeleteKey) {
      if (readOnly || !options.onDelete) return;
      for (const cached of rowCache.values()) {
        if (cached.selectBtn === itemBtn) {
          event.preventDefault();
          event.stopPropagation();
          void requestDeleteNode(cached.node, event.shiftKey, itemBtn);
          return;
        }
      }
      return;
    }

    if (isRenameKey) {
      if (readOnly || !options.onRename) return;
      const rel = itemBtn.dataset["path"];
      if (rel) {
        event.preventDefault();
        event.stopPropagation();
        startRename(rel);
      }
      return;
    }

    if (isContextMenuKey) {
      if (navigationOnly) return;
      for (const cached of rowCache.values()) {
        if (cached.selectBtn === itemBtn) {
          event.preventDefault();
          openNodeContextMenu(cached, itemBtn);
          return;
        }
      }
      return;
    }

    const items = renderedItemButtons;
    if (items.length === 0) return;
    const idx = items.indexOf(itemBtn);
    if (idx === -1) return;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (idx + 1 < items.length) {
        focusTreeItem(items[idx + 1]);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (idx > 0) {
        focusTreeItem(items[idx - 1]);
      }
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      focusTreeItem(items[0]);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      focusTreeItem(items[items.length - 1]);
      return;
    }

    const relPath = itemBtn.dataset["path"] ?? "";
    const isDir = itemBtn.dataset["kind"] === "directory";
    const isExpanded = itemBtn.getAttribute("aria-expanded") === "true";

    if (event.key === "ArrowRight" && isDir) {
      event.preventDefault();
      if (itemBtn.getAttribute("aria-disabled") === "true") return;
      if (!isExpanded) {
        void controller.setDirectoryExpanded(relPath, true);
      } else {
        focusTreeItem(items[idx + 1]);
      }
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (isDir && isExpanded) {
        void controller.setDirectoryExpanded(relPath, false);
      } else {
        const slash = relPath.lastIndexOf("/");
        if (slash > 0) {
          const parentPath = relPath.slice(0, slash);
          const parentBtn = items.find((b) => b.dataset["path"] === parentPath);
          focusTreeItem(parentBtn);
        }
      }
    }
  });

  const bindController = (nextController: WorkspaceFileTreeController) => {
    unsubscribeController?.();
    controller = nextController;
    unsubscribeController = controller.subscribe(render);
    render();
  };

  bag.add(() => unsubscribeController?.());
  bindController(controller);

  return {
    root,
    setController(nextController: WorkspaceFileTreeController) {
      if (nextController === controller) {
        if (dirty) render();
        return;
      }
      clearDragState();
      resetOpenState();
      cancelInlineEdit(false);
      activeRovingBtn = null;
      rowCache.clear();
      listEl.replaceChildren();
      bindController(nextController);
    },
    setActivePath(relativePath: string | null) {
      activeRelativePath = relativePath;
      render();
    },
    setPinnedPaths(nextPinnedPaths: ReadonlySet<string>) {
      pinnedPaths = nextPinnedPaths;
      render();
    },
    setSupportsTrash(supported: boolean) {
      supportsTrash = Boolean(supported);
    },
    focus: focusTree,
    focusPath: focusPathNow,
    openFile,
    resetOpenState,
    startCreate,
    startRename,
    openRootContextMenu,
    syncNow() {
      render();
    },
    destroy() {
      bag.destroy();
      rowCache.clear();
      root.remove();
    },
  };
}

function createFileTreeStatus(doc: Document, labels?: FileTreeLabels) {
  // Status banner
  const statusBar = doc.createElement("div");
  statusBar.className = "aui-file-nav__status";
  statusBar.hidden = true;
  const statusText = doc.createElement("span");
  statusText.setAttribute("role", "status");
  statusText.setAttribute("aria-live", "polite");
  const retryBtn = doc.createElement("button");
  retryBtn.type = "button";
  retryBtn.className = "aui-btn aui-btn--ghost aui-file-nav__retry";
  retryBtn.textContent = labels?.retry ?? "Retry";
  retryBtn.hidden = true;
  statusBar.append(statusText, retryBtn);
  const syncDirectory = (state: WorkspaceFileTreeState) => {
    const rootDir = state.rootDirState ?? state.dirCache.get("");
    if (!rootDir || rootDir.status === "loading") {
      statusBar.hidden = false;
      statusText.setAttribute("aria-live", "off");
      statusText.textContent = labels?.loading ?? "Loading files…";
      retryBtn.hidden = true;
    } else if (rootDir.status === "failed") {
      statusBar.hidden = false;
      statusText.setAttribute("aria-live", "polite");
      statusText.textContent =
        rootDir.error ??
        labels?.loadDirectoryFailed ??
        "Failed to load directory.";
      retryBtn.hidden = false;
    } else if (state.visibleNodes.length === 0) {
      statusBar.hidden = false;
      statusText.setAttribute("aria-live", "polite");
      statusText.textContent = labels?.emptyDirectory ?? "No files";
      retryBtn.hidden = true;
    } else if (rootDir.truncated) {
      statusBar.hidden = false;
      statusText.setAttribute("aria-live", "polite");
      statusText.textContent =
        labels?.directoryTruncated ?? "Directory listing truncated";
      retryBtn.hidden = true;
    } else {
      statusBar.hidden = true;
      statusText.textContent = "";
      retryBtn.hidden = true;
    }
  };
  return { statusBar, statusText, retryBtn, syncDirectory };
}

export interface OpenFileBreadcrumbPickerOptions {
  readonly trigger: HTMLButtonElement;
  readonly relativePath: string;
  readonly workspaceCwd: string;
  readonly listDirectory: WorkspaceFileTreeControllerOptions["listDirectory"];
  readonly onSelectFile: MountFileTreeOptions["onSelectFile"];
  readonly labels?: FileTreeLabels;
}

export function openFileBreadcrumbPicker(
  options: OpenFileBreadcrumbPickerOptions,
): Destroyable {
  const { trigger, relativePath, labels } = options;
  const doc = getOwnerDocument(trigger);
  const win = getOwnerWindow(trigger);
  const bag = new DisposeBag();
  const parent = getTreeParentRelativePath(relativePath);
  const controller = createWorkspaceFileTreeController({
    workspaceCwd: options.workspaceCwd,
    rootRelativePath: parent,
    listDirectory: options.listDirectory,
    initialPrefs: { showHidden: true },
  });
  bag.add(controller);
  const { statusBar, retryBtn, syncDirectory } = createFileTreeStatus(
    doc,
    labels,
  );
  const popover = createPopover({
    trigger,
    content: statusBar,
    side: "bottom",
    align: "start",
    sideOffset: 2,
    onOpenChange(open) {
      if (!open) bag.destroy();
    },
  });
  bag.add(popover);
  popover.surface.classList.add("aui-file-breadcrumb-picker");
  // The portal can outlive a parked tab or a segment scrolled out of view.
  if (typeof win.IntersectionObserver === "function") {
    const observer = new win.IntersectionObserver(([entry]) => {
      if (entry && !entry.isIntersecting) bag.destroy();
    });
    observer.observe(trigger);
    bag.add(() => observer.disconnect());
  }
  const tree = mountFileTree({
    container: popover.surface,
    controller,
    activeRelativePath: relativePath,
    picker: true,
    labels: {
      ...labels,
      treeAria: labels?.treeAria ?? (parent || options.workspaceCwd),
    },
    onSelectFile(path) {
      popover.behavior.close("selection");
      if (trigger.isConnected) trigger.focus({ preventScroll: true });
      return options.onSelectFile(path);
    },
  });
  bag.add(tree);
  const loadSiblings = async () => {
    await controller.loadDirectory(parent);
    if (bag.isDestroyed) return;
    const state = controller.getState();
    const selected = state.visibleNodes.find(
      (node) => node.relativePath === relativePath,
    );
    if (selected?.kind === "directory" && !isBlocked(selected)) {
      void controller.setDirectoryExpanded(relativePath, true);
    }
    const target = selected ?? state.visibleNodes[0];
    if (target) tree.focusPath(target.relativePath);
    else if (!retryBtn.hidden) retryBtn.focus();
  };
  bag.add(controller.subscribe(() => syncDirectory(controller.getState())));
  bag.listen(retryBtn, "click", () => void loadSiblings());
  popover.behavior.open();
  void loadSiblings();
  return bag;
}

function renderTextMatches(
  host: HTMLElement,
  matches: readonly FileTreeTextSearchMatch[],
): HTMLDetailsElement[] {
  const doc = host.ownerDocument;
  const groups = new Map<string, HTMLDetailsElement>();
  const limit = Math.min(matches.length, MAX_RENDERED_TREE_ROWS);
  for (let i = 0; i < limit; i += 1) {
    const { relativePath, hit } = matches[i]!;
    let group = groups.get(relativePath);
    if (!group) {
      group = doc.createElement("details");
      group.open = true;
      const summary = doc.createElement("summary");
      summary.tabIndex = groups.size ? -1 : 0;
      summary.title = relativePath;
      summary.append(createPathLabel(doc, relativePath));
      group.append(summary);
      groups.set(relativePath, group);
    }
    const row = doc.createElement("button");
    row.type = "button";
    row.className = "aui-file-nav__hit";
    row.tabIndex = -1;
    row.dataset["path"] = relativePath;
    row.dataset["line"] = String(hit.line);
    row.title = `${relativePath}:${hit.line}\n${hit.preview}`;
    const number = doc.createElement("span");
    number.className = "aui-file-nav__hit-line";
    number.textContent = String(hit.line);
    const preview = doc.createElement("span");
    preview.className = "aui-file-nav__hit-text";
    renderHighlightedName(doc, preview, hit.preview, [[hit.start, hit.end]]);
    row.append(number, preview);
    group.append(row);
  }
  const groupList = Array.from(groups.values());
  host.replaceChildren(...groupList);
  host.scrollTop = 0;
  return groupList;
}

export function mountFileNavigator(
  options: MountFileNavigatorOptions,
): MountedFileNavigator {
  const doc = options.doc ?? getOwnerDocument(options.container);
  const win = getOwnerWindow(options.container);
  const bag = new DisposeBag();
  const labels = options.labels;
  const isPage = Boolean(options.page);

  const root = doc.createElement("div");
  root.className = isPage
    ? "aui-file-nav aui-file-nav--page"
    : "aui-file-nav aui-file-nav--inline";

  let controller = options.controller;
  let unsubscribeController: (() => void) | null = null;
  let searchBarVisible = options.searchBarVisible ?? true;
  let navWidthPx = clamp(options.initialWidthPx ?? 260, 180, 520);
  let mode: FileNavigatorMode = isPage ? "page" : "push";
  let lastRowWidth = 640;

  // Search bar
  const searchBar = doc.createElement("div");
  searchBar.className = "aui-file-nav__search-bar";
  searchBar.hidden = !searchBarVisible;

  const settingsBtn = doc.createElement("button");
  settingsBtn.type = "button";
  settingsBtn.className =
    "aui-btn aui-btn--ghost aui-btn--quiet-icon aui-file-nav__icon-btn";
  settingsBtn.dataset["navAction"] = "search-settings";
  setButtonIcon(
    settingsBtn,
    "sliders",
    labels?.searchSettings ?? "Search settings",
  );

  const searchInput = doc.createElement("input");
  searchInput.type = "text";
  searchInput.className = "aui-input aui-file-nav__search-input";
  searchInput.dataset["auiFocusSuppress"] = "true";
  const searchPlaceholder = labels?.searchPlaceholder ?? "Search files";
  searchInput.placeholder = searchPlaceholder;
  searchInput.setAttribute("aria-label", searchPlaceholder);
  searchInput.value = controller.getState().query;

  const clearBtn = doc.createElement("button");
  clearBtn.type = "button";
  clearBtn.className =
    "aui-btn aui-btn--ghost aui-btn--quiet-icon aui-file-nav__icon-btn";
  clearBtn.dataset["navAction"] = "clear-search";
  setButtonIcon(clearBtn, "close", labels?.clearSearch ?? "Clear search");
  clearBtn.hidden = !searchInput.value;

  searchBar.append(settingsBtn, searchInput, clearBtn);
  const hiddenBtn =
    options.showHiddenToggle === false ? null : doc.createElement("button");
  if (hiddenBtn) {
    hiddenBtn.type = "button";
    hiddenBtn.className =
      "aui-btn aui-btn--ghost aui-btn--quiet-icon aui-file-nav__icon-btn";
    hiddenBtn.dataset["navAction"] = "toggle-hidden";
    searchBar.appendChild(hiddenBtn);
    bag.listen(hiddenBtn, "click", () => {
      controller.updateSearchPrefs((prev) => ({
        ...prev,
        showHidden: !prev.showHidden,
      }));
    });
  }
  const reloadBtn = isPage ? null : doc.createElement("button");
  if (reloadBtn) {
    reloadBtn.type = "button";
    reloadBtn.className =
      "aui-btn aui-btn--ghost aui-btn--quiet-icon aui-file-nav__icon-btn";
    reloadBtn.dataset["navAction"] = "reload";
    setButtonIcon(reloadBtn, "retry", labels?.reload ?? "Reload files");
    searchBar.appendChild(reloadBtn);
    let reloading = false;
    bag.listen(reloadBtn, "click", () => {
      if (reloading) return;
      reloading = true;
      reloadBtn.setAttribute("aria-disabled", "true");
      void controller.refreshAllExpanded().finally(() => {
        reloading = false;
        if (!bag.isDestroyed) reloadBtn.removeAttribute("aria-disabled");
      });
    });
  }

  const scopeBar = doc.createElement("div");
  scopeBar.className = "aui-file-nav__scope";
  scopeBar.hidden = true;
  const scopeLabel = doc.createElement("bdi");
  const exitSearch = doc.createElement("button");
  exitSearch.type = "button";
  exitSearch.className = "aui-btn aui-btn--ghost aui-file-nav__icon-btn";
  exitSearch.dataset["navAction"] = "exit-folder-search";
  setButtonIcon(
    exitSearch,
    "close",
    labels?.exitFolderSearch ?? "Exit folder search",
  );
  scopeBar.append(createIcon({ doc, name: "folder" }), scopeLabel, exitSearch);

  // Floating Search Settings Popover
  const settingsContent = doc.createElement("div");
  settingsContent.className = "aui-file-nav__settings";

  const gitignoreLabel = doc.createElement("label");
  gitignoreLabel.className = "aui-file-nav__setting-row";
  const gitignoreCheckbox = doc.createElement("input");
  gitignoreCheckbox.type = "checkbox";
  const gitignoreText = doc.createElement("span");
  gitignoreText.textContent = labels?.respectGitignore ?? "Respect .gitignore";
  gitignoreLabel.append(gitignoreCheckbox, gitignoreText);

  const rulesHeading = doc.createElement("div");
  rulesHeading.className = "aui-file-nav__settings-heading";
  rulesHeading.textContent = labels?.exclusionsHeading ?? "Search exclusions";

  const rulesList = doc.createElement("div");
  rulesList.className = "aui-file-nav__rules-list";

  const addRuleForm = doc.createElement("form");
  addRuleForm.className = "aui-file-nav__rule-form";
  const addRuleInput = doc.createElement("input");
  addRuleInput.type = "text";
  addRuleInput.className = "aui-input aui-file-nav__rule-input";
  addRuleInput.placeholder =
    labels?.exclusionInputPlaceholder ?? "e.g. target or vendor";
  const addRuleSubmit = doc.createElement("button");
  addRuleSubmit.type = "submit";
  addRuleSubmit.className = "aui-btn";
  addRuleSubmit.textContent = labels?.addExclusion ?? "Add";
  addRuleForm.append(addRuleInput, addRuleSubmit);

  const addRuleError = doc.createElement("p");
  addRuleError.className = "aui-file-nav__rule-error";
  addRuleError.setAttribute("role", "alert");
  addRuleError.hidden = true;

  settingsContent.append(
    gitignoreLabel,
    rulesHeading,
    rulesList,
    addRuleForm,
    addRuleError,
  );

  let settingsPopover: MountedPopover | null = null;
  settingsPopover = createPopover({
    trigger: settingsBtn,
    content: settingsContent,
    side: "bottom",
    align: "start",
    closeOnEscape: true,
    closeOnOutsidePress: true,
  });
  bag.add(settingsPopover);

  bag.listen(gitignoreCheckbox, "change", () => {
    const checked = gitignoreCheckbox.checked;
    controller.updateSearchPrefs((prev) => ({
      ...prev,
      respectGitignore: checked,
    }));
  });

  bag.listen(addRuleForm, "submit", (event: Event) => {
    event.preventDefault();
    const res = validateExclusionRulePattern(addRuleInput.value);
    if (res.ok === false) {
      addRuleError.textContent =
        res.code === "empty"
          ? (labels?.exclusionEmpty ?? res.reason)
          : res.code === "wildcards"
            ? (labels?.exclusionWildcardsUnsupported ?? res.reason)
            : (labels?.exclusionInvalidSegment ?? res.reason);
      addRuleError.hidden = false;
      return;
    }
    const normalized = res.normalized;
    const current = controller.getState().prefs;
    if (
      current.rules.some(
        (r) => r.pattern.toLowerCase() === normalized.toLowerCase(),
      )
    ) {
      addRuleError.textContent =
        labels?.duplicateExclusionRule ?? "Exclusion rule already exists.";
      addRuleError.hidden = false;
      return;
    }
    addRuleError.hidden = true;
    addRuleInput.value = "";
    controller.updateSearchPrefs((prev) => ({
      ...prev,
      rules: [
        ...prev.rules,
        {
          id: `custom:${normalized}`,
          pattern: normalized,
          enabled: true,
          builtin: false,
        },
      ],
    }));
  });

  bag.listen(searchInput, "input", () => {
    controller.setQuery(searchInput.value);
  });

  bag.listen(clearBtn, "click", () => {
    searchInput.value = "";
    controller.setQuery("");
    searchInput.focus({ preventScroll: true });
  });

  const { statusBar, statusText, retryBtn, syncDirectory } =
    createFileTreeStatus(doc, labels);
  bag.listen(retryBtn, "click", () => {
    const state = controller.getState();
    if (state.query.trim()) {
      controller.retrySearch();
    } else {
      void controller.loadDirectory("", { force: true });
    }
  });

  // Scrollable tree container
  const treeHost = doc.createElement("div");
  treeHost.className = "aui-file-nav__tree-host";
  const errorHost = doc.createElement("div");

  const tree = mountFileTree({
    container: treeHost,
    errorHost,
    doc,
    controller,
    ...pickFileTreeSharedOptions(options),
    onFindInFolder(folder) {
      controller.setSearchFolder(folder);
      searchInput.focus({ preventScroll: true });
    },
  });
  bag.add(tree);

  const leaveFolderSearch = () => controller.setSearchFolder(null);
  bag.listen(exitSearch, "click", leaveFolderSearch);

  const results = doc.createElement("div");
  results.className = "aui-file-nav__tree-host aui-file-nav__results";
  results.hidden = true;
  results.setAttribute("role", "group");
  results.setAttribute(
    "aria-label",
    labels?.searchResultsAria ??
      (labels?.findInFolder ?? "Find in Folder").replace(/(?:\.\.\.|…)$/, ""),
  );
  const resultsHint = doc.createElement("span");
  resultsHint.id = "aui-search-hint-" + ++nextDescriptionId;
  resultsHint.hidden = true;
  resultsHint.textContent =
    labels?.searchResultsHint ??
    "Use Up, Down, Home and End to move between results. Enter opens a line or toggles a file.";
  results.setAttribute("aria-describedby", resultsHint.id);
  let renderedMatches: readonly FileTreeTextSearchMatch[] | undefined;
  let resultGroups: HTMLDetailsElement[] = [];
  let navigableResultRows: HTMLElement[] = [];
  let navigableIndexByRow = new WeakMap<HTMLElement, number>();
  let navigableDirty = false;
  let resultTabStop: HTMLElement | null = null;
  const ensureNavigableResults = () => {
    if (!navigableDirty) return;
    navigableDirty = false;
    navigableResultRows = [];
    navigableIndexByRow = new WeakMap();
    for (const group of resultGroups) {
      for (let el = group.firstElementChild; el; el = el.nextElementSibling) {
        if (
          el.tagName === "SUMMARY" ||
          (group.open && el.tagName === "BUTTON")
        ) {
          navigableIndexByRow.set(
            el as HTMLElement,
            navigableResultRows.length,
          );
          navigableResultRows.push(el as HTMLElement);
        }
      }
    }
  };
  const invalidateNavigableResults = () => {
    navigableDirty = true;
  };
  const setResultTabStop = (row: HTMLElement) => {
    if (resultTabStop === row) return;
    if (resultTabStop) resultTabStop.tabIndex = -1;
    row.tabIndex = 0;
    resultTabStop = row;
  };
  bag.listen(results, "toggle", invalidateNavigableResults, true);
  bag.listen(results, "focusin", (event: FocusEvent) => {
    const row = (event.target as Element).closest<HTMLElement>(
      "summary,button",
    );
    if (row) setResultTabStop(row);
  });
  bag.listen(results, "click", (event: MouseEvent) => {
    const row = (event.target as Element).closest<HTMLElement>(
      "summary,button",
    );
    if (!row) return;
    setResultTabStop(row);
    if (row.tagName === "SUMMARY") {
      navigableDirty = true;
      return;
    }
    const path = row.dataset["path"];
    if (path) void tree.openFile(path, Number(row.dataset["line"]));
  });
  bag.listen(results, "keydown", (event: KeyboardEvent) => {
    const { key } = event;
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      isComposingKeyEvent(event) ||
      (key !== "ArrowUp" &&
        key !== "ArrowDown" &&
        key !== "Home" &&
        key !== "End")
    )
      return;
    ensureNavigableResults();
    const row = (event.target as Element | null)?.closest<HTMLElement>(
      "summary,button",
    );
    const index = row ? (navigableIndexByRow.get(row) ?? -1) : -1;
    if (index < 0) return;
    event.preventDefault();
    const target =
      key === "Home"
        ? 0
        : key === "End"
          ? navigableResultRows.length - 1
          : index + (key === "ArrowDown" ? 1 : -1);
    if (target < 0) searchInput.focus();
    else navigableResultRows[target]?.focus();
  });
  bag.listen(searchInput, "keydown", (event: KeyboardEvent) => {
    if (
      controller.getState().searchFolder === null ||
      isComposingKeyEvent(event)
    )
      return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) controller.retrySearch();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      ensureNavigableResults();
      const firstHit = navigableResultRows.find(
        (el) => el.tagName === "BUTTON",
      );
      (firstHit ?? navigableResultRows[0])?.focus();
    }
  });

  bag.listen(treeHost, "contextmenu", (event: MouseEvent) => {
    const target = event.target as HTMLElement | null;
    if (
      target?.closest(".aui-file-tree__row") ||
      target?.closest(".aui-file-tree__edit-wrap")
    ) {
      return;
    }
    event.preventDefault();
    tree.openRootContextMenu(treeHost);
  });

  const workspaceBar = options.workspaceControl
    ? doc.createElement("div")
    : null;
  if (workspaceBar && options.workspaceControl) {
    workspaceBar.className = "aui-file-nav__workspace";
    workspaceBar.appendChild(options.workspaceControl);
  }

  const bodyEl = doc.createElement("div");
  bodyEl.className = "aui-file-nav__body";
  bodyEl.append(
    ...(workspaceBar ? [workspaceBar] : []),
    searchBar,
    scopeBar,
    statusBar,
    errorHost,
    resultsHint,
    results,
    treeHost,
  );

  // Optional inline resizer
  let resizerEl: HTMLDivElement | null = null;
  if (!isPage) {
    resizerEl = doc.createElement("div");
    resizerEl.className = "aui-file-nav__resizer";
    resizerEl.setAttribute("role", "separator");
    resizerEl.setAttribute("aria-orientation", "vertical");
    resizerEl.setAttribute(
      "aria-label",
      labels?.resizeNavigator ?? "Resize file navigator",
    );
    resizerEl.tabIndex = 0;

    const getMaxWidth = (): number => {
      if (mode === "overlay") return Math.max(180, lastRowWidth - 120);
      return Math.max(180, lastRowWidth - 336);
    };

    const applyNavWidth = (nextPx: number, emitChange = false) => {
      const maxW = getMaxWidth();
      const clamped = clamp(Math.round(nextPx), 180, maxW);
      const changed = clamped !== navWidthPx;
      navWidthPx = clamped;
      root.style.setProperty("--aui-nav-width", `${navWidthPx}px`);
      resizerEl?.setAttribute("aria-valuemin", "180");
      resizerEl?.setAttribute("aria-valuemax", String(maxW));
      resizerEl?.setAttribute("aria-valuenow", String(navWidthPx));
      if (emitChange && changed) {
        options.onWidthChange?.(navWidthPx);
      }
    };

    let cancelDrag: (() => void) | null = null;
    bag.add(() => cancelDrag?.());
    bag.listen(resizerEl, "pointerdown", (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      cancelDrag?.();
      const startX = event.clientX;
      const startW = navWidthPx;
      resizerEl!.dataset["dragging"] = "true";
      try {
        resizerEl!.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic events in JSDOM
      }
      const onMove = (move: PointerEvent) => {
        // Inline navigator is on the trailing side (right) of FileViewer: dragging left widens it.
        applyNavWidth(startW - (move.clientX - startX));
      };
      const cleanup = () => {
        if (cancelDrag === cleanup) cancelDrag = null;
        delete resizerEl!.dataset["dragging"];
        resizerEl!.removeEventListener("pointermove", onMove);
        resizerEl!.removeEventListener("pointerup", cleanup);
        resizerEl!.removeEventListener("pointercancel", cleanup);
        resizerEl!.removeEventListener("lostpointercapture", cleanup);
        if (navWidthPx !== startW) {
          options.onWidthChange?.(navWidthPx);
        }
      };
      cancelDrag = cleanup;
      resizerEl!.addEventListener("pointermove", onMove);
      resizerEl!.addEventListener("pointerup", cleanup);
      resizerEl!.addEventListener("pointercancel", cleanup);
      resizerEl!.addEventListener("lostpointercapture", cleanup);
    });

    bag.listen(resizerEl, "keydown", (event: KeyboardEvent) => {
      if (isComposingKeyEvent(event)) return;
      const maxW = getMaxWidth();
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        applyNavWidth(navWidthPx + 16, true);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        applyNavWidth(navWidthPx - 16, true);
      } else if (event.key === "Home") {
        event.preventDefault();
        applyNavWidth(180, true);
      } else if (event.key === "End") {
        event.preventDefault();
        applyNavWidth(maxW, true);
      }
    });

    root.append(resizerEl, bodyEl);
  } else {
    root.append(bodyEl);
  }

  options.container.appendChild(root);

  const resolveHostParent = (): HTMLElement => {
    const liveContainer = root.parentElement ?? options.container;
    return liveContainer.parentElement ?? liveContainer;
  };

  let resizeObserver: ResizeObserver | null = null;
  let observedResizeTarget: HTMLElement | null = null;

  const ensureResizeObserverTarget = (target: HTMLElement) => {
    if (!resizeObserver || observedResizeTarget === target) return;
    resizeObserver.disconnect();
    resizeObserver.observe(target);
    observedResizeTarget = target;
  };

  const measureLayout = (overrideRowWidthPx?: number): FileNavigatorMode => {
    if (isPage) {
      mode = "page";
      root.dataset["mode"] = "page";
      return "page";
    }
    const hostParent = resolveHostParent();
    ensureResizeObserverTarget(hostParent);
    const measured =
      overrideRowWidthPx ??
      Math.round(
        hostParent.getBoundingClientRect().width ||
          hostParent.clientWidth ||
          win.innerWidth ||
          640,
      );
    lastRowWidth = Math.max(240, measured);
    const nextMode: FileNavigatorMode =
      lastRowWidth < 400 ? "fill" : lastRowWidth < 560 ? "overlay" : "push";
    const changed = mode !== nextMode;
    mode = nextMode;
    root.dataset["mode"] = nextMode;
    if (resizerEl) {
      resizerEl.hidden = nextMode === "fill";
      const maxW =
        nextMode === "overlay"
          ? Math.max(180, lastRowWidth - 120)
          : Math.max(180, lastRowWidth - 336);
      navWidthPx = clamp(navWidthPx, 180, maxW);
      root.style.setProperty("--aui-nav-width", `${navWidthPx}px`);
      resizerEl.setAttribute("aria-valuemin", "180");
      resizerEl.setAttribute("aria-valuemax", String(maxW));
      resizerEl.setAttribute("aria-valuenow", String(navWidthPx));
    }
    if (changed) {
      options.onModeChange?.(nextMode);
    }
    return nextMode;
  };

  if (!isPage && typeof win.ResizeObserver === "function") {
    resizeObserver = new win.ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width;
      if (w && w > 0) measureLayout(Math.round(w));
      else measureLayout();
    });
    ensureResizeObserverTarget(resolveHostParent());
    bag.add(() => {
      resizeObserver?.disconnect();
      observedResizeTarget = null;
    });
  }

  bag.listen(root, "keydown", (event: KeyboardEvent) => {
    if (event.key !== "Escape" || isComposingKeyEvent(event)) return;
    if (settingsPopover?.behavior.isOpen) return;
    if (controller.getState().searchFolder !== null) {
      event.preventDefault();
      event.stopPropagation();
      leaveFolderSearch();
      return;
    }
    if (
      getActiveElementInScope(root) === searchInput &&
      searchInput.value.length > 0
    ) {
      event.preventDefault();
      event.stopPropagation();
      searchInput.value = "";
      controller.setQuery("");
      return;
    }
    if (!isPage && options.onClose) {
      event.preventDefault();
      event.stopPropagation();
      options.onClose();
      options.getReturnFocusTarget?.()?.focus({ preventScroll: true });
    }
  });

  interface CachedRuleRow {
    readonly row: HTMLDivElement;
    readonly checkbox: HTMLInputElement;
    readonly text: HTMLSpanElement;
    pattern: string;
    builtin: boolean;
  }

  const ruleRowCache = new Map<string, CachedRuleRow>();

  const renderSettingsRules = () => {
    const prefs = controller.getState().prefs;
    if (gitignoreCheckbox.checked !== prefs.respectGitignore) {
      gitignoreCheckbox.checked = prefs.respectGitignore;
    }
    const keepIds = new Set<string>();
    const orderedRows: HTMLDivElement[] = [];

    for (const rule of prefs.rules) {
      keepIds.add(rule.id);
      const isBuiltin = Boolean(rule.builtin);
      let cached = ruleRowCache.get(rule.id);
      if (!cached || cached.builtin !== isBuiltin) {
        cached?.row.remove();
        const ruleId = rule.id;
        const row = doc.createElement("div");
        row.className = "aui-file-nav__rule-row";
        row.dataset["ruleId"] = ruleId;
        const label = doc.createElement("label");
        label.className = "aui-file-nav__rule-label";
        const cb = doc.createElement("input");
        cb.type = "checkbox";
        cb.checked = rule.enabled;
        cb.addEventListener("change", () => {
          const nextEnabled = cb.checked;
          controller.updateSearchPrefs((prev) => ({
            ...prev,
            rules: prev.rules.map((r) =>
              r.id === ruleId ? { ...r, enabled: nextEnabled } : r,
            ),
          }));
        });
        const text = doc.createElement("span");
        text.textContent = rule.pattern;
        label.append(cb, text);
        row.appendChild(label);
        if (!isBuiltin) {
          const removeBtn = doc.createElement("button");
          removeBtn.type = "button";
          removeBtn.className =
            "aui-btn aui-btn--ghost aui-btn--quiet-icon aui-file-nav__icon-btn";
          setButtonIcon(
            removeBtn,
            "close",
            labels?.removeExclusion
              ? labels.removeExclusion(rule.pattern)
              : `Remove ${rule.pattern}`,
          );
          removeBtn.addEventListener("click", () => {
            controller.updateSearchPrefs((prev) => ({
              ...prev,
              rules: prev.rules.filter((r) => r.id !== ruleId),
            }));
          });
          row.appendChild(removeBtn);
        }
        cached = {
          row,
          checkbox: cb,
          text,
          pattern: rule.pattern,
          builtin: isBuiltin,
        };
        ruleRowCache.set(ruleId, cached);
      } else {
        if (cached.checkbox.checked !== rule.enabled) {
          cached.checkbox.checked = rule.enabled;
        }
        if (cached.pattern !== rule.pattern) {
          cached.pattern = rule.pattern;
          cached.text.textContent = rule.pattern;
        }
      }
      orderedRows.push(cached.row);
    }

    for (const [id, cached] of ruleRowCache) {
      if (!keepIds.has(id)) {
        cached.row.remove();
        ruleRowCache.delete(id);
      }
    }

    reconcileChildren(rulesList, orderedRows);
  };

  let previousFolder: string | null = null;
  const syncChrome = () => {
    if (bag.isDestroyed) return;
    const state = controller.getState();
    const finding = state.searchFolder !== null;
    const previous = previousFolder;
    previousFolder = state.searchFolder;
    const active = getActiveElementInScope(root);
    const leaving = previous !== null && !finding;
    const restoreFocus = leaving && bodyEl.contains(active);
    if (finding !== (previous !== null)) {
      tree.resetOpenState();
      searchBar.hidden = !searchBarVisible && !finding;
      scopeBar.hidden = !finding;
      treeHost.hidden = finding;
      results.hidden = !finding;
      const placeholder = finding
        ? (labels?.searchTextPlaceholder ?? "Search file contents")
        : searchPlaceholder;
      searchInput.placeholder = placeholder;
      searchInput.setAttribute("aria-label", placeholder);
    }
    if (finding) {
      const label = state.searchFolder || state.workspaceLabel;
      const title = state.searchFolder || state.workspaceCwd;
      if (scopeLabel.textContent !== label) scopeLabel.textContent = label;
      if (scopeLabel.title !== title) scopeLabel.title = title;
    }
    if (leaving) {
      tree.syncNow();
      if (restoreFocus) {
        tree.focus();
        if (previous) tree.focusPath(previous);
      }
    }
    const matches =
      finding &&
      (state.searchStatus === "ready" ||
        (state.searchStatus === "searching" && state.searchMatches.length > 0))
        ? (state.searchMatches as readonly FileTreeTextSearchMatch[])
        : undefined;
    if (matches !== renderedMatches) {
      if (finding && results.contains(active))
        searchInput.focus({ preventScroll: true });
      tree.resetOpenState();
      renderedMatches = matches;
      resultGroups = renderTextMatches(results, matches ?? []);
      navigableDirty = true;
      ensureNavigableResults();
      resultTabStop = resultGroups[0]?.querySelector("summary") ?? null;
    }
    if (
      (previous !== state.searchFolder || active !== searchInput) &&
      searchInput.value !== state.query
    ) {
      searchInput.value = state.query;
    }
    clearBtn.hidden = state.query.length === 0;

    if (hiddenBtn) {
      const showHidden = state.prefs.showHidden;
      hiddenBtn.setAttribute("aria-pressed", String(showHidden));
      setButtonIcon(
        hiddenBtn,
        showHidden ? "eye" : "eye-off",
        showHidden
          ? (labels?.hideHiddenFiles ?? "Hide hidden files")
          : (labels?.showHiddenFiles ?? "Show hidden files"),
      );
    }

    renderSettingsRules();

    const trimmedQuery = state.query.trim();
    if (trimmedQuery) {
      if (state.searchStatus === "idle") {
        statusBar.hidden = true;
        statusText.textContent = "";
        retryBtn.hidden = true;
      } else if (state.searchStatus === "searching") {
        statusBar.hidden = false;
        statusText.setAttribute("aria-live", "off");
        statusText.textContent = labels?.searching ?? "Searching…";
        retryBtn.hidden = true;
      } else if (state.searchStatus === "failed") {
        statusBar.hidden = false;
        statusText.setAttribute("aria-live", "polite");
        statusText.textContent =
          state.searchError ?? labels?.searchFailed ?? "Search failed.";
        retryBtn.hidden = false;
      } else {
        const count = state.searchMatches.length;
        const notes: string[] = [];
        if (count === 0) {
          notes.push(
            finding
              ? (labels?.emptyTextSearch ?? "No matching lines")
              : (labels?.emptySearch ?? "No matching files"),
          );
          if (state.prefs.rules.some((rule) => !rule.builtin && rule.enabled)) {
            notes.push(
              labels?.emptySearchFilterHint ?? "Custom filters active",
            );
          }
        } else {
          notes.push(
            labels?.matchCount?.(count) ??
              (count === 1 ? "1 match" : count + " matches"),
          );
        }
        if (
          state.searchTruncated ||
          (finding && count > MAX_RENDERED_TREE_ROWS)
        ) {
          notes.push(
            finding
              ? (labels?.partialSearch ?? "Partial results")
              : (labels?.searchTruncated ?? "Results capped"),
          );
        }
        if (state.searchIndexTruncated) {
          notes.push(labels?.searchIndexTruncated ?? "Partial index");
        }
        statusBar.hidden = false;
        statusText.setAttribute("aria-live", "polite");
        statusText.textContent = notes.join(" · ");
        retryBtn.hidden = true;
      }
      return;
    }

    if (finding) statusBar.hidden = true;
    else syncDirectory(state);
  };

  const bindController = (nextController: WorkspaceFileTreeController) => {
    unsubscribeController?.();
    controller = nextController;
    unsubscribeController = controller.subscribe(syncChrome);
    tree.setController(nextController);
    syncChrome();
  };

  bag.add(() => unsubscribeController?.());
  bindController(controller);
  measureLayout();

  return {
    root,
    tree,
    searchInput,
    setController(nextController: WorkspaceFileTreeController) {
      if (nextController === controller) {
        syncChrome();
        tree.syncNow();
        return;
      }
      bindController(nextController);
    },
    setActivePath(relativePath: string | null) {
      tree.setActivePath(relativePath);
    },
    setPinnedPaths(pinnedPaths: ReadonlySet<string>) {
      tree.setPinnedPaths(pinnedPaths);
    },
    setSupportsTrash(supported: boolean) {
      tree.setSupportsTrash(supported);
    },
    setSearchBarVisible(visible: boolean) {
      searchBarVisible = visible;
      searchBar.hidden =
        !visible && controller.getState().searchFolder === null;
    },
    focusSearch() {
      searchBarVisible = true;
      searchBar.hidden = false;
      searchInput.focus({ preventScroll: true });
      searchInput.select();
    },
    focusPath(relativePath: string) {
      tree.focusPath(relativePath);
    },
    getMode() {
      return mode;
    },
    measureLayout,
    syncNow() {
      syncChrome();
      tree.syncNow();
    },
    destroy() {
      bag.destroy();
      ruleRowCache.clear();
      if (
        workspaceBar &&
        options.workspaceControl?.parentElement === workspaceBar
      ) {
        options.workspaceControl.remove();
      }
      root.remove();
    },
  };
}

export function mountFilesPage(
  options: MountFilesPageOptions,
): MountedFilesPage {
  const doc = options.doc ?? getOwnerDocument(options.container);
  const bag = new DisposeBag();
  const labels = options.labels;

  let controller = options.controller;
  let searchOpen = isNameSearch(controller.getState());

  const root = doc.createElement("div");
  root.className = "aui-files-page";

  const headerEl = doc.createElement("div");
  headerEl.className = "aui-files-page__header";

  const pathLabel = createPathLabel(doc, controller.getState().workspaceCwd);
  pathLabel.classList.add("aui-files-page__path");
  const workspaceHost = options.workspaceControl
    ? doc.createElement("div")
    : null;
  if (workspaceHost && options.workspaceControl) {
    workspaceHost.className = "aui-files-page__workspace";
    workspaceHost.appendChild(options.workspaceControl);
  }

  const headerActions = doc.createElement("div");
  headerActions.className = "aui-files-page__actions";

  const searchToggleBtn = doc.createElement("button");
  searchToggleBtn.type = "button";
  searchToggleBtn.className =
    "aui-btn aui-btn--ghost aui-btn--quiet-icon aui-files-page__action";
  searchToggleBtn.dataset["filesAction"] = "toggle-search";
  setButtonIcon(
    searchToggleBtn,
    "search",
    labels?.searchToggle ?? "Search files",
  );

  const reloadBtn = doc.createElement("button");
  reloadBtn.type = "button";
  reloadBtn.className =
    "aui-btn aui-btn--ghost aui-btn--quiet-icon aui-files-page__action";
  reloadBtn.dataset["filesAction"] = "reload";
  setButtonIcon(reloadBtn, "retry", labels?.reload ?? "Reload files");

  headerActions.append(searchToggleBtn, reloadBtn);
  headerEl.append(workspaceHost ?? pathLabel, headerActions);

  const bodyEl = doc.createElement("div");
  bodyEl.className = "aui-files-page__body";

  root.append(headerEl, bodyEl);
  options.container.appendChild(root);

  const navigator = mountFileNavigator({
    container: bodyEl,
    doc,
    controller,
    page: true,
    searchBarVisible: searchOpen,
    ...(options.showHiddenToggle !== undefined
      ? { showHiddenToggle: options.showHiddenToggle }
      : {}),
    ...pickFileTreeSharedOptions(options),
  });
  bag.add(navigator);

  const syncSearchToggle = () => {
    searchToggleBtn.setAttribute("aria-pressed", String(searchOpen));
    navigator.setSearchBarVisible(searchOpen);
  };
  syncSearchToggle();

  bag.listen(searchToggleBtn, "click", () => {
    if (controller.getState().searchFolder !== null) {
      controller.setSearchFolder(null);
      searchOpen = true;
    } else searchOpen = !searchOpen;
    syncSearchToggle();
    if (searchOpen) {
      navigator.focusSearch();
    } else if (controller.getState().query) {
      controller.setQuery("");
    }
  });

  let reloading = false;
  bag.listen(reloadBtn, "click", () => {
    if (reloading) return;
    reloading = true;
    reloadBtn.setAttribute("aria-disabled", "true");
    void controller.refreshAllExpanded().finally(() => {
      reloading = false;
      if (!bag.isDestroyed) reloadBtn.removeAttribute("aria-disabled");
    });
  });

  return {
    root,
    headerEl,
    navigator,
    setController(nextController: WorkspaceFileTreeController) {
      controller = nextController;
      updatePathLabel(pathLabel, nextController.getState().workspaceCwd);
      searchOpen = isNameSearch(nextController.getState());
      syncSearchToggle();
      navigator.setController(nextController);
    },
    setActivePath(relativePath: string | null) {
      navigator.setActivePath(relativePath);
    },
    setPinnedPaths(pinnedPaths: ReadonlySet<string>) {
      navigator.setPinnedPaths(pinnedPaths);
    },
    setSupportsTrash(supported: boolean) {
      navigator.setSupportsTrash(supported);
    },
    async revealPath(relativePath: string) {
      await controller.revealPath(relativePath);
      navigator.syncNow();
      navigator.focusPath(relativePath);
    },
    syncNow() {
      navigator.syncNow();
    },
    destroy() {
      bag.destroy();
      if (
        workspaceHost &&
        options.workspaceControl?.parentElement === workspaceHost
      ) {
        options.workspaceControl.remove();
      }
      root.remove();
    },
  };
}

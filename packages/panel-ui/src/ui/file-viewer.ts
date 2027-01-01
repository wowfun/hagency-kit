import {
  DisposeBag,
  getActiveElementInScope,
  getOwnerDocument,
  getOwnerWindow,
  isComposingKeyEvent,
  type Destroyable,
} from "@pretty-aui/core/dom";
import { copyTextWithFallback } from "./button.js";
import { createMarkdownDomView, type MarkdownDomView } from "./code-block.js";
import { createConfirmDialog, type MountedConfirmDialog } from "./dialog.js";
import { classifyFileIcon, createIcon, setButtonIcon } from "./icons.js";
import {
  createMenu,
  type MenuEntryDescriptor,
  type MountedMenu,
} from "./menu.js";

export type FileViewerKind = "markdown" | "text" | "image" | "binary" | "error";
export type FileViewerMode = "view" | "raw" | "edit";
export type FileViewerCloseDecision = "saved" | "discard" | "cancel";
export type FileViewerConfirmReason =
  "close" | "switch" | "reload" | "conflict-reload";

export interface FileViewerSelectionContext {
  readonly relativePath: string;
  readonly mode: FileViewerMode;
  readonly selectedText: string;
  readonly startLine?: number;
  readonly endLine?: number;
}

export interface EditableTextMeta {
  readonly eol: "\r\n" | "\n";
  readonly hasBom: boolean;
}

export interface DecodedEditableText {
  readonly normalized: string;
  readonly meta: EditableTextMeta;
}

export interface FileViewerTextDocument {
  readonly kind: "markdown" | "text";
  readonly relativePath: string;
  readonly content: string;
  readonly size: number;
  readonly eof: boolean;
  readonly nextOffset?: number;
  readonly version?: string;
  readonly editable?: boolean;
  readonly notEditableReason?: string;
}

export interface FileViewerImageDocument {
  readonly kind: "image";
  readonly relativePath: string;
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly size: number;
  readonly version?: string;
}

export interface FileViewerBinaryDocument {
  readonly kind: "binary";
  readonly relativePath: string;
  readonly size: number;
  readonly mimeType?: string;
  readonly message?: string;
}

export interface FileViewerErrorDocument {
  readonly kind: "error";
  readonly relativePath: string;
  readonly code?: string;
  readonly message: string;
}

export type FileViewerDocument =
  | FileViewerTextDocument
  | FileViewerImageDocument
  | FileViewerBinaryDocument
  | FileViewerErrorDocument;

export interface FileViewerPageChunk {
  readonly content: string;
  readonly eof: boolean;
  readonly nextOffset?: number;
  readonly version?: string;
  readonly editable?: boolean;
  readonly notEditableReason?: string;
}

export type FileViewerSaveResult =
  | {
      readonly ok: true;
      readonly version?: string;
      readonly size?: number;
    }
  | {
      readonly ok: false;
      readonly conflict?: boolean;
      readonly message: string;
    };

export interface FileViewerLabels {
  readonly previewMode?: string;
  readonly viewMode?: string;
  readonly rawMode?: string;
  readonly editMode?: string;
  readonly wrapLines?: string;
  readonly copyContent?: string;
  readonly copiedContent?: string;
  readonly copyPath?: string;
  readonly copiedPath?: string;
  readonly breadcrumbs?: string;
  readonly gutterHidden?: string;
  readonly reload?: string;
  readonly toggleNavigator?: string;
  readonly loading?: string;
  readonly loadMore?: string;
  readonly binaryFallback?: string;
  readonly binaryFileDetail?: (sizeLabel: string) => string;
  readonly readOnlyFile?: string;
  readonly notEditableTooLarge?: string;
  readonly unableToLoadForEdit?: string;
  readonly mixedLineEndingsReadOnly?: string;
  readonly cannotEditSafely?: string;
  readonly conflictMessage?: string;
  readonly reloadFromDisk?: string;
  readonly overwriteAnyway?: string;
  readonly zoomFit?: string;
  readonly unsavedTitle?: string;
  readonly unsavedPrompt?: (
    name: string,
    reason: FileViewerConfirmReason,
  ) => string;
  readonly unsavedConflictReloadPrompt?: (name: string) => string;
  readonly unsavedSave?: string;
  readonly unsavedDiscard?: string;
  readonly unsavedCancel?: string;
  readonly editorAria?: string;
  readonly editorAriaForFile?: (fileName: string) => string;
  readonly rawAriaForFile?: (fileName: string) => string;
  readonly cut?: string;
  readonly copy?: string;
  readonly paste?: string;
  readonly deleteSelection?: string;
  readonly selectAll?: string;
  readonly duplicateSelection?: string;
  readonly duplicateLine?: string;
  readonly addSelectionToChat?: string;
  readonly copyReference?: string;
  readonly copyAbsolutePath?: string;
  readonly copyRelativePath?: string;
  readonly copyFileContent?: string;
  readonly copyLink?: string;
  readonly save?: string;
  readonly wordWrap?: string;
  readonly selectionCopied?: string;
  readonly selectionCut?: string;
  readonly selectionDeleted?: string;
  readonly pasted?: string;
  readonly pasteUnavailable?: (shortcut: string) => string;
  readonly referenceCopied?: string;
  readonly linkCopied?: string;
}

export interface MountFileViewerOptions {
  readonly container: HTMLElement;
  readonly doc?: Document;
  readonly relativePath: string;
  readonly getAbsolutePath?: () => string;
  readonly openBreadcrumbPicker?: (params: {
    readonly trigger: HTMLButtonElement;
    readonly relativePath: string;
  }) => Destroyable;
  readonly readOnly?: boolean;
  readonly defaultMode?: FileViewerMode;
  readonly initialWrap?: boolean;
  readonly labels?: FileViewerLabels;
  readonly isWorkspacePath?: (candidate: string) => boolean;
  readonly onOpenFile?: (uri: string) => void;
  readonly onQuoteSelection?: (selection: FileViewerSelectionContext) => void;
  readonly onReload?: () => Promise<FileViewerDocument | void> | void;
  readonly onLoadMore?: (params: {
    readonly offset: number;
    readonly expectedVersion?: string;
  }) => Promise<FileViewerPageChunk>;
  readonly loadFullForEdit?: () => Promise<FileViewerTextDocument>;
  readonly onSave?: (params: {
    readonly content: string;
    readonly expectedVersion?: string;
    readonly force?: boolean;
  }) => Promise<FileViewerSaveResult>;
  readonly onDirtyChange?: (dirty: boolean) => void;
  readonly onToggleNavigator?: () => void;
}

export interface MountedFileViewer extends Destroyable {
  readonly root: HTMLElement;
  readonly headerEl: HTMLElement;
  readonly bodyHost: HTMLElement;
  readonly navigatorHost: HTMLElement;
  readonly navigatorToggleBtn: HTMLButtonElement;
  setLoading(loading?: boolean): void;
  setDocument(
    nextDoc: FileViewerDocument,
    options?: {
      readonly force?: boolean;
      readonly initialMode?: FileViewerMode;
    },
  ): boolean;
  setRelativePath(relativePath: string): void;
  focusPath(): void;
  setNavigatorOpen(open: boolean): void;
  setBodyInert(inert: boolean): void;
  revealLine(lineNumber: number): void;
  scrollToHeading(slug: string): void;
  enterEditMode(): Promise<boolean>;
  enterRawMode(): Promise<boolean>;
  toggleMode(): Promise<void>;
  save(force?: boolean): Promise<boolean>;
  discardChanges(): void;
  canSave(): boolean;
  isSaving(): boolean;
  isDirty(): boolean;
  isDehydrated(): boolean;
  getMode(): FileViewerMode;
  dehydrate(): boolean;
  rehydrate(nextDoc?: FileViewerDocument): Promise<void>;
  confirmClose(
    reason?: FileViewerConfirmReason,
  ): Promise<FileViewerCloseDecision>;
}

interface LineEndingState {
  crlf?: boolean;
  lf?: boolean;
  pendingCR?: boolean;
}

// A CR at a page boundary belongs to the next LF if one arrives.
function scanLineEndings(
  state: LineEndingState,
  chunk: string,
  eof: boolean,
): boolean {
  for (let i = 0; i < chunk.length; i++) {
    const code = chunk.charCodeAt(i);
    if (state.pendingCR) {
      if (code !== 10 || state.lf) return true;
      state.pendingCR = false;
      state.crlf = true;
    } else if (code === 13) {
      state.pendingCR = true;
    } else if (code === 10) {
      if (state.crlf) return true;
      state.lf = true;
    }
  }
  return eof && Boolean(state.pendingCR);
}

export function hasMixedLineEndings(raw: string): boolean {
  return scanLineEndings({}, raw, true);
}

function normalizeDisplayText(raw: string): string {
  const withoutBom = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  return withoutBom.includes("\r")
    ? withoutBom.replace(/\r\n?/g, "\n")
    : withoutBom;
}

export function decodeEditableText(raw: string): DecodedEditableText {
  const hasBom = raw.startsWith("\uFEFF");
  const withoutBom = hasBom ? raw.slice(1) : raw;
  const eol: "\r\n" | "\n" = withoutBom.includes("\r\n") ? "\r\n" : "\n";
  const normalized =
    eol === "\r\n" ? withoutBom.replace(/\r\n/g, "\n") : withoutBom;
  return { normalized, meta: { eol, hasBom } };
}

export function encodeEditableText(
  normalized: string,
  meta: EditableTextMeta,
): string {
  const withEol =
    meta.eol === "\r\n"
      ? (normalized.includes("\r\n")
          ? normalized.replace(/\r\n/g, "\n")
          : normalized
        ).replace(/\n/g, "\r\n")
      : normalized;
  return meta.hasBom ? `\uFEFF${withEol}` : withEol;
}

function splitPathParts(path: string): {
  readonly dirPrefix: string;
  readonly fileName: string;
} {
  const norm = path.replace(/\\/g, "/").replace(/\/+$/g, "");
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return { dirPrefix: "", fileName: norm || "/" };
  return {
    dirPrefix: norm.slice(0, idx + 1),
    fileName: norm.slice(idx + 1),
  };
}

function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function countLines(text: string): number {
  let count = 1;
  let pos = 0;
  while (true) {
    const nl = text.indexOf("\n", pos);
    if (nl === -1) break;
    count += 1;
    pos = nl + 1;
  }
  return count;
}

function countLineAtOffset(text: string, offset: number): number {
  let line = 1;
  const clamped = Math.max(0, Math.min(offset, text.length));
  let pos = 0;
  while (pos < clamped) {
    const nl = text.indexOf("\n", pos);
    if (nl === -1 || nl >= clamped) break;
    line += 1;
    pos = nl + 1;
  }
  return line;
}

function findMarkdownHeadingLine(
  text: string,
  targetSlug: string,
): number | null {
  const lines = text.split("\n");
  const counts = new Map<string, number>();
  let fenceChar: string | null = null;
  let fenceLen = 0;

  const checkHeadingText = (rawHeading: string): boolean => {
    const base = slugifyHeading(rawHeading);
    if (!base) return false;
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    const slug = count === 0 ? base : `${base}-${count}`;
    return slug === targetSlug;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (fenceChar !== null) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (
        closeMatch?.[1] &&
        closeMatch[1][0] === fenceChar &&
        closeMatch[1].length >= fenceLen
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (openMatch?.[1]) {
      const ch = openMatch[1][0]!;
      const rest = line.slice(openMatch[0].length);
      if (ch === "~" || !rest.includes("`")) {
        fenceChar = ch;
        fenceLen = openMatch[1].length;
        continue;
      }
    }

    const atx = /^ {0,3}#{1,6}[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(line);
    if (atx) {
      if (checkHeadingText(atx[1] ?? "")) return i + 1;
      continue;
    }

    if (
      i + 1 < lines.length &&
      line.trim().length > 0 &&
      !/^ {0,3}(?:>|-|\*|\+|\d+[.)])[ \t]/.test(line) &&
      /^ {0,3}(?:=+|-+)[ \t]*$/.test(lines[i + 1] ?? "")
    ) {
      if (checkHeadingText(line)) return i + 1;
      i += 1;
    }
  }
  return null;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatLineReference(
  relativePath: string,
  startLine: number,
  endLine?: number,
): string {
  if (endLine !== undefined && endLine > startLine) {
    return `${relativePath}:${startLine}-${endLine}`;
  }
  return `${relativePath}:${startLine}`;
}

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

function findLineNumberForNode(
  node: Node | null,
  boundary: HTMLElement,
): number | undefined {
  let cur: Node | null = node;
  while (cur && cur !== boundary) {
    if (
      cur.nodeType === 1 &&
      (cur as HTMLElement).classList.contains("aui-file-viewer__line")
    ) {
      const parsed = Number((cur as HTMLElement).dataset["line"]);
      if (Number.isInteger(parsed) && parsed >= 1) return parsed;
    }
    cur = cur.parentNode;
  }
  return undefined;
}

function extractClippedDomSelection(
  win: Window | null,
  doc: Document,
  scopeEl: HTMLElement,
  stripGutter: boolean,
): {
  readonly text: string;
  readonly rect: DOMRect | null;
  readonly range: Range | null;
  readonly startLine?: number;
  readonly endLine?: number;
} {
  const sel = win?.getSelection?.();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
    return { text: "", rect: null, range: null };
  }
  const rawRange = sel.getRangeAt(0);
  if (!rawRange.intersectsNode(scopeEl)) {
    return { text: "", rect: null, range: null };
  }
  const scopeRange = doc.createRange();
  scopeRange.selectNodeContents(scopeEl);

  const clipped = rawRange.cloneRange();
  const startToStart = clipped.START_TO_START ?? 0;
  const endToEnd = clipped.END_TO_END ?? 2;
  if (clipped.compareBoundaryPoints(startToStart, scopeRange) < 0) {
    clipped.setStart(scopeRange.startContainer, scopeRange.startOffset);
  }
  if (clipped.compareBoundaryPoints(endToEnd, scopeRange) > 0) {
    clipped.setEnd(scopeRange.endContainer, scopeRange.endOffset);
  }

  let text = "";
  if (stripGutter) {
    const frag = clipped.cloneContents();
    for (const gutter of frag.querySelectorAll(".aui-file-viewer__gutter")) {
      gutter.remove();
    }
    const lineEls = frag.querySelectorAll<HTMLElement>(
      ".aui-file-viewer__line",
    );
    if (lineEls.length > 0) {
      text = Array.from(lineEls, (el) => el.textContent ?? "").join("\n");
    } else {
      text = frag.textContent ?? "";
    }
  } else {
    text = clipped.toString();
  }

  let rect: DOMRect | null = null;
  try {
    const candidate = clipped.getBoundingClientRect();
    if (candidate.width > 0 || candidate.height > 0) {
      rect = candidate;
    }
  } catch {
    rect = null;
  }

  if (!stripGutter || !text) {
    return { text, rect, range: text ? clipped : null };
  }
  const startLine = findLineNumberForNode(clipped.startContainer, scopeEl);
  let endLine = findLineNumberForNode(clipped.endContainer, scopeEl);
  if (
    endLine !== undefined &&
    startLine !== undefined &&
    endLine > startLine &&
    clipped.endOffset === 0
  ) {
    const endLineEl =
      clipped.endContainer.nodeType === 1
        ? (clipped.endContainer as HTMLElement).closest<HTMLElement>(
            ".aui-file-viewer__line",
          )
        : clipped.endContainer.parentElement?.closest<HTMLElement>(
            ".aui-file-viewer__line",
          );
    if (endLineEl && clipped.endContainer === endLineEl) {
      endLine -= 1;
    }
  }
  return {
    text,
    rect,
    range: clipped,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

export function mountFileViewer(
  options: MountFileViewerOptions,
): MountedFileViewer {
  const doc = options.doc ?? getOwnerDocument(options.container);
  const win = getOwnerWindow(options.container);
  const bag = new DisposeBag();
  const labels = options.labels;
  const readOnly = Boolean(options.readOnly);
  const defaultMode: FileViewerMode = options.defaultMode ?? "view";
  const modKey = isApplePlatform(win) ? "⌘" : "Ctrl+";

  let relativePath = options.relativePath;
  let wrap = options.initialWrap ?? false;
  let editWrap = options.initialWrap ?? true;
  let mode: FileViewerMode = "view";
  let documentInitialMode: FileViewerMode | undefined;
  let docGeneration = 0;
  let dehydrated = false;
  let savedScrollTop = 0;

  let currentDoc: FileViewerDocument | null = null;
  let loading = true;
  let loadingMore = false;
  let loadingEdit = false;
  let saving = false;

  // Source text state (supports seam-safe pagination)
  let sourceText = "";
  let sourceEof = true;
  let sourceLoadedViaPaging = false;
  let sourceNextOffset = 0;
  let sourceVersion: string | undefined;
  let sourceEditable = true;
  let sourceNotEditableReason: string | undefined;
  let lineEndings: LineEndingState = {};
  const updateEditability = (
    chunk: FileViewerPageChunk | FileViewerTextDocument,
  ) => {
    if (chunk.editable === false) {
      sourceEditable = false;
      if (chunk.notEditableReason)
        sourceNotEditableReason = chunk.notEditableReason;
    }
    if (
      sourceEditable &&
      scanLineEndings(lineEndings, chunk.content, chunk.eof)
    ) {
      sourceEditable = false;
      sourceNotEditableReason ??=
        labels?.mixedLineEndingsReadOnly ??
        "Files with mixed line endings are read-only.";
    }
  };
  const replaceSource = (source: FileViewerTextDocument) => {
    sourceText = source.content;
    sourceEof = source.eof;
    sourceLoadedViaPaging = !source.eof;
    sourceNextOffset = source.nextOffset ?? source.size;
    sourceVersion = source.version;
    sourceEditable = true;
    sourceNotEditableReason = source.notEditableReason;
    lineEndings = {};
    updateEditability(source);
  };

  // Edit buffer state
  interface EditorLineRowDom {
    readonly row: HTMLDivElement;
    readonly gutter: HTMLSpanElement;
    readonly mirror: HTMLSpanElement;
    text: string;
  }
  let baselineNormalized = "";
  let editMeta: EditableTextMeta = { eol: "\n", hasBom: false };
  let dirty = false;
  let editorEl: HTMLTextAreaElement | null = null;
  let editorWrapEl: HTMLDivElement | null = null;
  let editorSurfaceEl: HTMLDivElement | null = null;
  let editorLinesEl: HTMLDivElement | null = null;
  let editorLineRows: EditorLineRowDom[] = [];
  let lastSyncedEditorText = "";
  let editorActiveLine = 1;
  const MAX_RENDERED_SOURCE_LINES = 20_000;
  let sourceLinesCapped = false;
  let pendingRevealLine: number | null = null;
  let pendingHeadingSlug: string | null = null;
  let flashTimer: ReturnType<typeof setTimeout> | null = null;

  // Image & Markdown sub-resources
  let activeBlobUrl: string | null = null;
  let imageZoom: "fit" | "50" | "100" | "150" | "200" = "fit";
  let mdView: MarkdownDomView | null = null;
  let activeContextMenu: MountedMenu | null = null;
  let lastAnnouncedText = "";

  const closeContextMenu = () => {
    const cur = activeContextMenu;
    activeContextMenu = null;
    if (cur) {
      cur.destroy();
    }
    if (menuAnchor) {
      menuAnchor.hidden = true;
    }
  };
  bag.add(closeContextMenu);

  const revokeBlobUrl = () => {
    if (activeBlobUrl) {
      try {
        URL.revokeObjectURL(activeBlobUrl);
      } catch {
        // Ignore if URL.revokeObjectURL unavailable
      }
      activeBlobUrl = null;
    }
  };
  bag.add(revokeBlobUrl);

  const destroyMdView = () => {
    mdView?.destroy();
    mdView = null;
  };
  bag.add(destroyMdView);

  const clearFlashTimer = () => {
    if (flashTimer !== null) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
  };
  bag.add(clearFlashTimer);

  // Root layout
  const root = doc.createElement("div");
  root.className = "aui-file-viewer";

  const liveStatus = doc.createElement("span");
  liveStatus.className = "aui-sr-only";
  liveStatus.setAttribute("role", "status");
  liveStatus.setAttribute("aria-live", "polite");

  const announce = (text: string) => {
    const nextMessage = text === lastAnnouncedText ? `${text}\u00A0` : text;
    lastAnnouncedText = nextMessage;
    liveStatus.textContent = "";
    queueMicrotask(() => {
      if (!bag.isDestroyed) liveStatus.textContent = nextMessage;
    });
  };

  // Header
  const headerEl = doc.createElement("div");
  headerEl.className = "aui-file-viewer__header";

  const openPicker = options.openBreadcrumbPicker;
  const pathControl = openPicker
    ? doc.createElement("nav")
    : doc.createElement("button");
  let pathFocusTarget: HTMLElement = pathControl;
  let displayedPath: string | undefined;
  let picker: Destroyable | undefined;
  const buttons: HTMLButtonElement[] = [];
  const pathRow = doc.createElement(openPicker ? "div" : "span");
  pathRow.className = openPicker
    ? "aui-file-viewer__crumbs"
    : "aui-file-viewer__path-label";
  pathControl.append(pathRow);
  const pathDir = doc.createElement("span");
  const pathName = doc.createElement("span");
  const pathDirText = doc.createElement("bdi");
  const closePicker = () => {
    picker?.destroy();
    picker = undefined;
  };
  bag.add(closePicker);

  if (openPicker) {
    pathControl.className =
      "aui-file-viewer__path-label aui-file-viewer__breadcrumbs";
    pathControl.setAttribute("aria-label", labels?.breadcrumbs ?? "File path");
    bag.listen(
      pathControl,
      "wheel",
      (event: WheelEvent) => {
        if (event.deltaX || event.ctrlKey || event.shiftKey) return;
        const before = pathControl.scrollLeft;
        pathControl.scrollLeft += event.deltaY;
        if (pathControl.scrollLeft !== before) event.preventDefault();
      },
      { passive: false },
    );
  } else {
    pathDir.className = "aui-file-viewer__path-dir";
    pathName.className = "aui-file-viewer__path-name";
    pathDir.append(pathDirText);
    pathRow.append(pathDir, pathName);
    pathControl.setAttribute("type", "button");
    pathControl.className = "aui-btn aui-btn--ghost aui-file-viewer__path-btn";
    pathControl.dataset["viewerAction"] = "copy-path";
    bag.listen(pathControl, "click", () => {
      void copyTextWithFallback(relativePath, doc).then((copied) => {
        if (bag.isDestroyed || !copied) return;
        announce(labels?.copiedPath ?? "Path copied.");
      });
    });
  }

  const syncPathDisplay = () => {
    if (displayedPath === relativePath) return;
    displayedPath = relativePath;
    if (!openPicker) {
      const parts = splitPathParts(relativePath);
      pathRow.title = relativePath;
      pathDirText.textContent = parts.dirPrefix;
      pathDir.hidden = !parts.dirPrefix;
      pathName.textContent = parts.fileName;
      pathControl.title = `${relativePath} — ${labels?.copyPath ?? "Copy path"}`;
      pathControl.setAttribute(
        "aria-label",
        `${labels?.copyPath ?? "Copy path"}: ${relativePath}`,
      );
      return;
    }
    const restoreFocus = pathControl.contains(
      getActiveElementInScope(pathControl),
    );
    closePicker();
    pathControl.title = relativePath;
    const segments = relativePath.split(/[\\/]/).filter(Boolean);
    let prefix = "";
    let keep = 0;
    while (keep < segments.length - 1 && keep < buttons.length - 1) {
      const next = prefix ? prefix + "/" + segments[keep] : segments[keep]!;
      if (buttons[keep]!.title !== next) break;
      prefix = next;
      buttons[keep]!.tabIndex = -1;
      keep++;
    }
    for (const old of buttons.splice(keep)) {
      old.previousElementSibling?.remove();
      old.remove();
    }
    pathFocusTarget = pathControl;
    for (let index = keep; index < segments.length; index++) {
      const segment = segments[index]!;
      prefix = prefix ? `${prefix}/${segment}` : segment;
      const segmentPath = prefix;
      if (index)
        pathRow.append(createIcon({ doc, name: "chevron-right", size: 12 }));
      const trigger = doc.createElement("button");
      trigger.type = "button";
      trigger.className = "aui-file-viewer__crumb";
      trigger.title = segmentPath;
      trigger.tabIndex = index === segments.length - 1 ? 0 : -1;
      trigger.setAttribute("aria-haspopup", "tree");
      trigger.setAttribute("aria-expanded", "false");
      if (index === segments.length - 1) {
        trigger.setAttribute("aria-current", "page");
        trigger.append(
          createIcon({ doc, name: classifyFileIcon(segment), size: 14 }),
        );
        pathFocusTarget = trigger;
      }
      trigger.appendChild(doc.createElement("bdi")).textContent = segment;
      trigger.addEventListener("focus", () => {
        for (const button of buttons)
          button.tabIndex = button === trigger ? 0 : -1;
      });
      trigger.addEventListener("click", () => {
        if (bag.isDestroyed || buttons[index] !== trigger) return;
        // An open popover already binds the trigger's toggle.
        if (trigger.getAttribute("aria-expanded") === "true") return;
        closePicker();
        picker = openPicker({ trigger, relativePath: segmentPath });
      });
      trigger.addEventListener("keydown", (event: KeyboardEvent) => {
        if (isComposingKeyEvent(event)) return;
        if (event.key === "ArrowDown") {
          event.preventDefault();
          trigger.click();
          return;
        }
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        buttons[index + (event.key === "ArrowLeft" ? -1 : 1)]?.focus();
      });
      buttons.push(trigger);
      pathRow.append(trigger);
    }
    pathControl.scrollLeft = 0;
    if (restoreFocus) pathFocusTarget.focus({ preventScroll: true });
  };
  syncPathDisplay();

  const toolbarEl = doc.createElement("div");
  toolbarEl.className = "aui-file-viewer__toolbar";

  const modeToggleBtn = doc.createElement("button");
  modeToggleBtn.type = "button";
  modeToggleBtn.className =
    "aui-btn aui-btn--ghost aui-btn--quiet-icon aui-file-viewer__icon-btn";
  modeToggleBtn.dataset["viewerAction"] = "toggle-mode";
  modeToggleBtn.hidden = true;

  const wrapBtn = doc.createElement("button");
  wrapBtn.type = "button";
  wrapBtn.className =
    "aui-btn aui-btn--ghost aui-btn--quiet-icon aui-file-viewer__icon-btn";
  wrapBtn.dataset["viewerAction"] = "wrap";
  setButtonIcon(wrapBtn, "wrap", labels?.wrapLines ?? "Toggle line wrap");
  wrapBtn.setAttribute("aria-pressed", String(wrap));
  wrapBtn.hidden = true;

  const copyBtn = doc.createElement("button");
  copyBtn.type = "button";
  copyBtn.className =
    "aui-btn aui-btn--ghost aui-btn--quiet-icon aui-file-viewer__icon-btn";
  copyBtn.dataset["viewerAction"] = "copy";
  setButtonIcon(copyBtn, "copy", labels?.copyContent ?? "Copy content");
  copyBtn.hidden = true;

  const reloadBtn = doc.createElement("button");
  reloadBtn.type = "button";
  reloadBtn.className =
    "aui-btn aui-btn--ghost aui-btn--quiet-icon aui-file-viewer__icon-btn";
  reloadBtn.dataset["viewerAction"] = "reload";
  setButtonIcon(reloadBtn, "retry", labels?.reload ?? "Reload file");
  reloadBtn.hidden = !options.onReload;

  const navigatorToggleBtn = doc.createElement("button");
  navigatorToggleBtn.type = "button";
  navigatorToggleBtn.className =
    "aui-btn aui-btn--ghost aui-btn--quiet-icon aui-file-viewer__icon-btn";
  navigatorToggleBtn.dataset["filesNavigatorToggle"] = "true";
  navigatorToggleBtn.setAttribute("aria-expanded", "false");
  setButtonIcon(
    navigatorToggleBtn,
    "folder",
    labels?.toggleNavigator ?? "Toggle workspace files",
  );
  navigatorToggleBtn.hidden = !options.onToggleNavigator;

  toolbarEl.append(
    wrapBtn,
    copyBtn,
    modeToggleBtn,
    reloadBtn,
    navigatorToggleBtn,
  );
  headerEl.append(pathControl, toolbarEl);

  // Banners (conflict / notice)
  const bannerHost = doc.createElement("div");
  bannerHost.className = "aui-file-viewer__banners";
  bannerHost.hidden = true;

  const conflictBanner = doc.createElement("div");
  conflictBanner.className = "aui-banner aui-file-viewer__conflict";
  conflictBanner.dataset["tone"] = "warn";
  conflictBanner.dataset["banner"] = "conflict";
  conflictBanner.setAttribute("role", "alert");
  conflictBanner.hidden = true;
  const conflictText = doc.createElement("span");
  conflictText.className = "aui-file-viewer__banner-text";
  const conflictActions = doc.createElement("div");
  conflictActions.className = "aui-file-viewer__banner-actions";
  const conflictReloadBtn = doc.createElement("button");
  conflictReloadBtn.type = "button";
  conflictReloadBtn.className = "aui-btn";
  conflictReloadBtn.dataset["conflictAction"] = "reload";
  conflictReloadBtn.textContent = labels?.reloadFromDisk ?? "Reload from disk";
  const conflictOverwriteBtn = doc.createElement("button");
  conflictOverwriteBtn.type = "button";
  conflictOverwriteBtn.className = "aui-btn aui-btn--danger";
  conflictOverwriteBtn.dataset["conflictAction"] = "overwrite";
  conflictOverwriteBtn.textContent =
    labels?.overwriteAnyway ?? "Overwrite anyway";
  conflictActions.append(conflictReloadBtn, conflictOverwriteBtn);
  conflictBanner.append(conflictText, conflictActions);

  const noticeBanner = doc.createElement("div");
  noticeBanner.className = "aui-banner aui-file-viewer__notice";
  noticeBanner.dataset["tone"] = "error";
  noticeBanner.dataset["banner"] = "notice";
  noticeBanner.setAttribute("role", "alert");
  noticeBanner.hidden = true;

  bannerHost.append(conflictBanner, noticeBanner);

  // Body row (viewer body + decoupled navigatorHost)
  const rowEl = doc.createElement("div");
  rowEl.className = "aui-file-viewer__row";

  const bodyHost = doc.createElement("div");
  bodyHost.className = "aui-file-viewer__body";

  const navigatorHost = doc.createElement("div");
  navigatorHost.className = "aui-file-viewer__navigator-host";
  navigatorHost.hidden = true;

  const menuAnchor = doc.createElement("span");
  menuAnchor.className = "aui-file-viewer__context-anchor";
  menuAnchor.setAttribute("aria-hidden", "true");
  menuAnchor.hidden = true;

  rowEl.append(bodyHost, navigatorHost);
  root.append(headerEl, bannerHost, rowEl, menuAnchor, liveStatus);
  options.container.appendChild(root);

  const syncBannersVisibility = () => {
    bannerHost.hidden = Boolean(conflictBanner.hidden && noticeBanner.hidden);
  };

  const clearBanners = () => {
    conflictBanner.hidden = true;
    conflictText.textContent = "";
    noticeBanner.hidden = true;
    noticeBanner.textContent = "";
    syncBannersVisibility();
  };

  const showNotice = (message: string) => {
    noticeBanner.textContent = message;
    noticeBanner.hidden = false;
    syncBannersVisibility();
  };

  const showConflict = (message: string) => {
    conflictText.textContent =
      message ||
      (labels?.conflictMessage ??
        "This file was modified on disk since you opened it.");
    conflictBanner.hidden = false;
    syncBannersVisibility();
  };

  const setDirtyState = (nextDirty: boolean) => {
    if (dirty === nextDirty) return;
    dirty = nextDirty;
    options.onDirtyChange?.(dirty);
  };

  const hasEditControls = !readOnly && Boolean(options.onSave);
  const isDocumentEditable = (): boolean => hasEditControls && sourceEditable;
  const initialModeOptions = ():
    { readonly initialMode: FileViewerMode } | undefined =>
    documentInitialMode ? { initialMode: documentInitialMode } : undefined;

  const canUseRawToggle = (): boolean =>
    currentDoc !== null &&
    (currentDoc.kind === "markdown" || currentDoc.kind === "text") &&
    (mode === "raw" ||
      (!isDocumentEditable() &&
        (currentDoc.kind === "markdown" ||
          (documentInitialMode ?? defaultMode) === "raw")));

  const syncHeaderControls = () => {
    const isTextLike =
      currentDoc !== null &&
      (currentDoc.kind === "text" || currentDoc.kind === "markdown");
    const isMarkdown = currentDoc?.kind === "markdown";
    const canToggleRaw = canUseRawToggle() && !loading;
    const canToggleEdit = isTextLike && hasEditControls && !loading;

    if (canToggleEdit || canToggleRaw) {
      modeToggleBtn.hidden = false;
      if (mode === "edit" || mode === "raw") {
        const viewLabel = isMarkdown
          ? (labels?.previewMode ?? "Preview")
          : (labels?.viewMode ?? "View");
        setButtonIcon(modeToggleBtn, "preview", viewLabel);
        modeToggleBtn.dataset["mode"] = mode;
        modeToggleBtn.dataset["nextMode"] = "view";
        modeToggleBtn.disabled = loadingEdit;
      } else if (canToggleRaw) {
        const rawLabel = labels?.rawMode ?? "Raw";
        setButtonIcon(modeToggleBtn, "file-code", rawLabel);
        modeToggleBtn.dataset["mode"] = "view";
        modeToggleBtn.dataset["nextMode"] = "raw";
        modeToggleBtn.disabled = loadingEdit;
      } else {
        const editLabel = labels?.editMode ?? "Edit";
        setButtonIcon(
          modeToggleBtn,
          isMarkdown ? "file-code" : "edit",
          editLabel,
        );
        modeToggleBtn.dataset["mode"] = "view";
        modeToggleBtn.dataset["nextMode"] = "edit";
        modeToggleBtn.disabled = !sourceEditable || loadingEdit;
        if (!sourceEditable) {
          modeToggleBtn.title =
            sourceNotEditableReason ??
            labels?.notEditableTooLarge ??
            labels?.readOnlyFile ??
            "This file is read-only.";
        }
      }
    } else {
      modeToggleBtn.hidden = true;
    }

    const inSourceView =
      !loading && currentDoc?.kind === "text" && mode === "view";
    const inEditorSurface =
      !loading && isTextLike && (mode === "edit" || mode === "raw");
    wrapBtn.hidden = !inSourceView && !inEditorSurface;
    wrapBtn.setAttribute(
      "aria-pressed",
      String(inEditorSurface ? editWrap : wrap),
    );
    copyBtn.hidden = !(isTextLike && !loading && mode === "view");
    if (loadMoreBtnEl) {
      loadMoreBtnEl.disabled = loadingMore || loadingEdit;
    }
  };

  // Source viewport rendering helpers
  let sourceLinesEl: HTMLDivElement | null = null;
  let loadMoreWrapEl: HTMLDivElement | null = null;
  let loadMoreBtnEl: HTMLButtonElement | null = null;
  let renderedLineCount = 0;

  const appendSourceLines = (chunk: string, isInitial: boolean) => {
    if (!sourceLinesEl) return;
    if (isInitial) {
      sourceLinesEl.replaceChildren();
      renderedLineCount = 0;
    }
    if (isInitial) {
      sourceLinesCapped = false;
    }
    if (sourceLinesCapped) return;
    const normalizedChunk = chunk.replace(/\r\n/g, "\n");
    const parts = normalizedChunk.split("\n");
    // If appending to an existing partial line (previous chunk did NOT end with '\n'), merge parts[0] onto last line!
    let startIndex = 0;
    if (
      !isInitial &&
      renderedLineCount > 0 &&
      !sourceTextEndsWithNewlineBeforeAppend
    ) {
      const lastLineEl = sourceLinesEl.lastElementChild as HTMLElement | null;
      const codeEl = lastLineEl?.querySelector<HTMLElement>(
        ".aui-file-viewer__code",
      );
      if (codeEl) {
        const previous = codeEl.textContent ?? "";
        const joined =
          chunk.startsWith("\n") && previous.endsWith("\r")
            ? previous.slice(0, -1)
            : previous;
        codeEl.textContent = joined + (parts[0] ?? "");
      }
      startIndex = 1;
    }

    const frag = doc.createDocumentFragment();
    for (let i = startIndex; i < parts.length; i += 1) {
      // Omit phantom empty trailing line after any chunk ending in '\n' (both paged and EOF)
      if (
        i === parts.length - 1 &&
        parts[i] === "" &&
        normalizedChunk.endsWith("\n") &&
        (renderedLineCount > 0 || i > 0)
      ) {
        break;
      }
      if (renderedLineCount >= MAX_RENDERED_SOURCE_LINES) {
        sourceLinesCapped = true;
        showNotice(
          `Preview capped at ${MAX_RENDERED_SOURCE_LINES} lines to preserve responsiveness.`,
        );
        break;
      }
      renderedLineCount += 1;
      const lineNo = renderedLineCount;
      const row = doc.createElement("div");
      row.className = "aui-file-viewer__line";
      row.dataset["line"] = String(lineNo);

      const gutter = doc.createElement("span");
      gutter.className = "aui-file-viewer__gutter";
      gutter.setAttribute("aria-hidden", "true");
      gutter.textContent = String(lineNo);

      const code = doc.createElement("span");
      code.className = "aui-file-viewer__code";
      code.textContent = parts[i] ?? "";

      row.append(gutter, code);
      frag.appendChild(row);
    }
    sourceLinesEl.appendChild(frag);
  };

  let sourceTextEndsWithNewlineBeforeAppend = true;

  const syncEditorActiveLine = () => {
    if (!editorEl || editorLineRows.length === 0) return;
    const nextLine = Math.max(
      1,
      Math.min(
        editorLineRows.length,
        countLineAtOffset(editorEl.value, editorEl.selectionStart ?? 0),
      ),
    );
    if (nextLine === editorActiveLine) return;
    const prevRow = editorLineRows[editorActiveLine - 1];
    if (prevRow) delete prevRow.row.dataset["active"];
    editorActiveLine = nextLine;
    const nextRow = editorLineRows[nextLine - 1];
    if (nextRow) nextRow.row.dataset["active"] = "true";
  };

  const syncEditorGutter = (text: string) => {
    if (!editorLinesEl || !editorSurfaceEl) return;

    // Fast path for normal single-line edits: avoid splitting the entire file and iterating all rows.
    if (
      editorSurfaceEl.dataset["gutter"] !== "off" &&
      editorLineRows.length > 0 &&
      lastSyncedEditorText.length > 0
    ) {
      if (text === lastSyncedEditorText) {
        syncEditorActiveLine();
        return;
      }
      const oldText = lastSyncedEditorText;
      const oldLen = oldText.length;
      const newLen = text.length;
      const minLen = Math.min(oldLen, newLen);
      let prefix = 0;
      while (
        prefix < minLen &&
        oldText.charCodeAt(prefix) === text.charCodeAt(prefix)
      ) {
        prefix += 1;
      }
      let suffix = 0;
      const maxSuffix = minLen - prefix;
      while (
        suffix < maxSuffix &&
        oldText.charCodeAt(oldLen - 1 - suffix) ===
          text.charCodeAt(newLen - 1 - suffix)
      ) {
        suffix += 1;
      }
      const oldMid = oldText.slice(prefix, oldLen - suffix);
      const newMid = text.slice(prefix, newLen - suffix);
      if (!oldMid.includes("\n") && !newMid.includes("\n")) {
        let lineIdx = 0;
        let searchFrom = 0;
        while (searchFrom < prefix) {
          const nl = text.indexOf("\n", searchFrom);
          if (nl === -1 || nl >= prefix) break;
          lineIdx += 1;
          searchFrom = nl + 1;
        }
        const cached = editorLineRows[lineIdx];
        if (cached) {
          const lineStart = searchFrom;
          const lineEndIdx = text.indexOf("\n", lineStart);
          const lineText =
            lineEndIdx === -1
              ? text.slice(lineStart)
              : text.slice(lineStart, lineEndIdx);
          if (cached.text !== lineText) {
            cached.text = lineText;
            cached.mirror.textContent =
              lineText.length > 0 ? lineText : "\u200B";
          }
          lastSyncedEditorText = text;
          syncEditorActiveLine();
          return;
        }
      }
    }

    const totalLines = countLines(text);
    if (totalLines > MAX_RENDERED_SOURCE_LINES) {
      if (editorSurfaceEl.dataset["gutter"] !== "off") {
        announce(
          labels?.gutterHidden ?? "Line numbers hidden for large files.",
        );
        editorSurfaceEl.dataset["gutter"] = "off";
      }
      if (editorLineRows.length > 0) {
        editorLinesEl.replaceChildren();
        editorLineRows = [];
      }
      editorLinesEl.hidden = true;
      editorSurfaceEl.style.removeProperty("--aui-editor-gutter-width");
      lastSyncedEditorText = text;
      return;
    }
    if (editorSurfaceEl.dataset["gutter"] === "off") {
      delete editorSurfaceEl.dataset["gutter"];
      editorLinesEl.hidden = false;
    }

    const lines = text.split("\n");
    const targetCount = Math.max(1, lines.length);

    // Update existing rows in place (O(1) DOM writes during normal single-line typing).
    const common = Math.min(editorLineRows.length, targetCount);
    for (let i = 0; i < common; i += 1) {
      const lineText = lines[i] ?? "";
      const cached = editorLineRows[i]!;
      if (cached.text !== lineText) {
        cached.text = lineText;
        cached.mirror.textContent = lineText.length > 0 ? lineText : "\u200B";
      }
    }

    if (targetCount > editorLineRows.length) {
      const frag = doc.createDocumentFragment();
      for (let i = editorLineRows.length; i < targetCount; i += 1) {
        const lineNo = i + 1;
        const lineText = lines[i] ?? "";
        const row = doc.createElement("div");
        row.className = "aui-file-viewer__editor-row";
        row.dataset["line"] = String(lineNo);

        const gutter = doc.createElement("span");
        gutter.className = "aui-file-viewer__gutter";
        gutter.textContent = String(lineNo);

        const mirror = doc.createElement("span");
        mirror.className = "aui-file-viewer__editor-mirror";
        mirror.textContent = lineText.length > 0 ? lineText : "\u200B";

        row.append(gutter, mirror);
        frag.appendChild(row);
        editorLineRows.push({ row, gutter, mirror, text: lineText });
      }
      editorLinesEl.appendChild(frag);
    } else if (targetCount < editorLineRows.length) {
      while (editorLineRows.length > targetCount) {
        editorLineRows.pop()!.row.remove();
      }
    }

    lastSyncedEditorText = text;

    const digits = String(targetCount).length;
    if (digits >= 4) {
      editorSurfaceEl.style.setProperty(
        "--aui-editor-gutter-width",
        `calc(${digits}ch + var(--aui-space-6))`,
      );
    } else {
      editorSurfaceEl.style.removeProperty("--aui-editor-gutter-width");
    }

    // Re-clamp active line highlight after line insertions/deletions.
    const nextActive = editorEl
      ? Math.max(
          1,
          Math.min(
            targetCount,
            countLineAtOffset(text, editorEl.selectionStart ?? 0),
          ),
        )
      : 1;
    const prevRow = editorLineRows[editorActiveLine - 1];
    if (prevRow && editorActiveLine !== nextActive) {
      delete prevRow.row.dataset["active"];
    }
    editorActiveLine = nextActive;
    const curRow = editorLineRows[nextActive - 1];
    if (curRow) curRow.row.dataset["active"] = "true";
  };

  const revealLineInEditor = (targetLine: number): boolean => {
    if (!editorEl) return false;
    const text = editorEl.value;
    let lineNo = 1;
    let lineStart = 0;
    while (lineNo < targetLine && lineStart < text.length) {
      const nl = text.indexOf("\n", lineStart);
      if (nl === -1) break;
      lineStart = nl + 1;
      lineNo += 1;
    }
    if (lineNo !== targetLine) return false;
    const nextNl = text.indexOf("\n", lineStart);
    const lineEnd = nextNl === -1 ? text.length : nextNl;
    editorEl.setSelectionRange(lineStart, lineEnd);
    syncEditorActiveLine();
    const targetRow = editorLineRows[targetLine - 1]?.row;
    const hasMeasuredLayout =
      targetRow !== undefined && targetRow.getBoundingClientRect().height > 0;
    targetRow?.scrollIntoView?.({ block: "center", inline: "nearest" });
    if (!hasMeasuredLayout) {
      const totalLines = countLines(text);
      const scrollHeight = bodyHost.scrollHeight || editorEl.scrollHeight || 0;
      if (scrollHeight > 0) {
        const approxLineHeight = scrollHeight / totalLines;
        const nextTop = Math.max(
          0,
          Math.round((targetLine - 3) * approxLineHeight),
        );
        bodyHost.scrollTop = nextTop;
        editorEl.scrollTop = nextTop;
      }
    }
    return true;
  };

  const applyPendingReveal = () => {
    if (pendingRevealLine === null) return;
    if ((mode === "edit" || mode === "raw") && editorEl) {
      if (revealLineInEditor(pendingRevealLine)) {
        pendingRevealLine = null;
      }
      return;
    }
    if (sourceLinesEl) {
      const targetLine = pendingRevealLine;
      const lineEl = sourceLinesEl.querySelector<HTMLElement>(
        `.aui-file-viewer__line[data-line="${targetLine}"]`,
      );
      if (lineEl) {
        pendingRevealLine = null;
        clearFlashTimer();
        for (const prev of sourceLinesEl.querySelectorAll<HTMLElement>(
          '.aui-file-viewer__line[data-flash="true"]',
        )) {
          delete prev.dataset["flash"];
        }
        lineEl.dataset["flash"] = "true";
        lineEl.scrollIntoView?.({ block: "center", inline: "nearest" });
        flashTimer = setTimeout(() => {
          flashTimer = null;
          delete lineEl.dataset["flash"];
        }, 1500);
      }
    }
  };

  const applyPendingHeading = () => {
    if (!pendingHeadingSlug || currentDoc?.kind !== "markdown") {
      return;
    }
    const targetSlug = pendingHeadingSlug.toLowerCase();
    if ((mode === "edit" || mode === "raw") && editorEl) {
      const matchedLine = findMarkdownHeadingLine(editorEl.value, targetSlug);
      if (matchedLine !== null) {
        pendingHeadingSlug = null;
        revealLineInEditor(matchedLine);
      }
      return;
    }
    if (mode !== "view") return;
    const counts = new Map<string, number>();
    const headings = bodyHost.querySelectorAll<HTMLElement>(
      "h1, h2, h3, h4, h5, h6",
    );
    for (const h of headings) {
      if (h.id && h.id.toLowerCase() === targetSlug) {
        pendingHeadingSlug = null;
        h.scrollIntoView?.({ block: "start", inline: "nearest" });
        return;
      }
      const base = slugifyHeading(h.textContent ?? "");
      if (!base) continue;
      const count = counts.get(base) ?? 0;
      counts.set(base, count + 1);
      const slug = count === 0 ? base : `${base}-${count}`;
      if (slug === targetSlug) {
        pendingHeadingSlug = null;
        h.scrollIntoView?.({ block: "start", inline: "nearest" });
        break;
      }
    }
  };

  const renderBody = () => {
    closeContextMenu();
    destroyMdView();
    revokeBlobUrl();
    editorEl = null;
    editorWrapEl = null;
    editorSurfaceEl = null;
    editorLinesEl = null;
    editorLineRows = [];
    lastSyncedEditorText = "";
    editorActiveLine = 1;
    sourceLinesCapped = false;
    sourceLinesEl = null;
    loadMoreWrapEl = null;
    loadMoreBtnEl = null;

    if (loading) {
      const stateEl = doc.createElement("div");
      stateEl.className = "aui-file-viewer__state";
      stateEl.textContent = labels?.loading ?? "Loading file…";
      bodyHost.replaceChildren(stateEl);
      syncHeaderControls();
      return;
    }

    if (!currentDoc) {
      bodyHost.replaceChildren();
      syncHeaderControls();
      return;
    }

    if (currentDoc.kind === "error") {
      const stateEl = doc.createElement("div");
      stateEl.className =
        "aui-file-viewer__state aui-file-viewer__state--error";
      stateEl.setAttribute("role", "alert");
      const msg = doc.createElement("p");
      msg.textContent = currentDoc.message;
      stateEl.appendChild(msg);
      if (options.onReload) {
        const retryBtn = doc.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "aui-btn";
        retryBtn.textContent = labels?.reload ?? "Reload";
        retryBtn.addEventListener("click", () => {
          void triggerReload();
        });
        stateEl.appendChild(retryBtn);
      }
      bodyHost.replaceChildren(stateEl);
      syncHeaderControls();
      return;
    }

    if (currentDoc.kind === "binary") {
      const stateEl = doc.createElement("div");
      stateEl.className = "aui-file-viewer__state";
      const msg = doc.createElement("p");
      const sizeText = formatByteSize(currentDoc.size);
      msg.textContent =
        currentDoc.message ??
        labels?.binaryFallback ??
        (labels?.binaryFileDetail
          ? labels.binaryFileDetail(sizeText)
          : `Binary file (${sizeText}) cannot be previewed as text.`);
      stateEl.appendChild(msg);
      bodyHost.replaceChildren(stateEl);
      syncHeaderControls();
      return;
    }

    if (currentDoc.kind === "image") {
      const imgWrap = doc.createElement("div");
      imgWrap.className = "aui-file-viewer__image-view";

      const zoomBar = doc.createElement("div");
      zoomBar.className = "aui-file-viewer__zoom-bar";
      const zoomLevels: Array<{
        readonly id: "fit" | "50" | "100" | "150" | "200";
        readonly label: string;
      }> = [
        { id: "fit", label: labels?.zoomFit ?? "Fit" },
        { id: "50", label: "50%" },
        { id: "100", label: "100%" },
        { id: "150", label: "150%" },
        { id: "200", label: "200%" },
      ];

      const stage = doc.createElement("div");
      stage.className = "aui-file-viewer__image-stage";
      const img = doc.createElement("img");
      img.className = "aui-file-viewer__img";
      img.alt = splitPathParts(relativePath).fileName;
      const blob = new Blob([currentDoc.bytes as BlobPart], {
        type: currentDoc.mimeType,
      });
      activeBlobUrl = URL.createObjectURL(blob);
      img.src = activeBlobUrl;

      const applyZoom = () => {
        stage.dataset["zoom"] = imageZoom;
        if (imageZoom !== "fit") {
          img.style.setProperty(
            "--aui-image-scale",
            String(Number(imageZoom) / 100),
          );
        } else {
          img.style.removeProperty("--aui-image-scale");
        }
        for (const btn of zoomBar.querySelectorAll<HTMLButtonElement>(
          "button[data-zoom-level]",
        )) {
          btn.setAttribute(
            "aria-pressed",
            String(btn.dataset["zoomLevel"] === imageZoom),
          );
        }
      };

      for (const z of zoomLevels) {
        const zBtn = doc.createElement("button");
        zBtn.type = "button";
        zBtn.className = "aui-btn aui-btn--ghost aui-file-viewer__zoom-btn";
        zBtn.dataset["zoomLevel"] = z.id;
        zBtn.textContent = z.label;
        zBtn.addEventListener("click", () => {
          imageZoom = z.id;
          applyZoom();
        });
        zoomBar.appendChild(zBtn);
      }

      stage.appendChild(img);
      imgWrap.append(zoomBar, stage);
      bodyHost.replaceChildren(imgWrap);
      applyZoom();
      syncHeaderControls();
      return;
    }

    // Text / Markdown Edit or Raw Mode (with VS Code-style synchronized line-number gutter)
    if (mode === "edit" || mode === "raw") {
      const isRaw = mode === "raw";
      const editorWrap = doc.createElement("div");
      editorWrap.className = "aui-file-viewer__editor-wrap";
      editorWrap.dataset["wrap"] = String(editWrap);
      if (isRaw) {
        editorWrap.dataset["readonly"] = "true";
      }

      const editorSurface = doc.createElement("div");
      editorSurface.className = "aui-file-viewer__editor-surface";

      const editorLines = doc.createElement("div");
      editorLines.className = "aui-file-viewer__editor-lines";
      editorLines.setAttribute("aria-hidden", "true");

      const textarea = doc.createElement("textarea");
      textarea.className = "aui-file-viewer__editor";
      textarea.dataset["auiFocusSuppress"] = "true";
      textarea.spellcheck = false;
      textarea.readOnly = isRaw;
      textarea.wrap = editWrap ? "soft" : "off";
      const fileName = splitPathParts(relativePath).fileName;
      textarea.setAttribute(
        "aria-label",
        isRaw
          ? labels?.rawAriaForFile
            ? labels.rawAriaForFile(fileName)
            : `${labels?.rawMode ?? "Raw"} ${fileName}`
          : (labels?.editorAria ??
              (labels?.editorAriaForFile
                ? labels.editorAriaForFile(fileName)
                : `Edit ${fileName}`)),
      );
      textarea.value = baselineNormalized;
      if (!isRaw) {
        textarea.addEventListener("input", () => {
          const val = textarea.value;
          setDirtyState(
            val.length !== baselineNormalized.length ||
              val !== baselineNormalized,
          );
          syncEditorGutter(val);
        });
      }
      textarea.addEventListener("click", syncEditorActiveLine);
      textarea.addEventListener("keyup", syncEditorActiveLine);
      textarea.addEventListener("focus", syncEditorActiveLine);
      textarea.addEventListener("select", syncEditorActiveLine);
      textarea.addEventListener("keydown", (event: KeyboardEvent) => {
        if (isComposingKeyEvent(event)) return;
        if (
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === "s"
        ) {
          event.preventDefault();
          event.stopPropagation();
          if (!isRaw) {
            void performSave(false);
          }
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          (!modeToggleBtn.hidden && !modeToggleBtn.disabled
            ? modeToggleBtn
            : pathFocusTarget
          ).focus({
            preventScroll: true,
          });
        }
      });
      editorEl = textarea;
      editorWrapEl = editorWrap;
      editorSurfaceEl = editorSurface;
      editorLinesEl = editorLines;
      editorSurface.append(editorLines, textarea);
      editorWrap.appendChild(editorSurface);
      if (isRaw && !sourceEof && options.onLoadMore) {
        loadMoreWrapEl = buildLoadMoreFooter();
        editorWrap.appendChild(loadMoreWrapEl);
      }
      syncEditorGutter(baselineNormalized);
      bodyHost.replaceChildren(editorWrap);
      syncHeaderControls();
      applyPendingReveal();
      applyPendingHeading();
      return;
    }

    // Markdown Preview Mode
    if (currentDoc.kind === "markdown") {
      const mdWrap = doc.createElement("div");
      mdWrap.className = "aui-file-viewer__markdown";
      const mdContainer = doc.createElement("div");
      mdContainer.className = "aui-file-viewer__markdown-body";
      mdWrap.appendChild(mdContainer);

      mdView = createMarkdownDomView({
        container: mdContainer,
        ...(options.isWorkspacePath
          ? { isWorkspacePath: options.isWorkspacePath }
          : {}),
        ...(options.onOpenFile ? { onOpenFile: options.onOpenFile } : {}),
        enableMath: true,
      });
      mdView.updateText(sourceText, true, 1);

      mdContainer.addEventListener("click", (event: MouseEvent) => {
        const target = event.target as HTMLElement | null;
        const anchor = target?.closest<HTMLAnchorElement>('a[href^="#"]');
        if (!anchor) return;
        const href = anchor.getAttribute("href") ?? "";
        if (!href.startsWith("#")) return;
        event.preventDefault();
        let slug = href.slice(1);
        try {
          slug = decodeURIComponent(slug);
        } catch {
          // Keep raw fragment when percent-encoding is malformed.
        }
        if (slug) {
          pendingHeadingSlug = slug;
          applyPendingHeading();
        }
      });

      bodyHost.replaceChildren(mdWrap);
      if (!sourceEof && options.onLoadMore) {
        bodyHost.appendChild(buildLoadMoreFooter());
      }
      applyPendingHeading();
      syncHeaderControls();
      return;
    }

    // Plain-Text / Code Source Mode
    const sourceWrap = doc.createElement("div");
    sourceWrap.className = "aui-file-viewer__source";
    sourceWrap.dataset["wrap"] = String(wrap);

    sourceLinesEl = doc.createElement("div");
    sourceLinesEl.className = "aui-file-viewer__lines";
    appendSourceLines(sourceText, true);

    sourceWrap.appendChild(sourceLinesEl);
    if (!sourceEof && options.onLoadMore) {
      loadMoreWrapEl = buildLoadMoreFooter();
      sourceWrap.appendChild(loadMoreWrapEl);
    }
    bodyHost.replaceChildren(sourceWrap);
    applyPendingReveal();
    syncHeaderControls();
  };

  const buildLoadMoreFooter = (): HTMLDivElement => {
    const footer = doc.createElement("div");
    footer.className = "aui-file-viewer__load-more";
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "aui-btn";
    btn.textContent = labels?.loadMore ?? "Load more";
    loadMoreBtnEl = btn;
    btn.addEventListener("click", () => {
      if (btn !== loadMoreBtnEl || btn.disabled || !options.onLoadMore) return;
      const genAtStart = docGeneration;
      const isCurrent = () => !bag.isDestroyed && genAtStart === docGeneration;
      loadingMore = true;
      syncHeaderControls();
      void options
        .onLoadMore({
          offset: sourceNextOffset,
          ...(sourceVersion !== undefined
            ? { expectedVersion: sourceVersion }
            : {}),
        })
        .then((chunk) => {
          if (!isCurrent()) return;
          sourceTextEndsWithNewlineBeforeAppend =
            sourceText.length === 0 || sourceText.endsWith("\n");
          sourceText += chunk.content;
          sourceEof = chunk.eof;
          if (chunk.nextOffset !== undefined) {
            sourceNextOffset = chunk.nextOffset;
          }
          if (chunk.version !== undefined) {
            sourceVersion = chunk.version;
          }
          updateEditability(chunk);
          if (mode === "raw" && editorEl) {
            baselineNormalized = normalizeDisplayText(sourceText);
            editorEl.value = baselineNormalized;
            syncEditorGutter(baselineNormalized);
          } else if (currentDoc?.kind === "markdown" && mdView) {
            mdView.updateText(sourceText, true);
          } else {
            appendSourceLines(chunk.content, false);
          }
          if (
            sourceEof ||
            (mode === "raw"
              ? editorSurfaceEl?.dataset["gutter"] === "off"
              : sourceLinesCapped)
          ) {
            footer.remove();
            if (loadMoreBtnEl === btn) loadMoreBtnEl = null;
          }
          syncHeaderControls();
          applyPendingReveal();
        })
        .catch((err: unknown) => {
          if (!isCurrent()) return;
          const msg =
            err instanceof Error && err.message ? err.message : String(err);
          showNotice(msg);
        })
        .finally(() => {
          if (!isCurrent()) return;
          loadingMore = false;
          syncHeaderControls();
        });
    });
    footer.appendChild(btn);
    return footer;
  };

  const enterEditMode = async (enterOptions?: {
    readonly focusEditor?: boolean;
    readonly silentFailure?: boolean;
  }): Promise<boolean> => {
    const focusEditor = enterOptions?.focusEditor !== false;
    const silentFailure = Boolean(enterOptions?.silentFailure);
    if (
      !hasEditControls ||
      !currentDoc ||
      (currentDoc.kind !== "text" && currentDoc.kind !== "markdown")
    ) {
      syncHeaderControls();
      return false;
    }
    if (!sourceEditable) {
      if (!silentFailure) {
        showNotice(
          sourceNotEditableReason ??
            labels?.notEditableTooLarge ??
            labels?.readOnlyFile ??
            "This file is read-only.",
        );
      }
      syncHeaderControls();
      return false;
    }
    if (mode === "edit") return true;

    if (loading || loadingEdit) return false;
    clearBanners();
    if (
      !sourceEof ||
      (sourceLoadedViaPaging && Boolean(options.loadFullForEdit))
    ) {
      if (!options.loadFullForEdit) {
        if (!silentFailure) {
          showNotice(
            labels?.unableToLoadForEdit ??
              "Unable to load complete file content for editing.",
          );
        }
        syncHeaderControls();
        return false;
      }
      // Invalidate any in-flight Load more page request before loading the full document for Edit mode.
      const genAtStart = ++docGeneration;
      loadingMore = false;
      loadingEdit = true;
      syncHeaderControls();
      try {
        const fullDoc = await options.loadFullForEdit();
        if (bag.isDestroyed || genAtStart !== docGeneration) return false;
        currentDoc = fullDoc;
        replaceSource(fullDoc);
        if (!sourceEditable || !sourceEof) {
          // The replacement may be complete but read-only. Retire the old
          // paging controls and show the content that is now in memory.
          renderBody();
          if (!silentFailure) {
            showNotice(
              sourceNotEditableReason ??
                labels?.notEditableTooLarge ??
                labels?.cannotEditSafely ??
                "File cannot be edited safely.",
            );
          }
          return false;
        }
      } catch (err) {
        if (bag.isDestroyed || genAtStart !== docGeneration) return false;
        if (!silentFailure) {
          const msg =
            err instanceof Error && err.message ? err.message : String(err);
          showNotice(msg);
        }
        syncHeaderControls();
        return false;
      } finally {
        if (!bag.isDestroyed && genAtStart === docGeneration) {
          loadingEdit = false;
          syncHeaderControls();
        }
      }
      if (bag.isDestroyed || genAtStart !== docGeneration) return false;
    }

    const decoded = decodeEditableText(sourceText);
    baselineNormalized = decoded.normalized;
    editMeta = decoded.meta;
    mode = "edit";
    setDirtyState(false);
    renderBody();
    if (focusEditor && navigatorHost.hidden) {
      editorEl?.focus({ preventScroll: true });
    }
    return true;
  };

  const enterRawMode = async (enterOptions?: {
    readonly focusEditor?: boolean;
    readonly reloadFull?: boolean;
    readonly silentFailure?: boolean;
  }): Promise<boolean> => {
    const focusEditor = enterOptions?.focusEditor !== false;
    const silentFailure = Boolean(enterOptions?.silentFailure);
    if (
      !currentDoc ||
      (currentDoc.kind !== "text" && currentDoc.kind !== "markdown")
    ) {
      syncHeaderControls();
      return false;
    }
    if (mode === "raw" && !enterOptions?.reloadFull) return true;
    if (mode === "edit" && dirty) {
      const decision = await confirmClose("switch");
      if (decision === "cancel") {
        syncHeaderControls();
        return false;
      }
      if (decision === "discard") {
        setDirtyState(false);
      }
    }
    if (loading || loadingEdit) return false;
    clearBanners();
    if (
      (!sourceEof || sourceLoadedViaPaging) &&
      Boolean(options.loadFullForEdit)
    ) {
      const genAtStart = ++docGeneration;
      loadingMore = false;
      loadingEdit = true;
      syncHeaderControls();
      try {
        const fullDoc = await options.loadFullForEdit!();
        if (bag.isDestroyed || genAtStart !== docGeneration) return false;
        currentDoc = fullDoc;
        replaceSource(fullDoc);
      } catch (err) {
        if (bag.isDestroyed || genAtStart !== docGeneration) return false;
        if (!silentFailure) {
          const msg =
            err instanceof Error && err.message ? err.message : String(err);
          showNotice(msg);
        }
        syncHeaderControls();
        return false;
      } finally {
        if (!bag.isDestroyed && genAtStart === docGeneration) {
          loadingEdit = false;
          syncHeaderControls();
        }
      }
      if (bag.isDestroyed || genAtStart !== docGeneration) return false;
    }

    baselineNormalized = normalizeDisplayText(sourceText);
    mode = "raw";
    setDirtyState(false);
    renderBody();
    if (focusEditor && navigatorHost.hidden) {
      editorEl?.focus({ preventScroll: true });
    }
    return true;
  };

  const exitEditModeToView = async (): Promise<void> => {
    if (mode !== "edit" && mode !== "raw") return;
    if (mode === "edit" && dirty) {
      const decision = await confirmClose("switch");
      if (decision === "cancel") {
        syncHeaderControls();
        return;
      }
      if (decision === "discard") {
        setDirtyState(false);
      }
    }
    clearBanners();
    mode = "view";
    renderBody();
  };

  const toggleMode = async (): Promise<void> => {
    if (mode === "edit" || mode === "raw") {
      await exitEditModeToView();
    } else if (canUseRawToggle()) {
      await enterRawMode();
    } else {
      await enterEditMode();
    }
  };

  const discardChanges = (): void => {
    if (mode !== "edit" || !editorEl) return;
    editorEl.value = baselineNormalized;
    syncEditorGutter(baselineNormalized);
    setDirtyState(false);
    clearBanners();
  };

  const performSave = async (force: boolean): Promise<boolean> => {
    if (
      saving ||
      !options.onSave ||
      mode !== "edit" ||
      !editorEl ||
      bag.isDestroyed
    ) {
      return false;
    }
    const genAtStart = docGeneration;
    saving = true;
    clearBanners();
    syncHeaderControls();
    const savedNormalized = editorEl.value;
    const encoded = encodeEditableText(savedNormalized, editMeta);
    try {
      const res = await options.onSave({
        content: encoded,
        ...(sourceVersion !== undefined
          ? { expectedVersion: sourceVersion }
          : {}),
        force,
      });
      if (bag.isDestroyed || genAtStart !== docGeneration) return false;
      if (res.ok) {
        sourceText = encoded;
        if (res.version !== undefined) sourceVersion = res.version;
        baselineNormalized = savedNormalized;
        setDirtyState(
          Boolean(editorEl && editorEl.value !== baselineNormalized),
        );
        clearBanners();
        return true;
      }
      if (res.ok === false) {
        if (res.conflict) {
          showConflict(res.message);
        } else {
          showNotice(res.message);
        }
      }
      return false;
    } catch (err) {
      if (bag.isDestroyed || genAtStart !== docGeneration) return false;
      const msg =
        err instanceof Error && err.message ? err.message : String(err);
      showNotice(msg);
      return false;
    } finally {
      if (genAtStart === docGeneration) {
        saving = false;
        if (!bag.isDestroyed) syncHeaderControls();
      }
    }
  };

  const triggerReload = async (): Promise<void> => {
    if (!options.onReload) return;
    if (mode === "edit" && dirty) {
      const decision = await confirmClose("reload");
      if (decision === "cancel") return;
      if (decision === "discard") {
        setDirtyState(false);
      }
    }
    if (!dehydrated && bodyHost.scrollTop > 0) {
      savedScrollTop = bodyHost.scrollTop;
    }
    const genAtStart = ++docGeneration;
    const reloadOptions = initialModeOptions();
    clearBanners();
    mode = "view";
    loading = true;
    loadingMore = false;
    loadingEdit = false;
    saving = false;
    renderBody();
    try {
      const loaded = await options.onReload();
      if (bag.isDestroyed || genAtStart !== docGeneration) return;
      if (loaded) {
        setDocument(loaded, reloadOptions);
      }
    } catch (err) {
      if (bag.isDestroyed || genAtStart !== docGeneration) return;
      const msg =
        err instanceof Error && err.message ? err.message : String(err);
      setDocument(
        {
          kind: "error",
          relativePath,
          message: msg,
        },
        reloadOptions,
      );
    }
  };

  // Unsaved-changes confirmation dialog (shared createConfirmDialog, zero window.confirm)
  let confirmDialog: MountedConfirmDialog | null = null;

  const confirmClose = async (
    reason: FileViewerConfirmReason = "close",
  ): Promise<FileViewerCloseDecision> => {
    if (!dirty || bag.isDestroyed) return "discard";

    if (!confirmDialog) {
      confirmDialog = createConfirmDialog({
        doc,
        title: labels?.unsavedTitle ?? "Unsaved changes",
        dialogClassName: "aui-file-viewer__confirm-dialog",
        textClassName: "aui-file-viewer__confirm-text",
        cancelValue: "cancel",
        actions: [
          {
            id: "cancel",
            label: labels?.unsavedCancel ?? "Cancel",
            isCancel: true,
          },
          {
            id: "discard",
            label: labels?.unsavedDiscard ?? "Discard",
            tone: "danger",
          },
          {
            id: "save",
            label: labels?.unsavedSave ?? "Save",
            tone: "primary",
          },
        ],
      });
      bag.add(confirmDialog);
    }

    const fileName = splitPathParts(relativePath).fileName;
    const message =
      reason === "conflict-reload"
        ? labels?.unsavedConflictReloadPrompt
          ? labels.unsavedConflictReloadPrompt(fileName)
          : labels?.unsavedPrompt
            ? labels.unsavedPrompt(fileName, reason)
            : `Discard your unsaved edits to "${fileName}" and reload from disk?`
        : labels?.unsavedPrompt
          ? labels.unsavedPrompt(fileName, reason)
          : reason === "switch"
            ? `Save changes to "${fileName}" before switching to View mode?`
            : reason === "reload"
              ? `Save changes to "${fileName}" before reloading from disk?`
              : `Save changes to "${fileName}" before closing?`;

    const choice = await confirmDialog.prompt({
      message,
      opener:
        (getActiveElementInScope(modeToggleBtn) as HTMLElement | null) ??
        modeToggleBtn,
      hiddenActions: reason === "conflict-reload" ? ["save"] : [],
    });
    if (choice === "discard") {
      setDirtyState(false);
      return "discard";
    }
    if (choice === "save") {
      const ok = await performSave(false);
      return ok && !dirty ? "saved" : "cancel";
    }
    return "cancel";
  };

  // Bind header toolbar events
  bag.listen(modeToggleBtn, "click", () => {
    void toggleMode();
  });

  bag.listen(conflictReloadBtn, "click", () => {
    void (async () => {
      if (dirty) {
        const decision = await confirmClose("conflict-reload");
        if (decision !== "discard" || bag.isDestroyed) return;
      }
      setDirtyState(false);
      await triggerReload();
    })();
  });

  bag.listen(conflictOverwriteBtn, "click", () => {
    void performSave(true);
  });

  const toggleWordWrap = () => {
    if (mode === "edit" || mode === "raw") {
      editWrap = !editWrap;
      wrapBtn.setAttribute("aria-pressed", String(editWrap));
      if (editorWrapEl) {
        editorWrapEl.dataset["wrap"] = String(editWrap);
      }
      if (editorEl) {
        editorEl.wrap = editWrap ? "soft" : "off";
      }
      return;
    }
    wrap = !wrap;
    wrapBtn.setAttribute("aria-pressed", String(wrap));
    const sourceWrap = bodyHost.querySelector<HTMLElement>(
      ".aui-file-viewer__source",
    );
    if (sourceWrap) {
      sourceWrap.dataset["wrap"] = String(wrap);
    }
  };

  bag.listen(wrapBtn, "click", toggleWordWrap);

  const applyEditorReplacement = (
    start: number,
    end: number,
    replacement: string,
    selectionMode: "select" | "start" | "end" = "end",
  ): boolean => {
    if (!editorEl || bag.isDestroyed || mode !== "edit") return false;
    const before = editorEl.value;
    const clampedStart = Math.max(0, Math.min(start, before.length));
    const clampedEnd = Math.max(clampedStart, Math.min(end, before.length));
    editorEl.focus({ preventScroll: true });
    editorEl.setSelectionRange(clampedStart, clampedEnd);

    let mutatedViaCommand = false;
    try {
      if (typeof doc.execCommand === "function") {
        mutatedViaCommand =
          replacement.length === 0
            ? Boolean(doc.execCommand("delete"))
            : Boolean(doc.execCommand("insertText", false, replacement));
      }
    } catch {
      mutatedViaCommand = false;
    }

    const expected =
      before.slice(0, clampedStart) + replacement + before.slice(clampedEnd);
    if (!mutatedViaCommand || editorEl.value !== expected) {
      if (typeof editorEl.setRangeText === "function") {
        editorEl.setRangeText(
          replacement,
          clampedStart,
          clampedEnd,
          selectionMode,
        );
      } else {
        editorEl.value = expected;
      }
    }

    if (selectionMode === "select") {
      editorEl.setSelectionRange(
        clampedStart,
        clampedStart + replacement.length,
      );
    } else if (selectionMode === "start") {
      editorEl.setSelectionRange(clampedStart, clampedStart);
    } else {
      const caret = clampedStart + replacement.length;
      editorEl.setSelectionRange(caret, caret);
    }

    const nextVal = editorEl.value;
    setDirtyState(
      nextVal.length !== baselineNormalized.length ||
        nextVal !== baselineNormalized,
    );
    syncEditorGutter(nextVal);
    syncEditorActiveLine();
    return true;
  };

  const restoreDomSelection = (savedRange: Range | null) => {
    if (!savedRange || bag.isDestroyed || mode !== "view") return;
    const sel = win?.getSelection?.();
    if (!sel) return;
    try {
      if (
        bodyHost.contains(savedRange.startContainer) &&
        bodyHost.contains(savedRange.endContainer)
      ) {
        sel.removeAllRanges();
        sel.addRange(savedRange.cloneRange());
      }
    } catch {
      // Ignore detached range restoration errors.
    }
  };

  const restoreEditorSelection = (start: number, end: number) => {
    if (!editorEl || bag.isDestroyed || (mode !== "edit" && mode !== "raw"))
      return;
    const len = editorEl.value.length;
    const s = Math.max(0, Math.min(start, len));
    const e = Math.max(s, Math.min(end, len));
    editorEl.focus({ preventScroll: true });
    editorEl.setSelectionRange(s, e);
    syncEditorActiveLine();
  };

  const pasteIntoEditor = (start: number, end: number) => {
    const pasteHint =
      labels?.pasteUnavailable?.(`${modKey}V`) ??
      `Clipboard paste unavailable — press ${modKey}V to paste.`;
    const tryExecCommandPaste = (): boolean => {
      if (!editorEl || bag.isDestroyed || mode !== "edit") return false;
      const before = editorEl.value;
      restoreEditorSelection(start, end);
      let ok = false;
      try {
        ok =
          typeof doc.execCommand === "function" &&
          Boolean(doc.execCommand("paste"));
      } catch {
        ok = false;
      }
      if (ok && editorEl.value !== before) {
        const nextVal = editorEl.value;
        setDirtyState(
          nextVal.length !== baselineNormalized.length ||
            nextVal !== baselineNormalized,
        );
        syncEditorGutter(nextVal);
        syncEditorActiveLine();
        announce(labels?.pasted ?? "Pasted.");
        return true;
      }
      return false;
    };

    const clipboard = win?.navigator?.clipboard;
    if (clipboard && typeof clipboard.readText === "function") {
      void clipboard
        .readText()
        .then((raw) => {
          if (bag.isDestroyed || mode !== "edit" || !editorEl) return;
          const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
          applyEditorReplacement(start, end, normalized, "end");
          announce(labels?.pasted ?? "Pasted.");
        })
        .catch(() => {
          if (bag.isDestroyed) return;
          if (!tryExecCommandPaste()) {
            announce(pasteHint);
          }
        });
      return;
    }

    if (!tryExecCommandPaste()) {
      announce(pasteHint);
    }
  };

  const openBodyContextMenu = (event: MouseEvent) => {
    if (
      bag.isDestroyed ||
      loading ||
      !currentDoc ||
      (currentDoc.kind !== "text" && currentDoc.kind !== "markdown")
    ) {
      return;
    }

    const isEditMode = mode === "edit" && editorEl !== null;
    const isRawMode = mode === "raw" && editorEl !== null;
    const isEditorSurface = isEditMode || isRawMode;
    const isMarkdownView = mode === "view" && currentDoc.kind === "markdown";
    const isSourceView = mode === "view" && currentDoc.kind === "text";
    if (!isEditorSurface && !isMarkdownView && !isSourceView) return;

    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(".aui-file-viewer__load-more")) return;

    let selectedText = "";
    let selStart = 0;
    let selEnd = 0;
    let startLine: number | undefined;
    let endLine: number | undefined;
    let fallbackRect: DOMRect | null = null;
    let savedDomRange: Range | null = null;
    let linkHref: string | null = null;

    if (isEditorSurface && editorEl) {
      selStart = editorEl.selectionStart ?? 0;
      selEnd = editorEl.selectionEnd ?? selStart;
      if (selEnd > selStart) {
        selectedText = editorEl.value.slice(selStart, selEnd);
        startLine = countLineAtOffset(editorEl.value, selStart);
        const endOffset =
          selEnd > selStart && editorEl.value[selEnd - 1] === "\n"
            ? selEnd - 1
            : selEnd;
        endLine = countLineAtOffset(editorEl.value, endOffset);
      } else {
        startLine = countLineAtOffset(editorEl.value, selStart);
        endLine = startLine;
      }
    } else {
      const scopeEl = isSourceView
        ? (sourceLinesEl ?? bodyHost)
        : (bodyHost.querySelector<HTMLElement>(
            ".aui-file-viewer__markdown-body",
          ) ?? bodyHost);
      const extracted = extractClippedDomSelection(
        win,
        doc,
        scopeEl,
        isSourceView,
      );
      selectedText = extracted.text;
      fallbackRect = extracted.rect;
      savedDomRange = extracted.range;
      startLine = extracted.startLine;
      endLine = extracted.endLine;
      if (isMarkdownView) {
        const anchor = target?.closest<HTMLAnchorElement>("a[href]");
        const rawHref = anchor?.getAttribute("href")?.trim();
        if (rawHref) {
          linkHref =
            /^(?:https?:|mailto:)/i.test(rawHref) && anchor?.href
              ? anchor.href
              : rawHref;
        }
      }
    }

    const hasSelection = selectedText.length > 0;
    const canEdit = hasEditControls;
    const items: MenuEntryDescriptor[] = [];

    if (isEditMode) {
      items.push(
        {
          id: "cut",
          label: labels?.cut ?? "Cut",
          shortcut: `${modKey}X`,
          disabled: !hasSelection,
        },
        {
          id: "copy",
          label: labels?.copy ?? "Copy",
          shortcut: `${modKey}C`,
          disabled: !hasSelection,
        },
        {
          id: "paste",
          label: labels?.paste ?? "Paste",
          shortcut: `${modKey}V`,
        },
        {
          id: "delete",
          label: labels?.deleteSelection ?? "Delete",
          disabled: !hasSelection,
        },
        { kind: "separator" },
        {
          id: "select-all",
          label: labels?.selectAll ?? "Select All",
          shortcut: `${modKey}A`,
        },
        {
          id: "duplicate",
          label: hasSelection
            ? (labels?.duplicateSelection ?? "Duplicate Selection")
            : (labels?.duplicateLine ?? "Duplicate Line"),
        },
      );
    } else {
      items.push(
        {
          id: "copy",
          label: labels?.copy ?? "Copy",
          shortcut: `${modKey}C`,
          disabled: !hasSelection,
        },
        {
          id: "select-all",
          label: labels?.selectAll ?? "Select All",
          shortcut: `${modKey}A`,
        },
        {
          id: "copy-all",
          label: labels?.copyFileContent ?? "Copy File Content",
        },
      );
    }

    const referenceGroup: MenuEntryDescriptor[] = [];
    if (linkHref) {
      referenceGroup.push({
        id: "copy-link",
        label: labels?.copyLink ?? "Copy Link",
      });
    }
    if (hasSelection && options.onQuoteSelection) {
      referenceGroup.push({
        id: "quote-to-chat",
        label: labels?.addSelectionToChat ?? "Add Selection to Chat",
      });
    }
    if (hasSelection && startLine !== undefined) {
      referenceGroup.push({
        id: "copy-reference",
        label: labels?.copyReference ?? "Copy Reference",
      });
    }
    if (options.getAbsolutePath) {
      referenceGroup.push({
        id: "copy-absolute-path",
        label: labels?.copyAbsolutePath ?? "Copy Path",
      });
    }
    referenceGroup.push({
      id: "copy-relative-path",
      label: labels?.copyRelativePath ?? "Copy Relative Path",
    });
    if (referenceGroup.length > 0) {
      items.push({ kind: "separator" }, ...referenceGroup);
    }

    const modeGroup: MenuEntryDescriptor[] = [];
    const canToggleRaw = canUseRawToggle();
    if (isEditMode && canEdit) {
      modeGroup.push(
        {
          id: "save",
          label: labels?.save ?? "Save",
          shortcut: `${modKey}S`,
          disabled: !dirty || saving,
        },
        {
          id: "toggle-mode",
          label:
            currentDoc.kind === "markdown"
              ? (labels?.previewMode ?? "Preview")
              : (labels?.viewMode ?? "View"),
          disabled: loadingEdit,
        },
      );
    } else if (isRawMode) {
      modeGroup.push({
        id: "toggle-mode",
        label:
          currentDoc.kind === "markdown"
            ? (labels?.previewMode ?? "Preview")
            : (labels?.viewMode ?? "View"),
        disabled: loadingEdit,
      });
    } else if (!isEditorSurface && canToggleRaw) {
      modeGroup.push({
        id: "toggle-mode",
        label: labels?.rawMode ?? "Raw",
        disabled: loadingEdit,
      });
    } else if (!isEditorSurface && canEdit) {
      modeGroup.push({
        id: "toggle-mode",
        label: labels?.editMode ?? "Edit",
        disabled: !sourceEditable || loadingEdit,
      });
    }
    if (isEditorSurface || isSourceView) {
      modeGroup.push({
        id: "toggle-wrap",
        label: labels?.wordWrap ?? "Word Wrap",
        checked: isEditorSurface ? editWrap : wrap,
      });
    }
    if (modeGroup.length > 0) {
      items.push({ kind: "separator" }, ...modeGroup);
    }

    event.preventDefault();
    event.stopPropagation();

    closeContextMenu();

    let anchorX = event.clientX;
    let anchorY = event.clientY;
    if (anchorX === 0 && anchorY === 0) {
      const rect = fallbackRect ?? bodyHost.getBoundingClientRect();
      anchorX = rect.left + Math.min(24, Math.max(0, rect.width / 2));
      anchorY = rect.top + Math.min(24, Math.max(0, rect.height / 2));
    }
    menuAnchor.style.left = `${Math.round(anchorX)}px`;
    menuAnchor.style.top = `${Math.round(anchorY)}px`;
    menuAnchor.hidden = false;

    const capturedPath = relativePath;
    const capturedMode = mode;
    const capturedLink = linkHref;
    const menu = createMenu({
      trigger: menuAnchor,
      items,
      bindTriggerEvents: false,
      side: "bottom",
      align: "start",
      sideOffset: 2,
      sheetOnCoarsePointer: false,
      onOpenChange(isOpen, reason) {
        if (!isOpen) {
          menuAnchor.hidden = true;
          if (reason === "escape") {
            if (isEditorSurface && editorEl) {
              restoreEditorSelection(selStart, selEnd);
            } else {
              restoreDomSelection(savedDomRange);
            }
          }
          queueMicrotask(() => {
            if (activeContextMenu === menu) {
              activeContextMenu = null;
              menu.destroy();
            }
          });
        }
      },
      onAction(actionId) {
        if (bag.isDestroyed) return;
        if (actionId === "cut" && isEditMode && hasSelection) {
          void copyTextWithFallback(selectedText, doc);
          applyEditorReplacement(selStart, selEnd, "", "start");
          announce(labels?.selectionCut ?? "Selection cut.");
          return;
        }
        if (actionId === "copy" && hasSelection) {
          void copyTextWithFallback(selectedText, doc).then((copied) => {
            if (bag.isDestroyed || !copied) return;
            announce(labels?.selectionCopied ?? "Selection copied.");
          });
          if (isEditorSurface) {
            restoreEditorSelection(selStart, selEnd);
          } else {
            restoreDomSelection(savedDomRange);
          }
          return;
        }
        if (actionId === "paste" && isEditMode) {
          pasteIntoEditor(selStart, selEnd);
          return;
        }
        if (actionId === "delete" && isEditMode && hasSelection) {
          applyEditorReplacement(selStart, selEnd, "", "start");
          announce(labels?.selectionDeleted ?? "Selection deleted.");
          return;
        }
        if (actionId === "select-all") {
          if (isEditorSurface && editorEl) {
            restoreEditorSelection(0, editorEl.value.length);
          } else {
            const targetRoot = isSourceView
              ? (sourceLinesEl ?? bodyHost)
              : (bodyHost.querySelector<HTMLElement>(
                  ".aui-file-viewer__markdown-body",
                ) ?? bodyHost);
            const sel = win?.getSelection?.();
            if (sel) {
              const range = doc.createRange();
              range.selectNodeContents(targetRoot);
              sel.removeAllRanges();
              sel.addRange(range);
            }
          }
          return;
        }
        if (actionId === "duplicate" && isEditMode && editorEl) {
          if (hasSelection) {
            applyEditorReplacement(selEnd, selEnd, selectedText, "select");
          } else {
            const val = editorEl.value;
            const lineStart =
              selStart === 0 ? 0 : val.lastIndexOf("\n", selStart - 1) + 1;
            const nlAfter = val.indexOf("\n", selStart);
            const lineEnd = nlAfter === -1 ? val.length : nlAfter;
            const lineText = val.slice(lineStart, lineEnd);
            const col = selStart - lineStart;
            if (
              applyEditorReplacement(lineEnd, lineEnd, `\n${lineText}`, "end")
            ) {
              const nextCaret = lineEnd + 1 + col;
              editorEl.setSelectionRange(nextCaret, nextCaret);
              syncEditorActiveLine();
            }
          }
          return;
        }
        if (actionId === "copy-all") {
          void copyTextWithFallback(sourceText, doc).then((copied) => {
            if (bag.isDestroyed || !copied) return;
            announce(labels?.copiedContent ?? "File content copied.");
          });
          return;
        }
        if (actionId === "copy-link" && capturedLink) {
          void copyTextWithFallback(capturedLink, doc).then((copied) => {
            if (bag.isDestroyed || !copied) return;
            announce(labels?.linkCopied ?? "Link copied.");
          });
          return;
        }
        if (
          actionId === "quote-to-chat" &&
          hasSelection &&
          options.onQuoteSelection
        ) {
          options.onQuoteSelection({
            relativePath: capturedPath,
            mode: capturedMode,
            selectedText,
            ...(startLine !== undefined ? { startLine } : {}),
            ...(endLine !== undefined ? { endLine } : {}),
          });
          return;
        }
        if (
          actionId === "copy-reference" &&
          hasSelection &&
          startLine !== undefined
        ) {
          const refText = formatLineReference(capturedPath, startLine, endLine);
          void copyTextWithFallback(refText, doc).then((copied) => {
            if (bag.isDestroyed || !copied) return;
            announce(labels?.referenceCopied ?? "Reference copied.");
          });
          if (isEditorSurface) {
            restoreEditorSelection(selStart, selEnd);
          } else {
            restoreDomSelection(savedDomRange);
          }
          return;
        }
        if (actionId === "copy-absolute-path" && options.getAbsolutePath) {
          void copyTextWithFallback(options.getAbsolutePath(), doc).then(
            (copied) => {
              if (bag.isDestroyed || !copied) return;
              announce(labels?.copiedPath ?? "Path copied.");
            },
          );
          if (isEditorSurface) {
            restoreEditorSelection(selStart, selEnd);
          } else {
            restoreDomSelection(savedDomRange);
          }
          return;
        }
        if (actionId === "copy-relative-path") {
          void copyTextWithFallback(capturedPath, doc).then((copied) => {
            if (bag.isDestroyed || !copied) return;
            announce(labels?.copiedPath ?? "Path copied.");
          });
          if (isEditorSurface) {
            restoreEditorSelection(selStart, selEnd);
          } else {
            restoreDomSelection(savedDomRange);
          }
          return;
        }
        if (actionId === "save" && isEditMode) {
          void performSave(false);
          return;
        }
        if (actionId === "toggle-mode") {
          void toggleMode();
          return;
        }
        if (actionId === "toggle-wrap") {
          toggleWordWrap();
          if (isEditorSurface) {
            restoreEditorSelection(selStart, selEnd);
          } else {
            restoreDomSelection(savedDomRange);
          }
        }
      },
    });
    activeContextMenu = menu;
    menu.menu.dataset["fileViewerContextMenu"] = capturedMode;
    menu.behavior.open("first");
  };

  bag.listen(bodyHost, "contextmenu", openBodyContextMenu);

  bag.listen(copyBtn, "click", () => {
    void copyTextWithFallback(sourceText, doc).then((copied) => {
      if (bag.isDestroyed || !copied) return;
      announce(labels?.copiedContent ?? "File content copied.");
    });
  });

  bag.listen(reloadBtn, "click", () => {
    void triggerReload();
  });

  bag.listen(navigatorToggleBtn, "click", () => {
    options.onToggleNavigator?.();
  });

  const setDocument = (
    nextDoc: FileViewerDocument,
    setOptions?: {
      readonly force?: boolean;
      readonly initialMode?: FileViewerMode;
    },
  ): boolean => {
    if (dirty && !setOptions?.force) {
      return false;
    }
    docGeneration += 1;
    loading = false;
    loadingMore = false;
    loadingEdit = false;
    saving = false;
    dehydrated = false;
    mode = "view";
    documentInitialMode = setOptions?.initialMode;
    const requestedMode = documentInitialMode ?? defaultMode;
    setDirtyState(false);
    currentDoc = nextDoc;
    relativePath = nextDoc.relativePath;
    syncPathDisplay();
    clearBanners();

    let shouldAutoUpgradeToEdit = false;
    let shouldAutoUpgradeToRaw = false;
    if (nextDoc.kind === "text" || nextDoc.kind === "markdown") {
      replaceSource(nextDoc);
      if (requestedMode === "raw") {
        baselineNormalized = normalizeDisplayText(sourceText);
        mode = "raw";
        if (!sourceEof && options.loadFullForEdit) {
          shouldAutoUpgradeToRaw = true;
        }
      } else if (requestedMode === "edit" && isDocumentEditable()) {
        if (sourceEof) {
          const decoded = decodeEditableText(sourceText);
          baselineNormalized = decoded.normalized;
          editMeta = decoded.meta;
          mode = "edit";
        } else if (options.loadFullForEdit) {
          shouldAutoUpgradeToEdit = true;
        }
      }
    } else {
      sourceText = "";
      sourceEof = true;
      sourceLoadedViaPaging = false;
      sourceVersion = undefined;
      sourceEditable = false;
    }

    renderBody();
    const scrollToRestore = savedScrollTop;
    savedScrollTop = 0;
    if (scrollToRestore > 0) {
      bodyHost.scrollTop = scrollToRestore;
    }
    if (shouldAutoUpgradeToEdit) {
      void enterEditMode({ focusEditor: false, silentFailure: true });
    } else if (shouldAutoUpgradeToRaw) {
      void enterRawMode({
        focusEditor: false,
        reloadFull: true,
        silentFailure: true,
      });
    }
    return true;
  };

  renderBody();

  return {
    root,
    headerEl,
    bodyHost,
    navigatorHost,
    navigatorToggleBtn,
    setLoading(nextLoading = true) {
      loading = nextLoading;
      if (loading) renderBody();
    },
    setDocument,
    setRelativePath(nextPath: string) {
      relativePath = nextPath;
      syncPathDisplay();
    },
    focusPath() {
      pathFocusTarget.focus({ preventScroll: true });
    },
    setNavigatorOpen(open: boolean) {
      navigatorHost.hidden = !open;
      navigatorToggleBtn.setAttribute("aria-expanded", String(open));
    },
    setBodyInert(inert: boolean) {
      bodyHost.inert = inert;
    },
    revealLine(lineNumber: number) {
      if (lineNumber < 1) return;
      pendingRevealLine = Math.floor(lineNumber);
      applyPendingReveal();
    },
    scrollToHeading(slug: string) {
      if (!slug) return;
      pendingHeadingSlug = slug;
      applyPendingHeading();
    },
    enterEditMode: () => enterEditMode(),
    enterRawMode: () => enterRawMode(),
    toggleMode,
    save: (force = false) => performSave(force),
    discardChanges,
    canSave() {
      return (
        !bag.isDestroyed &&
        !readOnly &&
        Boolean(options.onSave) &&
        mode === "edit" &&
        dirty &&
        !saving
      );
    },
    isSaving() {
      return saving;
    },
    isDirty() {
      return dirty;
    },
    isDehydrated() {
      return dehydrated;
    },
    getMode() {
      return mode;
    },
    dehydrate() {
      if (dirty || !options.onReload) return false;
      closePicker();
      closeContextMenu();
      docGeneration += 1;
      savedScrollTop = bodyHost.scrollTop;
      dehydrated = true;
      currentDoc = null;
      sourceText = "";
      destroyMdView();
      revokeBlobUrl();
      bodyHost.replaceChildren();
      return true;
    },
    async rehydrate(nextDoc?: FileViewerDocument) {
      if (!dehydrated) return;
      dehydrated = false;
      if (nextDoc) {
        setDocument(nextDoc, {
          force: true,
          ...initialModeOptions(),
        });
        return;
      }
      await triggerReload();
    },
    confirmClose,
    destroy() {
      closeContextMenu();
      confirmDialog?.close("programmatic");
      bag.destroy();
      root.remove();
    },
  };
}

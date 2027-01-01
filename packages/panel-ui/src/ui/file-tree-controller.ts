export type FileTreeEntryKind = "directory" | "file" | "other";

const EMPTY_MATCHES: readonly never[] = /* @__PURE__ */ Object.freeze(
  [] as never[],
);

export interface FileTreeEntryAccess {
  readonly linkState?: "resolved" | "broken" | "cycle" | "unavailable";
  readonly readOnly?: boolean;
  readonly canUnlink?: boolean;
  readonly canonicalRelativePath?: string;
}

export function isBlockedTreeLink(entry: FileTreeEntryAccess): boolean {
  return Boolean(entry.linkState && entry.linkState !== "resolved");
}

export interface FileTreeEntry extends FileTreeEntryAccess {
  readonly name: string;
  readonly relativePath: string;
  readonly kind: FileTreeEntryKind;
  readonly hidden?: boolean;
}

export interface FileTreeDirListing {
  readonly workspaceCwd?: string;
  readonly relativePath: string;
  readonly entries: readonly FileTreeEntry[];
  readonly truncated?: boolean;
}

export interface FileTreeSearchMatch extends FileTreeEntryAccess {
  readonly relativePath: string;
  readonly name?: string;
}

export interface FileTreeTextSearchMatch extends FileTreeSearchMatch {
  /** Line is one-based. [start, end) are UTF-16 offsets into preview. */
  readonly hit: {
    readonly line: number;
    readonly preview: string;
    readonly start: number;
    readonly end: number;
  };
}

interface FileTreeSearchCoverage {
  readonly truncated?: boolean;
  readonly indexTruncated?: boolean;
}

export interface FileTreeSearchResult extends FileTreeSearchCoverage {
  readonly matches: readonly FileTreeSearchMatch[];
}

export interface FileTreeTextSearchResult extends FileTreeSearchCoverage {
  readonly matches: readonly FileTreeTextSearchMatch[];
}

export interface FileExclusionRule {
  readonly id: string;
  readonly pattern: string;
  readonly enabled: boolean;
  readonly builtin?: boolean;
}

export interface WorkspaceSearchPreferences {
  readonly showHidden: boolean;
  readonly respectGitignore: boolean;
  readonly rules: readonly FileExclusionRule[];
}

export interface FileTreeDirCacheState {
  readonly status: "loading" | "ready" | "failed";
  readonly entries: readonly FileTreeEntry[];
  readonly truncated: boolean;
  readonly error?: string;
}

export interface FileTreeNode extends FileTreeEntry {
  readonly key: string;
  readonly hidden: boolean;
  readonly depth: number;
  readonly expanded?: boolean;
  readonly loading?: boolean;
  readonly error?: string;
  readonly truncated?: boolean;
  readonly isMatch?: boolean;
  readonly matchRanges?: readonly (readonly [number, number])[];
}

export interface PathLabelParts {
  readonly dirPrefix: string;
  readonly fileName: string;
  readonly fullPath: string;
}

export type ExclusionRuleValidationErrorCode =
  "empty" | "too-long" | "wildcards" | "invalid-segment";

export type ExclusionRuleValidationResult =
  | { readonly ok: true; readonly normalized: string }
  | {
      readonly ok: false;
      readonly code: ExclusionRuleValidationErrorCode;
      readonly reason: string;
    };

/** A null folder searches names. The empty string denotes the workspace root. */
type FileTreeSearchScope =
  | {
      readonly searchFolder: null;
      readonly searchMatches: readonly FileTreeSearchMatch[];
    }
  | {
      readonly searchFolder: string;
      readonly searchMatches: readonly FileTreeTextSearchMatch[];
    };

export type WorkspaceFileTreeState = FileTreeSearchScope & {
  readonly workspaceCwd: string;
  readonly workspaceLabel: string;
  readonly expandedDirs: ReadonlySet<string>;
  readonly dirCache: ReadonlyMap<string, FileTreeDirCacheState>;
  readonly rootDirState: FileTreeDirCacheState | undefined;
  readonly query: string;
  readonly searchStatus: "idle" | "searching" | "ready" | "failed";
  readonly searchError: string | null;
  readonly searchTruncated: boolean;
  readonly searchIndexTruncated: boolean;
  readonly prefs: WorkspaceSearchPreferences;
  readonly visibleNodes: readonly FileTreeNode[];
};

export interface WorkspaceFileTreeControllerOptions {
  readonly workspaceCwd: string;
  readonly workspaceLabel?: string;
  readonly listDirectory: (relativePath: string) => Promise<FileTreeDirListing>;
  /** Browse this directory as the root while retaining workspace-relative keys. */
  readonly rootRelativePath?: string;
  readonly searchFiles?: (
    query: string,
    prefs: WorkspaceSearchPreferences,
    signal: AbortSignal,
  ) => Promise<FileTreeSearchResult>;
  /** Receives nonblank queries verbatim. Each result must include hit metadata. */
  readonly searchText?: (
    folder: string,
    query: string,
    prefs: WorkspaceSearchPreferences,
    signal: AbortSignal,
  ) => Promise<FileTreeTextSearchResult>;
  readonly initialPrefs?: Partial<WorkspaceSearchPreferences>;
  readonly onPrefsChange?: (prefs: WorkspaceSearchPreferences) => void;
  readonly searchDebounceMs?: number;
}

export interface WorkspaceFileTreeController {
  readonly canSearchText: boolean;
  setSearchFolder(folder: string | null): void;
  getState(): WorkspaceFileTreeState;
  loadDirectory(
    relativePath: string,
    options?: { readonly force?: boolean },
  ): Promise<void>;
  toggleDirectory(relativePath: string): Promise<void>;
  setDirectoryExpanded(relativePath: string, expanded: boolean): Promise<void>;
  renameDirectoryPrefix(oldRelativePath: string, newRelativePath: string): void;
  removeDirectoryPrefix(relativePath: string): void;
  refreshAllExpanded(): Promise<void>;
  revealPath(relativePath: string): Promise<void>;
  setQuery(query: string): void;
  retrySearch(): void;
  updateSearchPrefs(
    updater: (prev: WorkspaceSearchPreferences) => WorkspaceSearchPreferences,
  ): void;
  subscribe(listener: () => void): () => void;
  destroy(): void;
}

export const DEFAULT_EXCLUDED_PATHS: readonly string[] = [
  ".git",
  ".hg",
  ".next",
  ".pnpm-store",
  ".svn",
  ".turbo",
  ".yarn",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "target",
  ".venv",
  "__pycache__",
  ".DS_Store",
  "Thumbs.db",
];

const EXCLUSION_FORBIDDEN_RE = /[*?[\]{}!]/;
const MAX_EXCLUSION_RULE_LENGTH = 256;
const NATURAL_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

export function createDefaultSearchPreferences(
  overrides?: Partial<WorkspaceSearchPreferences>,
): WorkspaceSearchPreferences {
  const defaultRules: FileExclusionRule[] = DEFAULT_EXCLUDED_PATHS.map(
    (pattern) => ({
      id: `builtin:${pattern}`,
      pattern,
      enabled: true,
      builtin: true,
    }),
  );
  return {
    showHidden: overrides?.showHidden ?? false,
    respectGitignore: overrides?.respectGitignore ?? true,
    rules: overrides?.rules ? overrides.rules.slice() : defaultRules,
  };
}

export function validateExclusionRulePattern(
  raw: string,
): ExclusionRuleValidationResult {
  const trimmed = raw.trim().replace(/\\/g, "/");
  const stripped = trimmed.replace(/^(?:\.\/)+/, "").replace(/^\/+|\/+$/g, "");
  if (!stripped) {
    return {
      ok: false,
      code: "empty",
      reason: "Enter a folder or file name to exclude.",
    };
  }
  if (stripped.length > MAX_EXCLUSION_RULE_LENGTH) {
    return {
      ok: false,
      code: "too-long",
      reason: `Exclusion rule exceeds ${MAX_EXCLUSION_RULE_LENGTH} characters.`,
    };
  }
  if (EXCLUSION_FORBIDDEN_RE.test(stripped)) {
    return {
      ok: false,
      code: "wildcards",
      reason: "Glob wildcards (* ? [ ] { } !) are not supported.",
    };
  }
  const segments = stripped.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return {
        ok: false,
        code: "invalid-segment",
        reason: "Invalid path segment in exclusion rule.",
      };
    }
  }
  return { ok: true, normalized: stripped };
}

export function normalizeTreeRelativePath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+|\/+$/g, "");
}

export function joinWorkspaceAbsolutePath(
  workspaceCwd: string,
  relativePath: string,
): string {
  const cleanRel = normalizeTreeRelativePath(relativePath);
  if (!cleanRel) return workspaceCwd;
  const usesBackslash =
    workspaceCwd.includes("\\") && !workspaceCwd.includes("/");
  const sep = usesBackslash ? "\\" : "/";
  const base = workspaceCwd.replace(/[\\/]+$/, "");
  const joinedRel = usesBackslash ? cleanRel.replace(/\//g, "\\") : cleanRel;
  return base ? `${base}${sep}${joinedRel}` : `${sep}${joinedRel}`;
}

export function getTreeParentRelativePath(relativePath: string): string {
  const clean = normalizeTreeRelativePath(relativePath);
  const slash = clean.lastIndexOf("/");
  return slash < 0 ? "" : clean.slice(0, slash);
}

export type TreeMoveResolution =
  | {
      readonly valid: true;
      readonly sourceRelativePath: string;
      readonly sourceParent: string;
      readonly targetDir: string;
      readonly destinationRelativePath: string;
    }
  | { readonly valid: false };

export function resolveTreeMoveTarget(
  sourceRelativePath: string,
  sourceKind: FileTreeEntryKind,
  targetDirRelativePath: string,
): TreeMoveResolution {
  const src = normalizeTreeRelativePath(sourceRelativePath);
  if (!src) return { valid: false };
  const dstDir = normalizeTreeRelativePath(targetDirRelativePath);
  const sourceParent = getTreeParentRelativePath(src);
  const slash = src.lastIndexOf("/");
  const baseName = slash < 0 ? src : src.slice(slash + 1);
  if (!baseName) return { valid: false };
  if (sourceParent === dstDir) return { valid: false };
  if (
    sourceKind === "directory" &&
    (dstDir === src || dstDir.startsWith(`${src}/`))
  ) {
    return { valid: false };
  }
  const destinationRelativePath = dstDir ? `${dstDir}/${baseName}` : baseName;
  return {
    valid: true,
    sourceRelativePath: src,
    sourceParent,
    targetDir: dstDir,
    destinationRelativePath,
  };
}

export function isValidTreeMoveTarget(
  sourceRelativePath: string,
  sourceKind: FileTreeEntryKind,
  targetDirRelativePath: string,
): boolean {
  return resolveTreeMoveTarget(
    sourceRelativePath,
    sourceKind,
    targetDirRelativePath,
  ).valid;
}

export interface DisambiguatableFileEntry {
  readonly id: string;
  readonly workspaceCwd: string;
  readonly relativePath: string;
  readonly name: string;
  readonly workspaceLabel?: string;
}

function normalizeDisambiguationWorkspaceKey(raw: string): string {
  const clean = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-zA-Z]:/.test(clean) ? clean.toLowerCase() : clean;
}

/**
 * VS Code-style duplicate-filename disambiguation for open tabs and pinned files.
 * Returns a map from entry `id` to its distinguishing path suffix (only populated
 * for entries whose filename collides with at least one other distinct file).
 */
export function computeDisambiguatedFileDescriptions(
  files: readonly DisambiguatableFileEntry[],
): Map<string, string> {
  const descriptions = new Map<string, string>();
  const byName = new Map<string, DisambiguatableFileEntry[]>();
  for (const file of files) {
    const key = file.name.trim().toLowerCase();
    if (!key) continue;
    const bucket = byName.get(key);
    if (bucket) bucket.push(file);
    else byName.set(key, [file]);
  }

  for (const group of byName.values()) {
    const distinctKeys = new Set<string>();
    const distinctWorkspaces = new Set<string>();
    for (const f of group) {
      const wsKey =
        normalizeDisambiguationWorkspaceKey(f.workspaceCwd) ||
        (f.workspaceLabel?.trim().toLowerCase() ?? "");
      const relKey = normalizeTreeRelativePath(f.relativePath);
      distinctKeys.add(`${wsKey}\0${relKey}`);
      distinctWorkspaces.add(wsKey);
    }
    if (distinctKeys.size <= 1) continue;

    const multipleWorkspaces = distinctWorkspaces.size > 1;
    for (const f of group) {
      const parentDir = getTreeParentRelativePath(f.relativePath);
      const wl = f.workspaceLabel?.trim() ?? "";
      if (multipleWorkspaces) {
        if (parentDir && wl) {
          descriptions.set(f.id, `${wl}/${parentDir}`);
        } else if (parentDir) {
          descriptions.set(f.id, parentDir);
        } else if (wl) {
          descriptions.set(f.id, wl);
        }
      } else if (parentDir) {
        descriptions.set(f.id, parentDir);
      } else if (wl) {
        descriptions.set(f.id, wl);
      } else {
        descriptions.set(f.id, ".");
      }
    }
  }

  return descriptions;
}

export function formatPathLabelParts(path: string): PathLabelParts {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/g, "");
  if (!normalized) {
    return { dirPrefix: "", fileName: path || "/", fullPath: path || "/" };
  }
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) {
    return { dirPrefix: "", fileName: normalized, fullPath: normalized };
  }
  return {
    dirPrefix: normalized.slice(0, slash + 1),
    fileName: normalized.slice(slash + 1),
    fullPath: normalized,
  };
}

export function compareFileTreeEntries(
  a: FileTreeEntry,
  b: FileTreeEntry,
): number {
  const aDir = a.kind === "directory" ? 0 : 1;
  const bDir = b.kind === "directory" ? 0 : 1;
  if (aDir !== bDir) return aDir - bDir;
  return NATURAL_COLLATOR.compare(a.name, b.name);
}

function findMatchRanges(
  text: string,
  terms: readonly string[],
): readonly (readonly [number, number])[] {
  if (!text || terms.length === 0) return [];
  const lower = text.toLowerCase();
  const spans: Array<[number, number]> = [];
  for (const term of terms) {
    if (!term) continue;
    let idx = lower.indexOf(term);
    while (idx !== -1) {
      spans.push([idx, idx + term.length]);
      idx = lower.indexOf(term, idx + term.length);
    }
  }
  if (spans.length === 0) return [];
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [spans[0]!];
  for (let i = 1; i < spans.length; i += 1) {
    const prev = merged[merged.length - 1]!;
    const cur = spans[i]!;
    if (cur[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], cur[1]);
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

interface SearchTreeBranch {
  readonly name: string;
  readonly relativePath: string;
  readonly kind: FileTreeEntryKind;
  readonly hidden: boolean;
  readonly children: Map<string, SearchTreeBranch>;
  match?: FileTreeSearchMatch;
}

export function buildSearchResultTree(
  matches: readonly FileTreeSearchMatch[],
  query: string,
  collapsedSearchDirs?: ReadonlySet<string>,
  dirCache?: ReadonlyMap<string, FileTreeDirCacheState>,
): readonly FileTreeNode[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/[\s/\\]+/)
    .filter(Boolean);
  const rootChildren = new Map<string, SearchTreeBranch>();

  for (const match of matches) {
    const rel = normalizeTreeRelativePath(match.relativePath);
    if (!rel) continue;
    const segments = rel.split("/");
    let map = rootChildren;
    let prefix = "";
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      prefix = prefix ? `${prefix}/${seg}` : seg;
      const isLeaf = i === segments.length - 1;
      let node = map.get(seg);
      if (!node) {
        node = {
          name: seg,
          relativePath: prefix,
          kind: isLeaf ? "file" : "directory",
          hidden: seg.startsWith("."),
          children: new Map(),
        };
        map.set(seg, node);
      }
      if (isLeaf) node.match = match;
      map = node.children;
    }
  }

  const out: FileTreeNode[] = [];
  const walk = (
    map: Map<string, SearchTreeBranch>,
    depth: number,
    parent: string,
    parentReadOnly: boolean,
  ) => {
    // Resolve both leaves and synthetic ancestors from the same listing as
    // browse mode. A search result cannot relax a known restriction.
    const listing = dirCache?.get(parent);
    const entries = new Map(
      listing?.entries.map((entry) => [entry.relativePath, entry]),
    );
    const sorted = Array.from(map.values()).sort(compareFileTreeEntries);
    for (const branch of sorted) {
      const entry = entries.get(branch.relativePath);
      const match = branch.match;
      const kind = entry?.kind ?? branch.kind;
      const readOnly = parentReadOnly || entry?.readOnly || match?.readOnly;
      const linkState =
        match && isBlockedTreeLink(match)
          ? match.linkState
          : (entry?.linkState ?? match?.linkState);
      const canonical =
        entry?.canonicalRelativePath ?? match?.canonicalRelativePath;
      const access: FileTreeEntryAccess = {
        ...(linkState ? { linkState } : {}),
        ...(readOnly ? { readOnly: true } : {}),
        ...(canonical ? { canonicalRelativePath: canonical } : {}),
        ...(!parentReadOnly && (entry ? entry.canUnlink : match?.canUnlink)
          ? { canUnlink: true }
          : {}),
      };
      const isDir = kind === "directory";
      const expanded =
        isDir &&
        !isBlockedTreeLink(access) &&
        !collapsedSearchDirs?.has(branch.relativePath);
      out.push({
        key: `search:${branch.relativePath}`,
        ...access,
        name: branch.name,
        relativePath: branch.relativePath,
        kind,
        hidden: entry?.hidden ?? branch.hidden,
        depth,
        ...(isDir ? { expanded } : {}),
        isMatch: Boolean(match),
        matchRanges: findMatchRanges(branch.name, terms),
      });
      if (expanded && branch.children.size > 0) {
        walk(
          branch.children,
          depth + 1,
          branch.relativePath,
          Boolean(readOnly),
        );
      }
    }
  };

  walk(rootChildren, 0, "", false);
  return out;
}

export function createWorkspaceFileTreeController(
  options: WorkspaceFileTreeControllerOptions,
): WorkspaceFileTreeController {
  const workspaceCwd = options.workspaceCwd;
  const root = normalizeTreeRelativePath(options.rootRelativePath ?? "");
  const { searchFiles, searchText } = options;
  const workspaceLabel =
    options.workspaceLabel?.trim() ||
    formatPathLabelParts(workspaceCwd).fileName;
  const searchDebounceMs = Math.max(0, options.searchDebounceMs ?? 180);

  const expandedDirs = new Set<string>();
  const collapsedSearchDirs = new Set<string>();
  const dirCache = new Map<string, FileTreeDirCacheState>();
  const inFlightDirs = new Map<string, Promise<void>>();
  const dirRequestGen = new Map<string, number>();
  const listeners = new Set<() => void>();

  let prefs: WorkspaceSearchPreferences = createDefaultSearchPreferences(
    options.initialPrefs,
  );
  let query = "";
  let scope: FileTreeSearchScope = {
    searchFolder: null,
    searchMatches: EMPTY_MATCHES,
  };
  let folderSearchExecuted = false;
  const searchingNames = () =>
    scope.searchFolder === null && Boolean(query.trim());
  let searchStatus: "idle" | "searching" | "ready" | "failed" = "idle";
  let searchError: string | null = null;
  let searchTruncated = false;
  let searchIndexTruncated = false;
  let searchAbort: AbortController | null = null;
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  let searchSeq = 0;
  let destroyed = false;

  let browseNodes: readonly FileTreeNode[] | undefined;
  const computeBrowseNodes = (): FileTreeNode[] => {
    const nodes: FileTreeNode[] = [];
    const walkDir = (dirPath: string, depth: number) => {
      const cached = dirCache.get(dirPath);
      if (
        !cached ||
        (cached.status !== "ready" && cached.entries.length === 0)
      ) {
        return;
      }
      for (const entry of cached.entries) {
        if (!prefs.showHidden && entry.hidden) continue;
        const isDir = entry.kind === "directory";
        const expanded =
          isDir &&
          !isBlockedTreeLink(entry) &&
          expandedDirs.has(entry.relativePath);
        const childState = isDir ? dirCache.get(entry.relativePath) : undefined;
        nodes.push({
          key: `browse:${entry.relativePath}`,
          ...entry,
          hidden: Boolean(entry.hidden ?? entry.name.startsWith(".")),
          depth,
          ...(isDir
            ? {
                expanded,
                loading: expanded && childState?.status === "loading",
                ...(childState?.status === "failed" && childState.error
                  ? { error: childState.error }
                  : {}),
                ...(childState?.truncated ? { truncated: true } : {}),
              }
            : {}),
        });
        if (isDir && expanded) {
          walkDir(entry.relativePath, depth + 1);
        }
      }
    };
    walkDir(root, 0);
    return nodes;
  };

  let cachedState: WorkspaceFileTreeState | null = null;

  const buildState = (): WorkspaceFileTreeState => {
    const trimmed = query.trim();
    const visibleNodes =
      scope.searchFolder === null && trimmed
        ? buildSearchResultTree(
            scope.searchMatches,
            trimmed,
            collapsedSearchDirs,
            dirCache,
          )
        : (browseNodes ??= computeBrowseNodes());
    return {
      workspaceCwd,
      workspaceLabel,
      expandedDirs,
      dirCache,
      rootDirState: dirCache.get(root),
      query,
      ...scope,
      searchStatus,
      searchError,
      searchTruncated,
      searchIndexTruncated,
      prefs,
      visibleNodes,
    };
  };

  const notify = () => {
    cachedState = null;
    if (destroyed) return;
    for (const fn of Array.from(listeners)) {
      fn();
    }
  };

  const blockedDirectory = (path: string) => {
    const entry = dirCache
      .get(getTreeParentRelativePath(path))
      ?.entries.find((item) => item.relativePath === path);
    return Boolean(entry && isBlockedTreeLink(entry));
  };

  const loadDirectoryInternal = async (
    rawRelPath: string,
    loadOptions?: { readonly force?: boolean; readonly silent?: boolean },
  ): Promise<void> => {
    if (destroyed) return;
    const relPath = normalizeTreeRelativePath(rawRelPath) || root;
    if (relPath && blockedDirectory(relPath)) return;
    const existing = dirCache.get(relPath);
    if (
      !loadOptions?.force &&
      existing &&
      (existing.status === "ready" || existing.status === "loading")
    ) {
      const pending = inFlightDirs.get(relPath);
      if (pending) await pending;
      return;
    }

    const gen = (dirRequestGen.get(relPath) ?? 0) + 1;
    dirRequestGen.set(relPath, gen);

    const prevEntries = existing?.entries ?? [];
    dirCache.set(relPath, {
      status: "loading",
      entries: prevEntries,
      truncated: existing?.truncated ?? false,
    });
    browseNodes = undefined;
    if (!loadOptions?.silent) notify();

    let task!: Promise<void>;
    task = (async () => {
      try {
        const result = await options.listDirectory(relPath);
        if (destroyed || dirRequestGen.get(relPath) !== gen) return;
        const normalizedEntries: FileTreeEntry[] = result.entries
          .map((entry) => ({
            ...entry,
            relativePath: normalizeTreeRelativePath(entry.relativePath),
            hidden: entry.hidden ?? entry.name.startsWith("."),
          }))
          .sort(compareFileTreeEntries);
        dirCache.set(relPath, {
          status: "ready",
          entries: normalizedEntries,
          truncated: Boolean(result.truncated),
        });
        browseNodes = undefined;
      } catch (err) {
        if (destroyed || dirRequestGen.get(relPath) !== gen) return;
        const message =
          err instanceof Error && err.message ? err.message : String(err);
        dirCache.set(relPath, {
          status: "failed",
          entries: prevEntries,
          truncated: false,
          error: message,
        });
        browseNodes = undefined;
      } finally {
        if (dirRequestGen.get(relPath) === gen) {
          inFlightDirs.delete(relPath);
          if (!loadOptions?.silent) {
            notify();
          }
        }
      }
    })();

    inFlightDirs.set(relPath, task);
    await task;
  };

  const loadDirectory = (
    rawRelPath: string,
    loadOptions?: { readonly force?: boolean },
  ): Promise<void> => loadDirectoryInternal(rawRelPath, loadOptions);

  const setDirectoryExpanded = async (
    rawRelPath: string,
    expanded: boolean,
  ): Promise<void> => {
    if (destroyed) return;
    const relPath = normalizeTreeRelativePath(rawRelPath);
    if (!relPath || (expanded && blockedDirectory(relPath))) return;

    if (searchingNames()) {
      if (expanded) collapsedSearchDirs.delete(relPath);
      else collapsedSearchDirs.add(relPath);
      notify();
      return;
    }

    if (expanded) {
      expandedDirs.add(relPath);
      browseNodes = undefined;
      const cached = dirCache.get(relPath);
      if (cached && cached.status === "ready") {
        notify();
        return;
      }
      await loadDirectoryInternal(relPath);
    } else {
      if (expandedDirs.delete(relPath)) browseNodes = undefined;
      notify();
    }
  };

  const toggleDirectory = async (rawRelPath: string): Promise<void> => {
    const relPath = normalizeTreeRelativePath(rawRelPath);
    if (!relPath) return;
    if (searchingNames()) {
      const isExpanded = !collapsedSearchDirs.has(relPath);
      await setDirectoryExpanded(relPath, !isExpanded);
      return;
    }
    const isExpanded = expandedDirs.has(relPath);
    await setDirectoryExpanded(relPath, !isExpanded);
  };

  const invalidateDirectories = (matches: (path: string) => boolean) => {
    let changed = false;
    const invalidate = (key: string) => {
      if (!matches(key)) return;
      dirCache.delete(key);
      inFlightDirs.delete(key);
      dirRequestGen.set(key, (dirRequestGen.get(key) ?? 0) + 1);
      changed = true;
    };
    // Invalidating a cached key also removes it from the in-flight map.
    for (const key of dirCache.keys()) invalidate(key);
    for (const key of inFlightDirs.keys()) invalidate(key);
    if (changed) browseNodes = undefined;
    return changed;
  };

  const shouldRerunActiveSearch = () =>
    Boolean(query.trim()) &&
    (scope.searchFolder === null || folderSearchExecuted);

  const renameDirectoryPrefix = (
    rawOldPath: string,
    rawNewPath: string,
  ): void => {
    if (destroyed) return;
    const oldPath = normalizeTreeRelativePath(rawOldPath);
    const newPath = normalizeTreeRelativePath(rawNewPath);
    if (!oldPath || !newPath || oldPath === newPath) return;
    const inOldFolder = (path: string) =>
      path === oldPath || path.startsWith(oldPath + "/");

    let expandedChanged = false;
    const nextExpanded = new Set<string>();
    for (const dir of expandedDirs) {
      if (inOldFolder(dir)) {
        nextExpanded.add(newPath + dir.slice(oldPath.length));
        expandedChanged = true;
      } else {
        nextExpanded.add(dir);
      }
    }
    if (expandedChanged) {
      expandedDirs.clear();
      for (const dir of nextExpanded) expandedDirs.add(dir);
      browseNodes = undefined;
    }

    invalidateDirectories(inOldFolder);
    if (scope.searchFolder !== null && inOldFolder(scope.searchFolder)) {
      const hadSubmittedSearch = folderSearchExecuted;
      scope = {
        searchFolder: newPath + scope.searchFolder.slice(oldPath.length),
        searchMatches: EMPTY_MATCHES,
      };
      if (hadSubmittedSearch && query.trim()) return void executeSearchNow();
    }
    notify();
  };

  const removeDirectoryPrefix = (rawRelPath: string): void => {
    if (destroyed) return;
    const targetPath = normalizeTreeRelativePath(rawRelPath);
    if (!targetPath) return;
    const inTargetFolder = (path: string) =>
      path === targetPath || path.startsWith(targetPath + "/");
    let changed = false;
    for (const dir of Array.from(expandedDirs)) {
      if (inTargetFolder(dir)) {
        expandedDirs.delete(dir);
        changed = true;
      }
    }
    if (changed) browseNodes = undefined;
    const invalidated = invalidateDirectories(inTargetFolder);
    if (scope.searchFolder !== null && inTargetFolder(scope.searchFolder)) {
      clearSearchState(null);
    } else if (changed || invalidated) notify();
  };

  const refreshAllExpanded = async (): Promise<void> => {
    if (destroyed) return;
    const dirsToRefresh = [root, ...expandedDirs];
    const MAX_CONCURRENCY = 6;
    notify();
    for (let i = 0; i < dirsToRefresh.length; i += MAX_CONCURRENCY) {
      if (destroyed) return;
      const batch = dirsToRefresh.slice(i, i + MAX_CONCURRENCY);
      await Promise.all(
        batch.map((dir) =>
          loadDirectoryInternal(dir, { force: true, silent: true }),
        ),
      );
    }
    if (destroyed) return;
    const prunedRoots: string[] = [];
    const isUnderPruned = (path: string) =>
      prunedRoots.some(
        (prefix) => path === prefix || path.startsWith(prefix + "/"),
      );
    const sortedExpanded = Array.from(expandedDirs).sort(
      (a, b) => a.length - b.length,
    );
    for (const dir of sortedExpanded) {
      if (isUnderPruned(dir)) {
        expandedDirs.delete(dir);
        dirCache.delete(dir);
        continue;
      }
      const parent = getTreeParentRelativePath(dir);
      const parentState = dirCache.get(parent);
      if (
        parentState?.status === "ready" &&
        !parentState.entries.some(
          (entry) =>
            entry.kind === "directory" &&
            !isBlockedTreeLink(entry) &&
            entry.relativePath === dir,
        )
      ) {
        prunedRoots.push(dir);
        expandedDirs.delete(dir);
        dirCache.delete(dir);
      }
    }
    if (prunedRoots.length > 0) {
      browseNodes = undefined;
      if (scope.searchFolder !== null && isUnderPruned(scope.searchFolder)) {
        clearSearchState(null);
        return;
      }
    }
    notify();
    if (shouldRerunActiveSearch()) {
      await executeSearchNow();
    }
  };

  const revealPath = async (rawRelPath: string): Promise<void> => {
    if (destroyed) return;
    const relPath = normalizeTreeRelativePath(rawRelPath);
    if (scope.searchFolder !== null || query.trim().length > 0) {
      clearSearchState(null);
    }
    if (!relPath || relPath === root) {
      await loadDirectory(root);
      return;
    }
    if (root && !relPath.startsWith(root + "/")) return;
    const segments = (root ? relPath.slice(root.length + 1) : relPath).split(
      "/",
    );
    const dirsToLoad: string[] = [root];
    let prefix = root;
    // Expand every ancestor directory leading to the target in parallel with batched notifications.
    for (let i = 0; i < segments.length - 1; i += 1) {
      prefix = prefix ? `${prefix}/${segments[i]!}` : segments[i]!;
      if (blockedDirectory(prefix)) return;
      if (!expandedDirs.has(prefix)) {
        expandedDirs.add(prefix);
        browseNodes = undefined;
      }
      dirsToLoad.push(prefix);
    }
    const pending = dirsToLoad.map((dir) =>
      loadDirectoryInternal(dir, { silent: true }),
    );
    notify();
    await Promise.all(pending);
    if (destroyed) return;
    // If target itself is already known to be a directory in its parent listing, expand it too.
    const parentPath = getTreeParentRelativePath(relPath);
    const parentListing = dirCache.get(parentPath);
    const targetEntry = parentListing?.entries.find(
      (entry) => entry.relativePath === relPath,
    );
    if (targetEntry?.kind === "directory" && !isBlockedTreeLink(targetEntry)) {
      if (!expandedDirs.has(relPath)) {
        expandedDirs.add(relPath);
        browseNodes = undefined;
      }
      await loadDirectoryInternal(relPath, { silent: true });
      if (destroyed) return;
    }
    notify();
  };

  const invalidateSearch = () => {
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    searchSeq += 1;
    searchAbort?.abort();
    searchAbort = null;
  };

  const clearSearchState = (folder = scope.searchFolder) => {
    invalidateSearch();
    query = "";
    folderSearchExecuted = false;
    searchStatus = "idle";
    searchError = null;
    scope = { searchFolder: folder, searchMatches: EMPTY_MATCHES };
    searchTruncated = false;
    searchIndexTruncated = false;
    collapsedSearchDirs.clear();
    notify();
  };

  const executeSearchNow = async () => {
    const folder = scope.searchFolder;
    const trimmed = query.trim();
    if (!trimmed) {
      clearSearchState();
      return;
    }
    invalidateSearch();
    const controller = new AbortController();
    searchAbort = controller;
    const seq = searchSeq;
    searchStatus = "searching";
    searchError = null;
    collapsedSearchDirs.clear();
    if (folder !== null) folderSearchExecuted = true;
    notify();

    if (seq !== searchSeq) return;
    try {
      // The mode setters only accept a query when the corresponding host exists.
      let result: FileTreeSearchResult;
      if (folder === null) {
        const names = await searchFiles!(trimmed, prefs, controller.signal);
        if (seq !== searchSeq) return;
        scope = { searchFolder: null, searchMatches: names.matches };
        result = names;
      } else {
        const text = await searchText!(folder, query, prefs, controller.signal);
        if (seq !== searchSeq) return;
        for (const match of text.matches) {
          if (!match.hit) {
            throw new Error("Text search results must include hit metadata.");
          }
        }
        scope = { searchFolder: folder, searchMatches: text.matches };
        result = text;
      }
      searchTruncated = Boolean(result.truncated);
      searchIndexTruncated = Boolean(result.indexTruncated);
      searchStatus = "ready";
      searchError = null;
    } catch (err) {
      if (seq !== searchSeq) return;
      searchStatus = "failed";
      searchError =
        err instanceof Error && err.message ? err.message : String(err);
    }
    notify();
  };

  const setQuery = (nextQuery: string) => {
    if (
      destroyed ||
      (scope.searchFolder === null ? !searchFiles : !searchText)
    ) {
      return;
    }
    query = nextQuery;
    if (!nextQuery.trim()) {
      clearSearchState();
      return;
    }
    if (scope.searchFolder !== null) {
      // Folder content search executes explicitly on Enter (`retrySearch()`),
      // keeping any prior results visible without per-keystroke grep or flicker.
      if (searchStatus === "searching") {
        invalidateSearch();
        searchStatus = scope.searchMatches.length > 0 ? "ready" : "idle";
      }
      notify();
      return;
    }
    if (searchDebounceMs === 0) {
      void executeSearchNow();
    } else {
      invalidateSearch();
      searchError = null;
      searchStatus = "searching";
      scope = { searchFolder: null, searchMatches: EMPTY_MATCHES };
      searchTruncated = false;
      searchIndexTruncated = false;
      notify();
      searchTimer = setTimeout(() => {
        searchTimer = null;
        void executeSearchNow();
      }, searchDebounceMs);
    }
  };

  const retrySearch = () => {
    if (destroyed || !query.trim()) return;
    if (scope.searchFolder === null ? !searchFiles : !searchText) return;
    void executeSearchNow();
  };

  const updateSearchPrefs = (
    updater: (prev: WorkspaceSearchPreferences) => WorkspaceSearchPreferences,
  ) => {
    if (destroyed) return;
    const nextPrefs = updater(prefs);
    if (nextPrefs.showHidden !== prefs.showHidden) {
      browseNodes = undefined;
    }
    prefs = nextPrefs;
    options.onPrefsChange?.(nextPrefs);
    notify();
    if (shouldRerunActiveSearch()) {
      void executeSearchNow();
    }
  };

  return {
    canSearchText: Boolean(searchText),
    setSearchFolder(folder) {
      if (destroyed || !searchText) return;
      clearSearchState(
        folder === null ? null : normalizeTreeRelativePath(folder) || root,
      );
    },
    getState() {
      cachedState ??= buildState();
      return cachedState;
    },
    loadDirectory,
    toggleDirectory,
    setDirectoryExpanded,
    renameDirectoryPrefix,
    removeDirectoryPrefix,
    refreshAllExpanded,
    revealPath,
    setQuery,
    retrySearch,
    updateSearchPrefs,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    destroy() {
      destroyed = true;
      invalidateSearch();
      listeners.clear();
    },
  };
}

import { spawn } from 'node:child_process';
import { open, opendir, readFile, realpath, lstat } from 'node:fs/promises';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import { resolveCallerHomeDir } from '../process/env.js';
import type { SlashSkillItem, WorkspaceFileSearchItem } from '../types.js';

export const FILE_INDEX_TIMEOUT_MS = 3_000;
export const FILE_INDEX_MAX_ENTRIES = 20_000;
export const FILE_INDEX_CACHE_MAX_ROOTS = 8;
export const FILE_INDEX_CACHE_TTL_MS = 10_000;

export const SKILL_SCAN_MAX_DIRS_PER_ROOT = 128;
export const SKILL_HEADER_MAX_BYTES = 4_096;
export const SKILL_SCAN_MAX_CONCURRENCY = 2;
export const SKILL_CACHE_MAX_ROOTS = 16;
export const SKILL_CACHE_TTL_MS = 5_000;

const FIXED_IGNORED_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  '.next',
  '.venv',
  '__pycache__',
]);

const WORKSPACE_SKILL_SUBPATHS = [
  ['.agents', 'skills'],
  ['.claude', 'skills'],
  ['.gemini', 'skills'],
] as const;

export function isFilesystemRootPath(absPath: string): boolean {
  const trimmed = absPath.trim();
  if (!trimmed || trimmed === '/' || trimmed === '\\') return true;
  if (/^[A-Za-z]:[\\/]*$/.test(trimmed)) return true;
  if (/^\\\\[^\\/]+[\\/]+[^\\/]+[\\/]*$/.test(trimmed)) return true;
  const resolved = resolve(trimmed);
  return dirname(resolved) === resolved;
}

export function isRealpathWithinRoot(candidateReal: string, rootReal: string): boolean {
  const normCandidate = process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal;
  const normRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  if (normCandidate === normRoot) return true;
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCandidate.startsWith(prefix);
}

function toPosixRelative(relPath: string): string {
  return relPath.split(sep).join('/').replace(/^\/+/, '').replace(/\/+$/, '');
}

interface GitignoreRule {
  readonly anchored: boolean;
  readonly dirOnly: boolean;
  readonly regex: RegExp;
}

function globToRegExp(glob: string): RegExp {
  let out = '^';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\.[]{}()+-^$|'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out);
}

const gitignoreMatcherCache = new Map<
  string,
  {
    readonly mtimeMs: number;
    readonly matcher: (relPosix: string, isDir: boolean) => boolean;
  }
>();

async function loadRootGitignoreMatcher(
  canonicalRoot: string,
): Promise<(relPosix: string, isDir: boolean) => boolean> {
  const gitignorePath = join(canonicalRoot, '.gitignore');
  let mtimeMs = -1;
  try {
    mtimeMs = (await lstat(gitignorePath)).mtimeMs;
  } catch {
    gitignoreMatcherCache.delete(canonicalRoot);
    return () => false;
  }
  const hit = gitignoreMatcherCache.get(canonicalRoot);
  if (hit && hit.mtimeMs === mtimeMs) {
    return hit.matcher;
  }
  let raw = '';
  try {
    raw = await readFile(gitignorePath, 'utf8');
  } catch {
    return () => false;
  }
  const rules: GitignoreRule[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
    const dirOnly = trimmed.endsWith('/');
    const stripped = trimmed.replace(/\/+$/, '');
    if (!stripped) continue;
    const anchored = stripped.startsWith('/') || stripped.includes('/');
    const clean = stripped.replace(/^\/+/, '');
    if (!clean) continue;
    rules.push({
      anchored,
      dirOnly,
      regex: globToRegExp(clean),
    });
  }
  const matcher =
    rules.length === 0
      ? () => false
      : (relPosix: string, isDir: boolean): boolean => {
          const leaf = posix.basename(relPosix);
          for (const rule of rules) {
            if (rule.dirOnly && !isDir) continue;
            if (rule.anchored) {
              if (rule.regex.test(relPosix)) return true;
            } else if (rule.regex.test(leaf) || rule.regex.test(relPosix)) {
              return true;
            }
          }
          return false;
        };
  if (gitignoreMatcherCache.size >= 32 && !gitignoreMatcherCache.has(canonicalRoot)) {
    const oldest = gitignoreMatcherCache.keys().next().value;
    if (oldest !== undefined) gitignoreMatcherCache.delete(oldest);
  }
  gitignoreMatcherCache.set(canonicalRoot, { mtimeMs, matcher });
  return matcher;
}

function execFileListCommand(
  cmd: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  delimiter: '\0' | '\n',
): Promise<{ readonly files: readonly string[]; readonly truncated: boolean } | null> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (
      val: { readonly files: readonly string[]; readonly truncated: boolean } | null,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(val);
    };

    let child;
    try {
      child = spawn(cmd, [...args], {
        cwd,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      finish(null);
      return;
    }

    const files: string[] = [];
    let truncated = false;
    let budgetReached = false;
    let sawOutput = false;
    let remainder = '';

    const timer = setTimeout(() => {
      truncated = true;
      try {
        child.kill('SIGTERM');
      } catch {}
    }, timeoutMs);

    const pushToken = (raw: string): void => {
      const withoutCr = delimiter === '\n' ? raw.replace(/\r$/, '') : raw;
      if (!withoutCr) return;
      const cleaned = toPosixRelative(withoutCr);
      if (!cleaned || cleaned.startsWith('../') || cleaned.includes('/../')) return;
      const firstSeg = cleaned.split('/')[0] ?? '';
      if (FIXED_IGNORED_DIR_NAMES.has(firstSeg)) return;
      if (files.length >= FILE_INDEX_MAX_ENTRIES) {
        truncated = true;
        budgetReached = true;
        return;
      }
      files.push(cleaned);
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (budgetReached) return;
      sawOutput = true;
      const combined = remainder + chunk;
      const parts = combined.split(delimiter);
      remainder = parts.pop() ?? '';
      for (const part of parts) {
        pushToken(part);
        if (budgetReached) {
          try {
            child.kill('SIGTERM');
          } catch {}
          break;
        }
      }
    });

    child.on('error', () => {
      finish(files.length > 0 ? { files, truncated: true } : null);
    });

    child.on('close', (code) => {
      if (!budgetReached && remainder) {
        pushToken(remainder);
        remainder = '';
      }
      if (!sawOutput && code !== 0 && files.length === 0) {
        finish(null);
        return;
      }
      if (code !== 0 && !budgetReached && files.length === 0) {
        finish(null);
        return;
      }
      finish({ files, truncated: truncated || (code !== 0 && !budgetReached) });
    });
  });
}

async function scanFilesFallbackBfs(
  canonicalRoot: string,
  timeoutMs: number,
): Promise<{
  readonly files: readonly string[];
  readonly dirs: readonly string[];
  readonly truncated: boolean;
}> {
  const deadline = Date.now() + timeoutMs;
  const isIgnored = await loadRootGitignoreMatcher(canonicalRoot);
  const visitedInodes = new Set<string>();
  try {
    const rootStat = await lstat(canonicalRoot);
    visitedInodes.add(`${rootStat.dev}:${rootStat.ino}`);
  } catch {}

  const queue: string[] = [''];
  let queueHead = 0;
  const files: string[] = [];
  const dirs: string[] = [];
  let truncated = false;

  while (queueHead < queue.length) {
    if (Date.now() >= deadline) {
      truncated = true;
      break;
    }
    const relDir = queue[queueHead++]!;
    const absDir = relDir ? join(canonicalRoot, ...relDir.split('/')) : canonicalRoot;
    let dirHandle;
    try {
      dirHandle = await opendir(absDir);
    } catch {
      continue;
    }

    const childDirs: string[] = [];
    try {
      for await (const dirent of dirHandle) {
        if (Date.now() >= deadline) {
          truncated = true;
          break;
        }
        const name = dirent.name;
        if (!name || name === '.' || name === '..') continue;
        const relChild = relDir ? `${relDir}/${name}` : name;

        let isDir = dirent.isDirectory();
        let isFile = dirent.isFile();
        if (dirent.isSymbolicLink()) {
          const fullChild = join(absDir, name);
          try {
            const realTarget = await realpath(fullChild);
            if (!isRealpathWithinRoot(realTarget, canonicalRoot)) {
              continue;
            }
            const targetStat = await lstat(realTarget);
            if (targetStat.isDirectory()) {
              const inodeKey = `${targetStat.dev}:${targetStat.ino}`;
              if (visitedInodes.has(inodeKey)) continue;
              visitedInodes.add(inodeKey);
              isDir = true;
            } else if (targetStat.isFile()) {
              isFile = true;
            }
          } catch {
            continue;
          }
        } else if (isDir) {
          try {
            const st = await lstat(join(absDir, name));
            const inodeKey = `${st.dev}:${st.ino}`;
            if (visitedInodes.has(inodeKey)) continue;
            visitedInodes.add(inodeKey);
          } catch {
            continue;
          }
        }

        if (isDir) {
          if (FIXED_IGNORED_DIR_NAMES.has(name) || isIgnored(relChild, true)) {
            continue;
          }
          if (files.length + dirs.length >= FILE_INDEX_MAX_ENTRIES) {
            truncated = true;
            break;
          }
          dirs.push(relChild);
          childDirs.push(relChild);
        } else if (isFile) {
          if (isIgnored(relChild, false)) continue;
          if (files.length >= FILE_INDEX_MAX_ENTRIES) {
            truncated = true;
            break;
          }
          files.push(relChild);
        }
      }
    } finally {
      await dirHandle.close().catch(() => {});
    }

    if (truncated) break;
    childDirs.sort();
    queue.push(...childDirs);
  }

  return { files, dirs, truncated };
}

interface IndexedPathEntry {
  readonly path: string;
  readonly lower: string;
  readonly leafLower: string;
  readonly depth: number;
}

interface IndexedWorkspaceRoot {
  readonly expiresAt: number;
  readonly files: readonly IndexedPathEntry[];
  readonly dirs: readonly IndexedPathEntry[];
  readonly dirPathSet: ReadonlySet<string>;
  readonly truncated: boolean;
}

function toIndexedPathEntry(pathStr: string): IndexedPathEntry {
  const lower = pathStr.toLowerCase();
  const lastSlash = lower.lastIndexOf('/');
  let depth = 1;
  for (let i = 0; i < pathStr.length; i += 1) {
    if (pathStr.charCodeAt(i) === 47) depth += 1;
  }
  return {
    path: pathStr,
    lower,
    leafLower: lastSlash === -1 ? lower : lower.slice(lastSlash + 1),
    depth,
  };
}

function deriveDirectoriesFromFiles(
  files: readonly string[],
  explicitDirs: readonly string[] = [],
): readonly string[] {
  const dirSet = new Set<string>(explicitDirs);
  for (const f of files) {
    let idx = f.indexOf('/');
    while (idx > 0) {
      dirSet.add(f.slice(0, idx));
      idx = f.indexOf('/', idx + 1);
    }
  }
  return [...dirSet].sort();
}

async function verifyContainedCandidate(
  canonicalRoot: string,
  relPosix: string,
): Promise<boolean> {
  const full = join(canonicalRoot, ...relPosix.split('/'));
  try {
    const real = await realpath(full);
    if (!isRealpathWithinRoot(real, canonicalRoot)) return false;
    // Also check parent links along the relative chain implicitly covered by realpath(full)
    const relCheck = relative(canonicalRoot, real);
    return !relCheck.startsWith('..');
  } catch {
    return false;
  }
}

function scoreIndexedCandidate(
  entry: IndexedPathEntry,
  kind: 'file' | 'directory',
  lowerQuery: string,
  isDrilldownPrefix: boolean,
): number | null {
  const { path: pathStr, lower, leafLower, depth } = entry;

  if (isDrilldownPrefix) {
    if (lowerQuery.length > 0 && !lower.startsWith(lowerQuery)) return null;
    const remainder = lowerQuery.length > 0 ? pathStr.slice(lowerQuery.length) : pathStr;
    if (!remainder) return null;
    const isDirectChild = !remainder.includes('/');
    if (isDirectChild) {
      return kind === 'directory' ? 0 : 1;
    }
    let remDepth = 1;
    for (let i = 0; i < remainder.length; i += 1) {
      if (remainder.charCodeAt(i) === 47) remDepth += 1;
    }
    return 10 + remDepth * 2 + (kind === 'directory' ? 0 : 1);
  }

  if (!lowerQuery) {
    return depth * 2 + (kind === 'directory' ? 0 : 1);
  }

  if (leafLower === lowerQuery) return kind === 'directory' ? 0 : 1;
  if (leafLower.startsWith(lowerQuery)) {
    return (kind === 'directory' ? 2 : 3) + Math.min(5, depth * 0.1);
  }
  if (lower.startsWith(lowerQuery)) return kind === 'directory' ? 8 : 9;
  if (leafLower.includes(lowerQuery)) return 14 + (kind === 'directory' ? 0 : 1);
  if (lower.includes(lowerQuery)) return 20 + (kind === 'directory' ? 0 : 1);
  return null;
}

function parseSkillFrontmatterHeader(
  headerText: string,
  fallbackDirName: string,
): { readonly name: string; readonly description?: string } | null {
  let name = fallbackDirName;
  let description: string | undefined;

  const normalized = headerText.replace(/^\uFEFF/, '');
  if (normalized.startsWith('---\n') || normalized.startsWith('---\r\n')) {
    const endMatch = /\r?\n---(?:\r?\n|$)/.exec(normalized.slice(3));
    const fmBody = endMatch ? normalized.slice(4, 3 + endMatch.index) : normalized.slice(4, 1024);
    for (const line of fmBody.split(/\r?\n/)) {
      const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
      if (!m) continue;
      const key = m[1]!.toLowerCase();
      const rawVal = m[2]!.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
      if (key === 'name' && rawVal) {
        name = rawVal;
      } else if (key === 'description' && rawVal && rawVal !== '|' && rawVal !== '>') {
        description = rawVal;
      }
    }
  }

  const sanitizedName = name.trim().replace(/^\/+/, '');
  if (!sanitizedName || !/^[A-Za-z0-9._-]+$/.test(sanitizedName)) {
    return null;
  }
  return {
    name: sanitizedName,
    ...(description ? { description: description.slice(0, 180) } : {}),
  };
}

class AsyncSemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((r) => this.queue.push(r));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      this.queue.shift()?.();
    }
  }
}

export interface WorkspaceDiscoveryOptions {
  readonly disableExternalCli?: boolean;
}

export class WorkspaceDiscoveryCache {
  private readonly fileCache = new Map<string, IndexedWorkspaceRoot>();
  private readonly inFlightFileIndex = new Map<string, Promise<IndexedWorkspaceRoot>>();
  private readonly skillCache = new Map<
    string,
    { readonly expiresAt: number; readonly skills: readonly SlashSkillItem[]; readonly truncated: boolean }
  >();
  private readonly inFlightSkillScan = new Map<
    string,
    Promise<{ readonly skills: readonly SlashSkillItem[]; readonly truncated: boolean }>
  >();
  private readonly skillSemaphore = new AsyncSemaphore(SKILL_SCAN_MAX_CONCURRENCY);

  constructor(private readonly options: WorkspaceDiscoveryOptions = {}) {}

  private async buildFileIndex(canonicalRoot: string): Promise<IndexedWorkspaceRoot> {
    let files: readonly string[] | undefined;
    let explicitDirs: readonly string[] = [];
    let truncated = false;

    if (!this.options.disableExternalCli) {
      const rgRes = await execFileListCommand(
        'rg',
        [
          '--files',
          '--hidden',
          '--no-require-git',
          '-0',
          '-g',
          '!.git',
          '-g',
          '!node_modules',
          '-g',
          '!.next',
          '-g',
          '!.venv',
          '-g',
          '!__pycache__',
          '--color=never',
        ],
        canonicalRoot,
        FILE_INDEX_TIMEOUT_MS,
        '\0',
      );
      if (rgRes) {
        files = rgRes.files;
        truncated = rgRes.truncated;
      } else {
        const gitRes = await execFileListCommand(
          'git',
          ['ls-files', '-co', '--exclude-standard', '-z'],
          canonicalRoot,
          FILE_INDEX_TIMEOUT_MS,
          '\0',
        );
        if (gitRes) {
          files = gitRes.files;
          truncated = gitRes.truncated;
        }
      }
    }

    if (!files) {
      const bfs = await scanFilesFallbackBfs(canonicalRoot, FILE_INDEX_TIMEOUT_MS);
      files = bfs.files;
      explicitDirs = bfs.dirs;
      truncated = bfs.truncated;
    }

    const dirs = deriveDirectoriesFromFiles(files, explicitDirs);
    const entry: IndexedWorkspaceRoot = {
      expiresAt: Date.now() + FILE_INDEX_CACHE_TTL_MS,
      files: files.map(toIndexedPathEntry),
      dirs: dirs.map(toIndexedPathEntry),
      dirPathSet: new Set(dirs),
      truncated,
    };

    this.fileCache.delete(canonicalRoot);
    while (this.fileCache.size >= FILE_INDEX_CACHE_MAX_ROOTS) {
      const oldest = this.fileCache.keys().next().value;
      if (!oldest) break;
      this.fileCache.delete(oldest);
    }
    this.fileCache.set(canonicalRoot, entry);
    return entry;
  }

  private getOrIndexFiles(canonicalRoot: string): Promise<IndexedWorkspaceRoot> {
    const now = Date.now();
    const cached = this.fileCache.get(canonicalRoot);
    if (cached && cached.expiresAt > now) {
      // Refresh LRU position
      this.fileCache.delete(canonicalRoot);
      this.fileCache.set(canonicalRoot, cached);
      return Promise.resolve(cached);
    }
    const existing = this.inFlightFileIndex.get(canonicalRoot);
    if (existing) return existing;

    const promise = this.buildFileIndex(canonicalRoot).finally(() => {
      this.inFlightFileIndex.delete(canonicalRoot);
    });
    this.inFlightFileIndex.set(canonicalRoot, promise);
    return promise;
  }

  async searchFiles(
    canonicalRoot: string,
    rawQuery: string,
    limit = 24,
  ): Promise<{ readonly items: readonly WorkspaceFileSearchItem[]; readonly truncated: boolean }> {
    if (isFilesystemRootPath(canonicalRoot)) {
      return { items: [], truncated: false };
    }
    const safeLimit = Math.max(1, Math.min(48, Math.floor(limit)));
    const indexed = await this.getOrIndexFiles(canonicalRoot);
    const normalizedQuery = rawQuery.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    const isDrilldown = normalizedQuery.endsWith('/') || normalizedQuery.length === 0;

    // Also include immediate empty subdirectories when drilling down into an existing folder prefix
    const extraDrilldownDirs: string[] = [];
    if (isDrilldown) {
      const subRel = normalizedQuery.replace(/\/+$/, '');
      const targetDir = subRel ? join(canonicalRoot, ...subRel.split('/')) : canonicalRoot;
      try {
        const realDir = await realpath(targetDir);
        if (isRealpathWithinRoot(realDir, canonicalRoot)) {
          const isIgnored = await loadRootGitignoreMatcher(canonicalRoot);
          const dh = await opendir(realDir);
          let count = 0;
          try {
            for await (const d of dh) {
              if (count >= 128) break;
              count += 1;
              if (!d.name || d.name === '.' || d.name === '..') continue;
              if (FIXED_IGNORED_DIR_NAMES.has(d.name)) continue;
              const relPath = subRel ? `${subRel}/${d.name}` : d.name;
              if (d.isDirectory() && !isIgnored(relPath, true)) {
                extraDrilldownDirs.push(relPath);
              } else if (d.isSymbolicLink()) {
                try {
                  const realSub = await realpath(join(realDir, d.name));
                  if (
                    isRealpathWithinRoot(realSub, canonicalRoot) &&
                    (await lstat(realSub)).isDirectory() &&
                    !isIgnored(relPath, true)
                  ) {
                    extraDrilldownDirs.push(relPath);
                  }
                } catch {}
              }
            }
          } finally {
            await dh.close().catch(() => {});
          }
        }
      } catch {}
    }

    const lowerQuery = normalizedQuery.toLowerCase();
    const maxInspectionCount = Math.max(safeLimit * 3, 96);
    const topCandidates: Array<{
      readonly path: string;
      readonly kind: 'file' | 'directory';
      readonly score: number;
    }> = [];

    const compareCandidates = (
      a: { readonly path: string; readonly score: number },
      b: { readonly path: string; readonly score: number },
    ): number => {
      if (a.score !== b.score) return a.score - b.score;
      if (a.path.length !== b.path.length) return a.path.length - b.path.length;
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    };

    const considerCandidate = (entry: IndexedPathEntry, kind: 'file' | 'directory'): void => {
      const score = scoreIndexedCandidate(entry, kind, lowerQuery, isDrilldown);
      if (score === null) return;
      const cand = { path: entry.path, kind, score };
      if (topCandidates.length >= maxInspectionCount) {
        const worst = topCandidates[topCandidates.length - 1]!;
        if (compareCandidates(cand, worst) >= 0) return;
        topCandidates.pop();
      }
      let lo = 0;
      let hi = topCandidates.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (compareCandidates(topCandidates[mid]!, cand) <= 0) lo = mid + 1;
        else hi = mid;
      }
      topCandidates.splice(lo, 0, cand);
    };

    for (const dirEntry of indexed.dirs) {
      considerCandidate(dirEntry, 'directory');
    }
    for (const extraDir of extraDrilldownDirs) {
      if (!indexed.dirPathSet.has(extraDir)) {
        considerCandidate(toIndexedPathEntry(extraDir), 'directory');
      }
    }
    for (const fileEntry of indexed.files) {
      considerCandidate(fileEntry, 'file');
    }

    const verified: WorkspaceFileSearchItem[] = [];
    const batchSize = 16;
    for (
      let offset = 0;
      offset < topCandidates.length && verified.length < safeLimit;
      offset += batchSize
    ) {
      const slice = topCandidates.slice(
        offset,
        Math.min(topCandidates.length, offset + batchSize),
      );
      const checks = await Promise.all(
        slice.map((cand) => verifyContainedCandidate(canonicalRoot, cand.path)),
      );
      for (let i = 0; i < slice.length && verified.length < safeLimit; i += 1) {
        if (checks[i]) {
          verified.push({ path: slice[i]!.path, kind: slice[i]!.kind });
        }
      }
    }

    return {
      items: verified,
      truncated: indexed.truncated,
    };
  }

  private async scanSingleSkillsBase(
    containmentRoot: string,
    skillsBaseDir: string,
    scope: 'workspace' | 'user',
  ): Promise<{ readonly skills: readonly SlashSkillItem[]; readonly truncated: boolean }> {
    let realBase: string;
    try {
      realBase = await realpath(skillsBaseDir);
    } catch {
      return { skills: [], truncated: false };
    }
    if (!isRealpathWithinRoot(realBase, containmentRoot)) {
      return { skills: [], truncated: false };
    }

    return this.skillSemaphore.run(async () => {
      let dh;
      try {
        dh = await opendir(realBase);
      } catch {
        return { skills: [], truncated: false };
      }

      const dirNames: string[] = [];
      let truncated = false;
      try {
        for await (const dirent of dh) {
          if (!dirent.name || dirent.name.startsWith('.')) continue;
          if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
          if (dirNames.length >= SKILL_SCAN_MAX_DIRS_PER_ROOT) {
            truncated = true;
            break;
          }
          dirNames.push(dirent.name);
        }
      } finally {
        await dh.close().catch(() => {});
      }

      dirNames.sort();
      const skills: SlashSkillItem[] = [];
      const buf = Buffer.allocUnsafe(SKILL_HEADER_MAX_BYTES);

      for (const dirName of dirNames) {
        const skillMdCandidate = join(realBase, dirName, 'SKILL.md');
        let realSkillMd: string;
        try {
          realSkillMd = await realpath(skillMdCandidate);
        } catch {
          continue;
        }
        // Reject any symlink escaping `containmentRoot` (workspace canonicalRoot or user skills base)
        if (!isRealpathWithinRoot(realSkillMd, containmentRoot)) {
          continue;
        }
        let fh;
        try {
          fh = await open(realSkillMd, 'r');
          const { bytesRead } = await fh.read(buf, 0, SKILL_HEADER_MAX_BYTES, 0);
          if (bytesRead <= 0) continue;
          const headerText = buf.subarray(0, bytesRead).toString('utf8');
          const parsed = parseSkillFrontmatterHeader(headerText, basename(dirName));
          if (parsed) {
            skills.push({
              name: parsed.name,
              ...(parsed.description ? { description: parsed.description } : {}),
              scope,
            });
          }
        } catch {
          continue;
        } finally {
          await fh?.close().catch(() => {});
        }
      }

      return { skills, truncated };
    });
  }

  private getOrScanSkillsRoot(
    cacheKey: string,
    scanFn: () => Promise<{ readonly skills: readonly SlashSkillItem[]; readonly truncated: boolean }>,
  ): Promise<{ readonly skills: readonly SlashSkillItem[]; readonly truncated: boolean }> {
    const now = Date.now();
    const cached = this.skillCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return Promise.resolve({ skills: cached.skills, truncated: cached.truncated });
    }
    const inFlight = this.inFlightSkillScan.get(cacheKey);
    if (inFlight) return inFlight;

    const promise = scanFn()
      .then((res) => {
        this.skillCache.delete(cacheKey);
        while (this.skillCache.size >= SKILL_CACHE_MAX_ROOTS) {
          const oldest = this.skillCache.keys().next().value;
          if (!oldest) break;
          this.skillCache.delete(oldest);
        }
        this.skillCache.set(cacheKey, {
          expiresAt: Date.now() + SKILL_CACHE_TTL_MS,
          skills: res.skills,
          truncated: res.truncated,
        });
        return res;
      })
      .finally(() => {
        this.inFlightSkillScan.delete(cacheKey);
      });
    this.inFlightSkillScan.set(cacheKey, promise);
    return promise;
  }

  private async scanAndMergeSkillSubpaths(
    rootDir: string,
    scope: 'workspace' | 'user',
    perSubpathContainment: boolean,
  ): Promise<{ readonly skills: readonly SlashSkillItem[]; readonly truncated: boolean }> {
    const collected: SlashSkillItem[] = [];
    const localSeen = new Set<string>();
    let anyTrunc = false;
    const results = await Promise.all(
      WORKSPACE_SKILL_SUBPATHS.map(async (sub) => {
        const candidateBase = join(rootDir, ...sub);
        if (perSubpathContainment) {
          let realBase: string;
          try {
            realBase = await realpath(candidateBase);
          } catch {
            return null;
          }
          return this.scanSingleSkillsBase(realBase, realBase, scope);
        }
        return this.scanSingleSkillsBase(rootDir, candidateBase, scope);
      }),
    );
    for (const res of results) {
      if (!res) continue;
      if (res.truncated) anyTrunc = true;
      for (const sk of res.skills) {
        const k = sk.name.toLowerCase();
        if (!localSeen.has(k)) {
          localSeen.add(k);
          collected.push(sk);
        }
      }
    }
    return { skills: collected, truncated: anyTrunc };
  }

  async listSkills(params: {
    readonly canonicalWorkspaceRoot?: string;
    readonly includeUserSkills: boolean;
    readonly callerEnv?: Readonly<Record<string, string | undefined>>;
    readonly query?: string;
  }): Promise<{ readonly skills: readonly SlashSkillItem[]; readonly truncated: boolean }> {
    const { canonicalWorkspaceRoot, includeUserSkills, callerEnv, query } = params;
    const merged: SlashSkillItem[] = [];
    const seen = new Set<string>();
    let truncated = false;

    const appendDeduped = (res: {
      readonly skills: readonly SlashSkillItem[];
      readonly truncated: boolean;
    }) => {
      if (res.truncated) truncated = true;
      for (const sk of res.skills) {
        const k = sk.name.toLowerCase();
        if (!seen.has(k)) {
          seen.add(k);
          merged.push(sk);
        }
      }
    };

    if (canonicalWorkspaceRoot && !isFilesystemRootPath(canonicalWorkspaceRoot)) {
      const wsRes = await this.getOrScanSkillsRoot(`ws:${canonicalWorkspaceRoot}`, () =>
        this.scanAndMergeSkillSubpaths(canonicalWorkspaceRoot, 'workspace', false),
      );
      appendDeduped(wsRes);
    }

    if (includeUserSkills) {
      const home = resolveCallerHomeDir(callerEnv);
      let realHome: string | undefined;
      try {
        realHome = await realpath(home);
      } catch {
        realHome = undefined;
      }
      if (realHome && !isFilesystemRootPath(realHome)) {
        const userRes = await this.getOrScanSkillsRoot(`user:${realHome}`, () =>
          this.scanAndMergeSkillSubpaths(realHome!, 'user', true),
        );
        appendDeduped(userRes);
      }
    }

    const q = query?.trim().toLowerCase() ?? '';
    const filtered = q
      ? merged.filter(
          (sk) =>
            sk.name.toLowerCase().includes(q) ||
            (sk.description?.toLowerCase().includes(q) ?? false),
        )
      : merged;

    return {
      skills: filtered,
      truncated,
    };
  }
}

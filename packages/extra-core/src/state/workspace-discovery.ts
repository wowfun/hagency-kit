import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, opendir, readFile, realpath, lstat, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import {
  absoluteXdgDirectory,
  getEnvCaseInsensitive,
  resolveCallerHomeDir,
} from '@hagency/harness-core';
import { SKILL_BODY_MAX_BYTES, stripSkillFrontmatter } from '../pure/slash-skills.js';
import type {
  SlashSkillItem,
  WorkspaceFileSearchItem,
  WorkspaceFileSearchOptions,
} from '../types.js';

export interface DiscoveredSkillRecord extends SlashSkillItem {
  readonly skillFilePath: string;
  readonly skillDirPath: string;
  readonly sourceSubpath: string;
}

export const FILE_INDEX_TIMEOUT_MS = 3_000;
export const FILE_INDEX_MAX_ENTRIES = 20_000;
export const FILE_INDEX_CACHE_MAX_ROOTS = 16;
export const FILE_INDEX_CACHE_TTL_MS = 10_000;

export const SKILL_SCAN_MAX_DIRS_PER_ROOT = 128;
export const SKILL_SCAN_TIMEOUT_MS = 3_000;
export const SKILL_HEADER_MAX_BYTES = 4_096;
export const SKILL_SCAN_MAX_CONCURRENCY = 8;
export const SKILL_SCAN_CHILD_BATCH_SIZE = 16;
export const SKILL_CACHE_MAX_ROOTS = 32;
export const SKILL_CACHE_TTL_MS = 60_000;
export const SKILL_CACHE_STALE_TTL_MS = 5 * 60_000;
export const MAX_EXCLUSION_RULES = 64;
export const MAX_EXCLUSION_RULE_LENGTH = 256;

export const DEFAULT_EXCLUDED_PATHS: readonly string[] = [
  '.git',
  '.hg',
  '.next',
  '.pnpm-store',
  '.svn',
  '.turbo',
  '.yarn',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'target',
  '.venv',
  '__pycache__',
  '.DS_Store',
  'Thumbs.db',
];

const DEFAULT_EXCLUDED_DIR_NAMES = new Set([
  '.git',
  '.hg',
  '.next',
  '.pnpm-store',
  '.svn',
  '.turbo',
  '.yarn',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'target',
  '.venv',
  '__pycache__',
]);

const DEFAULT_EXCLUDED_SORTED: readonly string[] = [...DEFAULT_EXCLUDED_PATHS].sort();

const EXCLUSION_FORBIDDEN_GLOB_RE = /[*?[\]{}!]/;

interface NormalizedSearchProfile {
  readonly profileKey: string;
  readonly isCustom: boolean;
  readonly includeHidden: boolean;
  readonly respectGitignore: boolean;
  readonly excludeRules: readonly string[];
  readonly isExcluded: (relPosix: string, isDir: boolean) => boolean;
}

export function normalizeExclusionRuleList(rawRules: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawRules) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw
      .trim()
      .replace(/\\/g, '/')
      .replace(/^(?:\.\/)+/, '')
      .replace(/^\/+|\/+$/g, '');
    if (!cleaned) continue;
    if (cleaned.length > MAX_EXCLUSION_RULE_LENGTH) {
      throw new Error(
        `Invalid exclusion rule: length exceeds ${MAX_EXCLUSION_RULE_LENGTH} characters.`,
      );
    }
    if (EXCLUSION_FORBIDDEN_GLOB_RE.test(cleaned)) {
      throw new Error(
        `Invalid exclusion rule "${raw}": glob metacharacters (* ? [ ] { } !) are not supported.`,
      );
    }
    const segs = cleaned.split('/');
    if (segs.some((s) => !s || s === '.' || s === '..')) {
      throw new Error(`Invalid exclusion rule "${raw}": path traversal segments are not allowed.`);
    }
    if (!seen.has(cleaned)) {
      if (out.length >= MAX_EXCLUSION_RULES) {
        throw new Error(`Too many exclusion rules (max ${MAX_EXCLUSION_RULES}).`);
      }
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  out.sort();
  return out;
}

function createExclusionMatcher(
  rules: readonly string[],
): (relPosix: string, isDir: boolean) => boolean {
  if (rules.length === 0) return () => false;
  const dirOnlyNames = new Set<string>();
  const anySegmentNames = new Set<string>();
  const pathPrefixes: string[] = [];
  for (const rule of rules) {
    if (rule.includes('/')) {
      pathPrefixes.push(rule);
    } else if (DEFAULT_EXCLUDED_DIR_NAMES.has(rule)) {
      dirOnlyNames.add(rule);
    } else {
      anySegmentNames.add(rule);
    }
  }
  return (relPosix: string, isDir: boolean): boolean => {
    if (dirOnlyNames.size > 0 || anySegmentNames.size > 0) {
      const segs = relPosix.split('/');
      const dirLimit = isDir ? segs.length : segs.length - 1;
      for (let i = 0; i < segs.length; i += 1) {
        const seg = segs[i]!;
        if (anySegmentNames.has(seg)) return true;
        if (i < dirLimit && dirOnlyNames.has(seg)) return true;
      }
    }
    for (const prefix of pathPrefixes) {
      if (relPosix === prefix || relPosix.startsWith(`${prefix}/`)) return true;
    }
    return false;
  };
}

function hasHiddenPathSegment(relPosix: string): boolean {
  const segs = relPosix.split('/');
  for (const seg of segs) {
    if (seg.startsWith('.')) return true;
  }
  return false;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizeSearchProfile(options?: WorkspaceFileSearchOptions): NormalizedSearchProfile {
  const includeHidden = options?.includeHidden ?? true;
  const respectGitignore = options?.respectGitignore ?? true;
  const excludeRules =
    options?.excludeRules !== undefined
      ? normalizeExclusionRuleList(options.excludeRules)
      : DEFAULT_EXCLUDED_SORTED;
  const matchesDefault =
    includeHidden === true &&
    respectGitignore === true &&
    sameStringArray(excludeRules, DEFAULT_EXCLUDED_SORTED);

  if (matchesDefault) {
    return {
      profileKey: 'default',
      isCustom: false,
      includeHidden: true,
      respectGitignore: true,
      excludeRules: DEFAULT_EXCLUDED_SORTED,
      isExcluded: createExclusionMatcher(DEFAULT_EXCLUDED_SORTED),
    };
  }

  const profileKey = createHash('sha256')
    .update(JSON.stringify({ includeHidden, respectGitignore, excludeRules }))
    .digest('hex')
    .slice(0, 16);

  return {
    profileKey,
    isCustom: true,
    includeHidden,
    respectGitignore,
    excludeRules,
    isExcluded: createExclusionMatcher(excludeRules),
  };
}

type SkillAgentBucket = 'codex' | 'dsh' | 'opencode' | 'agy' | 'gemini' | 'default';

interface SkillRootCandidate {
  readonly dirPath: string;
  readonly sourceSubpath: string;
}

const WORKSPACE_SKILL_SUBPATHS_BY_AGENT: Readonly<
  Record<SkillAgentBucket, readonly (readonly string[])[]>
> = {
  codex: [
    ['.codex', 'skills'],
    ['.agents', 'skills'],
    ['.claude', 'skills'],
    ['.opencode', 'skills'],
    ['.opencode', 'skill'],
    ['.dsh', 'skills'],
    ['.gemini', 'skills'],
    ['.agent', 'skills'],
  ],
  dsh: [
    ['.dsh', 'skills'],
    ['.agents', 'skills'],
    ['.claude', 'skills'],
    ['.codex', 'skills'],
    ['.opencode', 'skills'],
    ['.opencode', 'skill'],
    ['.gemini', 'skills'],
    ['.agent', 'skills'],
  ],
  opencode: [
    ['.opencode', 'skills'],
    ['.opencode', 'skill'],
    ['.agents', 'skills'],
    ['.claude', 'skills'],
    ['.codex', 'skills'],
    ['.dsh', 'skills'],
    ['.gemini', 'skills'],
    ['.agent', 'skills'],
  ],
  agy: [
    ['.agents', 'skills'],
    ['.agent', 'skills'],
    ['.gemini', 'skills'],
    ['.claude', 'skills'],
    ['.codex', 'skills'],
    ['.opencode', 'skills'],
    ['.opencode', 'skill'],
    ['.dsh', 'skills'],
  ],
  gemini: [
    ['.gemini', 'skills'],
    ['.agents', 'skills'],
    ['.claude', 'skills'],
    ['.codex', 'skills'],
    ['.opencode', 'skills'],
    ['.opencode', 'skill'],
    ['.dsh', 'skills'],
    ['.agent', 'skills'],
  ],
  default: [
    ['.agents', 'skills'],
    ['.claude', 'skills'],
    ['.codex', 'skills'],
    ['.opencode', 'skills'],
    ['.opencode', 'skill'],
    ['.dsh', 'skills'],
    ['.gemini', 'skills'],
    ['.agent', 'skills'],
  ],
};

const USER_SKILL_SUBPATHS_BY_AGENT: Readonly<
  Record<SkillAgentBucket, readonly (readonly string[])[]>
> = {
  codex: [
    ['.codex', 'skills'],
    ['.agents', 'skills'],
    ['.claude', 'skills'],
    ['.config', 'opencode', 'skills'],
    ['.config', 'opencode', 'skill'],
    ['.dsh', 'skills'],
    ['.gemini', 'skills'],
    ['.gemini', 'antigravity-cli', 'skills'],
    ['.gemini', 'antigravity', 'skills'],
  ],
  dsh: [
    ['.dsh', 'skills'],
    ['.agents', 'skills'],
    ['.claude', 'skills'],
    ['.codex', 'skills'],
    ['.config', 'opencode', 'skills'],
    ['.config', 'opencode', 'skill'],
    ['.gemini', 'skills'],
    ['.gemini', 'antigravity-cli', 'skills'],
    ['.gemini', 'antigravity', 'skills'],
  ],
  opencode: [
    ['.config', 'opencode', 'skills'],
    ['.config', 'opencode', 'skill'],
    ['.agents', 'skills'],
    ['.claude', 'skills'],
    ['.codex', 'skills'],
    ['.dsh', 'skills'],
    ['.gemini', 'skills'],
    ['.gemini', 'antigravity-cli', 'skills'],
    ['.gemini', 'antigravity', 'skills'],
  ],
  agy: [
    ['.agents', 'skills'],
    ['.gemini', 'config', 'skills'],
    ['.gemini', 'antigravity-cli', 'skills'],
    ['.gemini', 'antigravity', 'skills'],
    ['.gemini', 'skills'],
    ['.claude', 'skills'],
    ['.codex', 'skills'],
    ['.config', 'opencode', 'skills'],
    ['.config', 'opencode', 'skill'],
    ['.dsh', 'skills'],
  ],
  gemini: [
    ['.gemini', 'skills'],
    ['.gemini', 'config', 'skills'],
    ['.agents', 'skills'],
    ['.claude', 'skills'],
    ['.codex', 'skills'],
    ['.config', 'opencode', 'skills'],
    ['.config', 'opencode', 'skill'],
    ['.dsh', 'skills'],
    ['.gemini', 'antigravity-cli', 'skills'],
    ['.gemini', 'antigravity', 'skills'],
  ],
  default: [
    ['.agents', 'skills'],
    ['.claude', 'skills'],
    ['.codex', 'skills'],
    ['.config', 'opencode', 'skills'],
    ['.config', 'opencode', 'skill'],
    ['.dsh', 'skills'],
    ['.gemini', 'skills'],
    ['.gemini', 'config', 'skills'],
    ['.gemini', 'antigravity-cli', 'skills'],
    ['.gemini', 'antigravity', 'skills'],
  ],
};

function normalizeSkillAgentBucket(agentId?: string): SkillAgentBucket {
  const lower = agentId?.trim().toLowerCase() ?? '';
  if (lower === 'codex' || lower === 'codex-acp') return 'codex';
  if (lower === 'dsh') return 'dsh';
  if (lower === 'opencode') return 'opencode';
  if (lower === 'agy') return 'agy';
  if (lower === 'gemini') return 'gemini';
  return 'default';
}

function buildUserSkillRootCandidates(
  realHome: string,
  bucket: SkillAgentBucket,
  callerEnv?: Readonly<Record<string, string | undefined>>,
): readonly SkillRootCandidate[] {
  const out: SkillRootCandidate[] = [];
  const seenDirs = new Set<string>();
  const addCandidate = (dirPath: string, sourceSubpath: string) => {
    const resolved = resolve(dirPath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    out.push({ dirPath: resolved, sourceSubpath });
  };

  const codexHome = getEnvCaseInsensitive(callerEnv, 'CODEX_HOME')?.trim();
  const dshHome = getEnvCaseInsensitive(callerEnv, 'DSH_HOME')?.trim();
  const xdgConfig = absoluteXdgDirectory(getEnvCaseInsensitive(callerEnv, 'XDG_CONFIG_HOME'));

  const envRoots: Array<{
    readonly bucket: SkillAgentBucket;
    readonly dirPath: string;
    readonly sourceSubpath: string;
  }> = [];
  if (codexHome && isAbsolute(codexHome)) {
    envRoots.push({
      bucket: 'codex',
      dirPath: join(codexHome, 'skills'),
      sourceSubpath: '.codex/skills',
    });
  }
  if (dshHome && isAbsolute(dshHome)) {
    envRoots.push({
      bucket: 'dsh',
      dirPath: join(dshHome, 'skills'),
      sourceSubpath: '.dsh/skills',
    });
  }
  if (xdgConfig) {
    envRoots.push(
      {
        bucket: 'opencode',
        dirPath: join(xdgConfig, 'opencode', 'skills'),
        sourceSubpath: '.config/opencode/skills',
      },
      {
        bucket: 'opencode',
        dirPath: join(xdgConfig, 'opencode', 'skill'),
        sourceSubpath: '.config/opencode/skill',
      },
    );
  }

  // Priority order: active agent's env override -> agent's home subpaths -> other env overrides.
  for (const entry of envRoots) {
    if (entry.bucket === bucket) addCandidate(entry.dirPath, entry.sourceSubpath);
  }
  for (const sub of USER_SKILL_SUBPATHS_BY_AGENT[bucket]) {
    addCandidate(join(realHome, ...sub), sub.join('/'));
  }
  for (const entry of envRoots) {
    if (entry.bucket !== bucket) addCandidate(entry.dirPath, entry.sourceSubpath);
  }

  return out;
}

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
    const info = await lstat(gitignorePath);
    if (!info.isFile() || info.size > 1024 * 1024) {
      gitignoreMatcherCache.delete(canonicalRoot);
      return () => false;
    }
    mtimeMs = info.mtimeMs;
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

export async function createWorkspaceSearchFilter(root: string, options: WorkspaceFileSearchOptions) {
  const profile = normalizeSearchProfile(options);
  const ignored = profile.respectGitignore ? await loadRootGitignoreMatcher(root) : () => false;
  return (path: string, isDirectory: boolean) =>
    (profile.includeHidden || !hasHiddenPathSegment(path)) &&
    !profile.isExcluded(path, isDirectory) && !ignored(path, isDirectory);
}

function execFileListCommand(
  cmd: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  delimiter: '\0' | '\n',
  profile: NormalizedSearchProfile,
  applyJsExclusions: boolean,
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
      if (!profile.includeHidden && hasHiddenPathSegment(cleaned)) return;
      if (applyJsExclusions && profile.isExcluded(cleaned, false)) return;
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
  profile: NormalizedSearchProfile,
): Promise<{
  readonly files: readonly string[];
  readonly dirs: readonly string[];
  readonly truncated: boolean;
}> {
  const deadline = Date.now() + timeoutMs;
  const isIgnored = profile.respectGitignore
    ? await loadRootGitignoreMatcher(canonicalRoot)
    : () => false;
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
        if (!profile.includeHidden && name.startsWith('.')) continue;
        const relChild = relDir ? `${relDir}/${name}` : name;

        let isDir = dirent.isDirectory();
        let isFile = dirent.isFile();
        const isSymlink = dirent.isSymbolicLink();
        if (isSymlink) {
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
          if (profile.isExcluded(relChild, true)) continue;
          try {
            const st = await lstat(join(absDir, name));
            const inodeKey = `${st.dev}:${st.ino}`;
            if (visitedInodes.has(inodeKey)) continue;
            visitedInodes.add(inodeKey);
          } catch {
            continue;
          }
        } else if (profile.isExcluded(relChild, false)) {
          continue;
        }

        if (isSymlink && profile.isExcluded(relChild, isDir)) continue;

        if (isDir) {
          if (isIgnored(relChild, true)) {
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
    return isRealpathWithinRoot(real, canonicalRoot);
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
  let userInvocable = true;

  const normalized = headerText.replace(/^\uFEFF/, '');
  if (normalized.startsWith('---\n') || normalized.startsWith('---\r\n')) {
    const endMatch = /\r?\n---(?:\r?\n|$)/.exec(normalized.slice(3));
    const fmBody = endMatch ? normalized.slice(4, 3 + endMatch.index) : normalized.slice(4, 2048);
    const lines = fmBody.split(/\r?\n/);
    let collectingDescriptionBlock = false;
    const blockDescLines: string[] = [];

    for (const rawLine of lines) {
      if (collectingDescriptionBlock) {
        if (/^[ \t]+/.test(rawLine)) {
          const trimmed = rawLine.trim();
          if (trimmed) blockDescLines.push(trimmed);
          continue;
        }
        if (rawLine.trim() === '') {
          continue;
        }
        collectingDescriptionBlock = false;
      }

      const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(rawLine.trim());
      if (!m) continue;
      const key = m[1]!.toLowerCase();
      const rawVal = m[2]!.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
      if (key === 'name' && rawVal) {
        name = rawVal;
      } else if (key === 'description') {
        if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
          collectingDescriptionBlock = true;
        } else if (rawVal) {
          description = rawVal;
        }
      } else if (key === 'user-invocable' || key === 'user_invocable') {
        if (rawVal.toLowerCase() === 'false') {
          userInvocable = false;
        }
      }
    }

    if (!description && blockDescLines.length > 0) {
      description = blockDescLines.join(' ');
    }
  }

  if (!userInvocable) {
    return null;
  }

  const sanitizedName = name.trim().replace(/^\/+/, '');
  if (!sanitizedName || !/^[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)*$/.test(sanitizedName)) {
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
    {
      readonly expiresAt: number;
      readonly staleUntil: number;
      readonly skills: readonly DiscoveredSkillRecord[];
      readonly truncated: boolean;
    }
  >();
  private readonly inFlightSkillScan = new Map<
    string,
    Promise<{ readonly skills: readonly DiscoveredSkillRecord[]; readonly truncated: boolean }>
  >();
  private readonly rootGeneration = new Map<string, number>();
  private readonly skillSemaphore = new AsyncSemaphore(SKILL_SCAN_MAX_CONCURRENCY);

  constructor(private readonly options: WorkspaceDiscoveryOptions = {}) {}

  private getRootGeneration(canonicalRoot: string): number {
    return this.rootGeneration.get(canonicalRoot) ?? 0;
  }

  invalidateFiles(canonicalRoot: string): void {
    this.rootGeneration.set(canonicalRoot, this.getRootGeneration(canonicalRoot) + 1);
    const prefix = `${canonicalRoot}\0`;
    for (const key of Array.from(this.fileCache.keys())) {
      if (key.startsWith(prefix)) {
        this.fileCache.delete(key);
      }
    }
    for (const key of Array.from(this.inFlightFileIndex.keys())) {
      if (key.startsWith(prefix)) {
        this.inFlightFileIndex.delete(key);
      }
    }
  }

  invalidateSkills(canonicalRoot: string): void {
    const wsSuffix = `:${canonicalRoot}`;
    for (const key of Array.from(this.skillCache.keys())) {
      if (key.startsWith('ws:') && key.endsWith(wsSuffix)) {
        this.skillCache.delete(key);
      }
    }
    for (const key of Array.from(this.inFlightSkillScan.keys())) {
      if (key.startsWith('ws:') && key.endsWith(wsSuffix)) {
        this.inFlightSkillScan.delete(key);
      }
    }
  }

  invalidateRoot(canonicalRoot: string): void {
    this.invalidateFiles(canonicalRoot);
    this.invalidateSkills(canonicalRoot);
  }

  private async buildFileIndex(
    canonicalRoot: string,
    profile: NormalizedSearchProfile,
  ): Promise<IndexedWorkspaceRoot> {
    const genAtStart = this.getRootGeneration(canonicalRoot);
    let files: readonly string[] | undefined;
    let explicitDirs: readonly string[] = [];
    let truncated = false;

    if (!this.options.disableExternalCli) {
      const rgArgs: string[] = ['--files', '--no-require-git', '-0', '--color=never'];
      if (profile.includeHidden) {
        rgArgs.push('--hidden');
      }
      if (!profile.respectGitignore) {
        rgArgs.push('--no-ignore');
      }
      for (const rule of profile.excludeRules) {
        if (rule.includes('/')) {
          rgArgs.push('-g', `!${rule}`, '-g', `!${rule}/**`);
        } else if (DEFAULT_EXCLUDED_DIR_NAMES.has(rule)) {
          rgArgs.push('-g', `!${rule}/`, '-g', `!**/${rule}/`);
        } else {
          rgArgs.push('-g', `!${rule}`, '-g', `!**/${rule}`, '-g', `!**/${rule}/**`);
        }
      }

      const rgRes = await execFileListCommand(
        'rg',
        rgArgs,
        canonicalRoot,
        FILE_INDEX_TIMEOUT_MS,
        '\0',
        profile,
        false,
      );
      if (rgRes) {
        files = rgRes.files;
        truncated = rgRes.truncated;
      } else if (!profile.isCustom) {
        // Middle `git ls-files` fallback is only valid for the default gitignore-respecting profile.
        const gitRes = await execFileListCommand(
          'git',
          ['ls-files', '-co', '--exclude-standard', '-z'],
          canonicalRoot,
          FILE_INDEX_TIMEOUT_MS,
          '\0',
          profile,
          true,
        );
        if (gitRes) {
          files = gitRes.files;
          truncated = gitRes.truncated;
        }
      }
    }

    if (!files) {
      const bfs = await scanFilesFallbackBfs(canonicalRoot, FILE_INDEX_TIMEOUT_MS, profile);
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

    const cacheKey = `${canonicalRoot}\0${profile.profileKey}`;
    if (this.getRootGeneration(canonicalRoot) === genAtStart) {
      this.fileCache.delete(cacheKey);
      while (this.fileCache.size >= FILE_INDEX_CACHE_MAX_ROOTS) {
        const oldest = this.fileCache.keys().next().value;
        if (!oldest) break;
        this.fileCache.delete(oldest);
      }
      this.fileCache.set(cacheKey, entry);
    }
    return entry;
  }

  private getOrIndexFiles(
    canonicalRoot: string,
    profile: NormalizedSearchProfile,
  ): Promise<IndexedWorkspaceRoot> {
    const cacheKey = `${canonicalRoot}\0${profile.profileKey}`;
    const now = Date.now();
    const cached = this.fileCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      // Refresh LRU position
      this.fileCache.delete(cacheKey);
      this.fileCache.set(cacheKey, cached);
      return Promise.resolve(cached);
    }
    const existing = this.inFlightFileIndex.get(cacheKey);
    if (existing) return existing;

    const promise = this.buildFileIndex(canonicalRoot, profile).finally(() => {
      if (this.inFlightFileIndex.get(cacheKey) === promise) {
        this.inFlightFileIndex.delete(cacheKey);
      }
    });
    this.inFlightFileIndex.set(cacheKey, promise);
    return promise;
  }

  async searchFiles(
    canonicalRoot: string,
    rawQuery: string,
    limit = 24,
    searchOptions?: WorkspaceFileSearchOptions & { readonly maxLimit?: number },
  ): Promise<{
    readonly items: readonly WorkspaceFileSearchItem[];
    readonly truncated: boolean;
    readonly indexTruncated: boolean;
  }> {
    if (isFilesystemRootPath(canonicalRoot)) {
      return { items: [], truncated: false, indexTruncated: false };
    }
    const profile = normalizeSearchProfile(searchOptions);
    const maxCap = Math.max(1, Math.min(200, Math.floor(searchOptions?.maxLimit ?? 48)));
    const safeLimit = Math.max(1, Math.min(maxCap, Math.floor(limit)));
    const indexed = await this.getOrIndexFiles(canonicalRoot, profile);
    const normalizedQuery = rawQuery.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    const isDrilldown = normalizedQuery.endsWith('/') || normalizedQuery.length === 0;

    // Also include immediate empty subdirectories when drilling down into an existing folder prefix
    const extraDrilldownDirs: string[] = [];
    let drilldownTruncated = false;
    const MAX_DRILLDOWN_DIRS = 128;
    const MAX_DRILLDOWN_RAW_SCAN = 2_048;
    if (isDrilldown) {
      const subRel = normalizedQuery.replace(/\/+$/, '');
      const targetDir = subRel ? join(canonicalRoot, ...subRel.split('/')) : canonicalRoot;
      try {
        const realDir = await realpath(targetDir);
        if (isRealpathWithinRoot(realDir, canonicalRoot)) {
          const isIgnored = profile.respectGitignore
            ? await loadRootGitignoreMatcher(canonicalRoot)
            : () => false;
          const dh = await opendir(realDir);
          let rawScanned = 0;
          try {
            for await (const d of dh) {
              if (!d.name || d.name === '.' || d.name === '..') continue;
              rawScanned += 1;
              if (rawScanned > MAX_DRILLDOWN_RAW_SCAN) {
                drilldownTruncated = true;
                break;
              }
              if (!profile.includeHidden && d.name.startsWith('.')) continue;
              const relPath = subRel ? `${subRel}/${d.name}` : d.name;
              if (d.isDirectory()) {
                if (profile.isExcluded(relPath, true) || isIgnored(relPath, true)) continue;
                if (extraDrilldownDirs.length >= MAX_DRILLDOWN_DIRS) {
                  drilldownTruncated = true;
                  break;
                }
                extraDrilldownDirs.push(relPath);
              } else if (d.isSymbolicLink()) {
                try {
                  const realSub = await realpath(join(realDir, d.name));
                  if (
                    isRealpathWithinRoot(realSub, canonicalRoot) &&
                    (await lstat(realSub)).isDirectory() &&
                    !profile.isExcluded(relPath, true) &&
                    !isIgnored(relPath, true)
                  ) {
                    if (extraDrilldownDirs.length >= MAX_DRILLDOWN_DIRS) {
                      drilldownTruncated = true;
                      break;
                    }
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
    let totalMatchedCount = 0;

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
      totalMatchedCount += 1;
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
    let droppedUnverified = 0;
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
        } else {
          droppedUnverified += 1;
        }
      }
    }

    const validRemaining = Math.max(0, totalMatchedCount - droppedUnverified);
    return {
      items: verified,
      truncated: indexed.truncated || drilldownTruncated || verified.length < validRemaining,
      indexTruncated: indexed.truncated,
    };
  }

  private async scanSingleSkillsBase(
    containmentRoot: string | null,
    skillsBaseDir: string,
    scope: 'workspace' | 'user',
    sourceSubpath: string,
    allowDirectSymlinkTargets: boolean,
    deadlineMs: number,
  ): Promise<{ readonly skills: readonly DiscoveredSkillRecord[]; readonly truncated: boolean }> {
    if (Date.now() >= deadlineMs) {
      return { skills: [], truncated: true };
    }
    let realBase: string;
    try {
      realBase = await realpath(skillsBaseDir);
    } catch {
      return { skills: [], truncated: false };
    }
    if (
      containmentRoot !== null &&
      !allowDirectSymlinkTargets &&
      !isRealpathWithinRoot(realBase, containmentRoot)
    ) {
      return { skills: [], truncated: false };
    }
    const baseOutsideContainment =
      containmentRoot !== null && !isRealpathWithinRoot(realBase, containmentRoot);

    const isExpectedSkillFilename = (resolvedPath: string): boolean => {
      const leaf = basename(resolvedPath);
      return process.platform === 'win32' ? leaf.toLowerCase() === 'skill.md' : leaf === 'SKILL.md';
    };

    return this.skillSemaphore.run(async () => {
      const MAX_NESTED_DEPTH = baseOutsideContainment ? 0 : 4;
      const skills: DiscoveredSkillRecord[] = [];
      const visitedDirs = new Set<string>();
      let inspectedDirs = 0;
      let truncated = false;

      const tryReadSkillMd = async (
        dirPath: string,
        fallbackDirName: string,
      ): Promise<{ readonly found: boolean; readonly skill?: DiscoveredSkillRecord }> => {
        if (Date.now() >= deadlineMs) {
          truncated = true;
          return { found: false };
        }
        const skillMdCandidate = join(dirPath, 'SKILL.md');
        const enforceContainment = containmentRoot !== null && !allowDirectSymlinkTargets;
        let fh;
        try {
          const realSkillMd = await realpath(skillMdCandidate);
          if (enforceContainment && !isRealpathWithinRoot(realSkillMd, containmentRoot)) {
            return { found: false };
          }
          if (!isExpectedSkillFilename(realSkillMd)) {
            return { found: false };
          }
          // Stat BEFORE opening so a crafted FIFO or device node never blocks open() inside the semaphore.
          const preStat = await stat(realSkillMd);
          if (!preStat.isFile()) return { found: false };
          fh = await open(realSkillMd, 'r');
          const st = await fh.stat();
          if (!st.isFile()) return { found: false };
          const buf = Buffer.allocUnsafe(SKILL_HEADER_MAX_BYTES);
          const { bytesRead } = await fh.read(buf, 0, SKILL_HEADER_MAX_BYTES, 0);
          if (bytesRead <= 0) return { found: true };
          const headerText = buf.subarray(0, bytesRead).toString('utf8');
          const parsed = parseSkillFrontmatterHeader(headerText, fallbackDirName);
          if (parsed) {
            return {
              found: true,
              skill: {
                name: parsed.name,
                ...(parsed.description ? { description: parsed.description } : {}),
                scope,
                skillFilePath: realSkillMd,
                skillDirPath: dirname(realSkillMd),
                sourceSubpath,
              },
            };
          }
          return { found: true };
        } catch {
          return { found: false };
        } finally {
          await fh?.close().catch(() => {});
        }
      };

      const visitDir = async (dirPath: string, depth: number): Promise<void> => {
        if (depth > MAX_NESTED_DEPTH) return;
        if (Date.now() >= deadlineMs) {
          truncated = true;
          return;
        }
        if (inspectedDirs >= SKILL_SCAN_MAX_DIRS_PER_ROOT) {
          truncated = true;
          return;
        }
        let realDir: string;
        try {
          realDir = depth === 0 ? dirPath : await realpath(dirPath);
        } catch {
          return;
        }
        if (
          containmentRoot !== null &&
          !allowDirectSymlinkTargets &&
          !isRealpathWithinRoot(realDir, containmentRoot)
        ) {
          return;
        }
        const visitKey = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
        if (visitedDirs.has(visitKey)) return;
        visitedDirs.add(visitKey);

        let dh;
        try {
          dh = await opendir(realDir);
        } catch {
          return;
        }

        const remainingQuota = SKILL_SCAN_MAX_DIRS_PER_ROOT - inspectedDirs;
        if (remainingQuota <= 0) {
          truncated = true;
          await dh.close().catch(() => {});
          return;
        }

        const childEntries: Array<{ readonly name: string; readonly isSymlink: boolean }> = [];
        try {
          for await (const dirent of dh) {
            if (Date.now() >= deadlineMs) {
              truncated = true;
              break;
            }
            if (!dirent.name || dirent.name.startsWith('.') || dirent.name === 'node_modules') {
              continue;
            }
            const isSymlink = dirent.isSymbolicLink();
            if (!dirent.isDirectory() && !isSymlink) continue;
            if (childEntries.length >= remainingQuota) {
              truncated = true;
              break;
            }
            childEntries.push({ name: dirent.name, isSymlink });
          }
        } finally {
          await dh.close().catch(() => {});
        }

        childEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        inspectedDirs += childEntries.length;

        const subdirsToRecurse: string[] = [];
        for (let offset = 0; offset < childEntries.length; offset += SKILL_SCAN_CHILD_BATCH_SIZE) {
          if (Date.now() >= deadlineMs) {
            truncated = true;
            break;
          }
          const batch = childEntries.slice(offset, offset + SKILL_SCAN_CHILD_BATCH_SIZE);
          const results = await Promise.all(
            batch.map(async (child) => {
              const childPath = join(realDir, child.name);
              const readRes = await tryReadSkillMd(childPath, basename(child.name));
              if (readRes.found || depth >= MAX_NESTED_DEPTH) {
                return { skill: readRes.skill, recurseDir: undefined as string | undefined };
              }
              if (!child.isSymlink) {
                // Direct real directory inside `realDir` (already contained within `realBase`): skip redundant realpath().
                return { skill: undefined, recurseDir: childPath };
              }
              // Only recurse into symlink subdirectories that remain within `realBase` so an
              // external symlink exposes only its own SKILL.md and never drags an unrelated tree
              // into our scan budget.
              try {
                const realChild = await realpath(childPath);
                if (isRealpathWithinRoot(realChild, realBase)) {
                  return { skill: undefined, recurseDir: realChild };
                }
              } catch {}
              return { skill: undefined, recurseDir: undefined };
            }),
          );
          for (const r of results) {
            if (r.skill) skills.push(r.skill);
            if (r.recurseDir) subdirsToRecurse.push(r.recurseDir);
          }
        }

        for (const subDir of subdirsToRecurse) {
          if (Date.now() >= deadlineMs || inspectedDirs >= SKILL_SCAN_MAX_DIRS_PER_ROOT) {
            truncated = true;
            break;
          }
          await visitDir(subDir, depth + 1);
        }
      };

      await visitDir(realBase, 0);
      return { skills, truncated };
    });
  }

  private getOrScanSkillsRoot(
    cacheKey: string,
    scanFn: () => Promise<{
      readonly skills: readonly DiscoveredSkillRecord[];
      readonly truncated: boolean;
    }>,
    canonicalRoot?: string,
  ): Promise<{ readonly skills: readonly DiscoveredSkillRecord[]; readonly truncated: boolean }> {
    const now = Date.now();
    const cached = this.skillCache.get(cacheKey);
    const launchRefresh = (): Promise<{
      readonly skills: readonly DiscoveredSkillRecord[];
      readonly truncated: boolean;
    }> => {
      const existing = this.inFlightSkillScan.get(cacheKey);
      if (existing) return existing;
      const genAtStart =
        canonicalRoot !== undefined ? this.getRootGeneration(canonicalRoot) : undefined;
      const promise = scanFn()
        .then((res) => {
          if (
            canonicalRoot === undefined ||
            this.getRootGeneration(canonicalRoot) === genAtStart
          ) {
            const finishedAt = Date.now();
            this.skillCache.delete(cacheKey);
            while (this.skillCache.size >= SKILL_CACHE_MAX_ROOTS) {
              const oldest = this.skillCache.keys().next().value;
              if (!oldest) break;
              this.skillCache.delete(oldest);
            }
            this.skillCache.set(cacheKey, {
              expiresAt: finishedAt + SKILL_CACHE_TTL_MS,
              staleUntil: finishedAt + SKILL_CACHE_STALE_TTL_MS,
              skills: res.skills,
              truncated: res.truncated,
            });
          }
          return res;
        })
        .finally(() => {
          if (this.inFlightSkillScan.get(cacheKey) === promise) {
            this.inFlightSkillScan.delete(cacheKey);
          }
        });
      this.inFlightSkillScan.set(cacheKey, promise);
      return promise;
    };

    if (cached && cached.expiresAt > now) {
      return Promise.resolve({ skills: cached.skills, truncated: cached.truncated });
    }
    if (cached && cached.staleUntil > now) {
      // Stale-while-revalidate: serve immediately (<1ms) and refresh silently in background.
      void launchRefresh().catch(() => {});
      return Promise.resolve({ skills: cached.skills, truncated: cached.truncated });
    }
    return launchRefresh();
  }

  private async scanAndMergeSkillRoots(
    candidates: readonly SkillRootCandidate[],
    scope: 'workspace' | 'user',
    containmentRoot: string | null,
    allowDirectSymlinkTargets: boolean,
  ): Promise<{ readonly skills: readonly DiscoveredSkillRecord[]; readonly truncated: boolean }> {
    const deadlineMs = Date.now() + SKILL_SCAN_TIMEOUT_MS;
    const collected: DiscoveredSkillRecord[] = [];
    const localSeen = new Set<string>();
    let anyTrunc = false;
    const results = await Promise.all(
      candidates.map((cand) =>
        this.scanSingleSkillsBase(
          containmentRoot,
          cand.dirPath,
          scope,
          cand.sourceSubpath,
          allowDirectSymlinkTargets,
          deadlineMs,
        ),
      ),
    );
    for (const res of results) {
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

  async listSkillRecords(params: {
    readonly canonicalWorkspaceRoot?: string;
    readonly includeUserSkills: boolean;
    readonly allowExternalWorkspaceSkillSymlinks?: boolean;
    readonly agentId?: string;
    readonly callerEnv?: Readonly<Record<string, string | undefined>>;
    readonly query?: string;
  }): Promise<{ readonly skills: readonly DiscoveredSkillRecord[]; readonly truncated: boolean }> {
    const {
      canonicalWorkspaceRoot,
      includeUserSkills,
      allowExternalWorkspaceSkillSymlinks,
      agentId,
      callerEnv,
      query,
    } = params;
    const bucket = normalizeSkillAgentBucket(agentId);
    const merged: DiscoveredSkillRecord[] = [];
    const seen = new Set<string>();
    let truncated = false;

    const appendDeduped = (res: {
      readonly skills: readonly DiscoveredSkillRecord[];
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

    // Scan workspace and user roots in parallel so DrvFs latency does not stack sequentially.
    const wsPromise =
      canonicalWorkspaceRoot && !isFilesystemRootPath(canonicalWorkspaceRoot)
        ? (() => {
            const wsCandidates: SkillRootCandidate[] = WORKSPACE_SKILL_SUBPATHS_BY_AGENT[
              bucket
            ].map((sub) => ({
              dirPath: join(canonicalWorkspaceRoot, ...sub),
              sourceSubpath: sub.join('/'),
            }));
            // Explicit capability flag: only trusted callers opt into direct symlinked workspace
            // skill roots/directories (exposing direct `SKILL.md` without recursing outside base).
            const allowDirectWsSymlinks = allowExternalWorkspaceSkillSymlinks ?? false;
            const modeTag = allowDirectWsSymlinks ? 'linked' : 'strict';
            return this.getOrScanSkillsRoot(
              `ws:${modeTag}:${bucket}:${canonicalWorkspaceRoot}`,
              () =>
                this.scanAndMergeSkillRoots(
                  wsCandidates,
                  'workspace',
                  canonicalWorkspaceRoot,
                  allowDirectWsSymlinks,
                ),
              canonicalWorkspaceRoot,
            );
          })()
        : Promise.resolve(null);

    const userPromise = includeUserSkills
      ? (async () => {
          const home = resolveCallerHomeDir(callerEnv);
          let realHome: string | undefined;
          try {
            realHome = await realpath(home);
          } catch {
            realHome = undefined;
          }
          if (!realHome || isFilesystemRootPath(realHome)) return null;
          const userCandidates = buildUserSkillRootCandidates(realHome, bucket, callerEnv);
          const envSig = [
            getEnvCaseInsensitive(callerEnv, 'CODEX_HOME')?.trim() ?? '',
            getEnvCaseInsensitive(callerEnv, 'DSH_HOME')?.trim() ?? '',
            getEnvCaseInsensitive(callerEnv, 'XDG_CONFIG_HOME')?.trim() ?? '',
          ].join('\0');
          return this.getOrScanSkillsRoot(`user:${bucket}:${realHome}:${envSig}`, () =>
            this.scanAndMergeSkillRoots(userCandidates, 'user', null, true),
          );
        })()
      : Promise.resolve(null);

    const [wsRes, userRes] = await Promise.all([wsPromise, userPromise]);
    if (wsRes) appendDeduped(wsRes);
    if (userRes) appendDeduped(userRes);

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

  async listSkills(params: {
    readonly canonicalWorkspaceRoot?: string;
    readonly includeUserSkills: boolean;
    readonly allowExternalWorkspaceSkillSymlinks?: boolean;
    readonly agentId?: string;
    readonly callerEnv?: Readonly<Record<string, string | undefined>>;
    readonly query?: string;
  }): Promise<{ readonly skills: readonly SlashSkillItem[]; readonly truncated: boolean }> {
    const res = await this.listSkillRecords(params);
    return {
      skills: res.skills.map(({ name, description, scope }) => ({
        name,
        ...(description ? { description } : {}),
        scope,
      })),
      truncated: res.truncated,
    };
  }

  async readSkillBodyForInvocation(params: {
    readonly skill: DiscoveredSkillRecord;
    readonly canonicalWorkspaceRoot?: string;
    readonly allowExternalWorkspaceSkillSymlinks?: boolean;
    readonly maxBytes?: number;
  }): Promise<{ readonly body: string; readonly truncated: boolean } | null> {
    const {
      skill,
      canonicalWorkspaceRoot,
      allowExternalWorkspaceSkillSymlinks = false,
      maxBytes = SKILL_BODY_MAX_BYTES,
    } = params;
    let realPath: string;
    try {
      realPath = await realpath(skill.skillFilePath);
    } catch {
      return null;
    }
    const leaf = basename(realPath);
    if (process.platform === 'win32' ? leaf.toLowerCase() !== 'skill.md' : leaf !== 'SKILL.md') {
      return null;
    }
    if (skill.scope === 'workspace' && !allowExternalWorkspaceSkillSymlinks) {
      if (!canonicalWorkspaceRoot || !isRealpathWithinRoot(realPath, canonicalWorkspaceRoot)) {
        return null;
      }
    }
    let fh;
    try {
      const preStat = await stat(realPath);
      if (!preStat.isFile()) return null;
      fh = await open(realPath, 'r');
      const st = await fh.stat();
      if (!st.isFile()) return null;
      const readLimit = Math.max(1, maxBytes) + 1;
      const buf = Buffer.allocUnsafe(readLimit);
      let total = 0;
      while (total < readLimit) {
        const { bytesRead } = await fh.read(buf, total, readLimit - total, total);
        if (bytesRead <= 0) break;
        total += bytesRead;
      }
      const truncated = total > maxBytes;
      let sliceLen = truncated ? maxBytes : total;
      if (truncated && sliceLen > 0) {
        // Back off incomplete trailing multi-byte UTF-8 sequence so truncation never emits U+FFFD.
        let idx = sliceLen - 1;
        let cont = 0;
        while (idx >= 0 && cont < 3 && (buf[idx]! & 0xc0) === 0x80) {
          cont += 1;
          idx -= 1;
        }
        if (idx >= 0) {
          const lead = buf[idx]!;
          const expected =
            (lead & 0x80) === 0x00
              ? 1
              : (lead & 0xe0) === 0xc0
                ? 2
                : (lead & 0xf0) === 0xe0
                  ? 3
                  : (lead & 0xf8) === 0xf0
                    ? 4
                    : 1;
          if (sliceLen - idx < expected && idx > 0) {
            sliceLen = idx;
          }
        }
      }
      const rawText = buf.subarray(0, sliceLen).toString('utf8');
      const body = stripSkillFrontmatter(rawText);
      return { body, truncated };
    } catch {
      return null;
    } finally {
      await fh?.close().catch(() => {});
    }
  }
}

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, parse as parsePath, resolve, sep } from 'node:path';
import { resolveCallerHomeDir } from '@hagency/harness-core';
import type {
  DirectoryBreadcrumb,
  DirectoryEntrySummary,
  ListHostDirectoryResult,
  RegisteredWorkspaceRecord,
} from '../types.js';
import { writePrivateFileAtomicSync } from './atomic-file.js';
import { resolveCanonicalWslWorkspaceCase } from './runtime-env-cache.js';

export const MAX_LISTED_DIRECTORIES = 500;
export const MAX_REGISTERED_WORKSPACES = 128;

const WINDOWS_RESERVED_BASENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export class HostDirectoryError extends Error {
  readonly code:
    | 'DIR_NOT_FOUND'
    | 'DIR_NOT_DIRECTORY'
    | 'DIR_PERMISSION_DENIED'
    | 'DIR_INVALID_NAME'
    | 'DIR_ALREADY_EXISTS'
    | 'DIR_SYMLINK_CONFLICT';

  constructor(code: HostDirectoryError['code'], message: string) {
    super(message);
    this.name = 'HostDirectoryError';
    this.code = code;
  }
}

export function expandTildePath(
  rawPath: string | undefined,
  callerEnv?: Readonly<Record<string, string | undefined>>,
): string {
  const home = resolveCallerHomeDir(callerEnv);
  const trimmed = rawPath?.trim() ?? '';
  if (!trimmed || trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(home, trimmed.slice(2));
  }
  return trimmed;
}

export function canonicalizeExistingDirectory(
  rawPath: string | undefined,
  callerEnv?: Readonly<Record<string, string | undefined>>,
): string {
  const expanded = expandTildePath(rawPath, callerEnv);
  if (!isAbsolute(expanded)) {
    throw new HostDirectoryError(
      'DIR_INVALID_NAME',
      `Directory path "${expanded}" must be an absolute path.`,
    );
  }
  const abs = resolve(expanded);
  let st;
  try {
    st = statSync(abs);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new HostDirectoryError('DIR_NOT_FOUND', `Directory does not exist: ${abs}`);
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new HostDirectoryError('DIR_PERMISSION_DENIED', `Permission denied reading: ${abs}`);
    }
    throw new HostDirectoryError('DIR_NOT_FOUND', `Cannot access directory: ${abs}`);
  }
  if (!st.isDirectory()) {
    throw new HostDirectoryError('DIR_NOT_DIRECTORY', `Path is not a directory: ${abs}`);
  }
  try {
    return realpathSync.native(abs);
  } catch {
    return realpathSync(abs);
  }
}

export function buildDirectoryBreadcrumbs(absPath: string): readonly DirectoryBreadcrumb[] {
  const parsed = parsePath(absPath);
  const rootPath = parsed.root || sep;
  const rootLabel = rootPath === '/' ? '/' : rootPath.replace(/[\\/]+$/, '');
  const crumbs: DirectoryBreadcrumb[] = [{ label: rootLabel, path: rootPath }];

  const rest = absPath.slice(parsed.root.length);
  if (!rest) return crumbs;
  const parts = rest.split(/[\\/]+/).filter(Boolean);
  let acc = rootPath;
  for (const part of parts) {
    acc = join(acc, part);
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

function listWindowsDriveRoots(): readonly DirectoryEntrySummary[] {
  const drives: DirectoryEntrySummary[] = [];
  for (let code = 65; code <= 90; code += 1) {
    const letter = String.fromCharCode(code);
    const drive = `${letter}:\\`;
    try {
      if (existsSync(drive)) {
        drives.push({ name: `${letter}:`, path: drive, hidden: false });
      }
    } catch {
      // Ignore inaccessible unmounted drive letters
    }
  }
  return drives;
}

/**
 * Pure read-only host directory browser (`<= 500` sorted directories).
 * Lazily stops reading directory entries at `MAX_LISTED_DIRECTORIES + 1` to avoid
 * expensive full-directory scans on huge directories.
 */
export function listHostDirectory(options: {
  readonly path?: string;
  readonly showHidden?: boolean;
  readonly callerEnv?: Readonly<Record<string, string | undefined>>;
}): ListHostDirectoryResult {
  const home = resolveCallerHomeDir(options.callerEnv);
  if (process.platform === 'win32' && options.path?.trim() === '__drives__') {
    return {
      path: '__drives__',
      home,
      crumbs: [{ label: 'Drives', path: '__drives__' }],
      entries: listWindowsDriveRoots(),
      truncated: false,
    };
  }

  const canonicalPath = canonicalizeExistingDirectory(options.path ?? home, options.callerEnv);
  const showHidden = Boolean(options.showHidden);
  const parsed = parsePath(canonicalPath);
  const parentPath =
    canonicalPath !== parsed.root
      ? dirname(canonicalPath)
      : process.platform === 'win32'
        ? '__drives__'
        : undefined;

  const collected: DirectoryEntrySummary[] = [];
  let truncated = false;

  let dirHandle;
  try {
    dirHandle = opendirSync(canonicalPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EACCES' || code === 'EPERM') {
      throw new HostDirectoryError(
        'DIR_PERMISSION_DENIED',
        `Permission denied listing: ${canonicalPath}`,
      );
    }
    throw new HostDirectoryError('DIR_NOT_FOUND', `Unable to read directory: ${canonicalPath}`);
  }

  try {
    let dirent = dirHandle.readSync();
    while (dirent !== null) {
      const name = dirent.name;
      if (name && name !== '.' && name !== '..') {
        const hidden = name.startsWith('.');
        if (showHidden || !hidden) {
          const fullChild = join(canonicalPath, name);
          let isDir = dirent.isDirectory();
          if (!isDir && dirent.isSymbolicLink()) {
            try {
              isDir = statSync(fullChild).isDirectory();
            } catch {
              isDir = false;
            }
          }
          if (isDir) {
            if (collected.length >= MAX_LISTED_DIRECTORIES) {
              truncated = true;
              break;
            }
            collected.push({ name, path: fullChild, hidden });
          }
        }
      }
      dirent = dirHandle.readSync();
    }
  } finally {
    try {
      dirHandle.closeSync();
    } catch (err) {
      void err;
    }
  }

  collected.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  return {
    path: canonicalPath,
    ...(parentPath ? { parentPath } : {}),
    home,
    crumbs: buildDirectoryBreadcrumbs(canonicalPath),
    entries: collected,
    truncated,
  };
}

export function validateSingleChildFolderName(rawName: string): string {
  const name = rawName.trim();
  if (!name || name.length > 255) {
    throw new HostDirectoryError('DIR_INVALID_NAME', 'Folder name must be 1–255 characters.');
  }
  if (name === '.' || name === '..') {
    throw new HostDirectoryError('DIR_INVALID_NAME', 'Folder name cannot be "." or "..".');
  }
  if (/[/\\\0-\x1f<>:"|?*]/.test(name)) {
    throw new HostDirectoryError(
      'DIR_INVALID_NAME',
      'Folder name contains invalid path or control characters.',
    );
  }
  if (/[. ]$/.test(rawName)) {
    throw new HostDirectoryError(
      'DIR_INVALID_NAME',
      'Folder name cannot end with a space or period.',
    );
  }
  if (WINDOWS_RESERVED_BASENAME_RE.test(name)) {
    throw new HostDirectoryError(
      'DIR_INVALID_NAME',
      `"${name}" is a reserved operating-system device name.`,
    );
  }
  return name;
}

/**
 * Explicit single-child directory creation under an existing real parent directory.
 * Re-verifies `lstat` after `mkdirSync` to close symlink TOCTOU races without auto-registering.
 */
export function createHostDirectory(options: {
  readonly parentPath: string;
  readonly name: string;
  readonly callerEnv?: Readonly<Record<string, string | undefined>>;
}): { readonly path: string; readonly name: string } {
  const realParent = canonicalizeExistingDirectory(options.parentPath, options.callerEnv);
  const validName = validateSingleChildFolderName(options.name);
  const targetPath = join(realParent, validName);

  const preExisting = lstatSync(targetPath, { throwIfNoEntry: false });
  if (preExisting) {
    throw new HostDirectoryError(
      'DIR_ALREADY_EXISTS',
      `A file or folder named "${validName}" already exists in ${realParent}.`,
    );
  }

  try {
    mkdirSync(targetPath, { recursive: false, mode: 0o755 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      throw new HostDirectoryError(
        'DIR_ALREADY_EXISTS',
        `Folder "${validName}" already exists.`,
      );
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new HostDirectoryError(
        'DIR_PERMISSION_DENIED',
        `Permission denied creating folder in ${realParent}.`,
      );
    }
    throw new HostDirectoryError(
      'DIR_INVALID_NAME',
      `Failed to create folder "${validName}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const createdStat = lstatSync(targetPath, { throwIfNoEntry: false });
  if (!createdStat || createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
    throw new HostDirectoryError(
      'DIR_SYMLINK_CONFLICT',
      `Created path "${targetPath}" failed post-creation directory verification.`,
    );
  }
  const canonicalChild = (() => {
    try {
      return realpathSync.native(targetPath);
    } catch {
      return realpathSync(targetPath);
    }
  })();
  if (dirname(canonicalChild) !== realParent) {
    throw new HostDirectoryError(
      'DIR_SYMLINK_CONFLICT',
      `Created folder escaped parent directory ${realParent}.`,
    );
  }

  return { path: canonicalChild, name: basename(canonicalChild) };
}

interface PersistedWorkspaceRegistryDoc {
  readonly schemaVersion: 1;
  readonly workspaces: readonly RegisteredWorkspaceRecord[];
}

export function normalizeWorkspaceIdentityKey(cwd: string): string {
  const trimmed = cwd.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return cwd;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/**
 * Bounded JSON registry (`<pluginDataDir>/workspaces-registry.json`, `<= 128` entries)
 * tracking explicit user workspace registrations and `hidden` (`Hide from list`) preferences.
 * Never creates or deletes directories on disk.
 */
const HOOK_WORKSPACES_CACHE_TTL_MS = 2_000;
const MAX_SCANNED_HOOK_WORKSPACE_FILES = 128;

export class WorkspaceRegistryStore {
  private readonly cacheByFile = new Map<
    string,
    {
      stamp: string;
      map: Map<string, RegisteredWorkspaceRecord>;
    }
  >();
  private readonly hookCwdsCache = new Map<
    string,
    {
      dirMtimeMs: number;
      expiresAt: number;
      cwds: readonly string[];
    }
  >();

  private resolveRegistryFile(pluginDataDir: string): string {
    return join(resolve(pluginDataDir), 'workspaces-registry.json');
  }

  private statStamp(filePath: string): string {
    try {
      const st = statSync(filePath);
      return st.isFile() ? `${st.mtimeMs}:${st.size}` : '0:0';
    } catch {
      return '0:0';
    }
  }

  private loadMap(pluginDataDir: string): Map<string, RegisteredWorkspaceRecord> {
    const filePath = this.resolveRegistryFile(pluginDataDir);
    const stamp = this.statStamp(filePath);
    const cached = this.cacheByFile.get(filePath);
    if (cached && cached.stamp === stamp) return cached.map;

    const map = new Map<string, RegisteredWorkspaceRecord>();
    if (stamp !== '0:0') {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedWorkspaceRegistryDoc>;
        if (parsed && parsed.schemaVersion === 1 && Array.isArray(parsed.workspaces)) {
          for (const rec of parsed.workspaces) {
            if (rec && typeof rec.path === 'string' && isAbsolute(rec.path)) {
              const path = resolveCanonicalWslWorkspaceCase(rec.path);
              const key = normalizeWorkspaceIdentityKey(path);
              const previous = map.get(key);
              if (!previous || previous.updatedAt < rec.updatedAt) map.set(key, { ...rec, path });
            }
          }
        }
      } catch (err) {
        void err;
      }
    }
    if (!this.cacheByFile.has(filePath) && this.cacheByFile.size >= 32) {
      const oldest = this.cacheByFile.keys().next().value;
      if (oldest !== undefined) this.cacheByFile.delete(oldest);
    }
    this.cacheByFile.set(filePath, { stamp, map });
    return map;
  }

  private flushMap(pluginDataDir: string, map: Map<string, RegisteredWorkspaceRecord>): void {
    const filePath = this.resolveRegistryFile(pluginDataDir);
    const sorted = [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    const trimmed = sorted.slice(0, MAX_REGISTERED_WORKSPACES);
    map.clear();
    for (const item of trimmed) {
      map.set(normalizeWorkspaceIdentityKey(item.path), item);
    }

    const payload: PersistedWorkspaceRegistryDoc = {
      schemaVersion: 1,
      workspaces: trimmed,
    };
    writePrivateFileAtomicSync(filePath, `${JSON.stringify(payload)}\n`);
    this.cacheByFile.set(filePath, { stamp: this.statStamp(filePath), map });
  }

  listRecords(pluginDataDir?: string): readonly RegisteredWorkspaceRecord[] {
    if (!pluginDataDir) return [];
    return [...this.loadMap(pluginDataDir).values()];
  }

  registerWorkspace(
    pluginDataDir: string,
    rawPath: string,
    callerEnv?: Readonly<Record<string, string | undefined>>,
    now = Date.now(),
  ): RegisteredWorkspaceRecord {
    // Strictly requires an existing directory on disk — never creates missing folders implicitly!
    const canonicalPath = resolveCanonicalWslWorkspaceCase(
      canonicalizeExistingDirectory(rawPath, callerEnv),
    );
    const map = this.loadMap(pluginDataDir);
    const key = normalizeWorkspaceIdentityKey(canonicalPath);
    const prev = map.get(key);
    const record: RegisteredWorkspaceRecord = {
      path: canonicalPath,
      hidden: false,
      addedAt: prev?.addedAt ?? now,
      updatedAt: now,
    };
    map.set(key, record);
    this.flushMap(pluginDataDir, map);
    return record;
  }

  hideWorkspace(
    pluginDataDir: string,
    rawPath: string,
    callerEnv?: Readonly<Record<string, string | undefined>>,
    now = Date.now(),
  ): RegisteredWorkspaceRecord {
    const expanded = expandTildePath(rawPath, callerEnv);
    if (!isAbsolute(expanded)) {
      throw new HostDirectoryError('DIR_INVALID_NAME', `Workspace path must be absolute: ${rawPath}`);
    }
    let normalizedPath = resolve(expanded);
    try {
      normalizedPath = resolveCanonicalWslWorkspaceCase(realpathSync.native(normalizedPath));
    } catch {
      // Directory may have been removed on disk already; allow hiding its path entry cleanly
    }
    const map = this.loadMap(pluginDataDir);
    const key = normalizeWorkspaceIdentityKey(normalizedPath);
    const prev = map.get(key);
    const record: RegisteredWorkspaceRecord = {
      path: prev?.path ?? normalizedPath,
      hidden: true,
      addedAt: prev?.addedAt ?? now,
      updatedAt: now,
    };
    map.set(key, record);
    this.flushMap(pluginDataDir, map);
    return record;
  }

  listRecentHookWorkspaceCwds(pluginDataDir?: string, now = Date.now()): readonly string[] {
    if (!pluginDataDir) return [];
    const workspacesDir = join(resolve(pluginDataDir), 'workspaces');
    let dirStat: ReturnType<typeof statSync>;
    try {
      dirStat = statSync(workspacesDir);
      if (!dirStat.isDirectory()) return [];
    } catch {
      return [];
    }

    const cached = this.hookCwdsCache.get(workspacesDir);
    if (cached && cached.dirMtimeMs === dirStat.mtimeMs && now < cached.expiresAt) {
      return cached.cwds;
    }

    const items: Array<{ readonly cwd: string; readonly updatedAt: number }> = [];
    try {
      const names = readdirSync(workspacesDir)
        .filter((name) => name.endsWith('.json'))
        .slice(0, MAX_SCANNED_HOOK_WORKSPACE_FILES);
      for (const name of names) {
        try {
          const filePath = join(workspacesDir, name);
          const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
            readonly cwd?: unknown;
            readonly updatedAt?: unknown;
          };
          const recordTs =
            typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
              ? parsed.updatedAt
              : statSync(filePath).mtimeMs;
          if (now - recordTs >= 7 * 24 * 60 * 60_000) {
            continue;
          }
          if (typeof parsed.cwd === 'string' && isAbsolute(parsed.cwd) && existsSync(parsed.cwd)) {
            let real = resolve(parsed.cwd);
            try {
              real = realpathSync.native(real);
            } catch (err) {
              void err;
            }
            items.push({
              cwd: resolveCanonicalWslWorkspaceCase(real),
              updatedAt: recordTs,
            });
          }
        } catch (err) {
          void err;
        }
      }
    } catch (err) {
      void err;
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of items) {
      const k = normalizeWorkspaceIdentityKey(item.cwd);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(item.cwd);
    }
    if (!this.hookCwdsCache.has(workspacesDir) && this.hookCwdsCache.size >= 32) {
      const oldest = this.hookCwdsCache.keys().next().value;
      if (oldest !== undefined) this.hookCwdsCache.delete(oldest);
    }
    this.hookCwdsCache.set(workspacesDir, {
      dirMtimeMs: dirStat.mtimeMs,
      expiresAt: now + HOOK_WORKSPACES_CACHE_TTL_MS,
      cwds: out,
    });
    return out;
  }
}

import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, existsSync } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  opendir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import type {
  CreateWorkspaceEntryResult,
  DeleteWorkspaceEntryResult,
  ListWorkspaceDirectoryResult,
  ReadWorkspaceFileMode,
  ReadWorkspaceFileResult,
  RenameWorkspaceEntryResult,
  RevealWorkspaceEntryResult,
  WorkspaceDirectoryEntry,
  WorkspaceFilePathInfo,
  WorkspaceFileErrorCode,
  WriteWorkspaceFileResult,
} from '../types.js';
import {
  detectHostEnvironment,
  wslToWindowsPath,
  type HostEnvironment,
} from '@hagency/harness-core';
import { isFilesystemRootPath, isRealpathWithinRoot } from './workspace-discovery.js';

export const MAX_WORKSPACE_DIR_SCAN = 10_000;
export const MAX_WORKSPACE_DIR_ENTRIES = 1_000;
export const DEFAULT_TEXT_PAGE_BYTES = 128 * 1024;
export const MAX_TEXT_PAGE_BYTES = 1024 * 1024;
export const MAX_EDITABLE_FILE_BYTES = 1024 * 1024;
export const MAX_BINARY_PREVIEW_BYTES = 4 * 1024 * 1024;
const SYMLINK_RESOLVE_BATCH_SIZE = 16;
const MAX_NESTED_PARENT_SEGMENTS = 128;

const NATURAL_ENTRY_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

export class WorkspaceFileError extends Error {
  readonly code: WorkspaceFileErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: WorkspaceFileErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(`${code}: ${message}`);
    this.name = 'WorkspaceFileError';
    this.code = code;
    if (details) {
      this.details = details;
    }
  }
}

export function formatFileVersion(mtimeMs: number, size: number): string {
  return `${Math.trunc(mtimeMs)}:${size}`;
}

export function toPosixRelPath(relPath: string): string {
  return relPath.split(sep).join('/').replace(/^\/+/, '').replace(/\/+$/, '');
}

export function normalizeWorkspaceRelativePath(raw?: string): string {
  if (raw === undefined) return '';
  if (raw.includes('\0')) {
    throw new WorkspaceFileError('OUTSIDE_WORKSPACE', 'Path contains NUL bytes.');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '.') return '';
  const candidate = raw;
  if (
    isAbsolute(candidate) ||
    candidate.startsWith('/') ||
    candidate.startsWith('\\') ||
    /^[A-Za-z]:/.test(candidate)
  ) {
    throw new WorkspaceFileError(
      'OUTSIDE_WORKSPACE',
      `Workspace path must be relative: "${candidate}".`,
    );
  }
  const segments = candidate.replace(/\\/g, '/').split('/');
  const clean: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      throw new WorkspaceFileError(
        'OUTSIDE_WORKSPACE',
        `Path traversal segment ".." is forbidden: "${candidate}".`,
      );
    }
    clean.push(seg);
  }
  if (clean.length > MAX_NESTED_PARENT_SEGMENTS + 1) {
    throw new WorkspaceFileError(
      'INVALID_NAME',
      `Path nesting exceeds maximum depth (${MAX_NESTED_PARENT_SEGMENTS} parent segments).`,
    );
  }
  return clean.join('/');
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  md: 'text/markdown; charset=utf-8',
  mdx: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  json: 'application/json; charset=utf-8',
  jsonc: 'application/json; charset=utf-8',
  ts: 'text/typescript; charset=utf-8',
  tsx: 'text/typescript; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  jsx: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  avif: 'image/avif',
  bmp: 'image/bmp',
  yaml: 'text/yaml; charset=utf-8',
  yml: 'text/yaml; charset=utf-8',
  toml: 'application/toml; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
};

export function inferMimeTypeFromPath(
  relativePath: string,
  mode: ReadWorkspaceFileMode = 'text',
): string {
  const base = posix.basename(relativePath).toLowerCase();
  const dot = base.lastIndexOf('.');
  const ext = dot >= 0 ? base.slice(dot + 1) : '';
  return (
    MIME_BY_EXT[ext] ??
    (mode === 'bytes' ? 'application/octet-stream' : 'text/plain; charset=utf-8')
  );
}

function mapFsError(err: unknown, contextPath: string): WorkspaceFileError {
  if (err instanceof WorkspaceFileError) return err;
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT') {
    return new WorkspaceFileError('NOT_FOUND', `Path does not exist: ${contextPath}`);
  }
  if (code === 'ENOTDIR') {
    return new WorkspaceFileError('NOT_DIRECTORY', `Not a directory: ${contextPath}`);
  }
  if (code === 'EISDIR') {
    return new WorkspaceFileError('IS_DIRECTORY', `Path is a directory: ${contextPath}`);
  }
  if (code === 'EEXIST') {
    return new WorkspaceFileError(
      'ALREADY_EXISTS',
      `A file or folder already exists at "${contextPath}".`,
    );
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new WorkspaceFileError('PERMISSION_DENIED', `Permission denied: ${contextPath}`);
  }
  return new WorkspaceFileError(
    'IO_ERROR',
    err instanceof Error ? err.message : `Unable to access ${contextPath}`,
    code ? { errno: code } : undefined,
  );
}

export function hasMixedLineEndings(raw: string): boolean {
  const start = raw.startsWith('\uFEFF') ? 1 : 0;
  let hasCrlf = false;
  let hasLoneLf = false;
  for (let i = start; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 13) {
      if (i + 1 < raw.length && raw.charCodeAt(i + 1) === 10) {
        hasCrlf = true;
        i += 1;
        if (hasLoneLf) return true;
      } else {
        return true;
      }
    } else if (code === 10) {
      hasLoneLf = true;
      if (hasCrlf) return true;
    }
  }
  return false;
}

async function readBoundedOpenFileHandle(
  fh: FileHandle,
  maxBytes: number,
  contextRelPath: string,
): Promise<Buffer> {
  const st = await fh.stat();
  if (!st.isFile()) {
    throw new WorkspaceFileError(
      'NOT_REGULAR_FILE',
      `Path is not a regular file: "${contextRelPath}".`,
    );
  }
  if (st.size > maxBytes) {
    throw new WorkspaceFileError(
      'TOO_LARGE',
      `File exceeds ${maxBytes} byte limit.`,
      { size: st.size, limit: maxBytes },
    );
  }
  const bytes = await readFileStart(fh, Math.max(1, maxBytes) + 1);
  if (bytes.length > maxBytes) {
    throw new WorkspaceFileError(
      'TOO_LARGE',
      `File grew beyond ${maxBytes} byte limit while reading.`,
      { size: bytes.length, limit: maxBytes },
    );
  }
  return bytes;
}

async function readFileStart(fh: FileHandle, readCap: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  const chunkSize = Math.min(64 * 1024, readCap);
  while (total < readCap) {
    const want = Math.min(chunkSize, readCap - total);
    const buf = Buffer.allocUnsafe(want);
    const { bytesRead } = await fh.read(buf, 0, want, total);
    if (bytesRead <= 0) break;
    total += bytesRead;
    chunks.push(bytesRead === want ? buf : buf.subarray(0, bytesRead));
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

// Reject swapped links and allow fstat to reject FIFOs without waiting for a writer.
const READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

async function readBoundedFileBuffer(
  realPath: string,
  maxBytes: number,
  contextRelPath: string,
): Promise<Buffer> {
  let fh;
  try {
    fh = await open(realPath, READ_FLAGS);
  } catch (err) {
    throw mapFsError(err, contextRelPath);
  }
  try {
    return await readBoundedOpenFileHandle(fh, maxBytes, contextRelPath);
  } finally {
    await fh.close().catch(() => {});
  }
}

function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

async function resolveOrCreateParent(child: string, createdDirs: string[]): Promise<string> {
  try {
    return await realpath(child);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  try {
    await mkdir(child, { mode: 0o755 });
    createdDirs.push(child);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  // A competing creator may have installed a link. Check its target like any other segment.
  return realpath(child);
}

// A single final realpath would miss ancestor cycles and routes that leave the
// workspace and come back. Only browsing may cross the boundary.
async function resolveNormalizedWorkspacePath(
  canonicalRoot: string,
  normalizedRel: string,
  mode: 'contained' | 'browse' | 'create-parents' = 'contained',
) {
  if (isFilesystemRootPath(canonicalRoot)) {
    throw new WorkspaceFileError('OUTSIDE_WORKSPACE', 'Filesystem root is not an allowed workspace.');
  }
  const segments = normalizedRel ? normalizedRel.split('/') : [];
  let realPath = canonicalRoot;
  let readOnly = false;
  const ancestors = new Set([pathKey(canonicalRoot)]);
  const createdDirs: string[] = [];
  try {
    if (pathKey(await realpath(canonicalRoot)) !== pathKey(canonicalRoot)) {
      throw new WorkspaceFileError('OUTSIDE_WORKSPACE', 'Workspace root has changed.');
    }
    for (const segment of segments) {
      const child = join(realPath, segment);
      const target = mode === 'create-parents'
        ? await resolveOrCreateParent(child, createdDirs)
        : await realpath(child);
      if (isFilesystemRootPath(target)) {
        throw new WorkspaceFileError('OUTSIDE_WORKSPACE', 'Links to filesystem roots are blocked.');
      }
      if (!readOnly && !isRealpathWithinRoot(target, canonicalRoot)) {
        if (mode !== 'browse' || !(await lstat(child)).isSymbolicLink()) {
          throw new WorkspaceFileError(
            'OUTSIDE_WORKSPACE',
            `Resolved path escapes workspace root: "${normalizedRel}".`,
          );
        }
        readOnly = true;
      }
      const key = pathKey(target);
      if (ancestors.has(key)) {
        throw new WorkspaceFileError('IO_ERROR', `Circular workspace link: "${normalizedRel}".`);
      }
      ancestors.add(key);
      realPath = target;
    }
  } catch (err) {
    if (createdDirs.length) await rollbackCreatedParentDirs(createdDirs);
    throw mapFsError(err, normalizedRel || '.');
  }
  return { realPath, relativePath: normalizedRel, readOnly, ancestors, createdDirs };
}

export async function resolveContainedRealPath(
  canonicalRoot: string,
  relativePath: string,
): Promise<{
  readonly realPath: string;
  readonly canonicalRelativePath: string;
}> {
  const { realPath } = await resolveNormalizedWorkspacePath(
    canonicalRoot,
    normalizeWorkspaceRelativePath(relativePath),
  );
  return { realPath, canonicalRelativePath: toPosixRelPath(relative(canonicalRoot, realPath)) };
}

function workspacePathInfo(
  root: string,
  logicalPath: string,
  physicalPath: string,
  readOnly: boolean,
): WorkspaceFilePathInfo {
  if (readOnly) return { readOnly: true };
  const canonicalRelativePath = toPosixRelPath(relative(root, physicalPath));
  return canonicalRelativePath === logicalPath ? {} : { canonicalRelativePath };
}

function compareWorkspaceDirectoryEntries(
  a: WorkspaceDirectoryEntry,
  b: WorkspaceDirectoryEntry,
): number {
  const aRank = a.kind === 'directory' ? 0 : 1;
  const bRank = b.kind === 'directory' ? 0 : 1;
  if (aRank !== bRank) return aRank - bRank;
  return NATURAL_ENTRY_COLLATOR.compare(a.name, b.name);
}

// Use Dirent metadata for ordinary children. Resolve only links to sort by target
// kind, deferring permission checks for both kinds of entry to the actual open.
export async function listWorkspaceDirectory(options: {
  readonly canonicalRoot: string;
  readonly relativePath?: string;
  readonly followWorkspaceLinks?: boolean;
}): Promise<ListWorkspaceDirectoryResult> {
  const { canonicalRoot, followWorkspaceLinks } = options;
  const { realPath: realDir, relativePath, ancestors, readOnly } = await resolveNormalizedWorkspacePath(
    canonicalRoot,
    normalizeWorkspaceRelativePath(options.relativePath),
    followWorkspaceLinks ? 'browse' : 'contained',
  );

  let dh;
  try {
    dh = await opendir(realDir);
  } catch (err) {
    throw mapFsError(err, relativePath || '.');
  }

  const collected: WorkspaceDirectoryEntry[] = [];
  const canonicalDir = readOnly ? undefined : toPosixRelPath(relative(canonicalRoot, realDir));
  const pendingSymlinks: Array<{
    readonly name: string;
    readonly relativePath: string;
    readonly hidden: boolean;
  }> = [];
  let scanned = 0;
  let scanTruncated = false;

  try {
    for await (const dirent of dh) {
      const name = dirent.name;
      if (!name || name === '.' || name === '..') continue;
      if (scanned >= MAX_WORKSPACE_DIR_SCAN) {
        scanTruncated = true;
        break;
      }
      scanned += 1;

      const entry = {
        name,
        relativePath: relativePath ? `${relativePath}/${name}` : name,
        hidden: name.startsWith('.'),
      };
      if (dirent.isSymbolicLink()) {
        pendingSymlinks.push(entry);
        continue;
      }
      collected.push({
        ...entry,
        kind: dirent.isDirectory() ? 'directory' : dirent.isFile() ? 'file' : 'other',
        ...(readOnly ? { readOnly: true } : {}),
        ...(canonicalDir !== undefined && canonicalDir !== relativePath
          ? { canonicalRelativePath: canonicalDir ? `${canonicalDir}/${name}` : name }
          : {}),
      });
    }
  } finally {
    await dh.close().catch(() => {});
  }

  if (pendingSymlinks.length > 0) {
    for (let i = 0; i < pendingSymlinks.length; i += SYMLINK_RESOLVE_BATCH_SIZE) {
      const batch = pendingSymlinks.slice(i, i + SYMLINK_RESOLVE_BATCH_SIZE);
      const resolvedBatch = await Promise.all(
        batch.map(async (sym): Promise<WorkspaceDirectoryEntry> => {
          const blocked = (linkState: 'broken' | 'cycle' | 'unavailable'): WorkspaceDirectoryEntry =>
            ({ ...sym, kind: 'other', linkState, readOnly: true, canUnlink: !readOnly });
          try {
            const target = await realpath(join(realDir, sym.name));
            const external = readOnly || !isRealpathWithinRoot(target, canonicalRoot);
            if (isFilesystemRootPath(target) || (external && !followWorkspaceLinks)) {
              return blocked('unavailable');
            }
            if (ancestors.has(pathKey(target))) return blocked('cycle');
            const targetStat = await stat(target);
            if (!targetStat.isDirectory() && !targetStat.isFile()) return blocked('unavailable');
            return {
              ...sym,
              kind: targetStat.isDirectory() ? 'directory' : 'file',
              linkState: 'resolved',
              canUnlink: !readOnly,
              ...workspacePathInfo(canonicalRoot, sym.relativePath, target, external),
            };
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === 'ELOOP') return blocked('cycle');
            return blocked(code === 'ENOENT' || code === 'ENOTDIR' ? 'broken' : 'unavailable');
          }
        }),
      );
      collected.push(...resolvedBatch);
    }
  }

  collected.sort(compareWorkspaceDirectoryEntries);
  const truncated = scanTruncated || collected.length > MAX_WORKSPACE_DIR_ENTRIES;
  const entries = truncated ? collected.slice(0, MAX_WORKSPACE_DIR_ENTRIES) : collected;

  return {
    workspaceCwd: options.canonicalRoot,
    relativePath,
    absolutePath: join(canonicalRoot, relativePath),
    entries,
    truncated,
  };
}

function utf8SequenceLength(lead: number): number {
  if ((lead & 0x80) === 0x00) return 1;
  if ((lead & 0xe0) === 0xc0) return 2;
  if ((lead & 0xf0) === 0xe0) return 3;
  if ((lead & 0xf8) === 0xf0) return 4;
  return 1;
}

function adjustTextSliceEndForBoundary(
  buf: Buffer,
  len: number,
  totalRead: number,
  nextByteAfterSlice: number | undefined,
): number {
  if (len <= 0) return 0;

  let validLen = len;

  // 1. Back off 1-3 bytes if ending in the middle of a multi-byte UTF-8 sequence.
  //    If the multi-byte character starts at index 0 (maxBytes < character byte length),
  //    extend through its continuation bytes so small pages never split a character.
  let idx = validLen - 1;
  let continuations = 0;
  while (idx >= 0 && continuations < 3 && (buf[idx]! & 0xc0) === 0x80) {
    continuations += 1;
    idx -= 1;
  }
  if (idx >= 0) {
    const expectedLen = utf8SequenceLength(buf[idx]!);
    const available = validLen - idx;
    if (available < expectedLen) {
      if (idx > 0) {
        validLen = idx;
      } else {
        const targetEnd = Math.min(totalRead, expectedLen);
        let extended = available;
        while (extended < targetEnd && (buf[extended]! & 0xc0) === 0x80) {
          extended += 1;
        }
        validLen = extended;
      }
    }
  }

  // 2. Back off 1 byte if ending right on '\r' followed by '\n' to keep CRLF intact across page seams.
  const followingByte = validLen < totalRead ? buf[validLen] : nextByteAfterSlice;
  if (validLen > 1 && buf[validLen - 1] === 0x0d && followingByte === 0x0a) {
    validLen -= 1;
  }

  return validLen;
}

export async function readWorkspaceFile(options: {
  readonly canonicalRoot: string;
  readonly relativePath: string;
  readonly followWorkspaceLinks?: boolean;
  readonly mode?: ReadWorkspaceFileMode;
  readonly offset?: number;
  readonly maxBytes?: number;
  readonly expectedVersion?: string;
}): Promise<ReadWorkspaceFileResult> {
  const normalizedRel = normalizeWorkspaceRelativePath(options.relativePath);
  if (!normalizedRel) {
    throw new WorkspaceFileError('IS_DIRECTORY', 'Workspace root is a directory, not a file.');
  }

  const { realPath: realFile, readOnly } = await resolveNormalizedWorkspacePath(
    options.canonicalRoot,
    normalizedRel,
    options.followWorkspaceLinks ? 'browse' : 'contained',
  );
  const identity = {
    workspaceCwd: options.canonicalRoot,
    relativePath: normalizedRel,
    ...workspacePathInfo(options.canonicalRoot, normalizedRel, realFile, readOnly),
  };
  const readOnlyReason = 'Files outside the workspace are read-only.';

  let fh: FileHandle;
  try {
    fh = await open(realFile, READ_FLAGS);
  } catch (err) {
    const errno = (err as NodeJS.ErrnoException)?.code;
    if (errno === 'ELOOP') {
      throw new WorkspaceFileError(
        'OUTSIDE_WORKSPACE',
        `Target became a symlink before open: "${normalizedRel}".`,
      );
    }
    throw mapFsError(err, normalizedRel);
  }

  try {
    let st;
    try {
      st = await fh.stat();
    } catch (err) {
      throw mapFsError(err, normalizedRel);
    }
    if (st.isDirectory()) {
      throw new WorkspaceFileError(
        'IS_DIRECTORY',
        `Path is a directory: "${normalizedRel}".`,
      );
    }
    if (!st.isFile()) {
      throw new WorkspaceFileError(
        'NOT_REGULAR_FILE',
        `Path is not a regular file: "${normalizedRel}".`,
      );
    }

    const version = formatFileVersion(st.mtimeMs, st.size);
    if (options.expectedVersion !== undefined && options.expectedVersion !== version) {
      throw new WorkspaceFileError(
        'CONFLICT_FILE_MODIFIED',
        `File "${normalizedRel}" changed on disk while paging.`,
        {
          currentVersion: version,
          mtimeMs: st.mtimeMs,
          size: st.size,
        },
      );
    }

    const mode: ReadWorkspaceFileMode = options.mode ?? 'text';
    const mimeType = inferMimeTypeFromPath(normalizedRel, mode);

    if (mode === 'bytes') {
      const raw = await readBoundedOpenFileHandle(
        fh,
        MAX_BINARY_PREVIEW_BYTES,
        normalizedRel,
      );
      return {
        ...identity,
        mode: 'bytes',
        base64: raw.toString('base64'),
        mimeType,
        size: raw.byteLength,
        mtimeMs: st.mtimeMs,
        version,
        offset: 0,
        nextOffset: raw.byteLength,
        eof: true,
        editable: false,
      };
    }

    const safeOffset = Math.max(0, Math.floor(options.offset ?? 0));
    const safeMaxBytes = Math.max(
      1,
      Math.min(MAX_TEXT_PAGE_BYTES, Math.floor(options.maxBytes ?? DEFAULT_TEXT_PAGE_BYTES)),
    );
    const restriction = readOnly
      ? readOnlyReason
      : st.size > MAX_EDITABLE_FILE_BYTES
        ? 'Files larger than 1 MiB are read-only.'
        : undefined;

    if (safeOffset >= st.size) {
      const emptySha =
        safeOffset === 0 && st.size === 0
          ? createHash('sha256').update(Buffer.alloc(0)).digest('hex')
          : undefined;
      return {
        ...identity,
        mode: 'text',
        content: '',
        mimeType,
        size: st.size,
        mtimeMs: st.mtimeMs,
        version,
        offset: safeOffset,
        nextOffset: st.size,
        eof: true,
        ...(emptySha ? { contentSha256: emptySha } : {}),
        editable: !restriction,
        ...(restriction ? { notEditableReason: restriction } : {}),
      };
    }

    const remaining = st.size - safeOffset;
    const wantBytes = Math.min(safeMaxBytes, remaining);
    // Read up to 3 extra lookahead bytes so small pages (<4 B) never split a lead UTF-8 codepoint
    // and CRLF seams remain intact.
    const extraLookahead = Math.min(3, Math.max(0, remaining - wantBytes));
    const readSize = wantBytes + extraLookahead;

    let bytesRead = 0;
    const buf = Buffer.allocUnsafe(readSize);
    while (bytesRead < readSize) {
      const res = await fh.read(buf, bytesRead, readSize - bytesRead, safeOffset + bytesRead);
      if (res.bytesRead === 0) break;
      bytesRead += res.bytesRead;
    }

    // Reject explicit mid-codepoint offsets when `safeOffset > 0` lands inside a valid multi-byte UTF-8 sequence.
    if (safeOffset > 0 && bytesRead > 0 && (buf[0]! & 0xc0) === 0x80) {
      const backLen = Math.min(3, safeOffset);
      const backBuf = Buffer.allocUnsafe(backLen);
      const backRes = await fh.read(backBuf, 0, backLen, safeOffset - backLen);
      if (backRes.bytesRead === backLen) {
        let leadIdx = backLen - 1;
        while (leadIdx > 0 && (backBuf[leadIdx]! & 0xc0) === 0x80) {
          leadIdx -= 1;
        }
        const expectedLen = utf8SequenceLength(backBuf[leadIdx]!);
        const bytesBeforeOffset = backLen - leadIdx;
        if (expectedLen > bytesBeforeOffset && bytesBeforeOffset < 4) {
          throw new WorkspaceFileError(
            'INVALID_NAME',
            `Offset ${safeOffset} lands inside a multi-byte UTF-8 character in "${normalizedRel}".`,
          );
        }
      }
    }

    const primaryLen = Math.min(wantBytes, bytesRead);
    const peekByte = bytesRead > primaryLen ? buf[primaryLen] : undefined;
    const atFileEnd = safeOffset + primaryLen >= st.size && peekByte === undefined;
    const finalLen = atFileEnd
      ? primaryLen
      : adjustTextSliceEndForBoundary(buf, primaryLen, bytesRead, peekByte);

    const slice = buf.subarray(0, finalLen);
    if (slice.includes(0)) {
      throw new WorkspaceFileError(
        'NOT_TEXT',
        `File "${normalizedRel}" contains binary NUL bytes.`,
        { size: st.size, mimeType, ...(readOnly ? { readOnly: true } : {}) },
      );
    }

    const nextOffset = safeOffset + finalLen;
    const eof = nextOffset >= st.size;
    const contentSha256 =
      safeOffset === 0 && eof ? createHash('sha256').update(slice).digest('hex') : undefined;
    const content = slice.toString('utf8');
    const isLosslessUtf8 = Buffer.from(content, 'utf8').equals(slice);
    const mixedEol = isLosslessUtf8 && hasMixedLineEndings(content);
    let notEditableReason: string | undefined = restriction;
    if (!restriction && !isLosslessUtf8) {
      notEditableReason = 'File is not valid UTF-8 and cannot be edited safely.';
    } else if (!restriction && mixedEol) {
      notEditableReason = 'Files with mixed line endings are read-only.';
    }

    return {
      ...identity,
      mode: 'text',
      content,
      mimeType,
      size: st.size,
      mtimeMs: st.mtimeMs,
      version,
      offset: safeOffset,
      nextOffset,
      eof,
      ...(contentSha256 ? { contentSha256 } : {}),
      editable: !notEditableReason,
      ...(notEditableReason ? { notEditableReason } : {}),
    };
  } finally {
    await fh.close().catch(() => {});
  }
}

// Verify each leaf's real path against the already-contained directory realPath
// before opening with link-safe read flags.
export async function readSearchBatch(
  dirRealPath: string,
  names: readonly string[],
  limitBytesPerFile: number,
) {
  if (names.length === 0) return [];
  const limit = Math.min(MAX_TEXT_PAGE_BYTES, Math.max(0, Math.floor(limitBytesPerFile)));
  return Promise.allSettled(
    names.map(async (name) => {
      if (
        !name ||
        name.includes('/') ||
        name.includes('\\') ||
        normalizeWorkspaceRelativePath(name) !== name
      ) {
        throw new WorkspaceFileError('OUTSIDE_WORKSPACE', 'Invalid or changed search candidate.');
      }
      const path = join(dirRealPath, name);
      if ((await realpath(path)) !== path) {
        throw new WorkspaceFileError('OUTSIDE_WORKSPACE', 'Invalid or changed search candidate.');
      }
      const fh = await open(path, READ_FLAGS);
      try {
        const st = await fh.stat();
        if (!st.isFile()) throw new WorkspaceFileError('NOT_REGULAR_FILE', 'Invalid search file.');
        const data = await readFileStart(fh, Math.min(st.size, limit));
        return { data, partial: st.size > data.length };
      } finally {
        await fh.close();
      }
    }),
  );
}

export async function verifyRegularContainedFile(
  canonicalRoot: string,
  relativePath: string,
): Promise<{
  readonly realPath: string;
  readonly canonicalRelativePath: string;
  readonly isSymlink: boolean;
}> {
  const normalizedRel = normalizeWorkspaceRelativePath(relativePath);
  if (!normalizedRel) {
    throw new WorkspaceFileError('IS_DIRECTORY', 'Workspace root is a directory, not a file.');
  }
  const rawCandidate = join(canonicalRoot, ...normalizedRel.split('/'));
  let lst;
  try {
    lst = await lstat(rawCandidate);
  } catch (err) {
    throw mapFsError(err, normalizedRel);
  }
  const { realPath, canonicalRelativePath } = await resolveContainedRealPath(
    canonicalRoot,
    normalizedRel,
  );
  const st = lst.isSymbolicLink() ? await stat(realPath) : lst;
  if (st.isDirectory()) {
    throw new WorkspaceFileError('IS_DIRECTORY', `Path is a directory: "${canonicalRelativePath}".`);
  }
  if (!st.isFile()) {
    throw new WorkspaceFileError(
      'NOT_REGULAR_FILE',
      `Path is not a regular file: "${canonicalRelativePath}".`,
    );
  }
  return {
    realPath,
    canonicalRelativePath,
    isSymlink: lst.isSymbolicLink(),
  };
}

const TRANSIENT_RENAME_ERROR_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_DELAYS_MS = [25, 75, 150] as const;

export async function atomicRenameWithRetry(
  srcPath: string,
  destPath: string,
  renameImpl: (src: string, dest: string) => Promise<void> = rename,
  delaysMs: readonly number[] = RENAME_RETRY_DELAYS_MS,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameImpl(srcPath, destPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (
        !code ||
        !TRANSIENT_RENAME_ERROR_CODES.has(code) ||
        attempt >= delaysMs.length
      ) {
        throw err;
      }
      const delay = delaysMs[attempt]!;
      if (delay > 0) {
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
}

export async function writeWorkspaceFile(options: {
  readonly canonicalRoot: string;
  readonly relativePath: string;
  readonly content: string;
  readonly expectedSha256?: string;
  readonly force?: boolean;
  readonly renameImpl?: (src: string, dest: string) => Promise<void>;
  readonly renameRetryDelaysMs?: readonly number[];
}): Promise<WriteWorkspaceFileResult> {
  const normalizedRel = normalizeWorkspaceRelativePath(options.relativePath);
  if (!normalizedRel) {
    throw new WorkspaceFileError('IS_DIRECTORY', 'Workspace root is a directory, not a file.');
  }

  const payloadByteLength = Buffer.byteLength(options.content, 'utf8');
  if (payloadByteLength > MAX_EDITABLE_FILE_BYTES) {
    throw new WorkspaceFileError(
      'TOO_LARGE',
      `Edited file exceeds ${MAX_EDITABLE_FILE_BYTES} byte limit.`,
      { size: payloadByteLength, limit: MAX_EDITABLE_FILE_BYTES },
    );
  }
  const payloadBuf = Buffer.from(options.content, 'utf8');

  // Replace the contained regular file atomically, preserving any leaf symlink.
  const { realPath: realTarget, canonicalRelativePath } = await resolveContainedRealPath(
    options.canonicalRoot,
    normalizedRel,
  );
  let initialLstat;
  try {
    initialLstat = await lstat(realTarget);
  } catch (err) {
    throw mapFsError(err, normalizedRel);
  }
  if (initialLstat.isSymbolicLink()) {
    throw new WorkspaceFileError(
      'OUTSIDE_WORKSPACE',
      `Refusing to overwrite symlink directly: "${normalizedRel}".`,
    );
  }
  if (initialLstat.isDirectory()) {
    throw new WorkspaceFileError('IS_DIRECTORY', `Path is a directory: "${normalizedRel}".`);
  }
  if (!initialLstat.isFile()) {
    throw new WorkspaceFileError(
      'NOT_REGULAR_FILE',
      `Path is not a regular file: "${normalizedRel}".`,
    );
  }
  if (initialLstat.nlink > 1) {
    throw new WorkspaceFileError(
      'UNSUPPORTED_HARDLINK',
      `Refusing to atomically replace hardlinked file "${normalizedRel}" (nlink=${initialLstat.nlink}).`,
      { nlink: initialLstat.nlink },
    );
  }
  if (initialLstat.size > MAX_EDITABLE_FILE_BYTES) {
    throw new WorkspaceFileError(
      'TOO_LARGE',
      `Existing file exceeds ${MAX_EDITABLE_FILE_BYTES} byte edit limit.`,
      { size: initialLstat.size, limit: MAX_EDITABLE_FILE_BYTES },
    );
  }

  const realParent = dirname(realTarget);

  // Strict SHA-256 optimistic concurrency check unless force: true
  const expectedSha = options.force ? undefined : options.expectedSha256?.trim().toLowerCase();
  if (!options.force) {
    const currentBuf = await readBoundedFileBuffer(
      realTarget,
      MAX_EDITABLE_FILE_BYTES,
      canonicalRelativePath,
    );
    const currentSha256 = createHash('sha256').update(currentBuf).digest('hex');
    const currentVersion = formatFileVersion(initialLstat.mtimeMs, initialLstat.size);
    if (!expectedSha || expectedSha !== currentSha256) {
      throw new WorkspaceFileError(
        'CONFLICT_FILE_MODIFIED',
        `File "${canonicalRelativePath}" changed on disk before save.`,
        {
          currentVersion,
          currentSha256,
          mtimeMs: initialLstat.mtimeMs,
          size: initialLstat.size,
        },
      );
    }
  }

  const tmpName = `.hagency-edit-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = join(realParent, tmpName);
  const preservedMode = initialLstat.mode & 0o777;

  let tmpCreated = false;
  try {
    const fh = await open(tmpPath, 'wx', 0o600);
    tmpCreated = true;
    try {
      await fh.writeFile(payloadBuf);
      await fh.sync().catch(() => {});
    } finally {
      await fh.close();
    }

    if (process.platform !== 'win32') {
      await chmod(tmpPath, preservedMode);
    }

    // Re-verify parent containment and target identity/content right before rename to close TOCTOU window
    await revalidateParentContainment(realParent, options.canonicalRoot, canonicalRelativePath);
    let recheck;
    try {
      recheck = await lstat(realTarget);
    } catch (err) {
      throw mapFsError(err, canonicalRelativePath);
    }
    if (recheck.isSymbolicLink()) {
      throw new WorkspaceFileError(
        'OUTSIDE_WORKSPACE',
        `Target became a symlink before rename: "${canonicalRelativePath}".`,
      );
    }
    if (!recheck.isFile()) {
      throw new WorkspaceFileError(
        'NOT_REGULAR_FILE',
        `Target is no longer a regular file: "${canonicalRelativePath}".`,
      );
    }
    if (recheck.nlink > 1) {
      throw new WorkspaceFileError(
        'UNSUPPORTED_HARDLINK',
        `Target became hardlinked before rename: "${canonicalRelativePath}".`,
        { nlink: recheck.nlink },
      );
    }
    if (recheck.size > MAX_EDITABLE_FILE_BYTES) {
      throw new WorkspaceFileError(
        'TOO_LARGE',
        `Target grew beyond ${MAX_EDITABLE_FILE_BYTES} byte edit limit before rename.`,
        { size: recheck.size, limit: MAX_EDITABLE_FILE_BYTES },
      );
    }
    if (!options.force && expectedSha) {
      const latestBuf = await readBoundedFileBuffer(
        realTarget,
        MAX_EDITABLE_FILE_BYTES,
        canonicalRelativePath,
      );
      const latestSha256 = createHash('sha256').update(latestBuf).digest('hex');
      if (latestSha256 !== expectedSha) {
        throw new WorkspaceFileError(
          'CONFLICT_FILE_MODIFIED',
          `File "${canonicalRelativePath}" changed on disk before save.`,
          {
            currentVersion: formatFileVersion(recheck.mtimeMs, recheck.size),
            currentSha256: latestSha256,
            mtimeMs: recheck.mtimeMs,
            size: recheck.size,
          },
        );
      }
    }

    await atomicRenameWithRetry(
      tmpPath,
      realTarget,
      options.renameImpl ?? rename,
      options.renameRetryDelaysMs ?? RENAME_RETRY_DELAYS_MS,
    );
    tmpCreated = false;
  } catch (err) {
    if (tmpCreated) {
      await unlink(tmpPath).catch(() => {});
    }
    throw mapFsError(err, canonicalRelativePath);
  }

  const afterStat = await stat(realTarget);
  const contentSha256 = createHash('sha256').update(payloadBuf).digest('hex');
  return {
    workspaceCwd: options.canonicalRoot,
    relativePath: canonicalRelativePath,
    size: afterStat.size,
    mtimeMs: afterStat.mtimeMs,
    version: formatFileVersion(afterStat.mtimeMs, afterStat.size),
    contentSha256,
  };
}

function assertValidRelativeEntryPath(raw: string): string {
  const normalized = normalizeWorkspaceRelativePath(raw);
  if (!normalized) {
    throw new WorkspaceFileError('INVALID_NAME', 'Path cannot be empty.');
  }
  for (const seg of normalized.split('/')) {
    if (!seg || seg === '.' || seg === '..' || /[\u0000-\u001f]/.test(seg)) {
      throw new WorkspaceFileError('INVALID_NAME', `Invalid path segment: "${seg}".`);
    }
  }
  return normalized;
}

async function revalidateParentContainment(
  realParent: string,
  canonicalRoot: string,
  contextRel: string,
): Promise<void> {
  let recheckedParent: string;
  try {
    recheckedParent = await realpath(realParent);
  } catch (err) {
    throw mapFsError(err, contextRel);
  }
  if (!isRealpathWithinRoot(recheckedParent, canonicalRoot)) {
    throw new WorkspaceFileError(
      'OUTSIDE_WORKSPACE',
      `Parent directory escaped workspace root: "${contextRel}".`,
    );
  }
}

async function ensureContainedParentDirectory(
  canonicalRoot: string,
  parentSegments: readonly string[],
  createMissing: boolean,
): Promise<{ readonly realDir: string; readonly createdDirs: string[] }> {
  const { realPath: realDir, createdDirs } = await resolveNormalizedWorkspacePath(
    canonicalRoot,
    parentSegments.join('/'),
    createMissing ? 'create-parents' : 'contained',
  );
  // The next segment lookup (or the leaf operation) reports ENOTDIR for a file.
  return { realDir, createdDirs };
}

async function rollbackCreatedParentDirs(createdDirs: readonly string[]): Promise<void> {
  for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
    await rmdir(createdDirs[i]!).catch(() => {});
  }
}

export async function createWorkspaceFile(options: {
  readonly canonicalRoot: string;
  readonly relativePath: string;
  readonly content?: string;
}): Promise<CreateWorkspaceEntryResult> {
  const normalizedRel = assertValidRelativeEntryPath(options.relativePath);
  const content = options.content ?? '';
  const payloadByteLength = Buffer.byteLength(content, 'utf8');
  if (payloadByteLength > MAX_EDITABLE_FILE_BYTES) {
    throw new WorkspaceFileError(
      'TOO_LARGE',
      `Initial file content exceeds ${MAX_EDITABLE_FILE_BYTES} byte limit.`,
      { size: payloadByteLength, limit: MAX_EDITABLE_FILE_BYTES },
    );
  }
  const segments = normalizedRel.split('/');
  const parentSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1]!;
  const { realDir: realParent, createdDirs } = await ensureContainedParentDirectory(
    options.canonicalRoot,
    parentSegments,
    true,
  );
  const targetAbs = join(realParent, fileName);

  let fileCreated = false;
  try {
    await revalidateParentContainment(realParent, options.canonicalRoot, normalizedRel);
    const fh = await open(targetAbs, 'wx', 0o644);
    fileCreated = true;
    try {
      if (payloadByteLength > 0) {
        await fh.writeFile(Buffer.from(content, 'utf8'));
      }
    } finally {
      await fh.close().catch(() => {});
    }
  } catch (err) {
    if (fileCreated) {
      await unlink(targetAbs).catch(() => {});
    }
    await rollbackCreatedParentDirs(createdDirs);
    throw mapFsError(err, normalizedRel);
  }

  const canonicalRelativePath = toPosixRelPath(relative(options.canonicalRoot, targetAbs));
  return {
    workspaceCwd: options.canonicalRoot,
    relativePath: canonicalRelativePath,
    kind: 'file',
    name: posix.basename(canonicalRelativePath),
  };
}

export async function createWorkspaceDirectory(options: {
  readonly canonicalRoot: string;
  readonly relativePath: string;
}): Promise<CreateWorkspaceEntryResult> {
  const normalizedRel = assertValidRelativeEntryPath(options.relativePath);
  const segments = normalizedRel.split('/');
  const parentSegments = segments.slice(0, -1);
  const dirName = segments[segments.length - 1]!;
  const { realDir: realParent, createdDirs } = await ensureContainedParentDirectory(
    options.canonicalRoot,
    parentSegments,
    true,
  );
  const targetAbs = join(realParent, dirName);

  try {
    await revalidateParentContainment(realParent, options.canonicalRoot, normalizedRel);
    await mkdir(targetAbs, { mode: 0o755 });
  } catch (err) {
    await rollbackCreatedParentDirs(createdDirs);
    throw mapFsError(err, normalizedRel);
  }

  const canonicalRelativePath = toPosixRelPath(relative(options.canonicalRoot, targetAbs));
  return {
    workspaceCwd: options.canonicalRoot,
    relativePath: canonicalRelativePath,
    kind: 'directory',
    name: posix.basename(canonicalRelativePath),
  };
}

export async function renameWorkspaceEntry(options: {
  readonly canonicalRoot: string;
  readonly oldRelativePath: string;
  readonly newRelativePath: string;
  readonly renameImpl?: (src: string, dest: string) => Promise<void>;
  readonly renameRetryDelaysMs?: readonly number[];
}): Promise<RenameWorkspaceEntryResult> {
  const oldRel = assertValidRelativeEntryPath(options.oldRelativePath);
  const newRel = assertValidRelativeEntryPath(options.newRelativePath);
  if (oldRel === newRel) {
    throw new WorkspaceFileError('INVALID_NAME', 'Source and destination paths are identical.');
  }

  const oldSegments = oldRel.split('/');
  const oldParentSegments = oldSegments.slice(0, -1);
  const oldBaseName = oldSegments[oldSegments.length - 1]!;
  const { realDir: realOldParent } = await ensureContainedParentDirectory(
    options.canonicalRoot,
    oldParentSegments,
    false,
  );
  const srcAbs = join(realOldParent, oldBaseName);

  let srcStat;
  try {
    srcStat = await lstat(srcAbs);
  } catch (err) {
    throw mapFsError(err, oldRel);
  }
  if (srcStat.isSymbolicLink()) {
    // Reject symlinks escaping the workspace root
    const resolvedLink = await realpath(srcAbs).catch((err) => {
      throw mapFsError(err, oldRel);
    });
    if (!isRealpathWithinRoot(resolvedLink, options.canonicalRoot)) {
      throw new WorkspaceFileError(
        'OUTSIDE_WORKSPACE',
        `Symlink escapes workspace root: "${oldRel}".`,
      );
    }
  }
  const effectiveSrcStat = srcStat.isSymbolicLink()
    ? await stat(srcAbs).catch(() => srcStat)
    : srcStat;
  if (!effectiveSrcStat.isDirectory() && !effectiveSrcStat.isFile()) {
    throw new WorkspaceFileError(
      'NOT_REGULAR_FILE',
      `Entry cannot be renamed: "${oldRel}".`,
    );
  }
  const kind: 'file' | 'directory' = effectiveSrcStat.isDirectory() ? 'directory' : 'file';

  const canonicalOldRelRaw = toPosixRelPath(relative(options.canonicalRoot, srcAbs));
  const canonicalOldRel =
    canonicalOldRelRaw && !canonicalOldRelRaw.startsWith('..') ? canonicalOldRelRaw : oldRel;

  const newSegments = newRel.split('/');
  const newParentSegments = newSegments.slice(0, -1);
  const newBaseName = newSegments[newSegments.length - 1]!;
  const { realDir: realNewParent } = await ensureContainedParentDirectory(
    options.canonicalRoot,
    newParentSegments,
    false,
  );
  const destAbs = join(realNewParent, newBaseName);
  const canonicalNewRelRaw = toPosixRelPath(relative(options.canonicalRoot, destAbs));
  const finalRel =
    canonicalNewRelRaw && !canonicalNewRelRaw.startsWith('..') ? canonicalNewRelRaw : newRel;

  if (
    kind === 'directory' &&
    (newRel === oldRel ||
      newRel.startsWith(`${oldRel}/`) ||
      finalRel === canonicalOldRel ||
      finalRel.startsWith(`${canonicalOldRel}/`))
  ) {
    throw new WorkspaceFileError(
      'INVALID_NAME',
      `Cannot move folder "${oldRel}" into itself.`,
    );
  }

  let isCaseOnlySameEntry = false;
  try {
    const destStat = await lstat(destAbs);
    const sameParentCaseOnly =
      realOldParent === realNewParent &&
      oldBaseName.toLowerCase() === newBaseName.toLowerCase() &&
      oldBaseName !== newBaseName;
    if (sameParentCaseOnly) {
      const sameInode = destStat.dev === srcStat.dev && destStat.ino === srcStat.ino;
      const sameReal =
        sameInode ||
        (await realpath(destAbs).catch(() => '')) === (await realpath(srcAbs).catch(() => ''));
      if (sameReal) {
        isCaseOnlySameEntry = true;
      }
    }
    if (!isCaseOnlySameEntry) {
      throw new WorkspaceFileError(
        'ALREADY_EXISTS',
        `A file or folder already exists at "${newRel}".`,
      );
    }
  } catch (err) {
    if (err instanceof WorkspaceFileError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw mapFsError(err, newRel);
    }
  }

  await revalidateParentContainment(realOldParent, options.canonicalRoot, oldRel);
  await revalidateParentContainment(realNewParent, options.canonicalRoot, newRel);

  const renameFn = options.renameImpl ?? rename;
  const retryDelays = options.renameRetryDelaysMs ?? RENAME_RETRY_DELAYS_MS;
  try {
    if (isCaseOnlySameEntry) {
      const tmpAbs = join(
        realOldParent,
        `.hagency-rename-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`,
      );
      await atomicRenameWithRetry(srcAbs, tmpAbs, renameFn, retryDelays);
      try {
        await atomicRenameWithRetry(tmpAbs, destAbs, renameFn, retryDelays);
      } catch (secondErr) {
        await atomicRenameWithRetry(tmpAbs, srcAbs, renameFn, retryDelays).catch(() => {});
        throw secondErr;
      }
    } else if (
      !options.renameImpl &&
      process.platform !== 'win32' &&
      !srcStat.isSymbolicLink() &&
      srcStat.isFile()
    ) {
      // Atomic no-clobber file move on POSIX: `link` fails with EEXIST if `destAbs` appeared concurrently.
      let linked = false;
      try {
        await link(srcAbs, destAbs);
        linked = true;
      } catch (linkErr) {
        const code = (linkErr as NodeJS.ErrnoException)?.code;
        if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS') {
          await atomicRenameWithRetry(srcAbs, destAbs, renameFn, retryDelays);
        } else {
          throw linkErr;
        }
      }
      if (linked) {
        try {
          await unlink(srcAbs);
        } catch (unlinkErr) {
          await unlink(destAbs).catch(() => {});
          throw unlinkErr;
        }
      }
    } else {
      await atomicRenameWithRetry(srcAbs, destAbs, renameFn, retryDelays);
    }
  } catch (err) {
    throw mapFsError(err, newRel);
  }

  return {
    workspaceCwd: options.canonicalRoot,
    oldRelativePath: canonicalOldRel,
    newRelativePath: finalRel,
    kind,
    name: posix.basename(finalRel),
  };
}

export interface RevealInFileManagerCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly displayPath: string;
}

export function buildRevealInFileManagerCommand(
  realPath: string,
  isDirectory: boolean,
  isWorkspaceRoot: boolean,
  hostEnv: HostEnvironment = detectHostEnvironment(),
  existsImpl: (path: string) => boolean = existsSync,
): RevealInFileManagerCommand {
  if (hostEnv.platform === 'win32') {
    return {
      command: 'explorer.exe',
      args: isWorkspaceRoot ? [realPath] : ['/select,', realPath],
      displayPath: realPath,
    };
  }
  if (hostEnv.isWsl) {
    const winPath = wslToWindowsPath(realPath, hostEnv);
    const mountRoot = (hostEnv.windowsMountRoot || '/mnt').replace(/\/+$/, '');
    const candidateExe = `${mountRoot}/c/Windows/explorer.exe`;
    const command = existsImpl(candidateExe) ? candidateExe : 'explorer.exe';
    return {
      command,
      args: isWorkspaceRoot ? [winPath] : ['/select,', winPath],
      displayPath: winPath,
    };
  }
  if (hostEnv.platform === 'darwin') {
    return {
      command: 'open',
      args: isWorkspaceRoot ? [realPath] : ['-R', realPath],
      displayPath: realPath,
    };
  }
  const targetDir = isDirectory ? realPath : dirname(realPath);
  return {
    command: 'xdg-open',
    args: [targetDir],
    displayPath: targetDir,
  };
}

export async function revealWorkspaceEntryInFileManager(options: {
  readonly canonicalRoot: string;
  readonly relativePath?: string;
  readonly hostEnv?: HostEnvironment;
  readonly spawnImpl?: (
    command: string,
    args: readonly string[],
    opts: SpawnOptions,
  ) => Pick<ChildProcess, 'once' | 'unref'>;
  readonly existsImpl?: (path: string) => boolean;
}): Promise<RevealWorkspaceEntryResult> {
  const { realPath, canonicalRelativePath } = await resolveContainedRealPath(
    options.canonicalRoot,
    options.relativePath ?? '',
  );
  let targetStat;
  try {
    targetStat = await stat(realPath);
  } catch (err) {
    throw mapFsError(err, canonicalRelativePath || '.');
  }
  const cmd = buildRevealInFileManagerCommand(
    realPath,
    targetStat.isDirectory(),
    canonicalRelativePath === '',
    options.hostEnv ?? detectHostEnvironment(),
    options.existsImpl ?? existsSync,
  );
  const spawnFn = options.spawnImpl ?? spawn;

  await new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    try {
      const child = spawnFn(cmd.command, [...cmd.args], {
        detached: true,
        stdio: 'ignore',
      });
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        rejectPromise(
          new WorkspaceFileError(
            'IO_ERROR',
            `Could not open file manager (${cmd.command}): ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        try {
          child.unref();
        } catch {
          // Ignore unref error on synthetic child handles
        }
        resolvePromise();
      });
    } catch (err) {
      if (settled) return;
      settled = true;
      rejectPromise(
        new WorkspaceFileError(
          'IO_ERROR',
          `Could not launch file manager (${cmd.command}): ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }
  });

  return {
    workspaceCwd: options.canonicalRoot,
    relativePath: canonicalRelativePath,
    revealedPath: cmd.displayPath,
  };
}

const execFileAsync = promisify(execFile);

export interface WindowsRecycleBinCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly envOverrides: Readonly<Record<string, string>>;
}

export function buildWindowsRecycleBinCommand(
  targetAbs: string,
  kind: 'file' | 'directory',
): WindowsRecycleBinCommand {
  const script = [
    'Add-Type -AssemblyName Microsoft.VisualBasic',
    '$p = $env:HAGENCY_TRASH_TARGET',
    "if ($env:HAGENCY_TRASH_KIND -eq 'directory') {",
    "  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')",
    '} else {',
    "  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin')",
    '}',
  ].join('; ');
  return {
    command: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', script],
    envOverrides: {
      HAGENCY_TRASH_TARGET: targetAbs,
      HAGENCY_TRASH_KIND: kind,
    },
  };
}

async function moveEntryToWindowsRecycleBin(
  targetAbs: string,
  kind: 'file' | 'directory',
): Promise<void> {
  const cmd = buildWindowsRecycleBinCommand(targetAbs, kind);
  await execFileAsync(cmd.command, [...cmd.args], {
    env: { ...process.env, ...cmd.envOverrides },
    timeout: 30_000,
    windowsHide: true,
  });
}

export async function deleteWorkspaceEntry(options: {
  readonly canonicalRoot: string;
  readonly relativePath: string;
  readonly permanent: boolean;
  readonly linkOnly?: boolean;
  readonly hostEnv?: HostEnvironment;
  readonly trashImpl?: (targetAbs: string, kind: 'file' | 'directory') => Promise<void>;
}): Promise<DeleteWorkspaceEntryResult> {
  const rel = assertValidRelativeEntryPath(options.relativePath);
  const segments = rel.split('/');
  const parentSegments = segments.slice(0, -1);
  const baseName = segments[segments.length - 1]!;
  const { realDir: realParent } = await ensureContainedParentDirectory(
    options.canonicalRoot,
    parentSegments,
    false,
  );
  const targetAbs = join(realParent, baseName);
  const canonicalRelRaw = toPosixRelPath(relative(options.canonicalRoot, targetAbs));
  const canonicalRel =
    canonicalRelRaw && !canonicalRelRaw.startsWith('..') ? canonicalRelRaw : rel;

  let targetStat;
  try {
    targetStat = await lstat(targetAbs);
  } catch (err) {
    throw mapFsError(err, rel);
  }

  const isSymlink = targetStat.isSymbolicLink();
  if (options.linkOnly && !options.permanent) {
    throw new WorkspaceFileError('INVALID_NAME', 'Link removal requires permanent deletion.');
  }
  if (options.linkOnly && !isSymlink) {
    throw new WorkspaceFileError('CONFLICT_FILE_MODIFIED', 'The entry is no longer a link.');
  }
  let kind: 'file' | 'directory';
  if (isSymlink) {
    kind = 'file';
  } else if (targetStat.isDirectory()) {
    kind = 'directory';
    const realTarget = await realpath(targetAbs).catch((err) => {
      throw mapFsError(err, rel);
    });
    if (
      !isRealpathWithinRoot(realTarget, options.canonicalRoot) ||
      pathKey(realTarget) === pathKey(options.canonicalRoot)
    ) {
      throw new WorkspaceFileError(
        'OUTSIDE_WORKSPACE',
        `Refusing to delete directory outside workspace root: "${rel}".`,
      );
    }
  } else if (targetStat.isFile()) {
    kind = 'file';
  } else {
    throw new WorkspaceFileError('NOT_REGULAR_FILE', `Entry cannot be deleted: "${rel}".`);
  }

  await revalidateParentContainment(realParent, options.canonicalRoot, rel);

  const hostEnv = options.hostEnv ?? detectHostEnvironment();
  if (!options.permanent) {
    if (hostEnv.platform !== 'win32') {
      throw new WorkspaceFileError(
        'INVALID_NAME',
        'Recycle Bin deletion is only supported on Windows; confirm permanent deletion instead.',
      );
    }
    if (isSymlink) {
      const realLinkTarget = await realpath(targetAbs).catch(() => '');
      if (!realLinkTarget || !isRealpathWithinRoot(realLinkTarget, options.canonicalRoot)) {
        throw new WorkspaceFileError(
          'OUTSIDE_WORKSPACE',
          `Refusing to move escaping symlink to Recycle Bin: "${rel}".`,
        );
      }
    }
    try {
      await (options.trashImpl ?? moveEntryToWindowsRecycleBin)(targetAbs, kind);
    } catch (err) {
      throw mapFsError(err, rel);
    }
  } else {
    try {
      if (isSymlink) {
        const current = await lstat(targetAbs);
        if (!current.isSymbolicLink() || current.dev !== targetStat.dev || current.ino !== targetStat.ino) {
          throw new WorkspaceFileError('CONFLICT_FILE_MODIFIED', 'The link changed before removal.');
        }
        await unlink(targetAbs);
      } else if (kind === 'directory') {
        await rm(targetAbs, { recursive: true, force: false });
      } else {
        await unlink(targetAbs);
      }
    } catch (err) {
      throw mapFsError(err, rel);
    }
  }

  return {
    workspaceCwd: options.canonicalRoot,
    relativePath: canonicalRel,
    kind,
    permanent: options.permanent,
  };
}

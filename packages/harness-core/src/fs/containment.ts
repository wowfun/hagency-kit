import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

export function truncateUtf8Safe(
  text: string,
  maxUtf8Bytes: number,
): { readonly slice: string; readonly byteLength: number; readonly truncated: boolean } {
  if (maxUtf8Bytes <= 0 || text.length === 0) {
    return { slice: '', byteLength: 0, truncated: text.length > 0 };
  }
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxUtf8Bytes) {
    return { slice: text, byteLength: totalBytes, truncated: false };
  }

  let upperChars = Math.min(text.length, maxUtf8Bytes);
  if (
    upperChars > 0 &&
    upperChars < text.length &&
    text.charCodeAt(upperChars - 1) >= 0xd800 &&
    text.charCodeAt(upperChars - 1) <= 0xdbff &&
    text.charCodeAt(upperChars) >= 0xdc00 &&
    text.charCodeAt(upperChars) <= 0xdfff
  ) {
    upperChars -= 1;
  }
  const buf = Buffer.from(text.slice(0, upperChars), 'utf8');
  let end = Math.min(buf.length, maxUtf8Bytes);
  while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  const slice = end === 0 ? '' : buf.toString('utf8', 0, end);
  return {
    slice,
    byteLength: end,
    truncated: true,
  };
}

const MAX_SYMLINK_HOPS = 32;

function stripWinDevicePrefix(raw: string): string {
  if (/^[\\/]{2}\?[\\/]UNC[\\/]/i.test(raw)) {
    return `\\\\${raw.slice(8)}`;
  }
  if (/^[\\/]{2}\?[\\/]/.test(raw)) {
    return raw.slice(4);
  }
  return raw;
}

export function parseWindowsPathRoot(
  rawPath: string,
): { readonly root: string; readonly segments: string[] } | undefined {
  const cleaned = stripWinDevicePrefix(rawPath);
  if (!cleaned || cleaned.includes('\0')) {
    throw new Error('Path must be non-empty and must not contain NUL bytes');
  }

  if (cleaned.startsWith('/') || cleaned.startsWith('\\')) {
    const uncMatch = /^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)(?:[\\/](.*))?$/.exec(cleaned);
    if (
      !uncMatch ||
      !uncMatch[1] ||
      !uncMatch[2] ||
      uncMatch[1] === '.' ||
      uncMatch[1] === '..' ||
      uncMatch[2] === '.' ||
      uncMatch[2] === '..'
    ) {
      throw new Error(`Unsupported or malformed rooted/UNC path on Windows host: ${rawPath}`);
    }
    return {
      root: `\\\\${uncMatch[1]}\\${uncMatch[2]}\\`,
      segments: (uncMatch[3] ?? '').split(/[\\/]+/).filter(Boolean),
    };
  }

  if (/^[a-zA-Z]:(?![\\/])/.test(cleaned)) {
    throw new Error(`Unsupported drive-relative Windows path: ${rawPath}`);
  }

  const driveMatch = /^([a-zA-Z]:)[\\/](.*)$/.exec(cleaned);
  if (driveMatch && driveMatch[1]) {
    return {
      root: `${driveMatch[1]}\\`,
      segments: (driveMatch[2] ?? '').split(/[\\/]+/).filter(Boolean),
    };
  }

  return undefined;
}

function splitPosixRootedPath(rawPath: string): { root: string; segments: string[] } | undefined {
  if (!rawPath || rawPath.includes('\0')) {
    throw new Error('Path must be non-empty and must not contain NUL bytes');
  }
  if (
    /^[a-zA-Z]:(?:[\\/]|$)/.test(rawPath) ||
    rawPath.startsWith('\\\\') ||
    rawPath.startsWith('//')
  ) {
    throw new Error(`Untranslatable Windows/UNC path on POSIX host: ${rawPath}`);
  }
  if (!rawPath.startsWith('/')) {
    return undefined;
  }
  return {
    root: '/',
    segments: rawPath.slice(1).split('/').filter(Boolean),
  };
}

function parseHostPathRoot(
  rawPath: string,
): { readonly root: string; readonly segments: string[] } | undefined {
  return process.platform === 'win32'
    ? parseWindowsPathRoot(rawPath)
    : splitPosixRootedPath(rawPath);
}

export function canonicalizePathWithAncestor(
  targetPath: string,
  baseCwd?: string,
  depth = 0,
  precanonicalizedBaseCwd?: string,
): string {
  if (depth > MAX_SYMLINK_HOPS) {
    throw new Error(`Maximum symlink resolution depth exceeded for path: ${targetPath}`);
  }

  const parsedRoot = parseHostPathRoot(targetPath);

  let current: string;
  let queue: string[];

  if (parsedRoot) {
    current = parsedRoot.root;
    queue = [...parsedRoot.segments];
  } else {
    current =
      precanonicalizedBaseCwd ??
      canonicalizePathWithAncestor(baseCwd ?? process.cwd(), undefined, depth + 1);
    queue = targetPath.split(process.platform === 'win32' ? /[\\/]+/ : '/').filter(Boolean);
  }

  let hops = depth;
  let missingSegments: string[] = [];

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === '.' || seg === '') continue;

    if (seg === '..') {
      if (missingSegments.length > 0) {
        missingSegments.pop();
      } else {
        current = dirname(current);
      }
      continue;
    }

    if (missingSegments.length > 0) {
      missingSegments.push(seg);
      continue;
    }

    const nextCandidate = join(current, seg);
    try {
      const st = lstatSync(nextCandidate);
      if (st.isSymbolicLink()) {
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) {
          throw new Error(`Maximum symlink resolution depth exceeded for path: ${targetPath}`);
        }
        const rawLinkTarget = readlinkSync(nextCandidate);
        const parsedLinkRoot = parseHostPathRoot(rawLinkTarget);

        if (parsedLinkRoot) {
          current = parsedLinkRoot.root;
          missingSegments = [];
          queue.unshift(...parsedLinkRoot.segments);
        } else {
          const relSegs = rawLinkTarget
            .split(process.platform === 'win32' ? /[\\/]+/ : '/')
            .filter(Boolean);
          queue.unshift(...relSegs);
        }
        continue;
      }

      current = nextCandidate;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
      missingSegments.push(seg);
    }
  }

  if (process.platform === 'win32') {
    try {
      current = stripWinDevicePrefix(realpathSync.native(current));
    } catch {}
  }

  return missingSegments.length > 0 ? join(current, ...missingSegments) : current;
}

export function canonicalizeAllowedRoots(
  cwd: string,
  additionalDirectories: readonly string[] = [],
): readonly string[] {
  const canonicalCwd = canonicalizePathWithAncestor(cwd);
  return [
    canonicalCwd,
    ...additionalDirectories.map((root) =>
      canonicalizePathWithAncestor(root, cwd, 0, canonicalCwd),
    ),
  ];
}

function isRelativeOutsideRoot(relPath: string): boolean {
  if (relPath === '') return false;
  if (isAbsolute(relPath)) return true;
  if (relPath === '..') return true;
  return (
    relPath.startsWith(`..${sep}`) ||
    relPath.startsWith('../') ||
    relPath.startsWith('..\\')
  );
}

export function isPathWithinAllowedRoots(
  candidatePath: string,
  cwd: string,
  additionalDirectories: readonly string[] = [],
  precomputedCanonicalRoots?: readonly string[],
): boolean {
  let canonicalCandidate: string;
  let canonicalRoots: readonly string[];
  try {
    canonicalRoots =
      precomputedCanonicalRoots ?? canonicalizeAllowedRoots(cwd, additionalDirectories);
    canonicalCandidate = canonicalizePathWithAncestor(
      candidatePath,
      cwd,
      0,
      canonicalRoots[0],
    );
  } catch {
    return false;
  }

  for (const root of canonicalRoots) {
    const compareRoot = process.platform === 'win32' ? root.toLowerCase() : root;
    const compareCand =
      process.platform === 'win32' ? canonicalCandidate.toLowerCase() : canonicalCandidate;
    const rel = relative(compareRoot, compareCand);
    if (!isRelativeOutsideRoot(rel)) {
      return true;
    }
  }
  return false;
}

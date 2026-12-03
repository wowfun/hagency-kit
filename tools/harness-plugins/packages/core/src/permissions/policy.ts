import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type {
  ElicitationAnswerValue,
  PendingActionResolution,
  PermissionTier,
  RuntimePreference,
} from '../types.js';

export const PERMISSION_TIERS: readonly PermissionTier[] = [
  'read-only',
  'workspace-write',
  'auto-review',
  'full-access',
] as const;

export const RUNTIME_PREFERENCES: readonly RuntimePreference[] = [
  'auto',
  'native',
  'wsl',
  'windows',
] as const;

export const TIER_RANK: Readonly<Record<PermissionTier, number>> = {
  'read-only': 0,
  'workspace-write': 1,
  'auto-review': 2,
  'full-access': 3,
};

export function isPermissionTier(val: unknown): val is PermissionTier {
  return typeof val === 'string' && Object.prototype.hasOwnProperty.call(TIER_RANK, val);
}

export function assertPermissionTier(val: unknown, label = 'permissionTier'): PermissionTier {
  if (!isPermissionTier(val)) {
    throw new Error(
      `Invalid ${label} "${String(val)}": expected one of ${PERMISSION_TIERS.join(', ')}.`,
    );
  }
  return val;
}

export function isRuntimePreference(val: unknown): val is RuntimePreference {
  return (
    val === 'auto' || val === 'native' || val === 'wsl' || val === 'windows'
  );
}

export function assertRuntimePreference(val: unknown, label = 'runtime'): RuntimePreference {
  if (!isRuntimePreference(val)) {
    throw new Error(
      `Invalid ${label} "${String(val)}": expected one of ${RUNTIME_PREFERENCES.join(', ')}.`,
    );
  }
  return val;
}

export function minPermissionTier(...tiers: readonly PermissionTier[]): PermissionTier {
  if (tiers.length === 0) return 'read-only';
  let chosen: PermissionTier = assertPermissionTier(tiers[0]);
  for (let i = 1; i < tiers.length; i++) {
    const t = assertPermissionTier(tiers[i]);
    if (TIER_RANK[t] < TIER_RANK[chosen]) {
      chosen = t;
    }
  }
  return chosen;
}

export function clampPermissionTier(
  requested: PermissionTier | undefined,
  defaultTier: PermissionTier,
  maxTier: PermissionTier,
): PermissionTier {
  const validDefault = assertPermissionTier(defaultTier, 'defaultPermissionTier');
  const validMax = assertPermissionTier(maxTier, 'maxPermissionTier');
  const effective =
    requested !== undefined ? assertPermissionTier(requested, 'permissionTier') : validDefault;
  return minPermissionTier(effective, validMax);
}

export function parseActionResolutionInput(
  raw: unknown,
  kindField: 'decision' | 'outcome' = 'outcome',
): PendingActionResolution {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid resolution payload: expected an object.');
  }
  const r = raw as Record<string, unknown>;
  const kindVal = String(r[kindField] ?? '');

  switch (kindVal) {
    case 'selected':
      if (typeof r.optionId !== 'string' || r.optionId.length === 0) {
        throw new Error(`optionId must be a non-empty string when ${kindField}="selected"`);
      }
      return { outcome: 'selected', optionId: r.optionId };

    case 'approved':
      return {
        outcome: 'approved',
        ...(typeof r.rememberForSession === 'boolean'
          ? { rememberForSession: r.rememberForSession }
          : {}),
      };

    case 'denied':
      return {
        outcome: 'denied',
        ...(typeof r.reason === 'string' ? { reason: r.reason } : {}),
      };

    case 'cancelled':
      return { outcome: 'cancelled' };

    case 'answers': {
      if (
        r.answers === undefined
          ? kindField === 'outcome'
          : typeof r.answers !== 'object' || r.answers === null || Array.isArray(r.answers)
      ) {
        throw new Error(`answers must be a plain object when ${kindField}="answers"`);
      }
      const answers: Record<string, ElicitationAnswerValue> = {};
      if (r.answers) {
        for (const [k, v] of Object.entries(r.answers as Record<string, unknown>)) {
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            answers[k] = v;
          } else if (Array.isArray(v) && v.every((item) => typeof item === 'string')) {
            answers[k] = [...v];
          } else {
            throw new Error(
              `Invalid answer value for "${k}": expected string, number, boolean, or string[].`,
            );
          }
        }
      }
      return { outcome: 'answers', answers };
    }

    default:
      throw new Error(
        `Invalid ${kindField} "${kindVal}": expected one of approved, denied, cancelled, selected, answers.`,
      );
  }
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

/**
 * Single authoritative Windows path-root parser shared by syntax validation and
 * canonicalization so forward-slash UNC paths (`//server/share/...`), malformed UNC
 * prefixes (`///...`, `\\server`), drive-relative paths (`C:foo`), and root-relative
 * paths (`\foo`, `/foo`) can NEVER diverge between validation and resolution.
 */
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
  if (/^[a-zA-Z]:(?:[\\/]|$)/.test(rawPath) || rawPath.startsWith('\\\\') || rawPath.startsWith('//')) {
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

/**
 * Resolves `targetPath` left-to-right matching OS kernel path lookup semantics:
 * - Resolves live AND dangling symlinks component-by-component before applying `..`.
 * - Avoids redundant per-segment `realpathSync` calls on non-symlink entries (calling
 *   `realpathSync.native` at most once on `win32` to expand 8.3 short names).
 * - Accepts `precanonicalizedBaseCwd` so relative checks reuse precomputed canonical `cwd`.
 */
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
    queue = targetPath
      .split(process.platform === 'win32' ? /[\\/]+/ : '/')
      .filter(Boolean);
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

  // On Windows, expand 8.3 short names (`RUNNER~1`) once on the deepest existing directory/file.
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

export interface EvaluatePermissionInput {
  readonly tier: PermissionTier;
  readonly operation: 'read' | 'write' | 'delete' | 'execute' | 'other';
  readonly cwd: string;
  readonly additionalDirectories?: readonly string[];
  readonly canonicalRoots?: readonly string[];
  readonly paths?: readonly string[];
  readonly allowEmptyPaths?: boolean;
}

export function evaluatePermissionPolicy(
  input: EvaluatePermissionInput,
): 'allow' | 'escalate' {
  const tier = assertPermissionTier(input.tier, 'permissionTier');
  const {
    operation,
    cwd,
    additionalDirectories = [],
    canonicalRoots,
    paths = [],
    allowEmptyPaths = false,
  } = input;

  if (tier === 'full-access') {
    return 'allow';
  }

  const hasVerifiedContainment =
    paths.length > 0
      ? paths.every((p) =>
          isPathWithinAllowedRoots(p, cwd, additionalDirectories, canonicalRoots),
        )
      : allowEmptyPaths;

  switch (tier) {
    case 'read-only':
      if (operation === 'read') {
        return hasVerifiedContainment ? 'allow' : 'escalate';
      }
      return 'escalate';

    case 'workspace-write':
    case 'auto-review':
      if (operation === 'read') {
        return hasVerifiedContainment ? 'allow' : 'escalate';
      }
      if (operation === 'write' || operation === 'delete') {
        return paths.length > 0 && hasVerifiedContainment ? 'allow' : 'escalate';
      }
      return 'escalate';

    default: {
      const _exhaustive: never = tier;
      throw new Error(`Unhandled permissionTier: ${String(_exhaustive)}`);
    }
  }
}

import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  assertCancelScope,
  assertCodexWindowsSandboxMode,
  assertEffortIdentifier,
  assertInspectAction,
  assertOnApprovalRequest,
  assertPermissionTier,
  assertRuntimePreference,
  assertTurnIntent,
  CANCEL_SCOPES,
  clampPermissionTier,
  CODEX_WINDOWS_SANDBOX_MODES,
  INSPECT_ACTIONS,
  isCodexWindowsSandboxMode,
  isEffortIdentifier,
  isPermissionTier,
  isRuntimePreference,
  isTurnIntent,
  minPermissionTier,
  ON_APPROVAL_REQUEST_MODES,
  PERMISSION_TIERS,
  RUNTIME_PREFERENCES,
  TIER_RANK,
  tierRank,
  TURN_INTENTS,
} from '../pure/contracts.js';
import type {
  ElicitationAnswerValue,
  PendingActionResolution,
  PermissionTier,
} from '../types.js';

export {
  assertCancelScope,
  assertCodexWindowsSandboxMode,
  assertEffortIdentifier,
  assertInspectAction,
  assertOnApprovalRequest,
  assertPermissionTier,
  assertRuntimePreference,
  assertTurnIntent,
  CANCEL_SCOPES,
  clampPermissionTier,
  CODEX_WINDOWS_SANDBOX_MODES,
  INSPECT_ACTIONS,
  isCodexWindowsSandboxMode,
  isEffortIdentifier,
  isPermissionTier,
  isRuntimePreference,
  isTurnIntent,
  minPermissionTier,
  ON_APPROVAL_REQUEST_MODES,
  PERMISSION_TIERS,
  RUNTIME_PREFERENCES,
  TIER_RANK,
  tierRank,
  TURN_INTENTS,
};

const SESSION_ALIAS_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export function assertSessionAliasName(val: unknown, label = 'name'): string {
  if (typeof val !== 'string') {
    throw new Error(`Invalid ${label}: expected a lowercase alias string.`);
  }
  const trimmed = val.trim();
  if (!SESSION_ALIAS_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid ${label} "${trimmed}": expected 1-32 lowercase letters, digits, or hyphens starting with a letter.`,
    );
  }
  if (trimmed === 'lead') {
    throw new Error(
      `Invalid ${label} "${trimmed}": reserved identifier cannot be used as a session alias.`,
    );
  }
  return trimmed;
}

/**
 * Truncates `text` to at most `maxUtf8Bytes` UTF-8 bytes without splitting UTF-16 surrogate
 * pairs so multi-byte CJK and astral emoji strings strictly obey byte caps.
 */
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

  let lo = 0;
  let hi = Math.min(text.length, maxUtf8Bytes);
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    const splitsPair =
      mid > 0 &&
      mid < text.length &&
      text.charCodeAt(mid - 1) >= 0xd800 &&
      text.charCodeAt(mid - 1) <= 0xdbff &&
      text.charCodeAt(mid) >= 0xdc00 &&
      text.charCodeAt(mid) <= 0xdfff;

    if (!splitsPair) {
      if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxUtf8Bytes) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
      continue;
    }

    if (mid - 1 > lo) {
      const beforePair = mid - 1;
      if (Buffer.byteLength(text.slice(0, beforePair), 'utf8') <= maxUtf8Bytes) {
        lo = beforePair;
      } else {
        hi = beforePair - 1;
      }
      continue;
    }

    // `mid - 1 === lo`: `[lo, lo + 1]` is a surrogate pair at the lower boundary.
    if (hi < lo + 2) {
      hi = lo;
      break;
    }
    const afterPair = lo + 2;
    if (Buffer.byteLength(text.slice(0, afterPair), 'utf8') <= maxUtf8Bytes) {
      lo = afterPair;
    } else {
      hi = lo;
    }
  }

  if (lo > 0 && lo < text.length) {
    const prev = text.charCodeAt(lo - 1);
    const curr = text.charCodeAt(lo);
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
      lo -= 1;
    }
  }

  const slice = text.slice(0, lo);
  return {
    slice,
    byteLength: Buffer.byteLength(slice, 'utf8'),
    truncated: true,
  };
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
 * Strict Windows root parser for workspace containment checks:
 * - Accepts `C:\...` / `C:/...`, `\\?\C:\...`, `\\?\UNC\server\share\...`, and `\\server\share\...`
 * - Rejects drive-relative (`C:foo`) and drive-less rooted (`\Windows\...`, `/foo`) paths where
 *   Node's `path.win32.isAbsolute('/foo') === true` would otherwise resolve against the daemon's
 *   current working drive rather than an explicit root.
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

  if (process.platform === 'win32') {
    // Expand Windows 8.3 short filenames (`PROGRA~1`) and resolve NTFS junctions on the deepest existing ancestor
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

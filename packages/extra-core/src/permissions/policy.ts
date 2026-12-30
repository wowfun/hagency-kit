import { isPathWithinAllowedRoots } from '@hagency/harness-core';
import { assertPermissionTier } from '../pure/contracts.js';
import type {
  ElicitationAnswerValue,
  PendingActionResolution,
  PermissionTier,
} from '../types.js';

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

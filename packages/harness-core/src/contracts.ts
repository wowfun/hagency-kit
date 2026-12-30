import type {
  CodexWindowsSandboxMode,
  InteractiveAccessProfile,
  RuntimePreference,
} from './types.js';

export const RUNTIME_PREFERENCES: readonly RuntimePreference[] = [
  'auto',
  'native',
  'wsl',
  'windows',
] as const;

export const CODEX_WINDOWS_SANDBOX_MODES: readonly CodexWindowsSandboxMode[] = [
  'auto',
  'mxc',
  'unelevated',
  'elevated',
  'inherit',
] as const;

const EFFORT_IDENTIFIER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;

export function isRuntimePreference(val: unknown): val is RuntimePreference {
  return val === 'auto' || val === 'native' || val === 'wsl' || val === 'windows';
}

export function assertRuntimePreference(val: unknown, label = 'runtime'): RuntimePreference {
  if (!isRuntimePreference(val)) {
    throw new Error(
      `Invalid ${label} "${String(val)}": expected one of ${RUNTIME_PREFERENCES.join(', ')}.`,
    );
  }
  return val;
}

export function isCodexWindowsSandboxMode(val: unknown): val is CodexWindowsSandboxMode {
  return (
    val === 'auto' ||
    val === 'mxc' ||
    val === 'unelevated' ||
    val === 'elevated' ||
    val === 'inherit'
  );
}

export function assertCodexWindowsSandboxMode(
  val: unknown,
  label = 'windowsSandbox',
): CodexWindowsSandboxMode {
  if (!isCodexWindowsSandboxMode(val)) {
    throw new Error(
      `Invalid ${label} "${String(val)}": expected one of ${CODEX_WINDOWS_SANDBOX_MODES.join(', ')}.`,
    );
  }
  return val;
}

export function isEffortIdentifier(val: unknown): val is string {
  return typeof val === 'string' && EFFORT_IDENTIFIER_PATTERN.test(val.trim());
}

export function assertEffortIdentifier(val: unknown, label = 'effort'): string {
  if (typeof val !== 'string' || !EFFORT_IDENTIFIER_PATTERN.test(val.trim())) {
    throw new Error(
      `Invalid ${label} "${String(val)}": expected 1-64 alphanumeric/._:- characters starting with a letter or digit.`,
    );
  }
  return val.trim();
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function slicePreservingSurrogates(text: string, start: number, maxLen: number): string {
  if (start >= text.length || maxLen <= 0) return '';
  let actualStart = Math.max(0, start);
  if (
    actualStart > 0 &&
    actualStart < text.length &&
    isLowSurrogate(text.charCodeAt(actualStart)) &&
    isHighSurrogate(text.charCodeAt(actualStart - 1))
  ) {
    actualStart += 1;
    if (actualStart >= text.length) return '';
  }

  let end = Math.min(text.length, actualStart + maxLen);
  if (
    end < text.length &&
    end > actualStart &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    if (end - 1 > actualStart) {
      end -= 1;
    } else {
      end += 1;
    }
  }
  return text.slice(actualStart, end);
}

export function appendCappedSurrogateSafe(
  current: string,
  delta: string,
  maxChars: number,
): { readonly next: string; readonly truncated: boolean } {
  if (!delta || maxChars <= 0) {
    return { next: current, truncated: delta.length > 0 && maxChars <= 0 };
  }
  if (current.length >= maxChars) {
    return { next: current, truncated: true };
  }
  const remaining = maxChars - current.length;
  if (delta.length <= remaining) {
    return { next: current + delta, truncated: false };
  }
  const chunk = slicePreservingSurrogates(delta, 0, remaining);
  const clamped = chunk.length > remaining ? '' : chunk;
  return { next: current + clamped, truncated: true };
}

export function isAutoReviewAccessProfile(
  profile: Pick<InteractiveAccessProfile, 'autoReviewEdits' | 'privilegeRank'>,
): boolean {
  return profile.autoReviewEdits ?? profile.privilegeRank >= 2;
}

export interface BuiltinAcpProfileDefaults {
  readonly extraArgs?: readonly string[];
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly preferredModes: readonly string[];
  readonly spawnIsolationBucket?: string;
}

const OPENCODE_READ_ONLY_PERMISSION = JSON.stringify({
  '*': 'deny',
  read: 'allow',
  glob: 'allow',
  grep: 'allow',
  list: 'allow',
  question: 'allow',
  todoread: 'allow',
});

const OPENCODE_ASK_MUTATIONS_PERMISSION = JSON.stringify({
  '*': 'ask',
  read: 'allow',
  glob: 'allow',
  grep: 'allow',
  list: 'allow',
  question: 'allow',
  todoread: 'allow',
  todowrite: 'allow',
});

const OPENCODE_FULL_ACCESS_PERMISSION = JSON.stringify({
  '*': 'allow',
  question: 'allow',
});

/**
 * Single authoritative mapping from `InteractiveAccessProfile` capabilities to
 * built-in ACP agent launch flags, environment isolation variables, preferred
 * session modes, and process-reuse isolation buckets.
 */
export function deriveBuiltinAcpProfileDefaults(
  targetId: string,
  profile: Pick<
    InteractiveAccessProfile,
    'requiresReadOnlyMode' | 'autoReviewEdits' | 'autoApproveSingleAllowOnce' | 'privilegeRank'
  >,
): BuiltinAcpProfileDefaults | undefined {
  const isReadOnly = profile.requiresReadOnlyMode === true;
  const isFull = profile.autoApproveSingleAllowOnce === true;
  const isAutoReview = isAutoReviewAccessProfile(profile);

  switch (targetId) {
    case 'agy':
      return {
        spawnIsolationBucket: isFull ? 'dangerously-skip-permissions' : 'sandbox',
        preferredModes: isReadOnly
          ? ['plan', 'read-only']
          : isFull || isAutoReview
            ? ['accept-edits', 'auto']
            : ['auto', 'default', 'workspace-write'],
        extraArgs: isFull ? ['--dangerously-skip-permissions'] : ['--sandbox'],
        extraEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      };

    case 'dsh': {
      const dshMode = isReadOnly
        ? 'read-only'
        : isFull
          ? 'danger-full-access'
          : 'workspace-write';
      return {
        spawnIsolationBucket: dshMode,
        preferredModes: isReadOnly
          ? ['read-only', 'plan']
          : isFull
            ? ['danger-full-access', 'full-access', 'auto']
            : isAutoReview
              ? ['auto', 'accept-edits']
              : ['auto', 'workspace-write', 'default'],
        extraEnv: { DSH_PERMISSION_MODE: dshMode },
      };
    }

    case 'opencode': {
      const bucket = isReadOnly ? 'read-only' : isFull ? 'full-access' : 'ask';
      return {
        spawnIsolationBucket: bucket,
        preferredModes: isReadOnly ? ['plan'] : ['build'],
        extraEnv: {
          OPENCODE_PERMISSION:
            bucket === 'read-only'
              ? OPENCODE_READ_ONLY_PERMISSION
              : bucket === 'full-access'
                ? OPENCODE_FULL_ACCESS_PERMISSION
                : OPENCODE_ASK_MUTATIONS_PERMISSION,
        },
      };
    }

    case 'codex-acp': {
      const initialMode = isReadOnly
        ? 'read-only'
        : isFull
          ? 'agent-full-access'
          : isAutoReview
            ? 'agent'
            : 'workspace-write';
      return {
        preferredModes: initialMode === 'agent' ? ['agent', 'workspace-write'] : [initialMode],
        extraEnv: { INITIAL_AGENT_MODE: initialMode },
      };
    }

    case 'gemini':
      return {
        preferredModes: isReadOnly
          ? ['plan', 'read-only']
          : isFull
            ? ['yolo', 'full-access']
            : isAutoReview
              ? ['auto_edit', 'accept-edits', 'auto']
              : ['default', 'auto', 'workspace-write'],
      };

    default:
      return undefined;
  }
}

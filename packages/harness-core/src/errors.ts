import type { TokenUsage } from './types.js';

export type ExecutionStage =
  | 'resolve'
  | 'spawn'
  | 'initialize'
  | 'create_session'
  | 'select_options'
  | 'verify_selection'
  | 'await_ready'
  | 'prompt'
  | 'close';

/**
 * Failure-only dispatch state attached to `HarnessExecutionError`.
 * Successful settlements return normally and never throw `HarnessExecutionError`.
 */
export type FailureDispatchState =
  | 'not_sent'
  | 'rejected_by_peer'
  | 'dispatched_uncertain';

export interface ObservedRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export function redactSecrets(text: string, secrets: readonly string[] | undefined): string {
  if (!text || !secrets || secrets.length === 0) return text;
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4 && out.includes(secret)) {
      out = out.split(secret).join('[redacted]');
    }
  }
  return out;
}

export function redactUnknownValue(
  value: unknown,
  secrets: readonly string[] | undefined,
  depth = 0,
): unknown {
  if (!secrets || secrets.length === 0 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return redactSecrets(value, secrets);
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (depth > 8) {
    return '[truncated]';
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknownValue(item, secrets, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    out[key] = redactUnknownValue(val, secrets, depth + 1);
  }
  return out;
}

export interface HarnessExecutionErrorInit {
  readonly message: string;
  readonly stage: ExecutionStage;
  readonly dispatchState: FailureDispatchState;
  readonly handleState: 'usable' | 'closed';
  readonly timedOut?: boolean;
  readonly rpcError?: ObservedRpcError;
  readonly httpStatus?: number;
  readonly retryAt?: string;
  readonly stderrTail?: string;
  readonly tokenUsage?: TokenUsage;
  readonly usageUpdates?: readonly Record<string, unknown>[];
  readonly redactionSecrets?: readonly string[];
  readonly cause?: unknown;
}

/**
 * Protocol-neutral execution failure carrying observed transport, stage, dispatch,
 * handle, raw RPC/HTTP metadata, and known billing usage.
 * All message, stderr, and RPC data fields are scrubbed with `redactionSecrets` at construction.
 */
export class HarnessExecutionError extends Error {
  override readonly name = 'HarnessExecutionError';
  readonly stage: ExecutionStage;
  readonly dispatchState: FailureDispatchState;
  readonly handleState: 'usable' | 'closed';
  readonly timedOut: boolean;
  readonly rpcError?: ObservedRpcError;
  readonly httpStatus?: number;
  readonly retryAt?: string;
  readonly stderrTail?: string;
  readonly tokenUsage?: TokenUsage;
  readonly usageUpdates?: readonly Record<string, unknown>[];
  /** Compatibility projection for `SessionPool` (`false` iff prompt never took effect). */
  readonly promptDispatched: boolean;
  readonly handleClosed: boolean;

  constructor(init: HarnessExecutionErrorInit) {
    const secrets = init.redactionSecrets;
    const cleanMessage = redactSecrets(init.message, secrets);
    super(cleanMessage, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.stage = init.stage;
    this.dispatchState = init.dispatchState;
    this.handleState = init.handleState;
    this.timedOut = Boolean(init.timedOut);
    this.promptDispatched = init.dispatchState === 'dispatched_uncertain';
    this.handleClosed = init.handleState === 'closed';
    if (init.rpcError) {
      this.rpcError = {
        code: init.rpcError.code,
        message: redactSecrets(init.rpcError.message, secrets),
        ...(init.rpcError.data !== undefined
          ? { data: redactUnknownValue(init.rpcError.data, secrets) }
          : {}),
      };
    }
    if (typeof init.httpStatus === 'number' && Number.isFinite(init.httpStatus)) {
      this.httpStatus = init.httpStatus;
    }
    if (typeof init.retryAt === 'string' && init.retryAt.length > 0) {
      this.retryAt = redactSecrets(init.retryAt, secrets);
    }
    if (typeof init.stderrTail === 'string' && init.stderrTail.length > 0) {
      this.stderrTail = redactSecrets(init.stderrTail, secrets);
    }
    if (init.tokenUsage) {
      this.tokenUsage = init.tokenUsage;
    }
    if (init.usageUpdates && init.usageUpdates.length > 0) {
      this.usageUpdates = redactUnknownValue(
        init.usageUpdates,
        secrets,
      ) as readonly Record<string, unknown>[];
    }
  }
}

export function isHarnessExecutionError(value: unknown): value is HarnessExecutionError {
  return (
    value instanceof HarnessExecutionError ||
    (Boolean(value) &&
      typeof value === 'object' &&
      (value as { name?: unknown }).name === 'HarnessExecutionError' &&
      typeof (value as { stage?: unknown }).stage === 'string' &&
      typeof (value as { dispatchState?: unknown }).dispatchState === 'string')
  );
}

export class UnsupportedWindowsShimError extends Error {
  override readonly name = 'UnsupportedWindowsShimError';
  readonly code = 'UNSUPPORTED_WINDOWS_SHIM' as const;
  readonly shimPath: string;
  readonly reason: string;

  constructor(shimPath: string, reason: string) {
    super(
      `MANUAL_ACTION: Cannot resolve a literal executable or JavaScript entrypoint from agent shim (${reason}); configure its entrypoint directly: ${shimPath}`,
    );
    this.shimPath = shimPath;
    this.reason = reason;
  }
}

export function isUnsupportedWindowsShimError(
  value: unknown,
): value is UnsupportedWindowsShimError {
  return (
    value instanceof UnsupportedWindowsShimError ||
    (Boolean(value) &&
      typeof value === 'object' &&
      (value as { code?: unknown }).code === 'UNSUPPORTED_WINDOWS_SHIM')
  );
}

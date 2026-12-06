import type { Readable, Writable } from 'node:stream';
import {
  assertPermissionTier,
  NdjsonLineFramer,
  type PermissionTier,
  type StopReason,
} from '@hagency/subagent-core';

type JsonObject = Record<string, unknown>;

const MAX_CODEX_LINE_BYTES = 32 * 1024 * 1024;

export const SERVER_REQUEST_ALREADY_RESOLVED = Symbol('SERVER_REQUEST_ALREADY_RESOLVED');
export const CODEX_RPC_TIMEOUT_CODE = 'CODEX_RPC_TIMEOUT';

export function isCodexRpcTimeoutError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err as Error & { code?: string }).code === CODEX_RPC_TIMEOUT_CODE
  );
}

export function sanitizeUnicodeText(input: string): string {
  return input.toWellFormed();
}

const FULL_ACCESS_GRANULAR_APPROVAL_POLICY = {
  granular: {
    mcp_elicitations: true,
    request_permissions: false,
    rules: false,
    sandbox_approval: false,
    skill_approval: false,
  },
} as const;

export function mapPermissionTierToThreadStartParams(
  rawTier: PermissionTier,
  targetExtraRoots: readonly string[],
): JsonObject {
  const tier = assertPermissionTier(rawTier, 'permissionTier');
  const extraCfg =
    targetExtraRoots.length > 0
      ? { config: { 'sandbox_workspace_write.writable_roots': [...targetExtraRoots] } }
      : {};

  switch (tier) {
    case 'read-only':
      return {
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        ...extraCfg,
      };
    case 'workspace-write':
      return {
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        ...extraCfg,
      };
    case 'auto-review':
      return {
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        ...extraCfg,
      };
    case 'full-access':
      // Omit `approvalsReviewer` under `full-access` (`Orca` MDM rule) and keep MCP elicitations enabled (`T3Code` rule).
      return {
        sandbox: 'danger-full-access',
        approvalPolicy: FULL_ACCESS_GRANULAR_APPROVAL_POLICY,
      };
    default: {
      const _exhaustive: never = tier;
      throw new Error(`Unhandled permissionTier: ${String(_exhaustive)}`);
    }
  }
}

export function mapPermissionTierToTurnStartParams(
  rawTier: PermissionTier,
  targetCwd: string,
  targetExtraRoots: readonly string[],
): JsonObject {
  const tier = assertPermissionTier(rawTier, 'permissionTier');
  const writableRoots = [targetCwd, ...targetExtraRoots];
  switch (tier) {
    case 'read-only':
      return {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandboxPolicy: {
          type: 'readOnly',
          networkAccess: false,
        },
      };
    case 'workspace-write':
      return {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots,
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      };
    case 'auto-review':
      return {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots,
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      };
    case 'full-access':
      return {
        approvalPolicy: FULL_ACCESS_GRANULAR_APPROVAL_POLICY,
        sandboxPolicy: {
          type: 'dangerFullAccess',
        },
      };
    default: {
      const _exhaustive: never = tier;
      throw new Error(`Unhandled permissionTier: ${String(_exhaustive)}`);
    }
  }
}

export interface CodexRpcCallbacks {
  onNotification(method: string, params: JsonObject): void;
  onServerRequest(reqId: number | string, method: string, params: JsonObject): Promise<unknown>;
  onProtocolClosed(err?: Error): void;
}

export class CodexJsonRpcPeer {
  private nextRequestId = 1;
  private readonly pending = new Map<
    number,
    {
      readonly timer?: NodeJS.Timeout;
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
    }
  >();
  private readonly framer: NdjsonLineFramer;
  private closed = false;
  private resolveStdoutEnded!: () => void;
  readonly stdoutEnded: Promise<void>;

  constructor(
    private readonly stdout: Readable,
    private readonly stdin: Writable,
    private readonly callbacks: CodexRpcCallbacks,
  ) {
    this.stdoutEnded = new Promise<void>((resolve) => {
      this.resolveStdoutEnded = resolve;
    });

    this.framer = new NdjsonLineFramer(
      MAX_CODEX_LINE_BYTES,
      (line) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('{')) return;
        let msg: JsonObject;
        try {
          msg = JSON.parse(trimmed) as JsonObject;
        } catch {
          return;
        }
        try {
          this.dispatchFrame(msg);
        } catch (err: unknown) {
          this.failAll(err instanceof Error ? err : new Error(String(err)));
        }
      },
      (err) => {
        this.failAll(err);
      },
    );

    this.stdout.on('data', this.onData);
    this.stdout.on('end', this.onEnd);
    this.stdout.on('error', this.onError);
    this.stdin.on('error', () => {});
  }

  requestWithReceipt(method: string, params: JsonObject, timeoutMs?: number): Promise<unknown> {
    if (this.closed || this.stdin.destroyed || !this.stdin.writable) {
      return Promise.reject(
        new Error(`Codex app-server stdin is closed before sending ${method}`),
      );
    }
    const id = this.nextRequestId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer =
        timeoutMs !== undefined
          ? setTimeout(() => {
              if (this.pending.delete(id)) {
                const err = new Error(
                  `Codex RPC "${method}" timed out after ${timeoutMs}ms`,
                ) as Error & { code?: string };
                err.code = CODEX_RPC_TIMEOUT_CODE;
                reject(err);
              }
            }, timeoutMs)
          : undefined;

      this.pending.set(id, { timer, resolve, reject });
      const sent = this.writeFrame({ jsonrpc: '2.0', id, method, params }, (err) => {
        if (err) {
          const entry = this.pending.get(id);
          if (entry) {
            if (entry.timer) clearTimeout(entry.timer);
            this.pending.delete(id);
            entry.reject(err);
          }
        }
      });
      if (!sent) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`Codex app-server stdin became unwritable while sending ${method}`));
      }
    });
  }

  request(method: string, params: JsonObject, timeoutMs?: number): Promise<unknown> {
    return this.requestWithReceipt(method, params, timeoutMs);
  }

  notify(method: string, params?: JsonObject): void {
    if (this.closed) return;
    if (params !== undefined) {
      this.writeFrame({ jsonrpc: '2.0', method, params });
    } else {
      this.writeFrame({ jsonrpc: '2.0', method });
    }
  }

  close(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.framer.clear();
    this.stdout.off('data', this.onData);
    this.stdout.off('end', this.onEnd);
    this.stdout.off('error', this.onError);
    this.resolveStdoutEnded();

    const err = reason ?? new Error('Codex app-server connection closed');
    for (const [, waiter] of this.pending) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.pending.clear();
  }

  private writeFrame(
    payload: Record<string, unknown>,
    onWriteResult?: (err?: Error | null) => void,
  ): boolean {
    if (this.closed || this.stdin.destroyed || !this.stdin.writable) return false;
    this.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8', onWriteResult);
    return true;
  }

  private readonly onData = (chunk: Buffer | string): void => {
    this.framer.push(chunk);
  };

  private dispatchFrame(msg: JsonObject): void {
    const hasId = 'id' in msg && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    if (hasId && !hasMethod) {
      const numId = typeof msg.id === 'number' ? msg.id : Number(msg.id);
      const pending = this.pending.get(numId);
      if (!pending) return;
      if (pending.timer) clearTimeout(pending.timer);
      this.pending.delete(numId);

      if ('error' in msg && msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as JsonObject;
        const code = errObj.code !== undefined ? ` (code=${String(errObj.code)})` : '';
        pending.reject(
          new Error(`${String(errObj.message ?? 'Codex app-server JSON-RPC error')}${code}`),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (hasId && hasMethod) {
      const reqId = typeof msg.id === 'number' || typeof msg.id === 'string' ? msg.id : String(msg.id);
      const method = msg.method as string;
      const params =
        msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
          ? (msg.params as JsonObject)
          : {};

      void this.callbacks.onServerRequest(reqId, method, params).then(
        (result) => {
          if (result === SERVER_REQUEST_ALREADY_RESOLVED) return;
          this.writeFrame({
            jsonrpc: '2.0',
            id: reqId,
            result: result ?? {},
          });
        },
        (err: unknown) => {
          this.writeFrame({
            jsonrpc: '2.0',
            id: reqId,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : String(err),
            },
          });
        },
      );
      return;
    }

    if (hasMethod) {
      const method = msg.method as string;
      const params =
        msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
          ? (msg.params as JsonObject)
          : {};
      this.callbacks.onNotification(method, params);
    }
  }

  private readonly onEnd = (): void => {
    try {
      this.framer.flush();
    } catch {}
    this.resolveStdoutEnded();
    this.failAll(new Error('Codex app-server stdout stream ended'));
  };

  private readonly onError = (err: Error): void => {
    this.resolveStdoutEnded();
    this.failAll(err);
  };

  private failAll(err: Error): void {
    if (this.closed) return;
    this.close(err);
    this.callbacks.onProtocolClosed(err);
  }
}

export function classifyCodexTurnTerminal(turn: JsonObject): {
  readonly stopReason: StopReason;
  readonly diagnostic?: string;
} {
  const status = String(turn.status ?? '');
  if (status === 'completed') {
    return { stopReason: 'completed' };
  }
  if (status === 'interrupted' || status === 'cancelled') {
    return { stopReason: 'cancelled' };
  }
  const errObj =
    turn.error && typeof turn.error === 'object' ? (turn.error as JsonObject) : undefined;
  const info = errObj?.codexErrorInfo;
  if (info === 'contextWindowExceeded') {
    return {
      stopReason: 'max_tokens',
      diagnostic: String(errObj?.message ?? 'Codex context window exceeded'),
    };
  }
  if (info === 'cyberPolicy' || info === 'misalignmentPolicyViolation') {
    return {
      stopReason: 'refusal',
      diagnostic: String(errObj?.message ?? `Codex policy refusal (${info})`),
    };
  }
  return {
    stopReason: 'error',
    diagnostic: String(errObj?.message ?? `Codex turn ended with status "${status}"`),
  };
}

import type { SubagentGlobalConfig } from './config.js';

export type PermissionTier = 'read-only' | 'workspace-write' | 'auto-review' | 'full-access';

export type RuntimePreference = 'auto' | 'native' | 'wsl' | 'windows';

export type ResolvedRuntime = 'wsl' | 'linux' | 'windows' | 'darwin';

export type SessionState =
  | 'starting'
  | 'idle'
  | 'running'
  | 'requires_action'
  | 'closing'
  | 'closed'
  | 'failed';

export type StopReason =
  | 'completed'
  | 'cancelled'
  | 'max_tokens'
  | 'max_turn_requests'
  | 'refusal'
  | 'error';

export type ElicitationAnswerValue = string | number | boolean | readonly string[];

export interface PendingActionOption {
  readonly optionId: string;
  readonly label: string;
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | 'choice';
}

export interface PendingActionQuestion {
  readonly id: string;
  readonly header?: string;
  readonly question: string;
  readonly isSecret?: boolean;
  readonly isOther?: boolean;
  readonly options?: ReadonlyArray<{
    readonly label: string;
    readonly description?: string;
  }>;
}

export interface PendingActionRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly kind: 'permission' | 'user_input' | 'elicitation';
  readonly title: string;
  readonly toolKind?: string;
  readonly operation?: 'read' | 'write' | 'delete' | 'execute' | 'other';
  readonly scopeKey?: string;
  readonly locations?: readonly string[];
  readonly schemaSummary?: readonly string[];
  readonly detailsPreview?: string;
  readonly detailsTruncated?: boolean;
  readonly detailsTotalChars?: number;
  readonly details?: Record<string, unknown>;
  readonly questions?: readonly PendingActionQuestion[];
  readonly options?: readonly PendingActionOption[];
  readonly createdAt: number;
}

export type PendingActionResolution =
  | { readonly outcome: 'selected'; readonly optionId: string }
  | { readonly outcome: 'answers'; readonly answers: Record<string, ElicitationAnswerValue> }
  | { readonly outcome: 'approved'; readonly rememberForSession?: boolean }
  | { readonly outcome: 'denied'; readonly reason?: string }
  | { readonly outcome: 'cancelled' };

export type SessionEventPayload =
  | { readonly type: 'turn_started'; readonly turnId: string }
  | { readonly type: 'text_delta'; readonly text: string }
  | { readonly type: 'thought_delta'; readonly text: string }
  | {
      readonly type: 'tool_call';
      readonly toolCallId: string;
      readonly title: string;
      readonly kind?: string;
      readonly status: 'pending' | 'in_progress' | 'completed' | 'failed';
      readonly locations?: readonly string[];
      readonly outputDelta?: string;
    }
  | {
      readonly type: 'plan_updated';
      readonly entries: ReadonlyArray<{ readonly content: string; readonly status: string }>;
    }
  | {
      readonly type: 'action_required';
      readonly requestId: string;
      readonly kind: PendingActionRequest['kind'];
      readonly title: string;
    }
  | {
      readonly type: 'action_resolved';
      readonly requestId: string;
      readonly outcome: PendingActionResolution['outcome'];
    }
  | {
      readonly type: 'turn_completed';
      readonly turnId: string;
      readonly stopReason: StopReason;
      readonly finalText: string;
      readonly diagnostic?: string;
    };

export interface SessionEvent {
  readonly seq: number;
  readonly timestamp: number;
  readonly payload: SessionEventPayload;
}

export interface DriverOpenSpec {
  readonly sessionId: string;
  readonly cwd: string;
  readonly additionalDirectories: readonly string[];
  readonly permissionTier: PermissionTier;
  readonly maxPermissionTier: PermissionTier;
  readonly runtimePreference: RuntimePreference;
  readonly target?: string;
  readonly model?: string;
  readonly pluginDataDir?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly startupTimeoutMs?: number;
  readonly config?: SubagentGlobalConfig;
}

export interface DriverActionRequestInput
  extends Omit<PendingActionRequest, 'requestId' | 'sessionId' | 'createdAt'> {
  readonly paths?: readonly string[];
}

export interface DriverSessionSink {
  emit(payload: SessionEventPayload): void;
  onClosed?(diagnostic?: string): void;
  getMaxPermissionTier(): PermissionTier;
  requestAction(request: DriverActionRequestInput): Promise<PendingActionResolution>;
  evaluateAccess(params: {
    readonly operation: 'read' | 'write' | 'delete' | 'execute' | 'other';
    readonly paths?: readonly string[];
    readonly allowEmptyPaths?: boolean;
    readonly scopeKey?: string;
  }): 'allow' | 'escalate';
}

export interface DriverTurnResult {
  readonly stopReason: StopReason;
  readonly finalText: string;
  readonly diagnostic?: string;
  /**
   * Set when the driver had to forcefully terminate an unresponsive subprocess
   * during cancellation so `SessionPool` detaches the dead handle immediately.
   */
  readonly handleClosed?: boolean;
}

export interface DriverSessionHandle {
  readonly nativeSessionId: string;
  readonly resolvedRuntime: ResolvedRuntime;
  readonly targetId: string;
  readonly effectivePermissionTier: PermissionTier;
  readonly capabilities: {
    readonly steer: boolean;
    readonly resume: boolean;
  };
  /**
   * Pre-validates whether a live session can transition to `nextTier` before `SessionPool`
   * mutates session state or dispatches a turn (e.g. rejecting static launch-flag tier
   * switches without destroying the existing idle session).
   */
  validateTierChange?(nextTier: PermissionTier): void;
  startTurn(
    prompt: string,
    permissionTier: PermissionTier,
    signal: AbortSignal,
  ): Promise<DriverTurnResult>;
  steerTurn?(message: string): Promise<{ readonly accepted: boolean; readonly reason?: string }>;
  interruptTurn(): Promise<void>;
  close(): Promise<void>;
}

export interface TargetDescriptor {
  readonly id: string;
  readonly driver: string;
  readonly label: string;
  readonly available: boolean;
  readonly runtime: ResolvedRuntime;
  readonly binaryPath?: string;
  readonly version?: string;
  readonly homeDir?: string;
  readonly isDefault?: boolean;
  readonly notes?: string;
}

export interface SubagentDriver {
  readonly driverId: string;
  resolveOpenDefaults?(config: SubagentGlobalConfig): {
    readonly runtime?: RuntimePreference;
    readonly model?: string;
  };
  listTargets(
    cwd?: string,
    pluginDataDir?: string,
    callerEnv?: Readonly<Record<string, string>>,
  ): Promise<readonly TargetDescriptor[]>;
  openSession(
    spec: DriverOpenSpec,
    sink: DriverSessionSink,
    signal?: AbortSignal,
  ): Promise<DriverSessionHandle>;
}

export interface SessionSummary {
  readonly sessionId: string;
  readonly driver: string;
  readonly targetId: string;
  readonly nativeSessionId: string;
  readonly resolvedRuntime?: ResolvedRuntime;
  readonly cwd: string;
  readonly permissionTier: PermissionTier;
  readonly label?: string;
  readonly ownerConversationId?: string;
  readonly state: SessionState;
  readonly capabilities: {
    readonly steer: boolean;
    readonly resume: boolean;
  };
  readonly turnCount: number;
  readonly latestSeq: number;
  readonly pendingRequestCount: number;
  readonly lastOutputPreview?: string;
  readonly lastStopReason?: StopReason;
  readonly lastDiagnostic?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WaitSnapshot {
  readonly status: 'completed' | 'running' | 'requires_action' | 'idle' | 'failed' | 'closed';
  readonly session: SessionSummary;
  readonly cursor: number;
  readonly output?: string;
  readonly outputTruncated?: boolean;
  readonly outputTotalChars?: number;
  readonly outputReturnedChars?: number;
  readonly stopReason?: StopReason;
  readonly diagnostic?: string;
  readonly pendingRequests?: readonly PendingActionRequest[];
  readonly recentEvents: readonly SessionEvent[];
}

import type { SubagentGlobalConfig } from './config.js';

export type PermissionTier = 'read-only' | 'workspace-write' | 'auto-review' | 'full-access';

export type RuntimePreference = 'auto' | 'native' | 'wsl' | 'windows';

export type ResolvedRuntime = 'wsl' | 'linux' | 'windows' | 'darwin';

export type TurnIntent = 'review' | 'task';

export type OnApprovalRequest = 'ask' | 'deny';

export type CancelScope = 'session' | 'turn';

export type InspectAction = 'targets' | 'sessions' | 'native_sessions' | 'output' | 'request';

export type CodexWindowsSandboxMode = 'auto' | 'mxc' | 'unelevated' | 'elevated' | 'inherit';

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

export interface ElicitationSchemaField {
  readonly id: string;
  readonly type: 'string' | 'number' | 'integer' | 'boolean' | 'string_array';
  readonly title?: string;
  readonly description?: string;
  readonly required: boolean;
  readonly enumValues?: readonly string[];
  readonly itemEnumValues?: readonly string[];
  readonly defaultValue?: ElicitationAnswerValue;
}

export interface PendingActionRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly kind: 'permission' | 'user_input' | 'elicitation';
  readonly title: string;
  readonly toolKind?: string;
  readonly operation?: 'read' | 'write' | 'delete' | 'execute' | 'other';
  readonly scopeKey?: string;
  /**
   * Set when multiple `allow_once` options or `choice` options represent a human decision
   * (`Chooser Guard`), forbidding generic `decision="approved"` across live and remembered paths.
   */
  readonly requiresExplicitSelection?: boolean;
  readonly locations?: readonly string[];
  readonly schemaSummary?: readonly string[];
  readonly schemaFields?: readonly ElicitationSchemaField[];
  readonly detailsPreview?: string;
  readonly detailsTruncated?: boolean;
  readonly detailsTotalChars?: number;
  readonly details?: Record<string, unknown>;
  readonly questions?: readonly PendingActionQuestion[];
  readonly options?: readonly PendingActionOption[];
  readonly createdAt: number;
}

export interface OmittedPendingRequestSummary {
  readonly requestId: string;
  readonly kind: PendingActionRequest['kind'];
  readonly title: string;
}

export type PendingActionResolution =
  | { readonly outcome: 'selected'; readonly optionId: string }
  | { readonly outcome: 'answers'; readonly answers: Record<string, ElicitationAnswerValue> }
  | { readonly outcome: 'approved'; readonly rememberForSession?: boolean }
  | { readonly outcome: 'denied'; readonly reason?: string }
  | { readonly outcome: 'cancelled' };

export type SessionEventPayload =
  | {
      readonly type: 'turn_started';
      readonly turnId: string;
      readonly origin?: 'parent' | 'worker' | 'user_resume';
      readonly promptPreview?: string;
    }
  | {
      readonly type: 'steer_injected';
      readonly turnId: string;
      readonly origin: 'parent' | 'ui';
      readonly messagePreview: string;
    }
  | { readonly type: 'text_delta'; readonly text: string }
  | { readonly type: 'thought_delta'; readonly text: string }
  | {
      readonly type: 'status_note';
      readonly text: string;
      readonly tone?: 'info' | 'warn';
    }
  | {
      readonly type: 'tool_call';
      readonly toolCallId: string;
      readonly title: string;
      readonly kind?: string;
      readonly status: 'pending' | 'in_progress' | 'completed' | 'failed';
      readonly locations?: readonly string[];
      readonly outputDelta?: string;
      readonly outputSnapshot?: string;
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
      readonly type: 'action_revoked';
      readonly requestId: string;
      readonly reason: string;
    }
  | {
      readonly type: 'gap';
      readonly omittedEvents: number;
      readonly beforeSeq: number;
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
  readonly turnId?: string;
  readonly payload: SessionEventPayload;
}

export interface EffortOptionDescriptor {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly isDefault?: boolean;
  readonly isCustom?: boolean;
}

export interface ModelOptionDescriptor {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly group?: string;
  readonly isDefault?: boolean;
  readonly isCustom?: boolean;
  readonly status?: 'active' | 'advertised' | 'cached' | 'custom';
  readonly defaultEffort?: string;
  readonly efforts: readonly EffortOptionDescriptor[];
}

export interface TargetModelCatalog {
  readonly driver: string;
  readonly targetId: string;
  readonly origin: 'live-session' | 'probed' | 'cached' | 'unknown';
  readonly fetchedAt?: number;
  readonly defaultModel?: string;
  readonly defaultEffort?: string;
  readonly supportsModelSelection: boolean;
  readonly supportsEffortSelection: boolean;
  readonly models: readonly ModelOptionDescriptor[];
  readonly standaloneEfforts?: readonly EffortOptionDescriptor[];
  readonly diagnostic?: string;
}

export type ChoiceProvenance =
  | 'review-enforced'
  | 'explicit'
  | 'conversation'
  | 'workspace'
  | 'plugin'
  | 'global-target'
  | 'global'
  | 'built-in';

export interface EffectiveSessionChoices {
  readonly targetId?: string;
  readonly targetProvenance?: ChoiceProvenance;
  readonly runtime: RuntimePreference;
  readonly runtimeProvenance: ChoiceProvenance;
  readonly requestedTier?: PermissionTier;
  readonly effectiveMaxTier: PermissionTier;
  readonly maxTierProvenance: ChoiceProvenance;
  readonly effectiveTier: PermissionTier;
  readonly tierProvenance: ChoiceProvenance;
  readonly model?: string;
  readonly modelProvenance?: ChoiceProvenance;
  readonly effort?: string;
  readonly effortProvenance?: ChoiceProvenance;
}

export interface HydratedNativeTurn {
  readonly promptText: string;
  readonly outputText: string;
  readonly stopReason?: StopReason;
  readonly diagnostic?: string;
  readonly events: readonly SessionEventPayload[];
}

export interface NativeSessionSummary {
  readonly nativeSessionId: string;
  readonly targetId: string;
  readonly cwd: string;
  readonly title?: string;
  readonly updatedAt?: string;
  readonly parentSessionId?: string;
  readonly boundSessionId?: string;
  readonly boundSessionName?: string;
  readonly boundElsewhere?: boolean;
  readonly historyHydrated?: boolean;
}

export interface NativeSessionListPage {
  readonly driver: string;
  readonly targetId: string;
  readonly cwd?: string;
  readonly sessions: readonly NativeSessionSummary[];
  readonly nextCursor?: string;
}

export interface DriverOpenSpec {
  readonly sessionId: string;
  readonly cwd: string;
  readonly additionalDirectories: readonly string[];
  readonly permissionTier: PermissionTier;
  readonly maxPermissionTier: PermissionTier;
  readonly runtimePreference: RuntimePreference;
  readonly target?: string;
  readonly resumeNativeSessionId?: string;
  readonly hydrateHistory?: boolean;
  readonly model?: string;
  readonly effort?: string;
  readonly pluginDataDir?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly startupTimeoutMs?: number;
  readonly config?: SubagentGlobalConfig;
  onCatalogObserved?(catalog: TargetModelCatalog): void;
  onHistoryHydrated?(turns: readonly HydratedNativeTurn[], totalTurnCount?: number): void;
}

export interface DriverActionRequestInput
  extends Omit<PendingActionRequest, 'requestId' | 'sessionId' | 'createdAt'> {
  readonly paths?: readonly string[];
  /**
   * Optional provider-native request key (for example Codex JSON-RPC `RequestId`) so
   * `sink.revokeActionByProviderKey` can cancel the exact pending prompt on `serverRequest/resolved`.
   */
  readonly providerRequestKey?: string;
}

export interface DriverSessionSink {
  emit(payload: SessionEventPayload): void;
  onClosed?(diagnostic?: string): void;
  getMaxPermissionTier(): PermissionTier;
  requestAction(request: DriverActionRequestInput): Promise<PendingActionResolution>;
  revokeActionByProviderKey?(providerRequestKey: string, reason?: string): boolean;
  evaluateAccess(params: {
    readonly operation: 'read' | 'write' | 'delete' | 'execute' | 'other';
    readonly paths?: readonly string[];
    readonly allowEmptyPaths?: boolean;
    readonly scopeKey?: string;
  }): 'allow' | 'escalate';
}

export interface DriverTurnOptions {
  readonly model?: string;
  readonly effort?: string;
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
  readonly currentModel?: string;
  readonly currentEffort?: string;
  readonly capabilities: {
    readonly steer: boolean;
    readonly resume: boolean;
  };
  validateTierChange?(nextTier: PermissionTier): void;
  applySessionDefaults?(patch: {
    readonly permissionTier?: PermissionTier;
    readonly model?: string | null;
    readonly effort?: string | null;
  }): Promise<void>;
  startTurn(
    prompt: string,
    permissionTier: PermissionTier,
    signal: AbortSignal,
    options?: DriverTurnOptions,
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
  readonly supportsColdResume?: boolean;
  resolveOpenDefaults?(config: SubagentGlobalConfig, targetId?: string): {
    readonly runtime?: RuntimePreference;
    readonly model?: string;
    readonly effort?: string;
  };
  listTargets(
    cwd?: string,
    pluginDataDir?: string,
    callerEnv?: Readonly<Record<string, string>>,
  ): Promise<readonly TargetDescriptor[]>;
  probeCatalog(options: {
    readonly targetId?: string;
    readonly cwd?: string;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly force?: boolean;
  }): Promise<TargetModelCatalog>;
  listNativeSessions?(options: {
    readonly targetId?: string;
    readonly cwd?: string;
    readonly cursor?: string;
    readonly pluginDataDir?: string;
    readonly callerEnv?: Readonly<Record<string, string>>;
    readonly config?: SubagentGlobalConfig;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly targetId: string;
    readonly cwd?: string;
    readonly sessions: readonly NativeSessionSummary[];
    readonly nextCursor?: string;
  }>;
  openSession(
    spec: DriverOpenSpec,
    sink: DriverSessionSink,
    signal?: AbortSignal,
  ): Promise<DriverSessionHandle>;
}

export interface SessionSummary {
  readonly sessionId: string;
  readonly name?: string;
  readonly driver: string;
  readonly targetId: string;
  readonly nativeSessionId: string;
  readonly resolvedRuntime?: ResolvedRuntime;
  readonly cwd: string;
  readonly additionalDirectories?: readonly string[];
  readonly permissionTier: PermissionTier;
  readonly model?: string;
  readonly effort?: string;
  readonly label?: string;
  readonly ownerConversationId?: string;
  readonly activeTurnId?: string;
  readonly lastTurnId?: string;
  readonly transcriptFileUri?: string;
  readonly state: SessionState;
  readonly canSend: boolean;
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
  readonly status: 'running' | 'requires_action' | 'settled';
  readonly session: SessionSummary;
  readonly turnId?: string;
  readonly cursor: number;
  readonly output?: string;
  readonly outputTruncated?: boolean;
  readonly outputTotalChars?: number;
  readonly outputReturnedChars?: number;
  readonly outputByteLength?: number;
  readonly stopReason?: StopReason;
  readonly diagnostic?: string;
  readonly autoDeniedCount?: number;
  readonly pendingRequests?: readonly PendingActionRequest[];
  readonly omittedPendingRequests?: readonly OmittedPendingRequestSummary[];
  readonly omittedPendingTotalCount?: number;
  readonly alreadyResolved?: boolean;
  readonly waitToken?: string;
}

export interface GlobalPanelSnapshot {
  readonly scopeMode: 'global';
  readonly driver: string;
  readonly globalConfigPath: string;
  readonly globalConfigFileUri: string;
  readonly configRevision: string;
  readonly configError?: string;
  readonly defaultPermissionTier: PermissionTier;
  readonly maxPermissionTier: PermissionTier;
  readonly globalMaxPermissionTier: PermissionTier;
  readonly retainTranscripts: boolean;
  readonly runtime: RuntimePreference;
  readonly defaultTarget?: string;
  readonly defaultModel?: string;
  readonly defaultEffort?: string;
  readonly targetDefaults?: Readonly<
    Record<
      string,
      {
        readonly defaultModel?: string;
        readonly defaultEffort?: string;
        readonly defaultPermissionTier?: PermissionTier;
      }
    >
  >;
  readonly targets: readonly TargetDescriptor[];
  readonly activeTargetId: string;
  readonly catalog: TargetModelCatalog;
}

export interface ConversationOverrideState {
  readonly defaultTarget?: string;
  readonly runtime?: RuntimePreference;
  readonly permissionTier?: PermissionTier;
  readonly targetOverrides: Readonly<
    Record<string, { readonly model?: string; readonly effort?: string }>
  >;
  readonly updatedAt: number;
}

export interface ConversationPanelSnapshot extends Omit<GlobalPanelSnapshot, 'scopeMode'> {
  readonly scopeMode: 'conversation';
  readonly ownerConversationId: string;
  readonly cwd?: string;
  readonly conversationOverrides?: ConversationOverrideState;
  readonly effective: EffectiveSessionChoices;
  readonly sessions: readonly SessionSummary[];
  readonly applyWarning?: string;
  readonly retiredSessionIds?: readonly string[];
}

export type PanelSnapshot = GlobalPanelSnapshot | ConversationPanelSnapshot;

export interface TranscriptTurnRecord {
  readonly turnId: string;
  readonly turnNumber: number;
  readonly origin: 'parent' | 'worker' | 'user_resume';
  readonly promptText: string;
  readonly permissionTier: PermissionTier;
  readonly model?: string;
  readonly effort?: string;
  readonly startedAt: number;
  readonly completedAt?: number;
  readonly stopReason?: StopReason;
  readonly diagnostic?: string;
  readonly autoDeniedCount?: number;
  readonly outputPreview?: string;
  readonly outputText?: string;
  readonly outputTotalChars?: number;
  readonly outputTruncated?: boolean;
}

export interface ReadTranscriptRequestOptions {
  readonly scope?: 'card' | 'full';
  readonly focusTurnId?: string;
  readonly turnsLimit?: number;
  readonly includeOutputForTurnId?: string;
  readonly outputOffset?: number;
  readonly outputLimit?: number;
  readonly knownTurnsVersion?: string;
}

export interface ReadTranscriptResult {
  readonly status: 'live' | 'retained' | 'expired';
  readonly session?: SessionSummary;
  readonly cursor: number;
  readonly gapBeforeSeq?: number;
  readonly events: readonly SessionEvent[];
  readonly turns: readonly TranscriptTurnRecord[];
  readonly totalTurns?: number;
  readonly turnsHasMore?: boolean;
  readonly turnsVersion?: string;
  readonly turnsOmitted?: boolean;
  readonly pendingRequests: readonly PendingActionRequest[];
  readonly needsConversationWake?: boolean;
}

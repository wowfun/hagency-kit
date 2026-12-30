export type RuntimePreference = 'auto' | 'native' | 'wsl' | 'windows';

export type ResolvedRuntime = 'wsl' | 'linux' | 'windows' | 'darwin';

export type CodexWindowsSandboxMode = 'auto' | 'mxc' | 'unelevated' | 'elevated' | 'inherit';

export type TurnOrigin = 'parent' | 'worker' | 'user_resume' | 'user_side';

export type StopReason =
  | 'completed'
  | 'cancelled'
  | 'max_tokens'
  | 'max_turn_requests'
  | 'refusal'
  | 'error';

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly thoughtTokens?: number | null;
  readonly cachedReadTokens?: number | null;
  readonly cachedWriteTokens?: number | null;
}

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

export interface ResolvedInteractionRecord {
  readonly requestId: string;
  readonly turnId?: string;
  readonly outcome: PendingActionResolution['outcome'];
  readonly selectedOptionId?: string;
  readonly selectedOptionLabel?: string;
  readonly settledAt: number;
}

export interface ToolCallSearchMatch {
  readonly line?: number;
  readonly column?: number;
  readonly preview: string;
}

export interface ToolCallSearchFileGroup {
  readonly path: string;
  readonly matches: readonly ToolCallSearchMatch[];
}

export interface ToolCallWebCitation {
  readonly title: string;
  readonly url: string;
  readonly snippet?: string;
}

export interface ToolCallQuestionItem {
  readonly id?: string;
  readonly header?: string;
  readonly question: string;
  readonly answerSummary?: string;
  readonly redacted?: boolean;
}

export type ToolCallPresentation =
  | {
      readonly kind: 'diff';
      readonly path: string;
      readonly oldText?: string;
      readonly newText: string;
      readonly addedLines?: number;
      readonly removedLines?: number;
    }
  | {
      readonly kind: 'terminal';
      readonly command?: string;
      readonly cwd?: string;
      readonly exitCode?: number | null;
      readonly signal?: string;
      readonly background?: boolean;
    }
  | {
      readonly kind: 'read';
      readonly path: string;
      readonly startLine?: number;
      readonly endLine?: number;
      readonly totalLines?: number;
    }
  | {
      readonly kind: 'search';
      readonly query: string;
      readonly glob?: string;
      readonly totalMatches?: number;
      readonly fileGroups?: readonly ToolCallSearchFileGroup[];
    }
  | {
      readonly kind: 'web';
      readonly mode: 'search' | 'fetch';
      readonly queryOrUrl: string;
      readonly citations?: readonly ToolCallWebCitation[];
    }
  | {
      readonly kind: 'code';
      readonly language?: string;
      readonly code: string;
    }
  | {
      readonly kind: 'question';
      readonly questions: readonly ToolCallQuestionItem[];
    }
  | {
      readonly kind: 'io';
      readonly inputJson?: string;
      readonly outputJson?: string;
    }
  | { readonly kind: 'generic' };

export type MessageSegmentRole = 'assistant' | 'thought';
export type MessageSegmentMode = 'append' | 'replace';
export type MessageSegmentPhase = 'commentary' | 'partial_answer' | 'final_answer';
export type TimingProvenance = 'measured' | 'unmeasured';

export interface SessionCommandDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly inputHint?: string;
}

export type SessionEventPayload =
  | {
      readonly type: 'turn_started';
      readonly turnId: string;
      readonly origin?: TurnOrigin;
      readonly promptPreview?: string;
      readonly startedAt?: number;
    }
  | {
      readonly type: 'steer_injected';
      readonly turnId: string;
      readonly origin: 'parent' | 'ui';
      readonly messagePreview: string;
    }
  | {
      readonly type: 'message_segment';
      readonly segmentId: string;
      readonly role: MessageSegmentRole;
      readonly mode: MessageSegmentMode;
      readonly text: string;
      readonly phase?: MessageSegmentPhase;
      readonly final?: boolean;
    }
  | {
      readonly type: 'status_note';
      readonly text: string;
      readonly tone?: 'info' | 'warn';
    }
  | {
      readonly type: 'tool_call';
      readonly toolCallId: string;
      readonly parentCallId?: string;
      readonly title: string;
      readonly kind?: string;
      readonly status: 'pending' | 'in_progress' | 'completed' | 'failed';
      readonly locations?: readonly string[];
      readonly inputText?: string;
      readonly presentation?: ToolCallPresentation;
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
      readonly outputPreview?: string;
      readonly diagnostic?: string;
      readonly startedAt?: number;
      readonly completedAt?: number;
      readonly deliveryUncertain?: boolean;
      readonly closingSegmentId?: string;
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
  readonly contextWindowTokens?: number;
  readonly efforts: readonly EffortOptionDescriptor[];
}

export interface TargetModelCatalog {
  readonly driver: string;
  readonly targetId: string;
  readonly catalogKey?: string;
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
  readonly deletedByUser?: boolean;
}

export interface NativeSessionListPage {
  readonly driver: string;
  readonly targetId: string;
  readonly cwd?: string;
  readonly sessions: readonly NativeSessionSummary[];
  readonly nextCursor?: string;
}

export interface AcpCustomTargetSpec {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly enforcesReadOnly?: boolean;
  readonly description?: string;
}

export interface AcpInteractiveDriverInput {
  readonly runtime: RuntimePreference;
  readonly defaultTarget?: string;
  readonly targets: Readonly<Record<string, AcpCustomTargetSpec>>;
  readonly configScopeDigest?: string;
}

export interface CodexInteractiveDriverInput {
  readonly runtime: RuntimePreference;
  readonly commands: {
    readonly posix?: string;
    readonly windows?: string;
  };
  readonly windowsSandbox: CodexWindowsSandboxMode;
  readonly suppressNotify: boolean;
  readonly env: Readonly<Record<string, string>>;
  readonly configScopeDigest?: string;
}

export interface InteractiveDriverConfig {
  readonly acp: AcpInteractiveDriverInput;
  readonly codex: CodexInteractiveDriverInput;
}

/**
 * Data-driven interactive access & sandbox profile injected by an interactive host.
 * Contains concrete protocol mechanisms (rank, mode candidates, spawn isolation bucket,
 * and wire sandbox parameters) rather than host-specific policy tier names.
 */
export interface InteractiveAccessProfile {
  readonly profileId: string;
  readonly privilegeRank: number;
  readonly requiresReadOnlyMode?: boolean;
  readonly autoReviewEdits?: boolean;
  readonly autoApproveSingleAllowOnce?: boolean;
  readonly preferredModes?: readonly string[];
  readonly spawnIsolationBucket?: string;
  readonly launchOverrides?: {
    readonly extraArgs?: readonly string[];
    readonly extraEnv?: Readonly<Record<string, string>>;
  };
  readonly codexSandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
  readonly codexApprovalPolicy?: 'on-request' | 'never' | Readonly<Record<string, unknown>>;
  readonly codexApprovalsReviewer?: 'user' | 'auto_review';
}

export interface DriverOpenSpec {
  readonly sessionId: string;
  readonly cwd: string;
  readonly additionalDirectories: readonly string[];
  readonly accessProfile: InteractiveAccessProfile;
  readonly runtimePreference: RuntimePreference;
  readonly target?: string;
  readonly resumeNativeSessionId?: string;
  readonly hydrateHistory?: boolean;
  readonly model?: string;
  readonly effort?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly startupTimeoutMs?: number;
  readonly driverConfig?: InteractiveDriverConfig;
  readonly ledgerDir?: string;
  onCatalogObserved?(catalog: TargetModelCatalog): void;
  onHistoryHydrated?(turns: readonly HydratedNativeTurn[], totalTurnCount?: number): void;
}

export interface DriverActionRequestInput
  extends Omit<PendingActionRequest, 'requestId' | 'sessionId' | 'createdAt'> {
  readonly paths?: readonly string[];
  readonly providerRequestKey?: string;
}

export interface ObservedAgentSkill {
  readonly name: string;
  readonly description?: string;
  readonly path?: string;
  readonly scope?: 'workspace' | 'user' | 'agent';
  readonly invokeSigil?: '$' | '/';
}

export interface DriverSessionSink {
  emit(payload: SessionEventPayload): void;
  onCommandsObserved?(commands: readonly SessionCommandDescriptor[]): void;
  onSkillsObserved?(skills: readonly ObservedAgentSkill[]): void;
  onClosed?(diagnostic?: string): void;
  requestAction(request: DriverActionRequestInput): Promise<PendingActionResolution>;
  revokeActionByProviderKey?(providerRequestKey: string, reason?: string): boolean;
  evaluateAccess(params: {
    readonly operation: 'read' | 'write' | 'delete' | 'execute' | 'other';
    readonly paths?: readonly string[];
    readonly allowEmptyPaths?: boolean;
    readonly scopeKey?: string;
  }): 'allow' | 'escalate';
}

export interface DriverTurnAttachment {
  readonly kind: 'image' | 'file';
  readonly name: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly targetPath: string;
  readonly dataBase64?: string;
}

export interface DriverTurnSkill {
  readonly name: string;
  readonly path: string;
}

export interface DriverTurnOptions {
  readonly model?: string;
  readonly effort?: string;
  readonly attachments?: readonly DriverTurnAttachment[];
  readonly skills?: readonly DriverTurnSkill[];
}

export interface DriverTurnResult {
  readonly stopReason: StopReason;
  readonly finalText: string;
  readonly diagnostic?: string;
  readonly handleClosed?: boolean;
  readonly tokenUsage?: TokenUsage;
}

export interface DriverSessionHandle {
  readonly nativeSessionId: string;
  readonly resolvedRuntime: ResolvedRuntime;
  readonly targetId: string;
  readonly effectiveAccessProfileId: string;
  readonly initialModel?: string;
  readonly initialEffort?: string;
  readonly currentModel?: string;
  readonly currentEffort?: string;
  readonly capabilities: {
    readonly steer: boolean;
    readonly resume: boolean;
  };
  validateAccessProfileChange?(nextProfile: InteractiveAccessProfile): void;
  applySessionDefaults?(patch: {
    readonly accessProfile?: InteractiveAccessProfile;
    readonly model?: string | null;
    readonly effort?: string | null;
  }): Promise<void>;
  startTurn(
    prompt: string,
    accessProfile: InteractiveAccessProfile,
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
  readonly catalogKey?: string;
  readonly isDefault?: boolean;
  readonly notes?: string;
}

export interface DriverListTargetsOptions {
  readonly cwd?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly driverConfig?: InteractiveDriverConfig;
}

export interface DriverProbeCatalogOptions {
  readonly targetId?: string;
  readonly cwd?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly driverConfig?: InteractiveDriverConfig;
  readonly force?: boolean;
}

export interface DriverListNativeSessionsOptions {
  readonly targetId?: string;
  readonly cwd?: string;
  readonly cursor?: string;
  readonly callerEnv?: Readonly<Record<string, string>>;
  readonly driverConfig?: InteractiveDriverConfig;
  readonly signal?: AbortSignal;
}

export interface SubagentDriver {
  readonly driverId: string;
  readonly supportsColdResume?: boolean;
  readonly maxPromptBytes?: number;
  listTargets(options?: DriverListTargetsOptions): Promise<readonly TargetDescriptor[]>;
  probeCatalog(options: DriverProbeCatalogOptions): Promise<TargetModelCatalog>;
  listNativeSessions?(options: DriverListNativeSessionsOptions): Promise<{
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

export type HarnessDriver = SubagentDriver;

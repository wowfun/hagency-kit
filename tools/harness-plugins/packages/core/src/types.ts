import type { SubagentGlobalConfig } from './config.js';

export type PermissionTier = 'read-only' | 'workspace-write' | 'auto-review' | 'full-access';

export type RuntimePreference = 'auto' | 'native' | 'wsl' | 'windows';

export type ResolvedRuntime = 'wsl' | 'linux' | 'windows' | 'darwin';

export type TurnIntent = 'review' | 'task';

export type OnApprovalRequest = 'ask' | 'deny';

export type CancelScope = 'session' | 'turn';

export type InspectAction = 'agents' | 'sessions' | 'native_sessions' | 'output' | 'request';

export type CodexWindowsSandboxMode = 'auto' | 'mxc' | 'unelevated' | 'elevated' | 'inherit';

export type SessionRole = 'subagent' | 'side_chat';

export type SideChatAccess = 'ui_private' | 'local_cli';

export type TurnOrigin = 'parent' | 'worker' | 'user_resume' | 'user_side';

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

export type ChoiceProvenance =
  | 'review-enforced'
  | 'explicit'
  | 'workspace'
  | 'plugin'
  | 'global-target'
  | 'global'
  | 'built-in';

export interface EffectiveSessionChoices {
  readonly agentId: string;
  readonly driverId: 'acp' | 'codex';
  readonly targetId: string;
  readonly targetProvenance: ChoiceProvenance;
  readonly runtime: RuntimePreference;
  readonly runtimeProvenance: ChoiceProvenance;
  readonly requestedTier?: PermissionTier;
  readonly effectiveTier: PermissionTier;
  readonly tierProvenance: ChoiceProvenance;
  readonly model?: string;
  readonly modelProvenance?: ChoiceProvenance;
  readonly effort?: string;
  readonly effortProvenance?: ChoiceProvenance;
}

export interface SessionLaunchContext {
  readonly cwd: string;
  readonly additionalDirectories: readonly string[];
}

export interface SessionPinnedChoices {
  readonly agentId: string;
  readonly driver: 'acp' | 'codex';
  readonly targetId: string;
  readonly runtime: RuntimePreference;
  readonly model?: string;
  readonly effort?: string;
  readonly requestedPermissionTier: PermissionTier;
}

export interface NativeSessionBinding {
  readonly generation: number;
  readonly provenance: 'native' | 'fresh_handoff';
  readonly agentId: string;
  readonly driver: string;
  readonly targetId: string;
  readonly nativeSessionId?: string;
  readonly resolvedRuntime?: ResolvedRuntime;
  readonly turnRange: {
    readonly firstTurn: number;
    readonly lastTurn?: number;
  };
  readonly tombstone?: 'delivery_uncertain';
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

export interface DriverOpenSpec {
  readonly sessionId: string;
  readonly cwd: string;
  readonly additionalDirectories: readonly string[];
  readonly permissionTier: PermissionTier;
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

export interface SeededMainContextInfo {
  readonly messageCount: number;
  readonly charCount: number;
  readonly capturedAt: number;
}

export interface SeededMainContextPayload extends SeededMainContextInfo {
  readonly text: string;
}

export interface PromptAttachmentInput {
  readonly kind?: 'image' | 'file';
  readonly name: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly dataBase64?: string;
  readonly stagedHostPath?: string;
  readonly sha256?: string;
}

export interface SessionAttachmentSummary {
  readonly kind: 'image' | 'file';
  readonly name: string;
  readonly mimeType: string;
  readonly byteLength: number;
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
  readonly catalogKey?: string;
  readonly isDefault?: boolean;
  readonly notes?: string;
}

export interface SubagentDriver {
  readonly driverId: string;
  readonly supportsColdResume?: boolean;
  readonly maxPromptBytes?: number;
  listTargets(
    cwd?: string,
    pluginDataDir?: string,
    callerEnv?: Readonly<Record<string, string>>,
    config?: SubagentGlobalConfig,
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

export interface SessionAllowedActions {
  readonly canSend: boolean;
  readonly canSteer: boolean;
  readonly canInterrupt: boolean;
  readonly canRespond: boolean;
  readonly canClose: boolean;
  readonly canDelete: boolean;
  readonly canEditChoices: boolean;
  readonly canEditMetadata: boolean;
  readonly canAckWake: boolean;
  readonly canDismissStaleWake?: boolean;
}

export interface SessionSummary {
  readonly sessionId: string;
  readonly role: SessionRole;
  readonly sideChatAccess?: SideChatAccess;
  readonly name?: string;
  readonly title?: string;
  readonly label?: string;
  readonly pinned?: boolean;
  readonly archived?: boolean;
  readonly revision: number;
  readonly stateRevision?: number;
  readonly epochId?: string;
  readonly agentId: string;
  readonly driver: string;
  readonly targetId: string;
  readonly nativeSessionId: string;
  readonly activeGeneration: number;
  readonly nativeBindings?: readonly NativeSessionBinding[];
  readonly resolvedRuntime?: ResolvedRuntime;
  readonly cwd: string;
  readonly additionalDirectories?: readonly string[];
  readonly reviewLocked: boolean;
  readonly permissionTier: PermissionTier;
  readonly model?: string;
  readonly effort?: string;
  readonly ownerConversationId?: string;
  readonly delegationOwnerId?: string;
  readonly originConversationId?: string;
  readonly activeTurnId?: string;
  readonly lastTurnId?: string;
  readonly transcriptFileUri?: string;
  readonly state: SessionState;
  readonly canSend: boolean;
  readonly capabilities: {
    readonly steer: boolean;
    readonly resume: boolean;
  };
  readonly allowedActions?: SessionAllowedActions;
  readonly seededMainContext?: SeededMainContextInfo;
  readonly turnCount: number;
  readonly latestSeq: number;
  readonly pendingRequestCount: number;
  readonly lastOutputPreview?: string;
  readonly lastStopReason?: StopReason;
  readonly lastDiagnostic?: string;
  readonly deliveryUncertain?: boolean;
  readonly staleWake?: boolean;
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
  readonly deliveryUncertain?: boolean;
  readonly pendingRequests?: readonly PendingActionRequest[];
  readonly omittedPendingRequests?: readonly OmittedPendingRequestSummary[];
  readonly omittedPendingTotalCount?: number;
  readonly alreadyResolved?: boolean;
  readonly waitToken?: string;
  readonly transcript?: ReadTranscriptResult;
}

export interface DirectoryBreadcrumb {
  readonly label: string;
  readonly path: string;
}

export interface DirectoryEntrySummary {
  readonly name: string;
  readonly path: string;
  readonly hidden: boolean;
}

export interface ListHostDirectoryResult {
  readonly path: string;
  readonly parentPath?: string;
  readonly home: string;
  readonly crumbs: readonly DirectoryBreadcrumb[];
  readonly entries: readonly DirectoryEntrySummary[];
  readonly truncated: boolean;
}

export interface RegisteredWorkspaceRecord {
  readonly path: string;
  readonly hidden: boolean;
  readonly addedAt: number;
  readonly updatedAt: number;
}

export type PreferenceScope = 'global' | 'subagent';

export type WorkbenchEntrypoint = 'global' | 'aux_pane';

export interface ContextSeedPreview {
  readonly source: 'main_chat' | 'peer_session';
  readonly ownerConversationId?: string;
  readonly sourceSessionId?: string;
  readonly sourceLabel?: string;
  readonly workspaceCwd?: string;
  readonly throughByteOffset?: number;
  readonly throughSeq?: number;
  readonly digest: string;
  readonly messageCount: number;
  readonly byteLength: number;
}

export type ContextSeedCommit =
  | { readonly mode: 'none' }
  | {
      readonly mode: 'main_chat';
      readonly ownerConversationId: string;
      readonly throughByteOffset: number;
      readonly digest: string;
    }
  | {
      readonly mode: 'peer_session';
      readonly sourceSessionId: string;
      readonly throughSeq: number;
      readonly digest: string;
    };

export interface ScopePreferencesView {
  readonly scope: PreferenceScope;
  readonly defaultAgent?: string;
  readonly agentOverridden: boolean;
  readonly effectiveDefaultAgent: string;
  readonly defaultPermissionTier: PermissionTier;
  readonly permissionTierOverridden: boolean;
  readonly workspaceNarrowedPermissionTier?: PermissionTier;
  readonly runtime: RuntimePreference;
  readonly defaultModel?: string;
  readonly modelOverridden: boolean;
  readonly defaultEffort?: string;
  readonly effortOverridden: boolean;
  readonly codexDefaults?: {
    readonly defaultModel?: string;
    readonly defaultEffort?: string;
  };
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
}

export interface WorkbenchWorkspaceGroup {
  readonly cwd: string;
  readonly hidden?: boolean;
  readonly sessionCount: number;
  readonly runningCount: number;
  readonly pendingActionCount: number;
  readonly sessions: readonly SessionSummary[];
  readonly hasMore?: boolean;
  readonly nextCursor?: string;
}

export interface QueryWorkbenchSessionsResult {
  readonly daemonInstanceId?: string;
  readonly stateRevision: number;
  readonly conversationWorkspaceCwd?: string;
  readonly workspaceGroups: readonly WorkbenchWorkspaceGroup[];
  readonly pinnedSessions: readonly SessionSummary[];
  readonly pinnedFiles: readonly PinnedFileRecord[];
  readonly archivedSessions?: readonly SessionSummary[];
  readonly archivedCount?: number;
}

export interface WorkbenchPanelSnapshot {
  readonly scopeMode: 'workbench';
  readonly protocolVersion: 2;
  readonly daemonInstanceId?: string;
  readonly stateRevision: number;
  readonly entrypoint: WorkbenchEntrypoint;
  readonly ownerConversationId?: string;
  readonly defaultWorkspaceCwd?: string;
  readonly conversationWorkspaceCwd?: string;
  readonly focusedSessionId?: string;
  readonly globalConfigPath: string;
  readonly globalConfigFileUri: string;
  readonly configError?: string;
  readonly workspaces: readonly RegisteredWorkspaceRecord[];
  readonly workspaceGroups: readonly WorkbenchWorkspaceGroup[];
  readonly pinnedSessions: readonly SessionSummary[];
  readonly pinnedFiles: readonly PinnedFileRecord[];
  readonly archivedSessionCount: number;
  readonly agents: readonly TargetDescriptor[];
  readonly activeAgentId: string;
  readonly catalog: TargetModelCatalog;
  readonly effectiveGlobal: EffectiveSessionChoices;
  readonly effectiveSubagent: EffectiveSessionChoices;
  readonly preferences: {
    readonly global: ScopePreferencesView;
    readonly subagent: ScopePreferencesView;
    readonly general: {
      readonly retainTranscripts: boolean;
      readonly acpRuntime: RuntimePreference;
      readonly codexRuntime: RuntimePreference;
    };
  };
  readonly mainContextPreview?: ContextSeedPreview;
  readonly supportsRecycleBin?: boolean;
}

export type PanelSnapshot = WorkbenchPanelSnapshot;

export interface TranscriptTurnSegment {
  readonly segmentId: string;
  readonly firstSeq: number;
  readonly charOffset: number;
  readonly charLength: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly afterTool: boolean;
  readonly isClosing: boolean;
}

export interface TranscriptBaseline {
  readonly epochId: string;
  readonly scopeKey: string;
  readonly turnsRevision: number;
}

export interface TranscriptTurnRecord {
  readonly turnId: string;
  readonly turnNumber: number;
  readonly origin: TurnOrigin;
  readonly agentId?: string;
  readonly promptText: string;
  readonly attachments?: readonly SessionAttachmentSummary[];
  readonly permissionTier: PermissionTier;
  readonly model?: string;
  readonly effort?: string;
  readonly startedAt?: number;
  readonly completedAt?: number;
  readonly timingProvenance?: TimingProvenance;
  readonly stopReason?: StopReason;
  readonly diagnostic?: string;
  readonly autoDeniedCount?: number;
  readonly deliveryUncertain?: boolean;
  readonly closingSegmentId?: string;
  readonly segments?: readonly TranscriptTurnSegment[];
  readonly segmentsComplete?: boolean;
  readonly outputPreview?: string;
  readonly outputText?: string;
  readonly outputTotalChars?: number;
  readonly outputByteLength?: number;
  readonly outputNextByteOffset?: number;
  readonly outputTruncated?: boolean;
}

export interface ReadTranscriptRequestOptions {
  readonly scope?: 'card' | 'full';
  readonly focusTurnId?: string;
  readonly turnsLimit?: number;
  readonly includeOutputForTurnId?: string;
  readonly outputOffset?: number;
  readonly outputLimit?: number;
  readonly knownBaseline?: TranscriptBaseline;
  readonly knownCommandsRevision?: number;
  readonly waitMs?: number;
}

export interface ReadTranscriptResult {
  readonly status: 'live' | 'retained' | 'expired';
  readonly daemonInstanceId?: string;
  readonly session?: SessionSummary;
  readonly epochId?: string;
  readonly stateRevision?: number;
  readonly cursor: number;
  readonly nextCursor?: number;
  readonly gapBeforeSeq?: number;
  readonly events: readonly SessionEvent[];
  readonly turns: readonly TranscriptTurnRecord[];
  readonly totalTurns?: number;
  readonly turnsHasMore?: boolean;
  readonly baseline?: TranscriptBaseline;
  readonly turnsSnapshotSeq?: number;
  readonly turnsOmitted?: boolean;
  readonly waited?: boolean;
  readonly commands?: readonly SessionCommandDescriptor[];
  readonly commandsRevision?: number;
  readonly commandsOmitted?: boolean;
  readonly pendingRequests: readonly PendingActionRequest[];
  readonly resolvedInteractions?: readonly ResolvedInteractionRecord[];
  readonly needsConversationWake?: boolean;
}

export interface WorkspaceFileSearchItem {
  readonly path: string;
  readonly kind: 'file' | 'directory';
}

export interface WorkspaceFileSearchOptions {
  readonly includeHidden?: boolean;
  readonly respectGitignore?: boolean;
  readonly excludeRules?: readonly string[];
}

export interface SearchWorkspaceFilesResult {
  readonly cwd?: string;
  readonly items: readonly WorkspaceFileSearchItem[];
  readonly truncated: boolean;
  readonly indexTruncated?: boolean;
}

export type WorkspaceDirectoryEntryKind = 'directory' | 'file' | 'other';

export interface WorkspaceFilePathInfo {
  /** Set for writable aliases only. The public relativePath always follows the tree. */
  readonly canonicalRelativePath?: string;
  readonly readOnly?: boolean;
}

export interface WorkspaceDirectoryEntry extends WorkspaceFilePathInfo {
  readonly linkState?: 'resolved' | 'broken' | 'cycle' | 'unavailable';
  readonly canUnlink?: boolean;
  readonly name: string;
  readonly relativePath: string;
  readonly kind: WorkspaceDirectoryEntryKind;
  readonly hidden: boolean;
}

export interface ListWorkspaceDirectoryResult {
  readonly workspaceCwd: string;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly entries: readonly WorkspaceDirectoryEntry[];
  readonly truncated: boolean;
}

export type WorkspaceFileErrorCode =
  | 'NOT_FOUND'
  | 'OUTSIDE_WORKSPACE'
  | 'NOT_DIRECTORY'
  | 'NOT_REGULAR_FILE'
  | 'IS_DIRECTORY'
  | 'NOT_TEXT'
  | 'TOO_LARGE'
  | 'PERMISSION_DENIED'
  | 'CONFLICT_FILE_MODIFIED'
  | 'UNSUPPORTED_HARDLINK'
  | 'PIN_LIMIT_REACHED'
  | 'ALREADY_EXISTS'
  | 'INVALID_NAME'
  | 'IO_ERROR';

export type ReadWorkspaceFileMode = 'text' | 'bytes';

export interface ReadWorkspaceFileResult extends WorkspaceFilePathInfo {
  readonly workspaceCwd: string;
  readonly relativePath: string;
  readonly mode: ReadWorkspaceFileMode;
  readonly content?: string;
  readonly base64?: string;
  readonly mimeType: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly version: string;
  readonly offset: number;
  readonly nextOffset: number;
  readonly eof: boolean;
  readonly contentSha256?: string;
  readonly editable: boolean;
  readonly notEditableReason?: string;
}

export interface WriteWorkspaceFileResult {
  readonly workspaceCwd: string;
  readonly relativePath: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly version: string;
  readonly contentSha256: string;
}

export interface CreateWorkspaceEntryResult {
  readonly workspaceCwd: string;
  readonly relativePath: string;
  readonly kind: 'file' | 'directory';
  readonly name: string;
}

export interface RenameWorkspaceEntryResult {
  readonly workspaceCwd: string;
  readonly oldRelativePath: string;
  readonly newRelativePath: string;
  readonly kind: 'file' | 'directory';
  readonly name: string;
  readonly pinnedFiles?: readonly PinnedFileRecord[];
  readonly stateRevision?: number;
  readonly daemonInstanceId?: string;
}

export interface RevealWorkspaceEntryResult {
  readonly workspaceCwd: string;
  readonly relativePath: string;
  readonly revealedPath: string;
}

export interface DeleteWorkspaceEntryResult {
  readonly workspaceCwd: string;
  readonly relativePath: string;
  readonly kind: 'file' | 'directory';
  readonly permanent: boolean;
  readonly pinnedFiles?: readonly PinnedFileRecord[];
  readonly stateRevision?: number;
  readonly daemonInstanceId?: string;
}

export interface PinnedFileRecord {
  readonly workspaceCwd: string;
  readonly relativePath: string;
  readonly name: string;
  readonly pinnedAt: number;
}

export interface SlashSkillItem {
  readonly name: string;
  readonly description?: string;
  readonly scope: 'workspace' | 'user' | 'agent';
}

export interface ListSlashItemsResult {
  readonly cwd?: string;
  readonly commands: readonly SessionCommandDescriptor[];
  readonly skills: readonly SlashSkillItem[];
  readonly truncated: boolean;
}

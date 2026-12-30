export type {
  AcpCustomTargetSpec,
  AcpInteractiveDriverInput,
  CodexInteractiveDriverInput,
  CodexWindowsSandboxMode,
  DriverActionRequestInput,
  DriverListNativeSessionsOptions,
  DriverListTargetsOptions,
  DriverOpenSpec,
  DriverProbeCatalogOptions,
  DriverSessionHandle,
  DriverSessionSink,
  DriverTurnAttachment,
  DriverTurnOptions,
  DriverTurnResult,
  DriverTurnSkill,
  EffortOptionDescriptor,
  ElicitationAnswerValue,
  ElicitationSchemaField,
  HarnessDriver,
  HydratedNativeTurn,
  InteractiveAccessProfile,
  InteractiveDriverConfig,
  MessageSegmentMode,
  MessageSegmentPhase,
  MessageSegmentRole,
  ModelOptionDescriptor,
  NativeSessionListPage,
  NativeSessionSummary,
  ObservedAgentSkill,
  OmittedPendingRequestSummary,
  PendingActionOption,
  PendingActionQuestion,
  PendingActionRequest,
  PendingActionResolution,
  ResolvedInteractionRecord,
  ResolvedRuntime,
  RuntimePreference,
  SessionCommandDescriptor,
  SessionEvent,
  SessionEventPayload,
  StopReason,
  SubagentDriver,
  TargetDescriptor,
  TargetModelCatalog,
  TimingProvenance,
  TokenUsage,
  ToolCallPresentation,
  ToolCallQuestionItem,
  ToolCallSearchFileGroup,
  ToolCallSearchMatch,
  ToolCallWebCitation,
  TurnOrigin,
} from '@hagency/harness-core';

import type {
  OmittedPendingRequestSummary,
  PendingActionRequest,
  ResolvedInteractionRecord,
  ResolvedRuntime,
  RuntimePreference,
  SessionCommandDescriptor,
  SessionEvent,
  StopReason,
  TargetDescriptor,
  TargetModelCatalog,
  TimingProvenance,
  TurnOrigin,
} from '@hagency/harness-core';

export type PermissionTier = 'read-only' | 'workspace-write' | 'auto-review' | 'full-access';

export type TurnIntent = 'review' | 'task';

export type OnApprovalRequest = 'ask' | 'deny';

export type CancelScope = 'session' | 'turn';

export type InspectAction = 'agents' | 'sessions' | 'native_sessions' | 'output' | 'request';

export type SessionRole = 'subagent' | 'side_chat';

export type SideChatAccess = 'ui_private' | 'local_cli';

export type SessionState =
  | 'starting'
  | 'idle'
  | 'running'
  | 'requires_action'
  | 'closing'
  | 'closed'
  | 'failed';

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

export interface ScopedPreferencesPatch {
  readonly defaultAgent?: string | null;
  readonly defaultPermissionTier?: PermissionTier | null;
  readonly codex?: {
    readonly defaultModel?: string | null;
    readonly defaultEffort?: string | null;
  };
  readonly acp?: {
    readonly defaultTarget?: string | null;
    readonly targetDefaults?: Readonly<
      Record<
        string,
        {
          readonly defaultModel?: string | null;
          readonly defaultEffort?: string | null;
          readonly defaultPermissionTier?: PermissionTier | null;
        } | null
      >
    >;
  };
}

export interface GlobalPreferencesPatch {
  readonly defaultAgent?: string | null;
  readonly defaultPermissionTier?: PermissionTier | null;
  readonly retainTranscripts?: boolean;
  readonly codex?: {
    readonly runtime?: RuntimePreference;
    readonly defaultModel?: string | null;
    readonly defaultEffort?: string | null;
  };
  readonly acp?: {
    readonly runtime?: RuntimePreference;
    readonly defaultTarget?: string | null;
    readonly targetDefaults?: Readonly<
      Record<
        string,
        {
          readonly defaultModel?: string | null;
          readonly defaultEffort?: string | null;
          readonly defaultPermissionTier?: PermissionTier | null;
        } | null
      >
    >;
  };
  readonly subagent?: ScopedPreferencesPatch | null;
}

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

export interface SearchWorkspaceTextInput extends WorkspaceFileSearchOptions {
  readonly cwd: string;
  readonly relativePath: string;
  readonly query: string;
  readonly defaultWorkspaceCwd?: string;
  readonly pluginDataDir?: string;
}

export type WorkspaceTextSearchLimit =
  | 'file'
  | 'unreadable'
  | 'lines'
  | 'entries'
  | 'bytes'
  | 'time';

export interface SearchWorkspaceTextResult {
  readonly partialReasons?: readonly WorkspaceTextSearchLimit[];
  readonly matches: readonly {
    readonly relativePath: string;
    readonly hit: {
      readonly line: number;
      readonly preview: string;
      readonly start: number;
      readonly end: number;
    };
  }[];
  readonly truncated: boolean;
}

export type WorkspaceDirectoryEntryKind = 'directory' | 'file' | 'other';

export interface WorkspaceFilePathInfo {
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

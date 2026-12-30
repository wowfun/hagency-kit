import type { SessionKey } from '@pretty-aui/session/composer';
import {
  createCardStore,
  createHarnessTranscriptAdapter,
  type CardStore,
  type HarnessTranscriptAdapter,
  type HarnessTranscriptPage,
} from '@pretty-aui/session/polling';
import {
  createConversationStore,
  type ConversationStore,
  type SessionConfigOption,
  type SessionPhase,
} from '@pretty-aui/session/store';
import {
  PERMISSION_TIERS,
  type ContextSeedCommit,
  type NativeSessionSummary,
  type PermissionTier,
  type PinnedFileRecord,
  type ReadTranscriptResult,
  type RegisteredWorkspaceRecord,
  type SessionRole,
  type SessionSummary,
  type TargetDescriptor,
  type TargetModelCatalog,
  type WorkbenchWorkspaceGroup,
} from '@hagency/extra-core/browser';
import type { McpAppClient } from './mcp-app-client.js';
import {
  errMsg,
  formatTierDescription,
  formatTierTitle,
  makeCanonicalFileTabId,
  mapInteractionResolutionToWire,
} from './panel-helpers.js';
import {
  computeDisambiguatedFileDescriptions,
  type DisambiguatableFileEntry,
} from './ui/file-tree-controller.js';
import { classifyFileIcon } from './ui/icons.js';
import type {
  SessionOrganizerData,
  SessionOrganizerFilterToggle,
  SessionOrganizerGroup,
  SessionOrganizerNativeRow,
  SessionOrganizerPinnedFile,
  SessionOrganizerRow,
} from './ui/session-organizer.js';
import { distinguishingPathSuffixes } from './ui/workspace-picker.js';

export function mapSessionStateToPhase(
  state?: string,
  pendingRequestCount = 0,
): SessionPhase {
  if (pendingRequestCount > 0 || state === 'requires_action') return 'requires_action';
  if (state === 'running' || state === 'starting') return 'running';
  if (state === 'closing') return 'cancelling';
  if (state === 'closed') return 'closed';
  if (state === 'failed') return 'error';
  return 'idle';
}

export interface ChoiceSelectionView {
  readonly agentId: string;
  readonly driver?: string;
  readonly permissionTier: PermissionTier;
  readonly reviewLocked?: boolean;
  readonly model?: string;
  readonly effort?: string;
}

export interface DraftExplicitOverrides {
  readonly agentId?: string;
  readonly permissionTier?: PermissionTier;
  readonly model?: string;
  readonly effort?: string;
}

function makeOpaqueSubmissionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}_${Math.random().toString(36).slice(2, 12)}`;
}

function buildAttachmentRetryFingerprints(
  attachments: ReadonlyArray<{
    readonly kind: string;
    readonly name: string;
    readonly mimeType: string;
    readonly byteLength: number;
    readonly dataBase64: string;
  }>,
): ReadonlyArray<string> {
  return attachments.map(
    (a) =>
      `${a.kind}|${a.name}|${a.mimeType}|${a.byteLength}|${a.dataBase64.length}|${a.dataBase64.slice(0, 96)}|${a.dataBase64.slice(-96)}`,
  );
}

function hasOrganizerVisibleSummaryDiff(
  prev: SessionSummary | undefined,
  next: SessionSummary,
): boolean {
  if (!prev) return true;
  if (
    prev.state !== next.state ||
    prev.pendingRequestCount !== next.pendingRequestCount ||
    prev.turnCount !== next.turnCount ||
    prev.title !== next.title ||
    prev.label !== next.label ||
    prev.name !== next.name ||
    Boolean(prev.pinned) !== Boolean(next.pinned) ||
    Boolean(prev.archived) !== Boolean(next.archived) ||
    prev.cwd !== next.cwd ||
    prev.role !== next.role ||
    prev.agentId !== next.agentId ||
    prev.model !== next.model ||
    prev.nativeSessionId !== next.nativeSessionId
  ) {
    return true;
  }
  const pa = prev.allowedActions;
  const na = next.allowedActions;
  if (Boolean(pa) !== Boolean(na)) return true;
  if (pa && na) {
    if (
      pa.canClose !== na.canClose ||
      pa.canDelete !== na.canDelete ||
      pa.canEditMetadata !== na.canEditMetadata
    ) {
      return true;
    }
  }
  return false;
}

export function buildChoiceConfigOptions(params: {
  readonly selection: ChoiceSelectionView;
  readonly targets: readonly TargetDescriptor[];
  readonly catalog?: TargetModelCatalog;
  readonly controlsReadOnly: boolean;
}): readonly SessionConfigOption[] {
  const { selection, targets, catalog, controlsReadOnly } = params;
  const options: SessionConfigOption[] = [];
  const driver = selection.driver ?? (selection.agentId === 'codex' ? 'codex' : 'acp');

  // 1. Extra Agent selector (`category: 'agent'`)
  const agentChoices = targets
    .filter((t) => t.available || t.id === selection.agentId)
    .map((t) => ({
      id: t.id,
      name: t.label || t.id,
      ...(t.notes ? { description: t.notes } : {}),
    }));
  if (!agentChoices.some((c) => c.id === selection.agentId)) {
    agentChoices.unshift({ id: selection.agentId, name: selection.agentId });
  }
  options.push({
    id: 'agent',
    category: 'agent',
    name: 'Agent',
    type: 'select',
    currentValue: selection.agentId,
    readOnly: controlsReadOnly,
    options: agentChoices,
  });

  // 2. Permission Tier / Mode selector (`category: 'mode'`)
  const isReviewLocked = Boolean(selection.reviewLocked);
  const modeLocked = controlsReadOnly || isReviewLocked;
  const currentTier: PermissionTier = isReviewLocked ? 'read-only' : selection.permissionTier;
  const visibleTiers = isReviewLocked ? (['read-only'] as const) : PERMISSION_TIERS;
  const tierOptions = visibleTiers.map((tier) => ({
    id: tier,
    name:
      isReviewLocked && tier === 'read-only'
        ? 'Read-only (Review Locked)'
        : formatTierTitle(tier, driver, selection.agentId),
    description: formatTierDescription(tier, driver, selection.agentId),
  }));
  options.push({
    id: 'mode',
    category: 'mode',
    name: 'Permissions',
    type: 'select',
    currentValue: currentTier,
    readOnly: modeLocked,
    options: tierOptions,
  });

  // 3. Model selector (`category: 'model'`)
  const matchingCatalog = catalog && catalog.targetId === selection.agentId ? catalog : undefined;
  const catalogModels = matchingCatalog ? matchingCatalog.models : [];
  const currentModel =
    selection.model ??
    catalogModels.find((m) => m.isDefault)?.id ??
    catalogModels[0]?.id ??
    '';
  const supportsModel = matchingCatalog ? matchingCatalog.supportsModelSelection !== false : true;
  if (catalogModels.length > 0 || currentModel || (!controlsReadOnly && supportsModel)) {
    const modelOpts = catalogModels.map((m) => ({
      id: m.id,
      name: m.label || m.id,
      ...(m.group ? { group: m.group } : {}),
      ...(m.description ? { description: m.description } : {}),
    }));
    if (currentModel && !modelOpts.some((m) => m.id === currentModel)) {
      modelOpts.unshift({ id: currentModel, name: currentModel });
    }
    if (modelOpts.length === 0) {
      modelOpts.push({
        id: '',
        name: matchingCatalog?.origin === 'unknown' ? 'Default model' : 'Target default',
      });
    }
    options.push({
      id: 'model',
      category: 'model',
      name: 'Model',
      type: 'select',
      currentValue: currentModel || modelOpts[0]!.id,
      readOnly: controlsReadOnly,
      options: modelOpts,
    });
  }

  // 4. Reasoning Effort selector (`category: 'thought_level'`)
  const activeModelObj = catalogModels.find((m) => m.id === currentModel);
  const advertisedEfforts = activeModelObj?.efforts.length
    ? activeModelObj.efforts
    : matchingCatalog
      ? (matchingCatalog.standaloneEfforts ?? [])
      : [];
  const supportsEffort =
    Boolean(selection.effort) ||
    advertisedEfforts.length > 0 ||
    Boolean(matchingCatalog?.supportsEffortSelection);
  if (supportsEffort && (!controlsReadOnly || Boolean(selection.effort))) {
    const effortChoices =
      advertisedEfforts.length > 0
        ? advertisedEfforts.map((e) => ({
            id: e.id,
            name: e.label || e.id,
            ...(e.description ? { description: e.description } : {}),
          }))
        : ['low', 'medium', 'high', 'xhigh'].map((e) => ({ id: e, name: e }));
    const curEffort = selection.effort ?? activeModelObj?.defaultEffort ?? '';
    if (!controlsReadOnly && !curEffort && !effortChoices.some((e) => e.id === '')) {
      effortChoices.unshift({ id: '', name: 'Default' });
    }
    if (curEffort && !effortChoices.some((e) => e.id === curEffort)) {
      effortChoices.unshift({ id: curEffort, name: curEffort });
    }
    options.push({
      id: 'effort',
      category: 'thought_level',
      name: 'Effort',
      type: 'select',
      currentValue: curEffort,
      readOnly: controlsReadOnly,
      options: effortChoices,
    });
  }

  return options;
}

export function buildSessionConfigOptions(params: {
  readonly summary: SessionSummary;
  readonly targets: readonly TargetDescriptor[];
  readonly catalog?: TargetModelCatalog;
  readonly controlsReadOnly: boolean;
}): readonly SessionConfigOption[] {
  return buildChoiceConfigOptions({
    selection: params.summary,
    targets: params.targets,
    catalog: params.catalog,
    controlsReadOnly: params.controlsReadOnly,
  });
}

function toHarnessTranscriptPage(page: ReadTranscriptResult): HarnessTranscriptPage {
  const s = page.session;
  return {
    status: page.status,
    ...(page.epochId !== undefined ? { epochId: page.epochId } : {}),
    ...(page.stateRevision !== undefined ? { stateRevision: page.stateRevision } : {}),
    ...(s
      ? {
          session: {
            sessionId: s.sessionId,
            state: s.state,
            ...(s.title ?? s.label ? { title: s.title ?? s.label } : {}),
            cwd: s.cwd,
            ...(s.activeTurnId ? { activeTurnId: s.activeTurnId } : {}),
            canSteer: Boolean(s.capabilities.steer && s.state === 'running'),
          },
        }
      : {}),
    cursor: page.cursor,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    ...(page.gapBeforeSeq !== undefined ? { gapBeforeSeq: page.gapBeforeSeq } : {}),
    events: page.events as unknown as HarnessTranscriptPage['events'],
    turns: page.turns as unknown as HarnessTranscriptPage['turns'],
    ...(page.totalTurns !== undefined ? { totalTurns: page.totalTurns } : {}),
    ...(page.turnsHasMore !== undefined ? { turnsHasMore: page.turnsHasMore } : {}),
    ...(page.baseline !== undefined ? { baseline: page.baseline } : {}),
    ...(page.turnsSnapshotSeq !== undefined ? { turnsSnapshotSeq: page.turnsSnapshotSeq } : {}),
    ...(page.turnsOmitted !== undefined ? { turnsOmitted: page.turnsOmitted } : {}),
    ...(page.waited !== undefined ? { waited: page.waited } : {}),
    ...(page.commands !== undefined ? { commands: page.commands } : {}),
    ...(page.commandsOmitted !== undefined ? { commandsOmitted: page.commandsOmitted } : {}),
    pendingRequests: page.pendingRequests as unknown as HarnessTranscriptPage['pendingRequests'],
    ...(page.resolvedInteractions
      ? {
          resolvedInteractions:
            page.resolvedInteractions as unknown as HarnessTranscriptPage['resolvedInteractions'],
        }
      : {}),
  };
}

export interface PollExecutionMetrics {
  readonly hadActivity: boolean;
  readonly waited: boolean;
  readonly elapsedMs: number;
  readonly requestedWaitMs: number;
}

export interface CardSessionBridge {
  readonly store: CardStore;
  readonly adapter: HarnessTranscriptAdapter;
  readonly latestPage: () => ReadTranscriptResult | undefined;
  readonly hadRecentActivity: () => boolean;
  readonly lastPollMetrics: () => PollExecutionMetrics;
  applyInitialPage(page: ReadTranscriptResult): void;
  poll(options?: { readonly waitMs?: number }): Promise<void>;
  interrupt(expectedTurnId?: string): Promise<void>;
  destroy(): void;
}

export function createCardSessionBridge(params: {
  readonly app: McpAppClient;
  readonly sessionId: string;
  readonly pinnedTurnId?: string;
  readonly onPage: (page: ReadTranscriptResult) => void;
  readonly onError: (message: string) => void;
}): CardSessionBridge {
  const { app, sessionId, pinnedTurnId, onPage, onError } = params;
  let lastPage: ReadTranscriptResult | undefined;
  let lastPollHadActivity = false;
  let lastMetrics: PollExecutionMetrics = {
    hadActivity: false,
    waited: false,
    elapsedMs: 0,
    requestedWaitMs: 0,
  };
  let destroyed = false;

  const store = createCardStore({
    sessionKey: sessionId,
    onRespondInteraction: async ({ interactionId, resolution }) => {
      const prevAfterSeq = adapter.getNextPollParams().afterSeq;
      const res = await app.callActionTool('app_respond_session', {
        sessionId,
        requestId: interactionId,
        resolution: mapInteractionResolutionToWire(resolution),
        afterSeq: prevAfterSeq,
      });
      if (res.isError) {
        throw new Error(res.content?.[0]?.text ?? 'Failed to resolve request.');
      }
      const inlineTranscript = res.structuredContent?.transcript as
        | ReadTranscriptResult
        | undefined;
      if (inlineTranscript && !destroyed) {
        const applied = adapter.applyTranscriptPage(
          toHarnessTranscriptPage(inlineTranscript),
          prevAfterSeq,
        );
        if (!applied.stale && !applied.needsReloadFromZero) {
          lastPage = inlineTranscript;
          lastPollHadActivity = true;
          onPage(inlineTranscript);
        }
      }
    },
  });

  const adapter = createHarnessTranscriptAdapter({
    sessionId,
    scope: pinnedTurnId ? { kind: 'card', pinnedTurnId } : { kind: 'full' },
    store,
    sessionKey: store.sessionKey,
  });

  async function pollOnce(forceZero = false, waitMs = 0): Promise<boolean> {
    const nextParams = forceZero ? { sessionId, afterSeq: 0 } : adapter.getNextPollParams();
    const effectiveWaitMs = !forceZero && nextParams.afterSeq > 0 ? Math.max(0, waitMs) : 0;
    const t0 = Date.now();
    const res = await app.callPollTool(
      'app_read_transcript',
      {
        ...nextParams,
        scope: pinnedTurnId ? 'card' : 'full',
        ...(pinnedTurnId ? { focusTurnId: pinnedTurnId } : {}),
        ...(effectiveWaitMs > 0 ? { waitMs: effectiveWaitMs } : {}),
      },
      effectiveWaitMs > 0 ? effectiveWaitMs + 10_000 : 10_000,
    );
    const elapsedMs = Math.max(0, Date.now() - t0);
    if (!res || destroyed) return false;
    if (res.isError) {
      throw new Error(res.content?.[0]?.text ?? 'Failed to read transcript.');
    }
    const page = res.structuredContent as unknown as ReadTranscriptResult | undefined;
    if (!page) return false;
    const applied = adapter.applyTranscriptPage(toHarnessTranscriptPage(page), nextParams.afterSeq);
    if (applied.stale) {
      return false;
    }
    if (applied.needsReloadFromZero && !forceZero) {
      return true;
    }
    lastPage = page;
    lastPollHadActivity = applied.appliedEventsCount > 0 || page.nextCursor !== undefined;
    lastMetrics = {
      hadActivity: lastPollHadActivity,
      waited: Boolean(page.waited),
      elapsedMs,
      requestedWaitMs: effectiveWaitMs,
    };
    onPage(page);
    return false;
  }

  return {
    store,
    adapter,
    latestPage: () => lastPage,
    hadRecentActivity: () => lastPollHadActivity,
    lastPollMetrics: () => lastMetrics,
    applyInitialPage(page) {
      if (destroyed) return;
      const applied = adapter.applyTranscriptPage(toHarnessTranscriptPage(page), 0);
      if (applied.stale) return;
      lastPage = page;
      onPage(page);
    },
    async poll(options) {
      if (destroyed) return;
      try {
        const reload = await pollOnce(false, options?.waitMs ?? 0);
        if (reload && !destroyed) {
          await pollOnce(true, 0);
        }
        let drainGuard = 0;
        while (!destroyed && lastPage?.nextCursor !== undefined && drainGuard < 4) {
          drainGuard += 1;
          const nextReload = await pollOnce(false, 0);
          if (nextReload && !destroyed) {
            await pollOnce(true, 0);
            break;
          }
        }
      } catch (e) {
        if (!destroyed) onError(errMsg(e));
      }
    },
    async interrupt(expectedTurnId) {
      if (destroyed) return;
      const res = await app.callActionTool('app_session_action', {
        sessionId,
        action: 'interrupt',
        ...(expectedTurnId ? { expectedTurnId } : {}),
      });
      if (res.isError) {
        onError(res.content?.[0]?.text ?? 'Could not interrupt turn.');
        return;
      }
      await this.poll();
    },
    destroy() {
      destroyed = true;
      store.destroy();
    },
  };
}

interface MountedSessionEntry {
  readonly sessionId: string;
  readonly sessionKey: SessionKey;
  readonly adapter: HarnessTranscriptAdapter;
  summary?: SessionSummary;
  latestPage?: ReadTranscriptResult;
  knownCommandsRevision?: number;
  pendingOptimisticTurn?: {
    readonly turnId: string;
    readonly userMessageId: string | null;
  };
  lastPollHadActivity?: boolean;
  lastPollMetrics?: PollExecutionMetrics;
  inlineTranscriptApplied?: boolean;
}

interface MountedDraftEntry {
  readonly draftId: string;
  readonly sessionKey: SessionKey;
  cwd: string;
}

export interface ChoiceContextInput {
  readonly targets: readonly TargetDescriptor[];
  readonly catalog?: TargetModelCatalog;
  readonly controlsReadOnly: boolean;
}

export interface PanelConversationBridge {
  readonly store: ConversationStore;
  isShowingDraft(): boolean;
  getActiveDraftId(): string | undefined;
  getActiveSessionId(): string | undefined;
  getActiveSummary(): SessionSummary | undefined;
  getActivePage(): ReadTranscriptResult | undefined;
  getNextPollAfterSeq(): number;
  hadRecentActivity(): boolean;
  getLastPollMetrics(): PollExecutionMetrics | undefined;
  consumeInlineTranscriptApplied(): boolean;
  getSessionIdForKey(sessionKey: SessionKey): string | undefined;
  getDraftIdForKey(sessionKey: SessionKey): string | undefined;
  selectOrMountDraft(
    draftId: string,
    params: {
      readonly title?: string;
      readonly cwd: string;
      readonly selection: ChoiceSelectionView;
      readonly targets: readonly TargetDescriptor[];
      readonly catalog?: TargetModelCatalog;
    },
  ): SessionKey;
  updateDraftOptions(
    draftId: string,
    params: {
      readonly title?: string;
      readonly selection: ChoiceSelectionView;
      readonly targets: readonly TargetDescriptor[];
      readonly catalog?: TargetModelCatalog;
    },
  ): void;
  hasNonEmptyDraftContent(draftId: string): boolean;
  hasUnsentContent(): boolean;
  migrateDraftText(fromDraftId: string, toDraftId: string): void;
  materializeDraft(params: {
    readonly draftId: string;
    readonly cwd: string;
    readonly selection: ChoiceSelectionView;
    readonly explicitOverrides?: DraftExplicitOverrides;
    readonly submissionId?: string;
    readonly contextSeed: ContextSeedCommit;
    readonly choiceContext: ChoiceContextInput;
  }): Promise<SessionSummary | undefined>;
  resetForDaemonRestart(): void;
  upsertSessions(
    summaries: readonly SessionSummary[],
    resolveContext: (summary: SessionSummary) => ChoiceContextInput,
  ): void;
  selectOrMountSession(
    sessionId: string,
    context: ChoiceContextInput & {
      readonly summary?: SessionSummary;
    },
  ): SessionKey;
  applyInitialTranscriptPage(
    sessionId: string,
    page: ReadTranscriptResult,
    context: ChoiceContextInput,
  ): void;
  removeSessionById(sessionId: string): void;
  pollActiveSession(
    getContext: (summary?: SessionSummary) => ChoiceContextInput,
    options?: { readonly waitMs?: number },
  ): Promise<ReadTranscriptResult | undefined>;
  sendMessage(
    sessionKey: SessionKey,
    role: SessionRole,
    submissionId?: string,
  ): Promise<SessionSummary | undefined>;
  steerMessage(sessionKey: SessionKey, expectedTurnId?: string): Promise<void>;
  interruptTurn(sessionKey: SessionKey, expectedTurnId?: string): Promise<void>;
  loadMoreTurnOutput(
    sessionKey: SessionKey,
    turnId: string,
    afterByteOffset: number,
  ): Promise<void>;
  hasLockedSubmission(): boolean;
  destroy(): void;
}

export function createPanelConversationBridge(params: {
  readonly draftCache?: {
    readonly scope: string;
    readonly paneId: string;
    readonly texts: Map<string, string>;
    onRestoreDraft(id: string): void;
  };
  readonly app: McpAppClient;
  readonly onSummaryUpdated?: (summary: SessionSummary) => void;
  readonly onPage?: (page: ReadTranscriptResult) => void;
  readonly onError: (message: string) => void;
}): PanelConversationBridge {
  const { app, draftCache, onSummaryUpdated, onPage, onError } = params;
  const entriesById = new Map<string, MountedSessionEntry>();
  const idByKey = new Map<SessionKey, string>();
  const draftsById = new Map<string, MountedDraftEntry>();
  const draftIdByKey = new Map<SessionKey, string>();
  const pendingSubmissions = new Map<
    SessionKey,
    { readonly id: string; readonly payloadSignature: string }
  >();

  function resolveSubmissionRequestId(
    sessionKey: SessionKey,
    payloadSignature: string,
    explicitId?: string,
  ): string {
    const prev = pendingSubmissions.get(sessionKey);
    if (prev && prev.payloadSignature === payloadSignature) {
      return prev.id;
    }
    const nextId =
      explicitId && (!prev || prev.id !== explicitId)
        ? explicitId
        : makeOpaqueSubmissionId();
    pendingSubmissions.set(sessionKey, { id: nextId, payloadSignature });
    return nextId;
  }

  let activeSessionId: string | undefined;
  let activeDraftId: string | undefined;
  let destroyed = false;

  const store = createConversationStore({
    maxSessions: 64,
    onRespondInteraction: async ({ sessionKey, interactionId, resolution }) => {
      const sid = idByKey.get(sessionKey);
      if (!sid) throw new Error('Session is no longer mounted.');
      const entry = entriesById.get(sid);
      const prevAfterSeq = entry?.adapter.getNextPollParams().afterSeq ?? 0;
      const res = await app.callActionTool('app_respond_session', {
        sessionId: sid,
        requestId: interactionId,
        resolution: mapInteractionResolutionToWire(resolution),
        afterSeq: prevAfterSeq,
      });
      if (res.isError) {
        throw new Error(res.content?.[0]?.text ?? 'Failed to resolve request.');
      }
      const inlineTranscript = res.structuredContent?.transcript as
        | ReadTranscriptResult
        | undefined;
      const updatedSummary = res.structuredContent?.session as SessionSummary | undefined;
      if (inlineTranscript && entry && !destroyed) {
        const applied = entry.adapter.applyTranscriptPage(
          toHarnessTranscriptPage(inlineTranscript),
          prevAfterSeq,
        );
        if (applied.stale) {
          return;
        }
        if (inlineTranscript.commandsRevision !== undefined) {
          entry.knownCommandsRevision = inlineTranscript.commandsRevision;
        }
        entry.latestPage = inlineTranscript;
        if (!applied.needsReloadFromZero) {
          entry.lastPollHadActivity = true;
          onPage?.(inlineTranscript);
        }
      }
      if (updatedSummary) {
        if (
          entry?.summary?.stateRevision !== undefined &&
          updatedSummary.stateRevision !== undefined &&
          entry.summary.epochId === updatedSummary.epochId &&
          updatedSummary.stateRevision < entry.summary.stateRevision
        ) {
          return;
        }
        if (entry) entry.summary = updatedSummary;
        onSummaryUpdated?.(updatedSummary);
      }
    },
  });
  store.setConnectionState({ phase: 'connected', protocolVersion: 2 });

  store.onLifecycle((ev) => {
    if (ev.type === 'session_selected' && ev.sessionKey) {
      const sid = idByKey.get(ev.sessionKey);
      if (sid) {
        activeSessionId = sid;
        activeDraftId = undefined;
      } else {
        const did = draftIdByKey.get(ev.sessionKey);
        if (did) {
          activeDraftId = did;
          activeSessionId = undefined;
        }
      }
    }
  });

  function syncEntrySummary(
    entry: MountedSessionEntry,
    summary: SessionSummary,
    context: ChoiceContextInput,
  ): boolean {
    if (
      entry.summary?.stateRevision !== undefined &&
      summary.stateRevision !== undefined &&
      entry.summary.epochId === summary.epochId &&
      summary.stateRevision < entry.summary.stateRevision
    ) {
      return false;
    }
    entry.summary = summary;
    const title =
      summary.title ??
      summary.label ??
      summary.name ??
      `${summary.role === 'side_chat' ? 'Chat' : 'Subagent'} ${summary.sessionId.slice(0, 8)}`;
    store.setSessionTitle(entry.sessionKey, title);
    store.setSessionPhase(
      entry.sessionKey,
      mapSessionStateToPhase(summary.state, summary.pendingRequestCount),
    );
    store.setSessionCanSteer(
      entry.sessionKey,
      Boolean(summary.capabilities.steer && summary.state === 'running'),
    );
    store.setConfigOptions(
      entry.sessionKey,
      buildSessionConfigOptions({
        summary,
        targets: context.targets,
        catalog: context.catalog,
        controlsReadOnly: context.controlsReadOnly,
      }),
    );
    return true;
  }

  function cacheKey(kind: 'draft' | 'session', id: string) {
    return JSON.stringify([draftCache?.scope, draftCache?.paneId, kind, id]);
  }

  function restoreText(key: SessionKey, kind: 'draft' | 'session', id: string) {
    if (!draftCache) return;
    const name = cacheKey(kind, id);
    const text = draftCache.texts.get(name);
    if (!text) return;
    draftCache.texts.delete(name);
    if (kind === 'draft') draftCache.onRestoreDraft(id);
    store.composer.setText(key, text);
  }

  function ensureEntry(sessionId: string, summary?: SessionSummary): MountedSessionEntry {
    const existing = entriesById.get(sessionId);
    if (existing) {
      return existing;
    }
    const title =
      summary?.title ??
      summary?.label ??
      summary?.name ??
      `Session ${sessionId.slice(0, 8)}`;
    const sessionKey = store.createSession({
      remoteSessionId: sessionId,
      title,
      ...(summary?.cwd ? { cwd: summary.cwd } : {}),
      select: false,
    });
    const adapter = createHarnessTranscriptAdapter({
      sessionId,
      scope: { kind: 'full' },
      store,
      sessionKey,
    });
    const entry: MountedSessionEntry = {
      sessionId,
      sessionKey,
      adapter,
      ...(summary ? { summary } : {}),
    };
    entriesById.set(sessionId, entry);
    idByKey.set(sessionKey, sessionId);
    restoreText(sessionKey, 'session', sessionId);
    return entry;
  }

  function ensureDraftEntry(draftId: string, cwd: string, title = 'New session'): MountedDraftEntry {
    const existing = draftsById.get(draftId);
    if (existing) {
      existing.cwd = cwd;
      return existing;
    }
    const sessionKey = store.createSession({
      remoteSessionId: draftId,
      title,
      cwd,
      select: false,
    });
    const entry: MountedDraftEntry = {
      draftId,
      sessionKey,
      cwd,
    };
    draftsById.set(draftId, entry);
    draftIdByKey.set(sessionKey, draftId);
    restoreText(sessionKey, 'draft', draftId);
    return entry;
  }

  return {
    store,
    isShowingDraft: () => activeDraftId !== undefined,
    getActiveDraftId: () => activeDraftId,
    getActiveSessionId: () => activeSessionId,
    getActiveSummary: () =>
      activeSessionId ? entriesById.get(activeSessionId)?.summary : undefined,
    getActivePage: () =>
      activeSessionId ? entriesById.get(activeSessionId)?.latestPage : undefined,
    getNextPollAfterSeq: () =>
      activeSessionId
        ? (entriesById.get(activeSessionId)?.adapter.getNextPollParams().afterSeq ?? 0)
        : 0,
    hadRecentActivity: () =>
      Boolean(activeSessionId && entriesById.get(activeSessionId)?.lastPollHadActivity),
    getLastPollMetrics: () =>
      activeSessionId ? entriesById.get(activeSessionId)?.lastPollMetrics : undefined,
    consumeInlineTranscriptApplied() {
      if (!activeSessionId) return false;
      const entry = entriesById.get(activeSessionId);
      if (!entry?.inlineTranscriptApplied) return false;
      entry.inlineTranscriptApplied = false;
      return true;
    },
    getSessionIdForKey: (sk) => idByKey.get(sk),
    getDraftIdForKey: (sk) => draftIdByKey.get(sk),

    selectOrMountDraft(draftId, draftParams) {
      const entry = ensureDraftEntry(draftId, draftParams.cwd, draftParams.title ?? 'New session');
      store.setSessionTitle(entry.sessionKey, draftParams.title ?? 'New session');
      store.setSessionPhase(entry.sessionKey, 'idle');
      store.setSessionCanSteer(entry.sessionKey, false);
      store.setConfigOptions(
        entry.sessionKey,
        buildChoiceConfigOptions({
          selection: draftParams.selection,
          targets: draftParams.targets,
          catalog: draftParams.catalog,
          controlsReadOnly: false,
        }),
      );
      activeDraftId = draftId;
      activeSessionId = undefined;
      store.selectSession(entry.sessionKey);
      return entry.sessionKey;
    },

    updateDraftOptions(draftId, draftParams) {
      const entry = draftsById.get(draftId);
      if (!entry) return;
      if (draftParams.title) {
        store.setSessionTitle(entry.sessionKey, draftParams.title);
      }
      store.setConfigOptions(
        entry.sessionKey,
        buildChoiceConfigOptions({
          selection: draftParams.selection,
          targets: draftParams.targets,
          catalog: draftParams.catalog,
          controlsReadOnly: false,
        }),
      );
    },

    hasLockedSubmission() {
      for (const key of [...draftIdByKey.keys(), ...idByKey.keys()]) {
        if (store.composer.getSnapshot(key).locked) return true;
      }
      return false;
    },

    hasUnsentContent() {
      for (const key of [...draftIdByKey.keys(), ...idByKey.keys()]) {
        const draft = store.composer.getSnapshot(key);
        if (draft.locked || draft.text || draft.attachments.length || draft.queuedPrompts.length ||
            draft.recoverableSubmission || draft.pendingConfigIds.length) return true;
      }
      return false;
    },

    hasNonEmptyDraftContent(draftId) {
      const entry = draftsById.get(draftId);
      if (!entry) return false;
      const snap = store.composer.getSnapshot(entry.sessionKey);
      return snap.text.trim().length > 0 || snap.attachments.length > 0;
    },

    migrateDraftText(fromDraftId, toDraftId) {
      if (fromDraftId === toDraftId) return;
      const fromEntry = draftsById.get(fromDraftId);
      const toEntry = draftsById.get(toDraftId);
      if (!fromEntry || !toEntry) return;
      const fromSnap = store.composer.getSnapshot(fromEntry.sessionKey);
      if (fromSnap.text.trim().length > 0) {
        store.composer.setText(toEntry.sessionKey, fromSnap.text);
      }
      for (const att of fromSnap.attachments) {
        if (att.dataBase64) {
          store.composer.addAttachment(toEntry.sessionKey, {
            kind: att.kind,
            name: att.name,
            mimeType: att.mimeType,
            byteLength: att.byteLength,
            dataBase64: att.dataBase64,
            ...(att.previewUrl ? { previewUrl: att.previewUrl } : {}),
          });
        }
      }
      store.composer.resetDraft(fromEntry.sessionKey);
    },

    async materializeDraft({
      draftId,
      cwd,
      selection,
      explicitOverrides,
      submissionId,
      contextSeed,
      choiceContext,
    }) {
      const draftEntry = draftsById.get(draftId);
      if (!draftEntry) return undefined;
      const draftKey = draftEntry.sessionKey;
      const draft = store.composer.beginSend(draftKey, { hideWhileLocked: true });
      const message = draft.text.trim();
      const attachments = draft.attachments
        .filter((att) => Boolean(att.dataBase64))
        .map((att) => ({
          kind: att.kind === 'file' ? ('file' as const) : ('image' as const),
          name: att.name,
          mimeType: att.mimeType,
          byteLength: att.byteLength,
          dataBase64: att.dataBase64!,
        }));
      if (!message && attachments.length === 0) {
        store.composer.abortSend(draftKey);
        return undefined;
      }

      const wireChoiceFields = explicitOverrides
        ? {
            ...(explicitOverrides.agentId ? { agent: explicitOverrides.agentId } : {}),
            ...(explicitOverrides.model ? { model: explicitOverrides.model } : {}),
            ...(explicitOverrides.effort ? { effort: explicitOverrides.effort } : {}),
            ...(explicitOverrides.permissionTier
              ? { permissionTier: explicitOverrides.permissionTier }
              : {}),
          }
        : {
            agent: selection.agentId,
            ...(selection.model ? { model: selection.model } : {}),
            ...(selection.effort ? { effort: selection.effort } : {}),
            permissionTier: selection.permissionTier,
          };

      const payloadSig = JSON.stringify([
        'draft',
        cwd,
        wireChoiceFields,
        contextSeed,
        message,
        buildAttachmentRetryFingerprints(attachments),
      ]);
      const clientRequestId = resolveSubmissionRequestId(draftKey, payloadSig, submissionId);

      const optTurn = store.beginTurn({
        sessionKey: draftKey,
        turnId: '__optimistic_draft__',
        userText: draft.text,
        attachments: draft.attachments,
        startedAt: Date.now(),
      });

      try {
        const res = await app.callActionTool('app_send_session_message', {
          role: 'side_chat',
          cwd,
          ...wireChoiceFields,
          contextSeed,
          message,
          ...(attachments.length > 0 ? { attachments } : {}),
          mode: 'send',
          clientRequestId,
          afterSeq: 0,
        });
        if (res.isError) {
          throw new Error(res.content?.[0]?.text ?? 'Message could not be sent.');
        }
        pendingSubmissions.delete(draftKey);
        store.abortTurn({
          sessionKey: draftKey,
          turnId: optTurn.turnId,
          userMessageId: optTurn.userMessageId,
        });
        const created = res.structuredContent?.session as SessionSummary | undefined;
        const inlineTranscript = res.structuredContent?.transcript as
          | ReadTranscriptResult
          | undefined;
        const committedAttachments = store.composer.commitSend(
          draftKey,
          `${created?.sessionId ?? draftId}:turn-1`,
        );
        if (created) {
          const entry = ensureEntry(created.sessionId, created);
          let inlineAccepted = false;
          if (inlineTranscript) {
            const applied = entry.adapter.applyTranscriptPage(
              toHarnessTranscriptPage(inlineTranscript),
              0,
            );
            if (!applied.stale) {
              inlineAccepted = true;
              if (inlineTranscript.commandsRevision !== undefined) {
                entry.knownCommandsRevision = inlineTranscript.commandsRevision;
              }
              entry.latestPage = inlineTranscript;
              entry.inlineTranscriptApplied = !applied.needsReloadFromZero;
              entry.lastPollHadActivity = true;
            }
          } else {
            entry.pendingOptimisticTurn = store.beginTurn({
              sessionKey: entry.sessionKey,
              turnId: '__optimistic_turn__',
              userText: draft.text,
              attachments: committedAttachments,
              startedAt: Date.now(),
            });
          }
          syncEntrySummary(entry, created, choiceContext);
          store.setSessionPhase(entry.sessionKey, 'running');
          if (activeDraftId === draftId) {
            activeDraftId = undefined;
            activeSessionId = created.sessionId;
            store.selectSession(entry.sessionKey);
          }
          if (inlineTranscript && inlineAccepted) {
            onPage?.(inlineTranscript);
          }
          onSummaryUpdated?.(created);
        }
        return created;
      } catch (e) {
        store.abortTurn({
          sessionKey: draftKey,
          turnId: optTurn.turnId,
          userMessageId: optTurn.userMessageId,
        });
        store.composer.abortSend(draftKey);
        onError(errMsg(e));
        throw e;
      }
    },

    upsertSessions(summaries, resolveContext) {
      for (const s of summaries) {
        const entry = entriesById.get(s.sessionId);
        if (entry) {
          syncEntrySummary(entry, s, resolveContext(s));
        }
      }
    },

    selectOrMountSession(sessionId, context) {
      const entry = ensureEntry(sessionId, context.summary);
      if (context.summary) {
        syncEntrySummary(entry, context.summary, context);
      }
      activeDraftId = undefined;
      activeSessionId = sessionId;
      store.selectSession(entry.sessionKey);
      return entry.sessionKey;
    },

    applyInitialTranscriptPage(sessionId, page, context) {
      if (destroyed) return;
      const entry = ensureEntry(sessionId, page.session);
      const applied = entry.adapter.applyTranscriptPage(toHarnessTranscriptPage(page), 0);
      if (applied.stale) return;
      if (page.commandsRevision !== undefined) {
        entry.knownCommandsRevision = page.commandsRevision;
      }
      entry.latestPage = page;
      if (page.session) {
        if (syncEntrySummary(entry, page.session, context)) {
          onSummaryUpdated?.(page.session);
        }
      }
      onPage?.(page);
    },

      resetForDaemonRestart() {
        for (const entry of entriesById.values()) {
          entry.knownCommandsRevision = undefined;
          if (entry.summary) {
            entry.summary = {
              ...entry.summary,
              stateRevision: undefined,
            };
          }
        }
      },

    removeSessionById(sessionId) {
      const entry = entriesById.get(sessionId);
      if (!entry) return;
      entriesById.delete(sessionId);
      idByKey.delete(entry.sessionKey);
      store.removeSession(entry.sessionKey);
      if (activeSessionId === sessionId) {
        const nextKey = store.activeSessionKey;
        activeSessionId = nextKey ? idByKey.get(nextKey) : undefined;
        activeDraftId = nextKey ? draftIdByKey.get(nextKey) : undefined;
      }
    },

    async pollActiveSession(getContext, options) {
      if (destroyed || !activeSessionId) return undefined;
      const entry = entriesById.get(activeSessionId);
      if (!entry) return undefined;

      const pollOnce = async (
        forceZero: boolean,
        waitMs: number,
      ): Promise<ReadTranscriptResult | 'reload' | undefined> => {
        if (forceZero) {
          entry.knownCommandsRevision = undefined;
        }
        const nextParams = forceZero
          ? { sessionId: entry.sessionId, afterSeq: 0 }
          : entry.adapter.getNextPollParams();
        const effectiveWaitMs = !forceZero && nextParams.afterSeq > 0 ? Math.max(0, waitMs) : 0;
        const t0 = Date.now();
        const res = await app.callPollTool(
          'app_read_transcript',
          {
            ...nextParams,
            scope: 'full',
            ...(entry.knownCommandsRevision !== undefined
              ? { knownCommandsRevision: entry.knownCommandsRevision }
              : {}),
            ...(effectiveWaitMs > 0 ? { waitMs: effectiveWaitMs } : {}),
          },
          effectiveWaitMs > 0 ? effectiveWaitMs + 10_000 : 10_000,
        );
        const elapsedMs = Math.max(0, Date.now() - t0);
        if (!res || destroyed || entriesById.get(entry.sessionId) !== entry) {
          return undefined;
        }
        if (res.isError) {
          throw new Error(res.content?.[0]?.text ?? 'Could not read session transcript.');
        }
        const page = res.structuredContent as unknown as ReadTranscriptResult | undefined;
        if (!page) return undefined;
        const applied = entry.adapter.applyTranscriptPage(
          toHarnessTranscriptPage(page),
          nextParams.afterSeq,
        );
        if (applied.stale) {
          return entry.latestPage;
        }
        if (entry.pendingOptimisticTurn) {
          const pendingOpt = entry.pendingOptimisticTurn;
          entry.pendingOptimisticTurn = undefined;
          store.abortTurn({
            sessionKey: entry.sessionKey,
            turnId: pendingOpt.turnId,
            userMessageId: pendingOpt.userMessageId,
          });
        }
        if (applied.needsReloadFromZero && !forceZero) {
          return 'reload';
        }
        if (page.commandsRevision !== undefined) {
          entry.knownCommandsRevision = page.commandsRevision;
        }
        entry.latestPage = page;
        entry.lastPollHadActivity = applied.appliedEventsCount > 0 || page.nextCursor !== undefined;
        entry.lastPollMetrics = {
          hadActivity: entry.lastPollHadActivity,
          waited: Boolean(page.waited),
          elapsedMs,
          requestedWaitMs: effectiveWaitMs,
        };
        if (page.session) {
          const prevSummary = entry.summary;
          if (syncEntrySummary(entry, page.session, getContext(page.session))) {
            if (hasOrganizerVisibleSummaryDiff(prevSummary, page.session)) {
              onSummaryUpdated?.(page.session);
            }
          }
        }
        onPage?.(page);
        return page;
      };

      let latest = await pollOnce(false, options?.waitMs ?? 0);
      if (latest === 'reload' && !destroyed) {
        latest = await pollOnce(true, 0);
      }
      let drainGuard = 0;
      while (
        !destroyed &&
        latest &&
        latest !== 'reload' &&
        latest.nextCursor !== undefined &&
        drainGuard < 4
      ) {
        drainGuard += 1;
        const nextPage = await pollOnce(false, 0);
        if (nextPage === 'reload' && !destroyed) {
          latest = await pollOnce(true, 0);
          break;
        }
        if (!nextPage || nextPage === 'reload') break;
        latest = nextPage;
      }
      return latest === 'reload' ? undefined : latest;
    },

    async sendMessage(sessionKey, role, submissionId) {
      const sid = idByKey.get(sessionKey);
      if (!sid) return undefined;
      const entry = entriesById.get(sid);
      const draft = store.composer.beginSend(sessionKey, { hideWhileLocked: true });
      const message = draft.text.trim();
      const attachments =
        role === 'side_chat'
          ? draft.attachments
              .filter((att) => Boolean(att.dataBase64))
              .map((att) => ({
                kind: att.kind === 'file' ? ('file' as const) : ('image' as const),
                name: att.name,
                mimeType: att.mimeType,
                byteLength: att.byteLength,
                dataBase64: att.dataBase64!,
              }))
          : [];
      if (!message && attachments.length === 0) {
        store.composer.abortSend(sessionKey);
        return undefined;
      }
      if (entry?.pendingOptimisticTurn) {
        const staleOpt = entry.pendingOptimisticTurn;
        entry.pendingOptimisticTurn = undefined;
        store.abortTurn({
          sessionKey,
          turnId: staleOpt.turnId,
          userMessageId: staleOpt.userMessageId,
        });
      }
      const optTurn = store.beginTurn({
        sessionKey,
        turnId: '__optimistic_followup__',
        userText: draft.text,
        ...(role === 'side_chat' ? { attachments: draft.attachments } : {}),
        startedAt: Date.now(),
      });
      const payloadSig = JSON.stringify([
        'followup',
        sid,
        role,
        message,
        buildAttachmentRetryFingerprints(attachments),
      ]);
      const clientRequestId = resolveSubmissionRequestId(sessionKey, payloadSig, submissionId);
      const prevAfterSeq = entry?.adapter.getNextPollParams().afterSeq ?? 0;
      try {
        const res = await app.callActionTool('app_send_session_message', {
          sessionId: sid,
          role,
          message,
          ...(attachments.length > 0 ? { attachments } : {}),
          mode: 'send',
          clientRequestId,
          afterSeq: prevAfterSeq,
        });
        if (res.isError) {
          throw new Error(res.content?.[0]?.text ?? 'Message could not be sent.');
        }
        pendingSubmissions.delete(sessionKey);
        const inlineTranscript = res.structuredContent?.transcript as
          | ReadTranscriptResult
          | undefined;
        const updatedSummary = res.structuredContent?.session as SessionSummary | undefined;
        if (inlineTranscript && entry) {
          store.abortTurn({
            sessionKey,
            turnId: optTurn.turnId,
            userMessageId: optTurn.userMessageId,
          });
          store.composer.commitSend(
            sessionKey,
            inlineTranscript.session?.activeTurnId ?? `${sid}:sent`,
          );
          const applied = entry.adapter.applyTranscriptPage(
            toHarnessTranscriptPage(inlineTranscript),
            prevAfterSeq,
          );
          if (!applied.stale) {
            if (inlineTranscript.commandsRevision !== undefined) {
              entry.knownCommandsRevision = inlineTranscript.commandsRevision;
            }
            entry.latestPage = inlineTranscript;
            entry.inlineTranscriptApplied = !applied.needsReloadFromZero;
            entry.lastPollHadActivity = true;
            store.setSessionPhase(sessionKey, 'running');
            if (updatedSummary) {
              if (
                !(
                  entry.summary?.stateRevision !== undefined &&
                  updatedSummary.stateRevision !== undefined &&
                  entry.summary.epochId === updatedSummary.epochId &&
                  updatedSummary.stateRevision < entry.summary.stateRevision
                )
              ) {
                entry.summary = updatedSummary;
                onSummaryUpdated?.(updatedSummary);
              }
            }
            onPage?.(inlineTranscript);
          } else {
            store.setSessionPhase(sessionKey, 'running');
          }
        } else {
          store.composer.commitSend(sessionKey, optTurn.userMessageId ?? optTurn.turnId);
          if (entry) {
            entry.pendingOptimisticTurn = optTurn;
            store.setSessionPhase(sessionKey, 'running');
          }
          if (updatedSummary && entry) {
            entry.summary = updatedSummary;
            onSummaryUpdated?.(updatedSummary);
          }
        }
        return updatedSummary;
      } catch (e) {
        store.abortTurn({
          sessionKey,
          turnId: optTurn.turnId,
          userMessageId: optTurn.userMessageId,
        });
        store.composer.abortSend(sessionKey);
        onError(errMsg(e));
        throw e;
      }
    },

    async steerMessage(sessionKey, expectedTurnId) {
      const sid = idByKey.get(sessionKey);
      if (!sid) return;
      const entry = entriesById.get(sid);
      const draft = store.composer.beginSend(sessionKey);
      const message = draft.text.trim();
      if (!message) {
        store.composer.abortSend(sessionKey);
        return;
      }
      const prevAfterSeq = entry?.adapter.getNextPollParams().afterSeq ?? 0;
      try {
        const res = await app.callActionTool('app_send_session_message', {
          sessionId: sid,
          message,
          mode: 'steer',
          ...(expectedTurnId ? { expectedTurnId } : {}),
          afterSeq: prevAfterSeq,
        });
        if (res.isError) {
          throw new Error(res.content?.[0]?.text ?? 'Steer rejected.');
        }
        store.composer.commitSend(sessionKey, '');
        const inlineTranscript = res.structuredContent?.transcript as
          | ReadTranscriptResult
          | undefined;
        if (inlineTranscript && entry) {
          const applied = entry.adapter.applyTranscriptPage(
            toHarnessTranscriptPage(inlineTranscript),
            prevAfterSeq,
          );
          if (!applied.stale) {
            if (inlineTranscript.commandsRevision !== undefined) {
              entry.knownCommandsRevision = inlineTranscript.commandsRevision;
            }
            entry.latestPage = inlineTranscript;
            entry.inlineTranscriptApplied = !applied.needsReloadFromZero;
            entry.lastPollHadActivity = true;
            onPage?.(inlineTranscript);
          }
        }
      } catch (e) {
        store.composer.abortSend(sessionKey);
        onError(errMsg(e));
      }
    },

    async interruptTurn(sessionKey, expectedTurnId) {
      const sid = idByKey.get(sessionKey);
      if (!sid) return;
      try {
        const res = await app.callActionTool('app_session_action', {
          sessionId: sid,
          action: 'interrupt',
          ...(expectedTurnId ? { expectedTurnId } : {}),
        });
        if (res.isError) {
          throw new Error(res.content?.[0]?.text ?? 'Could not stop active turn.');
        }
      } catch (e) {
        onError(errMsg(e));
      }
    },

    async loadMoreTurnOutput(sessionKey, turnId, afterByteOffset) {
      const sid = idByKey.get(sessionKey);
      const entry = sid ? entriesById.get(sid) : undefined;
      if (!sid || !entry) return;
      try {
        const res = await app.callActionTool('app_read_turn_output', {
          sessionId: sid,
          turnId,
          byteOffset: afterByteOffset,
          maxBytes: 32_768,
        });
        if (res.isError) {
          throw new Error(res.content?.[0]?.text ?? 'Failed to load more output.');
        }
        const sc = res.structuredContent as
          | {
              readonly slice?: string;
              readonly offset?: number;
              readonly byteOffset?: number;
              readonly nextByteOffset?: number;
              readonly totalBytes?: number;
              readonly totalChars?: number;
              readonly truncated?: boolean;
            }
          | undefined;
        if (!sc || typeof sc.slice !== 'string') return;
        entry.adapter.appendTurnOutputSlice({
          turnId,
          offset: sc.offset ?? 0,
          ...(sc.byteOffset !== undefined ? { byteOffset: sc.byteOffset } : {}),
          slice: sc.slice,
          ...(sc.totalChars !== undefined ? { totalChars: sc.totalChars } : {}),
          ...(sc.totalBytes !== undefined ? { totalBytes: sc.totalBytes } : {}),
          ...(sc.nextByteOffset !== undefined ? { nextByteOffset: sc.nextByteOffset } : {}),
          ...(sc.truncated !== undefined ? { truncated: sc.truncated } : {}),
        });
      } catch (e) {
        onError(errMsg(e));
      }
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (draftCache) {
        const { texts } = draftCache;
        for (const [kind, entries] of [['draft', draftIdByKey], ['session', idByKey]] as const) {
          for (const [key, id] of entries) {
            const draft = store.composer.getSnapshot(key);
            if (!draft.text || draft.locked || pendingSubmissions.has(key)) continue;
            texts.set(cacheKey(kind, id), draft.text);
            if (texts.size > 32) texts.delete(texts.keys().next().value!);
          }
        }
      }
      store.destroy();
    },
  };
}

export function buildWorkbenchOrganizerData(params: {
  readonly activeSessionId?: string;
  readonly activeGroupKey?: string;
  readonly activeFilesGroupKey?: string | null;
  readonly activeFileTabKey?: string | null;
  readonly activeTitle?: string;
  readonly activeBadges?: readonly string[];
  readonly filterKey?: string;
  readonly searchQuery?: string;
  readonly readOnlyIdentity?: boolean;
  readonly hideTrigger?: boolean;
  readonly allowOpenInSplit: boolean;
  readonly workspaces: readonly RegisteredWorkspaceRecord[];
  readonly workspaceGroups: readonly WorkbenchWorkspaceGroup[];
  readonly pinnedSessions: readonly SessionSummary[];
  readonly pinnedFiles: readonly PinnedFileRecord[];
  readonly openFiles?: readonly {
    readonly workspaceCwd: string;
    readonly relativePath: string;
    readonly name: string;
  }[];
  readonly archivedSessions: readonly SessionSummary[];
  readonly nativeSessions: readonly NativeSessionSummary[];
  readonly nativeScopeHint?: string;
  readonly nativeHasMore?: boolean;
  readonly includeDeletedNative: boolean;
  readonly activeAgentId?: string;
  readonly filterToggle?: SessionOrganizerFilterToggle;
}): SessionOrganizerData {
  const allGroupPaths = new Set<string>();
  for (const ws of params.workspaces) {
    if (!ws.hidden) allGroupPaths.add(ws.path);
  }
  for (const grp of params.workspaceGroups) {
    if (!grp.hidden || grp.sessions.length > 0) {
      allGroupPaths.add(grp.cwd);
    }
  }

  const allLabelPaths = new Set<string>(allGroupPaths);
  for (const pf of params.pinnedFiles) {
    allLabelPaths.add(pf.workspaceCwd);
  }
  for (const ofile of params.openFiles ?? []) {
    allLabelPaths.add(ofile.workspaceCwd);
  }

  const distinguished = distinguishingPathSuffixes(
    Array.from(allLabelPaths, (path) => ({ id: path, path })),
  );
  const distinguishedByPath = new Map(distinguished.map((d) => [d.path, d]));

  const mapSummaryToRow = (s: SessionSummary): SessionOrganizerRow => {
    const title =
      s.title ??
      s.label ??
      s.name ??
      `${s.role === 'side_chat' ? 'Chat' : 'Subagent'} ${s.sessionId.slice(0, 8)}`;
    const subtitleParts = [
      s.agentId,
      s.model ?? '',
      `${s.turnCount} turn${s.turnCount === 1 ? '' : 's'}`,
    ].filter(Boolean);
    const actions = s.allowedActions;
    const isEditableSideChat = s.role === 'side_chat';
    return {
      id: s.sessionId,
      ...(s.nativeSessionId ? { copyId: s.nativeSessionId } : {}),
      groupKey: s.cwd,
      title,
      subtitle: subtitleParts.join(' · '),
      ...(s.role === 'subagent' ? { badges: ['Subagent'], icon: 'agent' as const } : {}),
      canOpenInSplit: params.allowOpenInSplit,
      phase: mapSessionStateToPhase(s.state, s.pendingRequestCount),
      pendingInteractionCount: s.pendingRequestCount,
      updatedAt: s.updatedAt,
      pinned: Boolean(s.pinned),
      archived: Boolean(s.archived),
      active: s.sessionId === params.activeSessionId,
      closable: actions
        ? actions.canClose
        : isEditableSideChat && s.state !== 'closed' && s.state !== 'failed',
      deletable: actions ? actions.canDelete : isEditableSideChat,
      renamable: actions ? actions.canEditMetadata : isEditableSideChat,
      pinnable: actions ? actions.canEditMetadata : isEditableSideChat,
      archivable: actions ? actions.canEditMetadata : isEditableSideChat,
    };
  };

  const groupsByCwd = new Map<string, WorkbenchWorkspaceGroup>();
  for (const grp of params.workspaceGroups) {
    groupsByCwd.set(grp.cwd, grp);
  }

  const archivedByCwd = new Map<string, SessionSummary[]>();
  for (const arch of params.archivedSessions) {
    const bucket = archivedByCwd.get(arch.cwd);
    if (bucket) bucket.push(arch);
    else archivedByCwd.set(arch.cwd, [arch]);
  }

  const orderedPaths = [
    ...params.workspaceGroups.map((g) => g.cwd),
    ...Array.from(allGroupPaths).filter((p) => !groupsByCwd.has(p)),
  ];

  const seenSessionIds = new Set<string>();
  const flatRows: SessionOrganizerRow[] = [];

  const groups: SessionOrganizerGroup[] = orderedPaths.map((cwd) => {
    const grp = groupsByCwd.get(cwd);
    const dist = distinguishedByPath.get(cwd);
    const activeRows = (grp?.sessions ?? []).map(mapSummaryToRow);
    const archivedRows = (archivedByCwd.get(cwd) ?? [])
      .filter((a) => !(grp?.sessions ?? []).some((s) => s.sessionId === a.sessionId))
      .map(mapSummaryToRow);
    const combinedRows = [...activeRows, ...archivedRows];
    for (const r of combinedRows) {
      if (!seenSessionIds.has(r.id)) {
        seenSessionIds.add(r.id);
        flatRows.push(r);
      }
    }
    return {
      key: cwd,
      label: dist?.name ?? cwd,
      fullPath: cwd,
      ...(dist?.distinguishingSuffix ? { distinguishingSuffix: dist.distinguishingSuffix } : {}),
      ...(grp?.runningCount ? { runningCount: grp.runningCount } : {}),
      ...(grp?.pendingActionCount ? { pendingInteractionCount: grp.pendingActionCount } : {}),
      hasMore: Boolean(grp?.hasMore),
      canCreateSession: true,
      canHideGroup: (grp?.runningCount ?? 0) === 0 && (grp?.pendingActionCount ?? 0) === 0,
      rows: combinedRows,
    };
  });

  for (const arch of params.archivedSessions) {
    if (!seenSessionIds.has(arch.sessionId)) {
      seenSessionIds.add(arch.sessionId);
      flatRows.push(mapSummaryToRow(arch));
    }
  }

  const nativeRows: SessionOrganizerNativeRow[] = nativeSessionsToOrganizerRows(
    params.nativeSessions,
    params.activeAgentId,
  );

  const pinnedRows: SessionOrganizerRow[] = params.pinnedSessions
    .filter((s) => Boolean(s.pinned) && !s.archived)
    .map(mapSummaryToRow);

  const disambiguationPool: DisambiguatableFileEntry[] = [];
  const seenPoolIds = new Set<string>();
  const pinnedBase = params.pinnedFiles.map((pf) => {
    const id = makeCanonicalFileTabId(pf.workspaceCwd, pf.relativePath);
    const dist = distinguishedByPath.get(pf.workspaceCwd);
    const workspaceLabel = dist?.distinguishingSuffix || dist?.name || pf.workspaceCwd;
    if (!seenPoolIds.has(id)) {
      seenPoolIds.add(id);
      disambiguationPool.push({
        id,
        workspaceCwd: pf.workspaceCwd,
        relativePath: pf.relativePath,
        name: pf.name,
        workspaceLabel,
      });
    }
    return { pf, id, workspaceLabel };
  });
  for (const ofile of params.openFiles ?? []) {
    const id = makeCanonicalFileTabId(ofile.workspaceCwd, ofile.relativePath);
    if (seenPoolIds.has(id)) continue;
    seenPoolIds.add(id);
    const dist = distinguishedByPath.get(ofile.workspaceCwd);
    const workspaceLabel = dist?.distinguishingSuffix || dist?.name || ofile.workspaceCwd;
    disambiguationPool.push({
      id,
      workspaceCwd: ofile.workspaceCwd,
      relativePath: ofile.relativePath,
      name: ofile.name,
      workspaceLabel,
    });
  }
  const pinnedDescById = computeDisambiguatedFileDescriptions(disambiguationPool);

  const pinnedFiles: SessionOrganizerPinnedFile[] = pinnedBase.map(
    ({ pf, id, workspaceLabel }) => ({
      id,
      workspaceCwd: pf.workspaceCwd,
      relativePath: pf.relativePath,
      name: pf.name,
      workspaceLabel,
      description: pinnedDescById.get(id) ?? '',
      icon: classifyFileIcon(pf.name),
      active: Boolean(params.activeFileTabKey && params.activeFileTabKey === id),
    }),
  );

  return {
    activeId: params.activeSessionId ?? null,
    ...(params.activeGroupKey ? { activeGroupKey: params.activeGroupKey } : {}),
    ...(params.activeFilesGroupKey !== undefined
      ? { activeFilesGroupKey: params.activeFilesGroupKey }
      : {}),
    ...(params.activeTitle ? { activeTitle: params.activeTitle } : {}),
    ...(params.activeBadges && params.activeBadges.length > 0
      ? { activeBadges: params.activeBadges }
      : {}),
    ...(params.filterKey !== undefined ? { filterKey: params.filterKey } : {}),
    ...(params.searchQuery !== undefined ? { searchQuery: params.searchQuery } : {}),
    readOnly: Boolean(params.readOnlyIdentity),
    hideTrigger: Boolean(params.hideTrigger),
    rows: flatRows,
    groups,
    pinnedRows,
    pinnedFiles,
    ...(params.filterToggle ? { filterToggle: params.filterToggle } : {}),
    nativeRows,
    ...(params.nativeScopeHint ? { nativeScopeHint: params.nativeScopeHint } : {}),
    ...(params.nativeHasMore !== undefined ? { nativeHasMore: params.nativeHasMore } : {}),
    includeDeletedNative: params.includeDeletedNative,
  };
}

function nativeSessionsToOrganizerRows(
  nativeSessions: readonly NativeSessionSummary[],
  activeAgentId?: string,
): SessionOrganizerNativeRow[] {
  return nativeSessions
    .filter((n) => !n.boundSessionId && !n.boundElsewhere)
    .map((n) => {
      const parsedTs = n.updatedAt ? Date.parse(n.updatedAt) : NaN;
      return {
        nativeSessionId: n.nativeSessionId,
        agentId: n.targetId || activeAgentId || 'dsh',
        agentLabel: n.targetId || activeAgentId || 'dsh',
        ...(n.title ? { title: n.title } : {}),
        ...(Number.isFinite(parsedTs) ? { updatedAt: parsedTs } : {}),
        cwd: n.cwd,
      };
    });
}

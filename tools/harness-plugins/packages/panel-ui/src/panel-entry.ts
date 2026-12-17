import { formatComposerReferenceToken } from '@pretty-aui/session/composer';
import type { GlobalPreferencesPatch } from '../../core/src/config.js';
import {
  extractSessionIdFromRoutingMetadata,
  parseRoutingStubInfo,
  parseSessionIdFromStubOrUri,
  PERMISSION_TIERS,
  RUNTIME_PREFERENCES,
} from '../../core/src/pure/contracts.js';
import type {
  ContextSeedCommit,
  ContextSeedPreview,
  ListHostDirectoryResult,
  ListSlashItemsResult,
  NativeSessionListPage,
  NativeSessionSummary,
  PermissionTier,
  QueryWorkbenchSessionsResult,
  ReadTranscriptResult,
  RuntimePreference,
  ScopePreferencesView,
  SearchWorkspaceFilesResult,
  SessionRole,
  SessionSummary,
  TargetModelCatalog,
  WorkbenchEntrypoint,
  WorkbenchPanelSnapshot,
  WorkbenchWorkspaceGroup,
} from '../../core/src/types.js';
import {
  buildWorkbenchOrganizerData,
  createPanelConversationBridge,
  type ChoiceContextInput,
  type ChoiceSelectionView,
  type DraftExplicitOverrides,
  type PanelConversationBridge,
} from './harness-conversation-bridge.js';
import { createMcpAppClient, type McpAppClient } from './mcp-app-client.js';
import {
  claimAndSendWakeNotice,
  computeNextPollDelayMs,
  createWakeBanner,
  el,
  errMsg,
  formatSideChatModelContextPayload,
  formatTierDescription,
  formatTierTitle,
  mkBanner,
  resolvePollWaitMs,
} from './panel-helpers.js';
import type {
  ComposerPopupItem,
  ComposerPopupTriggerMeta,
} from './ui/composer.js';
import { createBanner, type MountedBanner } from './ui/banner.js';
import { createButton } from './ui/button.js';
import {
  mountDirectoryPicker,
  type MountedDirectoryPicker,
} from './ui/directory-picker.js';
import { createIcon, setButtonIcon } from './ui/icons.js';
import {
  mountSessionOrganizer,
  type MountedSessionOrganizer,
} from './ui/session-organizer.js';
import {
  mountSessionPanel,
  type MountedSessionPanel,
} from './ui/session-panel.js';
import {
  mountSettingsDialog,
  type MountedSettingsDialog,
  type SettingsDialogData,
  type SettingsScopeData,
} from './ui/settings-dialog.js';
import {
  mountWorkbenchShell,
  type MountedWorkbenchShell,
  type WorkbenchLayoutSnapshot,
} from './ui/workbench-shell.js';
import {
  distinguishingPathSuffixes,
  mountWorkspacePicker,
  type MountedWorkspacePicker,
} from './ui/workspace-picker.js';

interface EphemeralDraftRecord {
  readonly draftId: string;
  cwd: string;
  overrides: {
    agentId?: string;
    model?: string;
    effort?: string;
    permissionTier?: PermissionTier;
  };
  contextSeed: ContextSeedPreview | null;
  contextDismissed: boolean;
  contextAffirmativelyChosen: boolean;
  submissionId: string;
  submitting: boolean;
}

function makeSubmissionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sub_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function isFallbackRootCwd(cwd: string | undefined): boolean {
  const t = cwd?.trim() ?? '';
  if (!t || t === '/' || t === '\\') return true;
  return /^[A-Za-z]:[\\/]*$/.test(t);
}

function toContextSeedCommit(preview: ContextSeedPreview | null): ContextSeedCommit {
  if (!preview || preview.messageCount <= 0) {
    return { mode: 'none' };
  }
  if (
    preview.source === 'main_chat' &&
    preview.ownerConversationId &&
    preview.throughByteOffset !== undefined
  ) {
    return {
      mode: 'main_chat',
      ownerConversationId: preview.ownerConversationId,
      throughByteOffset: preview.throughByteOffset,
      digest: preview.digest,
    };
  }
  if (
    preview.source === 'peer_session' &&
    preview.sourceSessionId &&
    preview.throughSeq !== undefined
  ) {
    return {
      mode: 'peer_session',
      sourceSessionId: preview.sourceSessionId,
      throughSeq: preview.throughSeq,
      digest: preview.digest,
    };
  }
  return { mode: 'none' };
}

export interface PanelAppOptions {
  readonly viewClass?: 'workbench' | 'viewer';
}

export function PanelApp(
  container: HTMLElement,
  app: McpAppClient = createMcpAppClient(
    { name: 'Hagency Extra Harness Workbench', version: '0.1.0' },
    { autoResize: false },
  ),
  options: PanelAppOptions = {},
) {
  const doc = container.ownerDocument;
  const declaredViewClass =
    options.viewClass ??
    (doc.documentElement.dataset.viewClass === 'viewer' ? 'viewer' : 'workbench');

  container.classList.add('aui-root', 'panel-shell');
  container.dataset.viewClass = declaredViewClass;

  const bannersHost = el('div', 'panel-banners');
  bannersHost.hidden = true;
  const staleContextHost = el('div');
  staleContextHost.hidden = true;
  const errorHost = el('div');
  errorHost.hidden = true;
  const noticeHost = el('div');
  noticeHost.hidden = true;
  const retryBanner = mkBanner('warn', undefined, 'status');
  retryBanner.hidden = true;
  retryBanner.append(
    el('span', undefined, 'Live updates paused after connection errors.'),
    createButton({
      label: 'Retry',
      variant: 'primary',
      onClick: () => {
        retryBanner.hidden = true;
        clearError();
        resumePolling();
      },
    }),
  );
  const wake = createWakeBanner(() => void notifyWake());
  const staleWakeBanner = mkBanner('warn');
  staleWakeBanner.hidden = true;
  const dismissStaleWakeBtn = createButton({
    label: 'Dismiss stale notice',
    onClick: () => void dismissStaleWake(),
  });
  staleWakeBanner.append(
    el(
      'span',
      undefined,
      'Detached subagent completion notice is older than 24h or its owning conversation closed.',
    ),
    dismissStaleWakeBtn,
  );

  bannersHost.append(
    staleContextHost,
    errorHost,
    retryBanner,
    noticeHost,
    wake.banner,
    staleWakeBanner,
  );

  const mainEl = el('div', 'panel-main');
  container.replaceChildren(bannersHost, mainEl);

  let closed = false;
  let needsSilentReconnect = false;
  let reconnectPromise: Promise<boolean> | null = null;
  let hasActivatedOnce = false;
  let activeViewClass: 'workbench' | 'viewer' = declaredViewClass;
  let infoBanner: MountedBanner | undefined;
  let lastInfoText = '';

  // Shared catalog & workbench state
  let snapshot: WorkbenchPanelSnapshot | undefined;
  let activeDaemonInstanceId: string | undefined;
  let appliedStateRevision = 0;
  let queryGeneration = 0;
  let nativeQueryGeneration = 0;
  let searchDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  let entrypoint: WorkbenchEntrypoint = 'global';
  let workspaceGroups: WorkbenchWorkspaceGroup[] = [];
  let archivedSessions: SessionSummary[] = [];
  let archivedLoaded = false;
  let showArchived = false;
  let includeSubagents = true;
  let dialogTargetPane: 'primary' | 'companion' = 'primary';
  let searchQuery = '';
  let nativeSessions: NativeSessionSummary[] = [];
  let nativeNextCursor: string | undefined;
  let nativeScopeHint = '';
  let nativeScopeAgentId: string | undefined;
  let includeDeletedNative = false;
  let wakeTargetSessionId: string | undefined;

  const catalogsByKey = new Map<string, TargetModelCatalog>();
  const catalogKeyByScope = new Map<string, string>();
  const inFlightCatalogProbes = new Map<string, Promise<TargetModelCatalog | undefined>>();
  const workspaceEffectiveByCwd = new Map<string, WorkbenchPanelSnapshot['effectiveGlobal']>();

  let choiceSaveSeq = 0;
  let settledChoiceSaveSeq = 0;
  let preferenceSaveChain: Promise<void> = Promise.resolve();
  let optimisticDefaultAgent: string | undefined;
  let optimisticPermissionTier: PermissionTier | undefined;
  const optimisticAgentChoices = new Map<
    string,
    { model?: string | null; effort?: string | null }
  >();
  const knownAgentDefaults = new Map<string, { model?: string; effort?: string }>();

  function minTier(a: PermissionTier, b: PermissionTier): PermissionTier {
    return PERMISSION_TIERS.indexOf(a) <= PERMISSION_TIERS.indexOf(b) ? a : b;
  }

  function syncKnownAgentDefaultsFromSnapshot(nextSnap: WorkbenchPanelSnapshot): void {
    const g = nextSnap.preferences.global;
    if (settledChoiceSaveSeq === choiceSaveSeq) {
      knownAgentDefaults.clear();
    }
    if (g.codexDefaults) {
      knownAgentDefaults.set('codex', {
        ...(g.codexDefaults.defaultModel ? { model: g.codexDefaults.defaultModel } : {}),
        ...(g.codexDefaults.defaultEffort ? { effort: g.codexDefaults.defaultEffort } : {}),
      });
    }
    if (g.targetDefaults) {
      for (const [targetId, prefs] of Object.entries(g.targetDefaults)) {
        knownAgentDefaults.set(targetId, {
          ...(prefs.defaultModel ? { model: prefs.defaultModel } : {}),
          ...(prefs.defaultEffort ? { effort: prefs.defaultEffort } : {}),
        });
      }
    }
    if (g.effectiveDefaultAgent) {
      knownAgentDefaults.set(g.effectiveDefaultAgent, {
        ...(g.defaultModel ? { model: g.defaultModel } : {}),
        ...(g.defaultEffort ? { effort: g.defaultEffort } : {}),
      });
    }
  }

  function resolveSavedChoicesForAgent(
    agentId: string,
    eff: WorkbenchPanelSnapshot['effectiveGlobal'] | undefined,
  ): { readonly model?: string; readonly effort?: string } {
    const opt = optimisticAgentChoices.get(agentId);
    const known = knownAgentDefaults.get(agentId);
    const effMatches = eff?.agentId === agentId;
    const baseModel = effMatches && eff?.model !== undefined ? eff.model : known?.model;
    const baseEffort = effMatches && eff?.effort !== undefined ? eff.effort : known?.effort;
    const model = opt && opt.model !== undefined ? (opt.model ?? undefined) : baseModel;
    const effort = opt && opt.effort !== undefined ? (opt.effort ?? undefined) : baseEffort;
    return {
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
  }

  function catalogScopeLookupKey(agentId: string, cwd?: string): string {
    return `${agentId}\u0000${cwd ?? ''}`;
  }

  function isCatalogPopulated(catalog: TargetModelCatalog | undefined): boolean {
    if (!catalog || catalog.origin === 'unknown') return false;
    return (
      catalog.models.some((m) => !m.isCustom) || catalog.supportsModelSelection === false
    );
  }

  function recordCatalog(
    catalog: TargetModelCatalog,
    agentId = catalog.targetId,
    cwd?: string,
  ): void {
    const key = catalog.catalogKey || `${catalog.driver}:${agentId}`;
    const incomingPopulated = isCatalogPopulated(catalog);
    if (!incomingPopulated) {
      const existingByKey = catalogsByKey.get(key);
      const existingByScope = lookupCatalog(agentId, cwd);
      if (isCatalogPopulated(existingByKey) || isCatalogPopulated(existingByScope)) {
        return;
      }
      if (
        catalog.models.length === 0 &&
        ((existingByKey && existingByKey.models.length > 0) ||
          (existingByScope && existingByScope.models.length > 0))
      ) {
        return;
      }
    }
    catalogsByKey.set(key, catalog);
    catalogKeyByScope.set(catalogScopeLookupKey(agentId, cwd), key);
    if (
      !cwd ||
      incomingPopulated ||
      !catalogKeyByScope.has(catalogScopeLookupKey(agentId, ''))
    ) {
      catalogKeyByScope.set(catalogScopeLookupKey(agentId, ''), key);
    }
  }

  function lookupCatalog(agentId: string | undefined, cwd?: string): TargetModelCatalog | undefined {
    if (!agentId) return undefined;
    if (cwd) {
      const exactKey = catalogKeyByScope.get(catalogScopeLookupKey(agentId, cwd));
      if (exactKey) {
        const hit = catalogsByKey.get(exactKey);
        if (hit && isCatalogPopulated(hit)) return hit;
      }
    }
    const unscopedKey = catalogKeyByScope.get(catalogScopeLookupKey(agentId, ''));
    if (unscopedKey) {
      const hit = catalogsByKey.get(unscopedKey);
      if (hit && isCatalogPopulated(hit)) {
        return hit;
      }
    }
    if (cwd) {
      const exactKey = catalogKeyByScope.get(catalogScopeLookupKey(agentId, cwd));
      if (exactKey) {
        const hit = catalogsByKey.get(exactKey);
        if (hit) return hit;
      }
    }
    if (
      snapshot?.catalog &&
      snapshot.catalog.targetId === agentId &&
      (!cwd || cwd === snapshot.defaultWorkspaceCwd)
    ) {
      return snapshot.catalog;
    }
    return unscopedKey ? catalogsByKey.get(unscopedKey) : undefined;
  }

  function acceptDaemonRevision(
    incomingDaemonId: string | undefined,
    incomingRevision: number,
  ): boolean {
    if (
      incomingDaemonId &&
      activeDaemonInstanceId &&
      incomingDaemonId !== activeDaemonInstanceId
    ) {
      activeDaemonInstanceId = incomingDaemonId;
      appliedStateRevision = incomingRevision;
      queryGeneration += 1;
      nativeQueryGeneration += 1;
      archivedLoaded = false;
      primaryPane?.bridge.resetForDaemonRestart();
      companionPane?.bridge.resetForDaemonRestart();
      viewerBridge?.resetForDaemonRestart();
      return true;
    }
    if (incomingDaemonId && !activeDaemonInstanceId) {
      activeDaemonInstanceId = incomingDaemonId;
    }
    if (incomingRevision < appliedStateRevision) {
      return false;
    }
    appliedStateRevision = incomingRevision;
    return true;
  }

  function isSessionRunningState(s: SessionSummary | undefined): boolean {
    return s?.state === 'running' || s?.state === 'starting';
  }

  // Viewer-only state (`ui://extra/viewer.html`)
  let viewerBoundSessionId: string | undefined;
  let viewerUri: string | undefined;
  let viewerReadOnly = false;
  let viewerBridge: PanelConversationBridge | undefined;
  let viewerPanel: MountedSessionPanel | undefined;
  let viewerPollTimer: ReturnType<typeof setTimeout> | undefined;
  let viewerPollErrors = 0;
  let viewerPollStopped = false;
  let viewerViewGeneration = 0;
  let viewerUnwaitedEmptyStreak = 0;

  // Workbench state (`ui://extra/workbench.html`)
  let shell: MountedWorkbenchShell | undefined;
  let organizer: MountedSessionOrganizer | undefined;
  let lastOrganizerSignature = '';
  let directoryPicker: MountedDirectoryPicker | undefined;
  let settingsDialog: MountedSettingsDialog | undefined;
  let primaryPane: PaneController | undefined;
  let companionPane: PaneController | undefined;
  let sidebarExpandBtn: HTMLButtonElement | undefined;
  let splitToggleBtn: HTMLButtonElement | undefined;
  let primaryPrefsBtn: HTMLButtonElement | undefined;

  let connectedPromise: Promise<void> | undefined;
  let appConnected = false;
  let activationEpoch = 0;

  const syncBannersVisibility = () => {
    bannersHost.hidden =
      staleContextHost.hidden &&
      errorHost.hidden &&
      retryBanner.hidden &&
      noticeHost.hidden &&
      wake.banner.hidden &&
      staleWakeBanner.hidden;
  };

  const clearError = () => {
    errorHost.replaceChildren();
    errorHost.hidden = true;
    syncBannersVisibility();
  };

  const clearStaleContextBanner = () => {
    staleContextHost.replaceChildren();
    staleContextHost.hidden = true;
    syncBannersVisibility();
  };

  function showError(message: string) {
    if (closed) return;
    if (message.includes('UI_LEASE_EXPIRED') || message.includes('UI_LEASE_REQUIRED')) {
      void silentReconnectLease();
      return;
    }
    const box = mkBanner('error', undefined, 'alert');
    box.append(
      el('span', undefined, message),
      createButton({ label: 'Dismiss', onClick: clearError }),
    );
    errorHost.replaceChildren(box);
    errorHost.hidden = false;
    syncBannersVisibility();
  }

  function showNotice(message: string, isError = false) {
    if (closed) return;
    if (isError) {
      showError(message);
      return;
    }
    if (infoBanner?.element.isConnected && lastInfoText === message) {
      infoBanner.timer?.reset();
      return;
    }
    infoBanner?.destroy();
    lastInfoText = message;
    infoBanner = createBanner({
      text: message,
      tone: 'info',
      dismissible: true,
      durationMs: 3600,
      onDismiss: () => {
        lastInfoText = '';
        noticeHost.hidden = true;
        syncBannersVisibility();
      },
    });
    noticeHost.replaceChildren(infoBanner.element);
    noticeHost.hidden = false;
    syncBannersVisibility();
  }

  function silentReconnectLease(): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    if (reconnectPromise) return reconnectPromise;
    needsSilentReconnect = true;

    const run: Promise<boolean> = Promise.resolve()
      .then(async (): Promise<boolean> => {
        try {
          if (activeViewClass === 'viewer') {
            const bootRes = await app.callActionTool('view_transcript', {
              ...(viewerUri ? { uri: viewerUri } : {}),
              ...(viewerBoundSessionId ? { sessionId: viewerBoundSessionId } : {}),
            });
            if (bootRes.isError) {
              throw new Error(
                bootRes.content?.[0]?.text ?? 'Could not request viewer launch ticket.',
              );
            }
            const ticket = bootRes.structuredContent?.launchTicket;
            if (typeof ticket !== 'string' || !ticket) {
              throw new Error('Host did not return a viewer launchTicket.');
            }
            await activateViewerWithTicket(ticket, viewerUri, viewerBoundSessionId);
          } else {
            const activeCwd = primaryPane?.getCurrentCwd() ?? snapshot?.defaultWorkspaceCwd;
            const bootRes = await app.callActionTool('open_side_chat', {
              ...(activeCwd ? { cwd: activeCwd } : {}),
            });
            if (bootRes.isError) {
              throw new Error(
                bootRes.content?.[0]?.text ?? 'Could not request workbench launch ticket.',
              );
            }
            const ticket = bootRes.structuredContent?.launchTicket;
            if (typeof ticket !== 'string' || !ticket) {
              throw new Error('Host did not return a workbench launchTicket.');
            }
            await activateWorkbenchWithTicket(ticket, true);
          }
          if (closed) return false;
          needsSilentReconnect = false;
          if (!doc.hidden) {
            resumePolling();
          }
          return app.hasActiveLease();
        } catch (e) {
          const msg = errMsg(e);
          if (msg.includes('UI_BOOT_INVALID')) {
            showError(msg);
          }
          return false;
        }
      })
      .finally(() => {
        if (reconnectPromise === run) {
          reconnectPromise = null;
        }
      });

    reconnectPromise = run;
    return run;
  }

  function showStaleContextRecoveryBanner(pane: PaneController, draft: EphemeralDraftRecord) {
    const box = mkBanner('warn', undefined, 'alert');
    box.dataset.staleContext = 'true';
    const actions = el('div', 'panel-banner-actions');
    const refreshSeedBtn = createButton({
      label: 'Refresh context',
      variant: 'primary',
      onClick: () => {
        void pane.refreshDraftContextSeed(draft).then(() => {
          clearStaleContextBanner();
        });
      },
    });
    refreshSeedBtn.dataset.action = 'refresh-context-seed';
    const dropSeedBtn = createButton({
      label: 'Remove context pill',
      onClick: () => {
        pane.dismissDraftContextSeed(draft);
        clearStaleContextBanner();
      },
    });
    dropSeedBtn.dataset.action = 'drop-stale-context-seed';
    actions.append(refreshSeedBtn, dropSeedBtn);
    box.append(
      el(
        'span',
        undefined,
        'Context changed since preview. Refresh the context pill or remove it before sending.',
      ),
      actions,
    );
    staleContextHost.replaceChildren(box);
    staleContextHost.hidden = false;
    syncBannersVisibility();
  }

  // --- Shared Session Helpers ---
  function findKnownSession(sessionId: string | undefined): SessionSummary | undefined {
    if (!sessionId) return undefined;
    for (const grp of workspaceGroups) {
      const hit = grp.sessions.find((s) => s.sessionId === sessionId);
      if (hit) return hit;
    }
    return archivedSessions.find((s) => s.sessionId === sessionId);
  }

  function upsertSessionInWorkbenchState(updated: SessionSummary): void {
    const wasInArchived = archivedSessions.some((s) => s.sessionId === updated.sessionId);
    let pinnedChangedInPaginatedGroup = false;

    if (updated.archived) {
      workspaceGroups = workspaceGroups.map((g) => {
        const prev = g.sessions.find((s) => s.sessionId === updated.sessionId);
        if (!prev) return g;
        const nextSessions = g.sessions.filter((s) => s.sessionId !== updated.sessionId);
        return {
          ...g,
          sessions: nextSessions,
          sessionCount: Math.max(nextSessions.length, g.sessionCount - 1),
          runningCount: Math.max(0, g.runningCount - (isSessionRunningState(prev) ? 1 : 0)),
          pendingActionCount: Math.max(
            0,
            g.pendingActionCount - (prev.pendingRequestCount ?? 0),
          ),
        };
      });
      const idx = archivedSessions.findIndex((s) => s.sessionId === updated.sessionId);
      archivedSessions =
        idx >= 0
          ? archivedSessions.map((s, i) => (i === idx ? updated : s))
          : [updated, ...archivedSessions];
    } else {
      archivedSessions = archivedSessions.filter((s) => s.sessionId !== updated.sessionId);
      let foundGroup = false;
      workspaceGroups = workspaceGroups.map((g) => {
        if (g.cwd !== updated.cwd) {
          const prevOther = g.sessions.find((s) => s.sessionId === updated.sessionId);
          if (!prevOther) return g;
          const nextOther = g.sessions.filter((s) => s.sessionId !== updated.sessionId);
          return {
            ...g,
            sessions: nextOther,
            sessionCount: Math.max(nextOther.length, g.sessionCount - 1),
            runningCount: Math.max(
              0,
              g.runningCount - (isSessionRunningState(prevOther) ? 1 : 0),
            ),
            pendingActionCount: Math.max(
              0,
              g.pendingActionCount - (prevOther.pendingRequestCount ?? 0),
            ),
          };
        }
        foundGroup = true;
        const existsIdx = g.sessions.findIndex((s) => s.sessionId === updated.sessionId);
        const prev = existsIdx >= 0 ? g.sessions[existsIdx] : undefined;
        if (prev && Boolean(prev.pinned) !== Boolean(updated.pinned) && g.hasMore) {
          pinnedChangedInPaginatedGroup = true;
        }
        const nextSessions =
          existsIdx >= 0
            ? g.sessions.map((s, i) => (i === existsIdx ? updated : s))
            : [updated, ...g.sessions];
        if (prev) {
          const runDelta =
            (isSessionRunningState(updated) ? 1 : 0) - (isSessionRunningState(prev) ? 1 : 0);
          const pendingDelta =
            (updated.pendingRequestCount ?? 0) - (prev.pendingRequestCount ?? 0);
          return {
            ...g,
            sessions: nextSessions,
            sessionCount: Math.max(g.sessionCount, nextSessions.length),
            runningCount: Math.max(0, g.runningCount + runDelta),
            pendingActionCount: Math.max(0, g.pendingActionCount + pendingDelta),
          };
        }
        const shouldCountAsAdded = !g.hasMore || wasInArchived || updated.turnCount <= 1;
        return {
          ...g,
          sessions: nextSessions,
          sessionCount: shouldCountAsAdded
            ? Math.max(g.sessionCount + 1, nextSessions.length)
            : Math.max(g.sessionCount, nextSessions.length),
          runningCount: shouldCountAsAdded
            ? g.runningCount + (isSessionRunningState(updated) ? 1 : 0)
            : g.runningCount,
          pendingActionCount: shouldCountAsAdded
            ? g.pendingActionCount + (updated.pendingRequestCount ?? 0)
            : g.pendingActionCount,
        };
      });
      if (!foundGroup) {
        workspaceGroups = [
          {
            cwd: updated.cwd,
            sessionCount: 1,
            runningCount: isSessionRunningState(updated) ? 1 : 0,
            pendingActionCount: updated.pendingRequestCount ?? 0,
            sessions: [updated],
          },
          ...workspaceGroups,
        ];
      }
    }

    primaryPane?.syncUpdatedSession(updated);
    if (shell?.getLayout().companionOpen || companionPane?.bridge.getActiveSessionId()) {
      companionPane?.syncUpdatedSession(updated);
    }
    syncWorkbenchOrganizer();
    if (pinnedChangedInPaginatedGroup) {
      void queryWorkbenchSessions();
    }
  }

  function removeSessionFromWorkbenchState(sessionId: string): void {
    workspaceGroups = workspaceGroups.map((g) => {
      const prev = g.sessions.find((s) => s.sessionId === sessionId);
      if (!prev) return g;
      const nextSessions = g.sessions.filter((s) => s.sessionId !== sessionId);
      return {
        ...g,
        sessions: nextSessions,
        sessionCount: Math.max(nextSessions.length, g.sessionCount - 1),
        runningCount: Math.max(0, g.runningCount - (isSessionRunningState(prev) ? 1 : 0)),
        pendingActionCount: Math.max(
          0,
          g.pendingActionCount - (prev.pendingRequestCount ?? 0),
        ),
      };
    });
    archivedSessions = archivedSessions.filter((s) => s.sessionId !== sessionId);
    primaryPane?.handleSessionDeleted(sessionId);
    companionPane?.handleSessionDeleted(sessionId);
    syncWorkbenchOrganizer();
  }

  function resolveChoiceContextForSummary(summary?: SessionSummary): ChoiceContextInput {
    const targets = snapshot?.agents ?? [];
    const agentId = summary?.agentId ?? snapshot?.activeAgentId;
    const catalog = lookupCatalog(agentId, summary?.cwd);
    const controlsReadOnly =
      viewerReadOnly ||
      summary?.role === 'subagent' ||
      (summary?.allowedActions ? !summary.allowedActions.canEditChoices : false);
    return {
      targets,
      catalog,
      controlsReadOnly,
    };
  }

  function ensureAgentCatalogProbed(
    agentId: string | undefined,
    cwd?: string,
    force = false,
  ): Promise<TargetModelCatalog | undefined> {
    if (closed || viewerReadOnly || !agentId) return Promise.resolve(undefined);
    const effectiveCwd = cwd ?? primaryPane?.getCurrentCwd() ?? snapshot?.defaultWorkspaceCwd;
    const existing = lookupCatalog(agentId, effectiveCwd);
    if (isCatalogPopulated(existing)) {
      return Promise.resolve(existing);
    }
    if (!force && existing && existing.origin === 'probed') {
      return Promise.resolve(existing);
    }
    const probeKey = `${agentId}\u0000${effectiveCwd ?? ''}\u0000${force ? 1 : 0}`;
    const inflight = inFlightCatalogProbes.get(probeKey);
    if (inflight) return inflight;

    const task = app
      .callActionTool('app_probe_catalog', {
        agentId,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(force ? { force: true } : {}),
      })
      .then((res) => {
        if (closed || res.isError) return undefined;
        const probed = res.structuredContent as unknown as TargetModelCatalog | undefined;
        if (!probed || !Array.isArray(probed.models)) return undefined;
        recordCatalog(probed, agentId, effectiveCwd);
        primaryPane?.refreshChoiceOptions();
        if (shell?.getLayout().companionOpen) {
          companionPane?.refreshChoiceOptions();
        }
        syncSettingsDialog();
        return probed;
      })
      .catch(() => undefined)
      .finally(() => {
        inFlightCatalogProbes.delete(probeKey);
      });

    inFlightCatalogProbes.set(probeKey, task);
    return task;
  }

  function syncWakeBanners(page: ReadTranscriptResult | undefined) {
    const s = page?.session;
    if (!s || s.role !== 'subagent' || !page?.needsConversationWake) {
      wake.banner.hidden = true;
      staleWakeBanner.hidden = true;
      syncBannersVisibility();
      return;
    }
    wakeTargetSessionId = s.sessionId;
    const canAck =
      (s.allowedActions ? s.allowedActions.canAckWake : true) &&
      Boolean(app.getHostCapabilities()?.message);
    const canDismissStale = Boolean(s.staleWake || s.allowedActions?.canDismissStaleWake);
    wake.banner.hidden = !canAck;
    staleWakeBanner.hidden = canAck || !canDismissStale;
    syncBannersVisibility();
  }

  async function notifyWake() {
    const sid =
      wakeTargetSessionId ??
      (activeViewClass === 'viewer'
        ? viewerBoundSessionId
        : primaryPane?.bridge.getActiveSessionId());
    if (!sid || wake.button.disabled) return;
    wake.button.disabled = true;
    try {
      const s =
        findKnownSession(sid) ??
        viewerBridge?.getActiveSummary() ??
        primaryPane?.bridge.getActiveSummary();
      const res = await claimAndSendWakeNotice({
        app,
        sessionId: sid,
        wakeTurnId: s?.lastTurnId,
        nameTag: s?.name ?? sid,
      });
      if (res.cleared) {
        wake.banner.hidden = true;
        syncBannersVisibility();
      }
      if (res.error) showError(res.error);
    } catch (e) {
      showError(errMsg(e));
    } finally {
      wake.button.disabled = false;
    }
  }

  async function dismissStaleWake() {
    const sid = wakeTargetSessionId ?? primaryPane?.bridge.getActiveSessionId();
    if (!sid || dismissStaleWakeBtn.disabled) return;
    dismissStaleWakeBtn.disabled = true;
    try {
      const res = await app.callActionTool('app_session_action', {
        sessionId: sid,
        action: 'dismiss_stale_wake',
      });
      if (res.isError) {
        throw new Error(res.content?.[0]?.text ?? 'Could not dismiss stale wake notice.');
      }
      staleWakeBanner.hidden = true;
      syncBannersVisibility();
    } catch (e) {
      showError(errMsg(e));
    } finally {
      dismissStaleWakeBtn.disabled = false;
    }
  }

  // =========================================================================
  // 1. Single-Session Transcript Viewer (`ui://extra/viewer.html`)
  // =========================================================================
  function ensureViewerMounted() {
    container.dataset.readonlyToken = viewerReadOnly ? 'true' : 'false';
    if (viewerPanel && viewerBridge) return;

    viewerPanel?.destroy();
    viewerBridge?.destroy();
    mainEl.replaceChildren();

    const host = el('div', 'panel-pane-host');
    mainEl.appendChild(host);

    const bridge = createPanelConversationBridge({
      app,
      onPage(page) {
        viewerPollErrors = 0;
        viewerPollStopped = false;
        retryBanner.hidden = true;
        const canSend =
          !viewerReadOnly &&
          (page.session?.state === 'running'
            ? Boolean(page.session.capabilities.steer)
            : page.session?.allowedActions?.canSend !== false);
        host.dataset.composerDisabled = !viewerReadOnly && !canSend ? 'true' : 'false';
        syncWakeBanners(page);
      },
      onError: showError,
    });
    viewerBridge = bridge;

    const identitySlot = el('div', 'panel-identity-slot');
    viewerPanel = mountSessionPanel({
      container: host,
      store: bridge.store,
      allowImages: false,
      allowFiles: false,
      enableViewToggle: false,
      enablePromptQueue: false,
      slots: {
        sessionIdentity: identitySlot,
      },
      labels: {
        placeholder: 'Steer running subagent or send follow-up when idle…',
        emptyHeroTitle: 'Extra Subagent Transcript',
        emptyHeroSubtitle: 'Delegated subagent output, tool calls, and approvals stream here.',
        deny: 'Deny action',
        cancel: 'Cancel turn',
      },
      slashCommands: async (
        query: string,
        meta: ComposerPopupTriggerMeta,
      ): Promise<readonly ComposerPopupItem[]> => {
        if (viewerReadOnly || !viewerBoundSessionId) return [];
        const qLower = query.trim().toLowerCase();
        const items: ComposerPopupItem[] = [];
        if (meta.activeTurnId && 'interrupt'.includes(qLower)) {
          const capturedTurnId = meta.activeTurnId;
          const capturedKey = meta.sessionKey;
          items.push({
            id: 'act:interrupt',
            label: '/interrupt',
            insertText: '/interrupt',
            kind: 'action',
            section: 'Actions',
            icon: 'command',
            description: 'Stop active turn',
            onSelect: () => {
              void bridge.interruptTurn(capturedKey, capturedTurnId).then(() => {
                void pollViewer();
              });
            },
          });
        }
        const res = await app
          .callActionTool('app_list_slash_items', {
            sessionId: viewerBoundSessionId,
            query,
          })
          .catch(() => undefined);
        if (!res || res.isError) return items;
        const found = res.structuredContent as unknown as ListSlashItemsResult | undefined;
        if (!found) return items;
        const truncHint = found.truncated
          ? 'Some skills omitted (128 directory limit)'
          : undefined;
        for (const sk of found.skills ?? []) {
          items.push({
            id: `skill:${sk.name}`,
            label: `/${sk.name}`,
            insertText: `/${sk.name}`,
            kind: 'insert',
            section: 'Skills',
            icon: 'skill',
            ...(sk.description ? { description: sk.description } : {}),
            ...(truncHint ? { truncatedHint: truncHint } : {}),
          });
        }
        return items;
      },
      references: async (query: string): Promise<readonly ComposerPopupItem[]> => {
        if (viewerReadOnly || !viewerBoundSessionId) return [];
        const res = await app
          .callActionTool('app_search_workspace_files', {
            sessionId: viewerBoundSessionId,
            query,
            limit: 24,
          })
          .catch(() => undefined);
        if (!res || res.isError) return [];
        const found = res.structuredContent as unknown as SearchWorkspaceFilesResult | undefined;
        if (!found?.items?.length) return [];
        const truncHint = found.truncated
          ? 'Workspace index capped at 20,000 entries'
          : undefined;
        return found.items.map((entry): ComposerPopupItem =>
          entry.kind === 'directory'
            ? {
                id: `dir:${entry.path}`,
                label: `@${entry.path}/`,
                insertText: formatComposerReferenceToken(entry.path, { drilldown: true }),
                kind: 'drilldown',
                icon: 'folder',
                ...(truncHint ? { truncatedHint: truncHint } : {}),
              }
            : {
                id: `file:${entry.path}`,
                label: `@${entry.path}`,
                insertText: formatComposerReferenceToken(entry.path),
                kind: 'insert',
                icon: 'file',
                ...(truncHint ? { truncatedHint: truncHint } : {}),
              },
        );
      },
      onSend: (sk) => {
        if (viewerReadOnly) return;
        void bridge
          .sendMessage(sk, 'subagent')
          .then(() => {
            viewerPanel?.focusComposer();
            void pollViewer();
          })
          .catch(() => {});
      },
      onSteer: (sk, expectedTurnId) => {
        if (viewerReadOnly) return;
        void bridge.steerMessage(sk, expectedTurnId).then(() => {
          viewerPanel?.focusComposer();
          void pollViewer();
        });
      },
      onInterrupt: (sk, expectedTurnId) => {
        if (viewerReadOnly) return;
        void bridge.interruptTurn(sk, expectedTurnId).then(() => {
          void pollViewer();
        });
      },
      onLoadMoreTurnOutput: (sk, turnId, afterByteOffset) =>
        bridge.loadMoreTurnOutput(sk, turnId, afterByteOffset),
    });
  }

  async function pollViewer() {
    clearTimeout(viewerPollTimer);
    if (
      closed ||
      viewerPollStopped ||
      doc.hidden ||
      !viewerBridge ||
      !viewerBridge.getActiveSessionId()
    ) {
      return;
    }
    const gen = viewerViewGeneration;
    try {
      const waitMs = resolvePollWaitMs(
        viewerBridge.getActiveSummary()?.state ?? viewerBridge.getActivePage()?.session?.state,
        viewerBridge.getNextPollAfterSeq(),
      );
      const page = await viewerBridge.pollActiveSession(
        (s) => ({
          targets: s
            ? [
                {
                  id: s.agentId,
                  driver: s.driver,
                  label: s.agentId,
                  available: true,
                  runtime: s.resolvedRuntime ?? 'linux',
                },
              ]
            : [],
          controlsReadOnly: true,
        }),
        { waitMs },
      );
      if (closed || doc.hidden || gen !== viewerViewGeneration) return;
      viewerPollErrors = 0;
      const metrics = viewerBridge.getLastPollMetrics();
      if (
        metrics &&
        metrics.requestedWaitMs > 0 &&
        !metrics.hadActivity &&
        !metrics.waited &&
        metrics.elapsedMs < 100
      ) {
        viewerUnwaitedEmptyStreak += 1;
      } else {
        viewerUnwaitedEmptyStreak = 0;
      }
      const delayMs = computeNextPollDelayMs({
        status: page?.status,
        sessionState: page?.session?.state,
        canSend: page?.session?.canSend,
        pendingRequestCount: page?.pendingRequests?.length ?? page?.session?.pendingRequestCount,
        needsConversationWake: page?.needsConversationWake,
        hadRecentActivity: viewerBridge.hadRecentActivity(),
        requestedWaitMs: metrics?.requestedWaitMs,
        waited: metrics?.waited,
        elapsedMs: metrics?.elapsedMs,
        unwaitedFastEmptyStreak: viewerUnwaitedEmptyStreak,
      });
      if (delayMs !== null) {
        viewerPollTimer = setTimeout(pollViewer, delayMs);
      }
    } catch (e) {
      if (closed || gen !== viewerViewGeneration) return;
      const msg = errMsg(e);
      if (msg.includes('UI_LEASE_EXPIRED') || msg.includes('UI_LEASE_REQUIRED')) {
        void silentReconnectLease();
        return;
      }
      viewerPollErrors += 1;
      const backoff = computeNextPollDelayMs({ errorCount: viewerPollErrors });
      if (backoff === null) {
        viewerPollStopped = true;
        retryBanner.hidden = false;
        syncBannersVisibility();
      }
      showError(msg);
      if (backoff !== null && !viewerPollStopped && !doc.hidden) {
        viewerPollTimer = setTimeout(pollViewer, backoff);
      }
    }
  }

  async function activateViewerWithTicket(
    initialTicket: string,
    rawUri?: string,
    explicitSessionId?: string,
  ) {
    const epoch = ++activationEpoch;
    viewerViewGeneration += 1;
    viewerUnwaitedEmptyStreak = 0;
    activeViewClass = 'viewer';
    container.dataset.viewClass = 'viewer';
    viewerUri = rawUri ?? viewerUri;
    let ticketToUse = initialTicket;
    let resolvedSessionId =
      explicitSessionId ?? (rawUri ? parseSessionIdFromStubOrUri(rawUri) : undefined);

    await connectedPromise;
    if (closed || epoch !== activationEpoch) return;

    if (!resolvedSessionId && rawUri) {
      const stubText = await app.readResourceText(rawUri).catch(() => undefined);
      if (closed || epoch !== activationEpoch) return;
      const parsed = stubText ? parseRoutingStubInfo(stubText) : undefined;
      if (parsed?.sessionId) {
        resolvedSessionId = parsed.sessionId;
        const exchanged = await app.callActionTool('view_transcript', {
          uri: rawUri,
          sessionId: parsed.sessionId,
          ...(parsed.viewToken ? { viewToken: parsed.viewToken } : {}),
        });
        if (closed || epoch !== activationEpoch) return;
        if (exchanged.isError) {
          throw new Error(exchanged.content?.[0]?.text ?? 'Could not resolve transcript stub.');
        }
        if (typeof exchanged.structuredContent?.launchTicket === 'string') {
          ticketToUse = exchanged.structuredContent.launchTicket;
        }
      }
    }

    const actRes = await app.activateView(ticketToUse);
    if (closed || epoch !== activationEpoch) return;
    if (actRes.isError) {
      throw new Error(actRes.content?.[0]?.text ?? 'Failed to activate transcript viewer.');
    }

    const sc = actRes.structuredContent ?? {};
    viewerReadOnly = sc.leaseScope === 'readonly_viewer';
    viewerBoundSessionId =
      (typeof sc.boundSessionId === 'string' ? sc.boundSessionId : undefined) ??
      resolvedSessionId;
    if (!viewerBoundSessionId) {
      throw new Error('Transcript viewer activation did not return a boundSessionId.');
    }

    hasActivatedOnce = true;
    needsSilentReconnect = false;
    ensureViewerMounted();
    const initialTranscript = sc.transcript as ReadTranscriptResult | undefined;
    const summary = initialTranscript?.session;
    const viewerCtx: ChoiceContextInput = {
      targets: summary
        ? [
            {
              id: summary.agentId,
              driver: summary.driver,
              label: summary.agentId,
              available: true,
              runtime: summary.resolvedRuntime ?? 'linux',
            },
          ]
        : [],
      controlsReadOnly: true,
    };

    viewerBridge!.selectOrMountSession(viewerBoundSessionId, {
      ...(summary ? { summary } : {}),
      ...viewerCtx,
    });
    if (initialTranscript) {
      viewerBridge!.applyInitialTranscriptPage(
        viewerBoundSessionId,
        initialTranscript,
        viewerCtx,
      );
    }
    const idSlot = mainEl.querySelector<HTMLElement>('.panel-identity-slot');
    if (idSlot) {
      const titleText =
        summary?.title ??
        summary?.label ??
        summary?.name ??
        `Subagent ${viewerBoundSessionId.slice(0, 8)}`;
      idSlot.replaceChildren(el('span', 'aui-organizer-identity__static', titleText));
    }
    // Note: readonly_viewer NEVER calls app_probe_catalog; stored model/effort badges render directly.
    void pollViewer();
  }

  // =========================================================================
  // 2. Dual-Pane Responsive Workbench (`ui://extra/workbench.html`)
  // =========================================================================
  interface PaneController {
    readonly paneId: 'primary' | 'companion';
    readonly rootEl: HTMLElement;
    readonly bridge: PanelConversationBridge;
    readonly panel: MountedSessionPanel;
    readonly identityHost: HTMLElement;
    readonly historyTriggerHost: HTMLElement;
    getCurrentCwd(): string;
    getActiveAgentId(): string | undefined;
    attachDraftSeedIfUnstarted(cwd: string, seed: ContextSeedPreview | null): void;
    openOrReuseDraft(cwd?: string, explicitSeed?: ContextSeedPreview | null): void;
    openSession(sessionId: string): void;
    syncUpdatedSession(summary: SessionSummary): void;
    handleSessionDeleted(sessionId: string): void;
    refreshChoiceOptions(): void;
    syncExternalChoiceChange(
      kind: 'agent' | 'mode' | 'model' | 'effort',
      sourceDraft?: EphemeralDraftRecord,
    ): void;
    syncWorkspaceItems(): void;
    syncHeaderVisibility(layout: WorkbenchLayoutSnapshot): void;
    refreshDraftContextSeed(draft: EphemeralDraftRecord): Promise<void>;
    dismissDraftContextSeed(draft: EphemeralDraftRecord): void;
    pausePolling(): void;
    resumePolling(): void;
    destroy(): void;
  }

  function listSelectableWorkspacePaths(extraPath?: string): string[] {
    const paths = new Set<string>();
    if (snapshot?.defaultWorkspaceCwd) paths.add(snapshot.defaultWorkspaceCwd);
    for (const ws of snapshot?.workspaces ?? []) {
      if (!ws.hidden) paths.add(ws.path);
    }
    for (const grp of workspaceGroups) {
      if (!grp.hidden) paths.add(grp.cwd);
    }
    if (extraPath) paths.add(extraPath);
    return [...paths];
  }

  function defaultDraftSelection(cwd?: string): ChoiceSelectionView {
    const eff = (cwd ? workspaceEffectiveByCwd.get(cwd) : undefined) ?? snapshot?.effectiveGlobal;
    const agentId =
      eff?.targetProvenance === 'workspace'
        ? eff.agentId
        : (optimisticDefaultAgent ??
          eff?.agentId ??
          snapshot?.preferences.global.effectiveDefaultAgent ??
          snapshot?.activeAgentId ??
          'dsh');
    const baseTier =
      eff?.effectiveTier ??
      snapshot?.preferences.global.defaultPermissionTier ??
      'workspace-write';
    const permissionTier = optimisticPermissionTier
      ? eff?.tierProvenance === 'workspace'
        ? minTier(optimisticPermissionTier, baseTier)
        : optimisticPermissionTier
      : baseTier;
    const saved = resolveSavedChoicesForAgent(agentId, eff);
    return {
      agentId,
      driver: agentId === 'codex' ? 'codex' : 'acp',
      permissionTier,
      ...saved,
    };
  }

  function buildComposerChoicePatch(params: {
    readonly agentId: string;
    readonly kind: 'agent' | 'mode' | 'model' | 'effort';
    readonly value: string;
  }): GlobalPreferencesPatch {
    if (params.kind === 'agent') {
      return {
        defaultAgent: params.agentId,
        acp: { defaultTarget: null },
      };
    }
    if (params.kind === 'mode') {
      const tier = params.value as PermissionTier;
      return {
        defaultPermissionTier: tier,
        ...(params.agentId !== 'codex'
          ? { acp: { targetDefaults: { [params.agentId]: { defaultPermissionTier: null } } } }
          : {}),
      };
    }
    if (params.kind === 'model') {
      const nextModel = params.value || null;
      return params.agentId === 'codex'
        ? { codex: { defaultModel: nextModel, defaultEffort: null } }
        : {
            acp: {
              targetDefaults: {
                [params.agentId]: { defaultModel: nextModel, defaultEffort: null },
              },
            },
          };
    }
    const nextEffort = params.value || null;
    return params.agentId === 'codex'
      ? { codex: { defaultEffort: nextEffort } }
      : {
          acp: {
            targetDefaults: {
              [params.agentId]: { defaultEffort: nextEffort },
            },
          },
        };
  }

  function queuePersistComposerChoice(params: {
    readonly agentId: string;
    readonly kind: 'agent' | 'mode' | 'model' | 'effort';
    readonly value: string;
    readonly cwd?: string;
    readonly sourceDraft?: EphemeralDraftRecord;
  }): void {
    if (params.kind === 'agent') {
      optimisticDefaultAgent = params.agentId;
    } else if (params.kind === 'mode') {
      optimisticPermissionTier = params.value as PermissionTier;
    } else if (params.kind === 'model') {
      const prevOpt = optimisticAgentChoices.get(params.agentId);
      const prevKnown = knownAgentDefaults.get(params.agentId);
      optimisticAgentChoices.set(params.agentId, {
        ...prevOpt,
        model: params.value || null,
        effort: null,
      });
      knownAgentDefaults.set(params.agentId, {
        ...(params.value ? { model: params.value } : {}),
        ...(prevKnown?.effort ? {} : {}),
      });
    } else if (params.kind === 'effort') {
      const prevOpt = optimisticAgentChoices.get(params.agentId);
      const prevKnown = knownAgentDefaults.get(params.agentId);
      optimisticAgentChoices.set(params.agentId, {
        ...prevOpt,
        effort: params.value || null,
      });
      knownAgentDefaults.set(params.agentId, {
        ...(prevKnown?.model ? { model: prevKnown.model } : {}),
        ...(params.value ? { effort: params.value } : {}),
      });
    }

    workspaceEffectiveByCwd.clear();
    primaryPane?.syncExternalChoiceChange(params.kind, params.sourceDraft);
    companionPane?.syncExternalChoiceChange(params.kind, params.sourceDraft);
    syncSettingsDialog();

    const patch = buildComposerChoicePatch(params);
    const seq = ++choiceSaveSeq;
    preferenceSaveChain = preferenceSaveChain
      .catch(() => {})
      .then(() => saveGlobalPreferencesPatch(patch, params.agentId, params.cwd, seq))
      .catch((e) => {
        if (!closed && !snapshot?.configError) {
          showError(errMsg(e));
        }
      });
  }

  async function refreshWorkspaceEffectiveDefaults(cwd: string): Promise<void> {
    if (closed || !cwd || isFallbackRootCwd(cwd)) return;
    const res = await app
      .callActionTool('app_get_workbench_state', {
        cwd,
        includeSubagents,
      })
      .catch(() => undefined);
    if (!res || res.isError || closed) return;
    const snap = res.structuredContent as unknown as WorkbenchPanelSnapshot | undefined;
    if (!snap || snap.scopeMode !== 'workbench') return;
    workspaceEffectiveByCwd.set(cwd, snap.effectiveGlobal);
    recordCatalog(snap.catalog, snap.catalog.targetId, cwd);
    primaryPane?.refreshChoiceOptions();
    if (shell?.getLayout().companionOpen) {
      companionPane?.refreshChoiceOptions();
    }
  }

  function createWorkbenchPane(
    paneId: 'primary' | 'companion',
    mountHost: HTMLElement,
  ): PaneController {
    const paneEl = el(
      'div',
      `panel-pane-host ${paneId === 'primary' ? 'panel-primary-pane' : 'panel-companion-pane'}`,
    );
    paneEl.dataset.pane = paneId;
    mountHost.appendChild(paneEl);

    const draftsByCwd = new Map<string, EphemeralDraftRecord>();
    let currentCwd = '';
    let activeDraft: EphemeralDraftRecord | undefined;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let pollErrors = 0;
    let pollStopped = false;
    let pollPausedForVisibility = paneId === 'companion';
    let burstPollsRemaining = 0;
    let viewGeneration = 0;
    let unwaitedFastEmptyStreak = 0;

    const identityHost = el('div', 'panel-identity-slot');
    const historyTriggerHost = el('div');
    const headerLeading = el('div', 'panel-header-leading');
    const headerTrailing = el('div', 'panel-header-actions');
    const composerAccessory = el('div', 'panel-composer-context');

    if (paneId === 'primary') {
      const expandBtn = createButton({
        label: '',
        variant: 'ghost',
        onClick: () => {
          shell?.setSidebarOpen(true);
        },
      });
      setButtonIcon(expandBtn, 'sidebar-left', 'Show sidebar');
      expandBtn.title = 'Show sidebar';
      expandBtn.dataset.action = 'expand-sidebar';
      expandBtn.hidden = true;
      sidebarExpandBtn = expandBtn;
      headerLeading.appendChild(expandBtn);
    }

    const attachBtn = createButton({
      label: 'Attach',
      variant: 'ghost',
      onClick: () => void attachPaneContextToMainChat(),
    });
    attachBtn.title = 'Attach Extra Side Chat context to main chat';
    attachBtn.setAttribute('aria-label', 'Attach to main chat');
    attachBtn.dataset.action = 'attach-context';
    attachBtn.hidden = true;
    headerTrailing.appendChild(attachBtn);

    if (paneId === 'primary') {
      const splitBtn = createButton({
        label: 'Extra Side Chat',
        variant: 'ghost',
        onClick: () => {
          void toggleCompanionSplitFromPrimary();
        },
      });
      splitBtn.prepend(createIcon({ doc, name: 'panel-right', size: 14 }));
      splitBtn.title = 'Toggle Extra Side Chat split';
      splitBtn.dataset.action = 'toggle-companion-split';
      splitBtn.classList.add('panel-split-toggle');
      splitToggleBtn = splitBtn;

      const prefsBtn = createButton({
        label: '',
        variant: 'ghost',
        onClick: () => openSettingsModal('general', prefsBtn),
      });
      setButtonIcon(prefsBtn, 'sliders', 'Extra Harness Settings');
      prefsBtn.title = 'Extra Harness Settings';
      prefsBtn.dataset.action = 'open-preferences';
      primaryPrefsBtn = prefsBtn;

      headerTrailing.append(splitBtn, prefsBtn);
    } else {
      const closeSplitBtn = createButton({
        label: '',
        variant: 'ghost',
        onClick: () => {
          shell?.setCompanionOpen(false);
        },
      });
      setButtonIcon(closeSplitBtn, 'close', 'Close Extra Side Chat split');
      closeSplitBtn.title = 'Close Extra Side Chat split';
      closeSplitBtn.dataset.action = 'close-companion-split';
      headerTrailing.appendChild(closeSplitBtn);
    }

    const bridge = createPanelConversationBridge({
      app,
      onSummaryUpdated(summary) {
        upsertSessionInWorkbenchState(summary);
        syncPaneChrome(false);
      },
      onPage(page) {
        pollErrors = 0;
        pollStopped = false;
        retryBanner.hidden = true;
        if (paneId === 'primary') {
          syncWakeBanners(page);
        }
        syncPaneChrome(false);
      },
      onError: showError,
    });

    const wsPicker: MountedWorkspacePicker = mountWorkspacePicker({
      doc,
      items: [],
      onSelect(item) {
        switchDraftWorkspace(item.path);
      },
      onAddWorkspace() {
        openDirectoryModal(currentCwd || snapshot?.defaultWorkspaceCwd, wsPicker.trigger, (picked) => {
          switchDraftWorkspace(picked);
        });
      },
    });

    if (paneId === 'companion') {
      const compHistoryBtn = createButton({
        label: '',
        variant: 'ghost',
        onClick: () => {
          dialogTargetPane = 'companion';
          organizer?.open();
        },
      });
      setButtonIcon(compHistoryBtn, 'history', 'Sessions');
      compHistoryBtn.title = 'Sessions';
      compHistoryBtn.dataset.action = 'companion-open-sessions';
      compHistoryBtn.setAttribute('aria-haspopup', 'dialog');
      historyTriggerHost.replaceChildren(compHistoryBtn);
    } else {
      historyTriggerHost.addEventListener(
        'click',
        () => {
          dialogTargetPane = 'primary';
        },
        { capture: true },
      );
    }

    const panel = mountSessionPanel({
      container: paneEl,
      store: bridge.store,
      allowImages: true,
      allowFiles: true,
      enableViewToggle: false,
      enablePromptQueue: false,
      slots: {
        ...(paneId === 'primary' ? { headerLeading } : {}),
        beforeNewSession: historyTriggerHost,
        sessionIdentity: identityHost,
        headerTrailing,
        composerWorkspace: wsPicker.element,
        composerAccessory,
      },
      labels: {
        placeholder: 'Message extra agent…',
        emptyHeroTitle: paneId === 'companion' ? 'Extra Side Chat' : 'Extra Harness',
        emptyHeroSubtitle:
          'Chat directly with Codex, DeepSeek Harness, Antigravity, OpenCode, or custom ACP agents.',
        newSession: 'New',
        deny: 'Deny action',
        cancel: 'Cancel turn',
        configLabel: (cfg) =>
          cfg.id === 'agent'
            ? 'Agent'
            : cfg.id === 'mode'
              ? 'Permissions'
              : cfg.id === 'model'
                ? 'Model'
                : cfg.name,
      },
      slashCommands: async (
        query: string,
        meta: ComposerPopupTriggerMeta,
      ): Promise<readonly ComposerPopupItem[]> => {
        const qLower = query.trim().toLowerCase();
        const items: ComposerPopupItem[] = [];
        if ('new'.includes(qLower)) {
          items.push({
            id: 'act:new',
            label: '/new',
            insertText: '/new',
            kind: 'action',
            section: 'Actions',
            icon: 'command',
            description: 'Start a new session in this workspace',
            onSelect: () => {
              void startFreshPaneDraft();
            },
          });
        }
        if (entrypoint === 'aux_pane' && activeDraft && bridge.isShowingDraft() && 'context'.includes(qLower)) {
          const capturedDraft = activeDraft;
          items.push({
            id: 'act:context',
            label: '/context',
            insertText: '/context',
            kind: 'action',
            section: 'Actions',
            icon: 'command',
            description: 'Include recent main chat context in this draft',
            onSelect: () => {
              capturedDraft.contextAffirmativelyChosen = true;
              void refreshDraftContextSeed(capturedDraft);
            },
          });
        }
        if (meta.activeTurnId && 'interrupt'.includes(qLower)) {
          const capturedTurnId = meta.activeTurnId;
          const capturedKey = meta.sessionKey;
          items.push({
            id: 'act:interrupt',
            label: '/interrupt',
            insertText: '/interrupt',
            kind: 'action',
            section: 'Actions',
            icon: 'command',
            description: 'Stop active turn',
            onSelect: () => {
              void bridge.interruptTurn(capturedKey, capturedTurnId).then(() => {
                void pollPane();
              });
            },
          });
        }

        const sid = bridge.getSessionIdForKey(meta.sessionKey);
        const targetCwd = sid
          ? (findKnownSession(sid)?.cwd ?? meta.workspaceKey ?? currentCwd)
          : (meta.workspaceKey || currentCwd);
        if (!sid && isFallbackRootCwd(targetCwd)) {
          return items;
        }
        const res = await app
          .callActionTool('app_list_slash_items', {
            ...(sid ? { sessionId: sid } : { cwd: targetCwd }),
            query,
          })
          .catch(() => undefined);
        if (!res || res.isError) return items;
        const found = res.structuredContent as unknown as ListSlashItemsResult | undefined;
        if (!found) return items;
        const truncHint = found.truncated
          ? 'Some skills omitted (128 directory limit)'
          : undefined;
        for (const sk of found.skills ?? []) {
          const scopeLabel = sk.scope === 'user' ? 'User skill' : undefined;
          const desc =
            sk.description && scopeLabel
              ? `${sk.description} (${scopeLabel})`
              : (sk.description ?? scopeLabel);
          items.push({
            id: `skill:${sk.name}`,
            label: `/${sk.name}`,
            insertText: `/${sk.name}`,
            kind: 'insert',
            section: 'Skills',
            icon: 'skill',
            ...(desc ? { description: desc } : {}),
            ...(truncHint ? { truncatedHint: truncHint } : {}),
          });
        }
        return items;
      },
      references: async (
        query: string,
        meta: ComposerPopupTriggerMeta,
      ): Promise<readonly ComposerPopupItem[]> => {
        const sid = bridge.getSessionIdForKey(meta.sessionKey);
        const targetCwd = sid
          ? (findKnownSession(sid)?.cwd ?? meta.workspaceKey ?? currentCwd)
          : (meta.workspaceKey || currentCwd);
        if (!sid && isFallbackRootCwd(targetCwd)) {
          return [];
        }
        const res = await app
          .callActionTool('app_search_workspace_files', {
            ...(sid ? { sessionId: sid } : { cwd: targetCwd }),
            query,
            limit: 24,
          })
          .catch(() => undefined);
        if (!res || res.isError) return [];
        const found = res.structuredContent as unknown as SearchWorkspaceFilesResult | undefined;
        if (!found?.items?.length) return [];
        const truncHint = found.truncated
          ? 'Workspace index capped at 20,000 entries'
          : undefined;
        return found.items.map((entry): ComposerPopupItem =>
          entry.kind === 'directory'
            ? {
                id: `dir:${entry.path}`,
                label: `@${entry.path}/`,
                insertText: formatComposerReferenceToken(entry.path, { drilldown: true }),
                kind: 'drilldown',
                icon: 'folder',
                ...(truncHint ? { truncatedHint: truncHint } : {}),
              }
            : {
                id: `file:${entry.path}`,
                label: `@${entry.path}`,
                insertText: formatComposerReferenceToken(entry.path),
                kind: 'insert',
                icon: 'file',
                ...(truncHint ? { truncatedHint: truncHint } : {}),
              },
        );
      },
      onNewSession: () => {
        void startFreshPaneDraft();
      },
      onSetConfigOption: (sk, cfgId, val) => handlePaneConfigChange(sk, cfgId, val),
      onRequestModelCatalog: (sk) => handlePaneRequestModelCatalog(sk),
      onSend: (sk) => {
        void handlePaneSend(sk);
      },
      onSteer: (sk, expectedTurnId) => {
        void bridge.steerMessage(sk, expectedTurnId).then(() => {
          restoreComposerFocusIfUnclaimed();
          scheduleAfterMutationPoll();
        });
      },
      onInterrupt: (sk, expectedTurnId) => {
        void bridge.interruptTurn(sk, expectedTurnId).then(() => {
          void pollPane();
        });
      },
      onLoadMoreTurnOutput: (sk, turnId, afterByteOffset) =>
        bridge.loadMoreTurnOutput(sk, turnId, afterByteOffset),
    });

    function hasDraftOverrides(overrides: DraftExplicitOverrides): boolean {
      return Boolean(
        overrides.agentId ||
          overrides.permissionTier ||
          overrides.model ||
          overrides.effort,
      );
    }

    function ensureDraftRecord(
      cwd: string,
      explicitSeed?: ContextSeedPreview | null,
      affirmativeSeed = false,
    ): EphemeralDraftRecord {
      const key = cwd || snapshot?.defaultWorkspaceCwd || '/';
      let rec = draftsByCwd.get(key);
      if (!rec) {
        const canAutoSeedMainChat =
          entrypoint === 'aux_pane' &&
          Boolean(snapshot?.mainContextPreview) &&
          (!snapshot?.defaultWorkspaceCwd || key === snapshot.defaultWorkspaceCwd);
        const initialSeed =
          explicitSeed !== undefined
            ? explicitSeed
            : canAutoSeedMainChat
              ? (snapshot?.mainContextPreview ?? null)
              : null;
        rec = {
          draftId: `draft:${paneId}:${key}`,
          cwd: key,
          overrides: {},
          contextSeed: initialSeed,
          contextDismissed: false,
          contextAffirmativelyChosen: affirmativeSeed && Boolean(initialSeed),
          submissionId: makeSubmissionId(),
          submitting: false,
        };
        draftsByCwd.set(key, rec);
      } else if (explicitSeed !== undefined) {
        rec.contextSeed = explicitSeed;
        rec.contextDismissed = explicitSeed === null;
        rec.contextAffirmativelyChosen = affirmativeSeed && Boolean(explicitSeed);
      }
      return rec;
    }

    function draftToSelection(rec: EphemeralDraftRecord): ChoiceSelectionView {
      const base = defaultDraftSelection(rec.cwd);
      const agentId = rec.overrides.agentId ?? base.agentId;
      const eff =
        (rec.cwd ? workspaceEffectiveByCwd.get(rec.cwd) : undefined) ?? snapshot?.effectiveGlobal;
      const saved =
        agentId === base.agentId ? base : resolveSavedChoicesForAgent(agentId, eff);
      const model =
        rec.overrides.model !== undefined
          ? (rec.overrides.model || undefined)
          : saved.model;
      const effort =
        rec.overrides.effort !== undefined
          ? (rec.overrides.effort || undefined)
          : saved.effort;
      return {
        agentId,
        driver: agentId === 'codex' ? 'codex' : 'acp',
        permissionTier: rec.overrides.permissionTier ?? base.permissionTier,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      };
    }

    function syncWorkspacePickerState() {
      const activeSummary = bridge.getActiveSummary();
      const effectivePath = bridge.isShowingDraft()
        ? currentCwd
        : (activeSummary?.cwd ?? currentCwd);
      const paths = listSelectableWorkspacePaths(effectivePath);
      wsPicker.update({
        items: paths.map((p) => ({ id: p, path: p })),
        selectedPath: effectivePath || null,
        readOnly: !bridge.isShowingDraft() || Boolean(activeDraft?.submitting),
      });
    }

    function syncContextSeedPill() {
      if (!bridge.isShowingDraft() || !activeDraft || activeDraft.submitting) {
        composerAccessory.replaceChildren();
        return;
      }
      const seed = !activeDraft.contextDismissed ? activeDraft.contextSeed : null;
      if (!seed || seed.messageCount <= 0) {
        composerAccessory.replaceChildren();
        return;
      }
      const count = seed.messageCount;
      const prefix =
        seed.source === 'peer_session' ? 'Left chat context' : 'Main chat context';
      const labelText = `${prefix} · ${count} message${count === 1 ? '' : 's'}`;

      const existingPill = composerAccessory.querySelector<HTMLElement>('.seeded-context-pill');
      if (
        existingPill &&
        existingPill.dataset.draftId === activeDraft.draftId &&
        existingPill.dataset.digest === seed.digest &&
        existingPill.dataset.label === labelText
      ) {
        return;
      }

      const capturedDraft = activeDraft;
      const pill = el('div', 'seeded-context-pill');
      pill.dataset.draftId = capturedDraft.draftId;
      pill.dataset.digest = seed.digest;
      pill.dataset.label = labelText;
      pill.dataset.contextSource = seed.source;
      pill.dataset.seededContext = 'true';

      const iconWrap = el('span', 'seeded-context-pill__icon');
      iconWrap.append(createIcon({ doc, name: 'prompt', size: 12 }));
      const labelEl = el('span', 'seeded-context-pill__label', labelText);
      const dismissBtn = el('button', 'seeded-context-pill__dismiss');
      dismissBtn.type = 'button';
      dismissBtn.dataset.action = 'dismiss-context-seed';
      const removeTitle = `Remove ${prefix.toLowerCase()}`;
      dismissBtn.title = removeTitle;
      dismissBtn.setAttribute('aria-label', removeTitle);
      dismissBtn.append(createIcon({ doc, name: 'close', size: 12 }));
      dismissBtn.addEventListener('click', () => {
        dismissDraftContextSeed(capturedDraft);
      });

      pill.append(iconWrap, labelEl, dismissBtn);
      composerAccessory.replaceChildren(pill);
    }

    function syncCompanionIdentity() {
      if (paneId !== 'companion') return;
      const s = bridge.getActiveSummary();
      const title = bridge.isShowingDraft()
        ? 'New Extra Side Chat'
        : (s?.title ??
          s?.label ??
          s?.name ??
          `${s?.role === 'subagent' ? 'Subagent' : 'Chat'} ${(s?.sessionId ?? '').slice(0, 8)}`);
      identityHost.replaceChildren(el('span', 'aui-organizer-identity__static', title));
    }

    function syncPaneChrome(notifyOrganizer = true) {
      const s = bridge.getActiveSummary();
      const isDraft = bridge.isShowingDraft();
      const isSubagent = !isDraft && s?.role === 'subagent';
      const canSendWhenIdle =
        isDraft ||
        (s?.allowedActions ? s.allowedActions.canSend : s?.role === 'side_chat');
      const canInteractWithComposer =
        isDraft ||
        (s?.state === 'running' ? Boolean(s.capabilities.steer) : canSendWhenIdle);

      paneEl.dataset.composerDisabled = canInteractWithComposer ? 'false' : 'true';
      attachBtn.hidden = entrypoint !== 'aux_pane' || isDraft || isSubagent;

      syncWorkspacePickerState();
      syncContextSeedPill();
      syncCompanionIdentity();
      if (paneId === 'primary' && notifyOrganizer) {
        syncWorkbenchOrganizer();
      }
    }

    function switchDraftWorkspace(nextCwd: string) {
      if (!nextCwd || nextCwd === currentCwd) return;
      viewGeneration += 1;
      clearTimeout(pollTimer);
      const prevDraft = activeDraft;
      const prevCwd = currentCwd;
      const hadExistingTargetDraft = draftsByCwd.has(nextCwd);
      const targetDraft = ensureDraftRecord(nextCwd);
      const targetAlreadyEdited =
        hadExistingTargetDraft &&
        (bridge.hasNonEmptyDraftContent(targetDraft.draftId) ||
          hasDraftOverrides(targetDraft.overrides) ||
          targetDraft.contextDismissed ||
          targetDraft.contextAffirmativelyChosen);

      if (prevDraft && !targetAlreadyEdited) {
        targetDraft.overrides = { ...prevDraft.overrides };
        if (prevDraft.contextDismissed) {
          targetDraft.contextSeed = null;
          targetDraft.contextDismissed = true;
          targetDraft.contextAffirmativelyChosen = false;
        } else if (prevDraft.contextAffirmativelyChosen && prevDraft.contextSeed) {
          targetDraft.contextSeed = prevDraft.contextSeed;
          targetDraft.contextDismissed = false;
          targetDraft.contextAffirmativelyChosen = true;
        } else if (
          prevDraft.contextSeed?.source === 'peer_session' &&
          !prevDraft.contextDismissed
        ) {
          targetDraft.contextSeed = prevDraft.contextSeed;
          targetDraft.contextDismissed = false;
        } else if (
          nextCwd !== snapshot?.defaultWorkspaceCwd &&
          targetDraft.contextSeed?.source === 'main_chat' &&
          !targetDraft.contextAffirmativelyChosen
        ) {
          targetDraft.contextSeed = null;
        }
      }

      const sel = draftToSelection(targetDraft);
      const cat = lookupCatalog(sel.agentId, nextCwd);
      bridge.selectOrMountDraft(targetDraft.draftId, {
        title: paneId === 'companion' ? 'New Extra Side Chat' : 'New session',
        cwd: nextCwd,
        selection: sel,
        targets: snapshot?.agents ?? [],
        catalog: cat,
      });

      if (prevDraft && bridge.hasNonEmptyDraftContent(prevDraft.draftId)) {
        if (!bridge.hasNonEmptyDraftContent(targetDraft.draftId)) {
          bridge.migrateDraftText(prevDraft.draftId, targetDraft.draftId);
          targetDraft.submissionId = makeSubmissionId();
        } else {
          const prevLabel =
            distinguishingPathSuffixes([{ id: prevCwd, path: prevCwd }])[0]?.name ?? prevCwd;
          showNotice(`Kept your unsent draft in ${prevLabel}.`);
        }
      }

      currentCwd = nextCwd;
      activeDraft = targetDraft;
      panel.flushNow();
      if (!workspaceEffectiveByCwd.has(nextCwd)) {
        void refreshWorkspaceEffectiveDefaults(nextCwd);
      }
      void ensureAgentCatalogProbed(sel.agentId, nextCwd);
      syncPaneChrome();
      panel.focusComposer();
    }

    async function startFreshPaneDraft() {
      const genAtStart = viewGeneration;
      const targetCwd =
        currentCwd ||
        bridge.getActiveSummary()?.cwd ||
        snapshot?.defaultWorkspaceCwd ||
        listSelectableWorkspacePaths()[0] ||
        '/';
      const isDefaultMainRoot =
        !snapshot?.defaultWorkspaceCwd || targetCwd === snapshot.defaultWorkspaceCwd;

      let seed: ContextSeedPreview | null = null;
      if (paneId === 'companion') {
        const primarySessionId = primaryPane?.bridge.getActiveSessionId();
        if (primarySessionId) {
          seed = await fetchContextSeedPreview({
            source: 'peer_session',
            sourceSessionId: primarySessionId,
          });
        } else if (entrypoint === 'aux_pane' && isDefaultMainRoot) {
          seed = await fetchContextSeedPreview({ source: 'main_chat' });
        }
      } else if (entrypoint === 'aux_pane' && isDefaultMainRoot) {
        seed = await fetchContextSeedPreview({ source: 'main_chat' });
      }
      if (closed || viewGeneration !== genAtStart) return;

      openOrReuseDraft(targetCwd, seed);
      panel.focusComposer();
    }

    function openOrReuseDraft(cwd?: string, explicitSeed?: ContextSeedPreview | null) {
      viewGeneration += 1;
      unwaitedFastEmptyStreak = 0;
      clearTimeout(pollTimer);
      const resolvedCwd =
        cwd ||
        currentCwd ||
        snapshot?.defaultWorkspaceCwd ||
        listSelectableWorkspacePaths()[0] ||
        '/';
      currentCwd = resolvedCwd;
      const draft = ensureDraftRecord(resolvedCwd, explicitSeed);
      activeDraft = draft;
      const sel = draftToSelection(draft);
      const cat = lookupCatalog(sel.agentId, resolvedCwd);
      bridge.selectOrMountDraft(draft.draftId, {
        title: paneId === 'companion' ? 'New Extra Side Chat' : 'New session',
        cwd: resolvedCwd,
        selection: sel,
        targets: snapshot?.agents ?? [],
        catalog: cat,
      });
      panel.flushNow();
      if (!workspaceEffectiveByCwd.has(resolvedCwd)) {
        void refreshWorkspaceEffectiveDefaults(resolvedCwd);
      }
      void ensureAgentCatalogProbed(sel.agentId, resolvedCwd);
      syncPaneChrome();
    }

    function openSession(sessionId: string) {
      viewGeneration += 1;
      unwaitedFastEmptyStreak = 0;
      pollErrors = 0;
      pollStopped = false;
      clearTimeout(pollTimer);
      const summary = findKnownSession(sessionId);
      if (summary?.cwd) {
        currentCwd = summary.cwd;
      }
      activeDraft = undefined;
      bridge.selectOrMountSession(sessionId, {
        ...(summary ? { summary } : {}),
        ...resolveChoiceContextForSummary(summary),
      });
      panel.flushNow();
      void ensureAgentCatalogProbed(summary?.agentId, summary?.cwd);
      syncPaneChrome();
      void pollPane();
    }

    function handlePaneRequestModelCatalog(sessionKey: string): Promise<void> | undefined {
      const draftId = bridge.getDraftIdForKey(sessionKey);
      let agentId: string | undefined;
      let cwd: string | undefined;
      if (draftId && activeDraft && activeDraft.draftId === draftId) {
        agentId = draftToSelection(activeDraft).agentId;
        cwd = activeDraft.cwd;
      } else {
        const sid = bridge.getSessionIdForKey(sessionKey);
        const summary = (sid ? findKnownSession(sid) : undefined) ?? bridge.getActiveSummary();
        if (!summary || summary.role === 'subagent') return undefined;
        if (summary.allowedActions && !summary.allowedActions.canEditChoices) return undefined;
        agentId = summary.agentId;
        cwd = summary.cwd;
      }
      if (!agentId) return undefined;
      const existing = lookupCatalog(agentId, cwd);
      if (isCatalogPopulated(existing)) {
        return undefined;
      }
      return ensureAgentCatalogProbed(agentId, cwd, true).then(() => undefined);
    }

    async function handlePaneConfigChange(
      sessionKey: string,
      configId: string,
      value: string | boolean,
    ) {
      if (typeof value !== 'string') return;

      const draftId = bridge.getDraftIdForKey(sessionKey);
      if (draftId && activeDraft && activeDraft.draftId === draftId) {
        const targetDraft = activeDraft;
        if (configId === 'agent') {
          const requestedAgent = value;
          targetDraft.overrides = {
            ...targetDraft.overrides,
            agentId: requestedAgent,
          };
          delete targetDraft.overrides.model;
          delete targetDraft.overrides.effort;
          targetDraft.submissionId = makeSubmissionId();
          queuePersistComposerChoice({
            agentId: requestedAgent,
            kind: 'agent',
            value: requestedAgent,
            cwd: targetDraft.cwd,
            sourceDraft: targetDraft,
          });
          bridge.updateDraftOptions(targetDraft.draftId, {
            selection: draftToSelection(targetDraft),
            targets: snapshot?.agents ?? [],
            catalog: lookupCatalog(requestedAgent, targetDraft.cwd),
          });
          if (paneId === 'primary' && nativeScopeAgentId && nativeScopeAgentId !== requestedAgent) {
            nativeNextCursor = undefined;
          }
          void ensureAgentCatalogProbed(requestedAgent, targetDraft.cwd).then(() => {
            if (
              closed ||
              draftsByCwd.get(targetDraft.cwd) !== targetDraft ||
              draftToSelection(targetDraft).agentId !== requestedAgent
            ) {
              return;
            }
            bridge.updateDraftOptions(targetDraft.draftId, {
              selection: draftToSelection(targetDraft),
              targets: snapshot?.agents ?? [],
              catalog: lookupCatalog(requestedAgent, targetDraft.cwd),
            });
          });
          return;
        }
        if (configId === 'mode') {
          targetDraft.overrides = {
            ...targetDraft.overrides,
            permissionTier: value as PermissionTier,
          };
        } else if (configId === 'model') {
          targetDraft.overrides = { ...targetDraft.overrides };
          if (value) targetDraft.overrides.model = value;
          else delete targetDraft.overrides.model;
          delete targetDraft.overrides.effort;
        } else if (configId === 'effort') {
          targetDraft.overrides = { ...targetDraft.overrides };
          if (value) targetDraft.overrides.effort = value;
          else delete targetDraft.overrides.effort;
        } else {
          return;
        }
        targetDraft.submissionId = makeSubmissionId();
        const activeAgentForDraft = draftToSelection(targetDraft).agentId;
        queuePersistComposerChoice({
          agentId: activeAgentForDraft,
          kind: configId,
          value,
          cwd: targetDraft.cwd,
          sourceDraft: targetDraft,
        });
        const nextSel = draftToSelection(targetDraft);
        bridge.updateDraftOptions(targetDraft.draftId, {
          selection: nextSel,
          targets: snapshot?.agents ?? [],
          catalog: lookupCatalog(nextSel.agentId, targetDraft.cwd),
        });
        return;
      }

      const sessionId = bridge.getSessionIdForKey(sessionKey);
      if (!sessionId) return;
      const currentSummary = findKnownSession(sessionId) ?? bridge.getActiveSummary();
      if (currentSummary?.role === 'subagent') return;

      const patchArgs: Record<string, unknown> = {
        sessionId,
        ...(currentSummary?.revision !== undefined
          ? { expectedRevision: currentSummary.revision }
          : {}),
      };
      if (configId === 'agent') {
        patchArgs.agent = value;
        patchArgs.model = null;
        patchArgs.effort = null;
      } else if (configId === 'mode') {
        patchArgs.permissionTier = value;
      } else if (configId === 'model') {
        patchArgs.model = value || null;
        patchArgs.effort = null;
      } else if (configId === 'effort') {
        patchArgs.effort = value || null;
      } else {
        return;
      }

      const res = await app.callActionTool('app_set_session_choices', patchArgs);
      if (res.isError) {
        const msg = res.content?.[0]?.text ?? 'Could not update session control.';
        if (msg.includes('CONFLICT_STALE_REVISION')) {
          void refreshWorkbenchState();
        }
        showError(msg);
        throw new Error(msg);
      }
      const updated = res.structuredContent?.session as SessionSummary | undefined;
      const effectiveAgentId =
        configId === 'agent'
          ? value
          : (updated?.agentId ?? currentSummary?.agentId ?? optimisticDefaultAgent);
      const effectiveCwd = updated?.cwd ?? currentSummary?.cwd;
      if (
        effectiveAgentId &&
        !(configId === 'mode' && (updated?.reviewLocked || currentSummary?.reviewLocked))
      ) {
        queuePersistComposerChoice({
          agentId: effectiveAgentId,
          kind: configId,
          value,
          cwd: effectiveCwd,
        });
      }
      if (updated) {
        if (configId === 'agent') {
          await ensureAgentCatalogProbed(updated.agentId, updated.cwd);
        }
        upsertSessionInWorkbenchState(updated);
      }
    }

    function restoreComposerFocusIfUnclaimed() {
      const activeEl = doc.activeElement;
      if (
        !activeEl ||
        activeEl === doc.body ||
        activeEl === doc.documentElement ||
        (paneEl.contains(activeEl) && activeEl.classList.contains('aui-composer__textarea'))
      ) {
        panel.focusComposer();
      }
    }

    function scheduleAfterMutationPoll() {
      burstPollsRemaining = 12;
      if (bridge.consumeInlineTranscriptApplied()) {
        clearTimeout(pollTimer);
        if (
          !closed &&
          !pollStopped &&
          !pollPausedForVisibility &&
          !doc.hidden &&
          !bridge.isShowingDraft() &&
          bridge.getActiveSessionId()
        ) {
          pollTimer = setTimeout(pollPane, 180);
        }
      } else {
        void pollPane();
      }
    }

    async function handlePaneSend(sessionKey: string) {
      const draftId = bridge.getDraftIdForKey(sessionKey);
      if (draftId && activeDraft && activeDraft.draftId === draftId) {
        if (activeDraft.submitting) return;
        const sendingDraft = activeDraft;
        sendingDraft.submitting = true;
        clearStaleContextBanner();
        syncPaneChrome();
        const sendingSelection = draftToSelection(sendingDraft);
        const explicitOverrides: DraftExplicitOverrides = { ...sendingDraft.overrides };
        const commitSeed = sendingDraft.contextDismissed
          ? ({ mode: 'none' } as const)
          : toContextSeedCommit(sendingDraft.contextSeed);
        try {
          if (settledChoiceSaveSeq < choiceSaveSeq && !hasDraftOverrides(explicitOverrides)) {
            await preferenceSaveChain.catch(() => {});
          }
          const created = await bridge.materializeDraft({
            draftId: sendingDraft.draftId,
            cwd: sendingDraft.cwd,
            selection: sendingSelection,
            explicitOverrides,
            submissionId: sendingDraft.submissionId,
            contextSeed: commitSeed,
            choiceContext: {
              targets: snapshot?.agents ?? [],
              catalog: lookupCatalog(sendingSelection.agentId, sendingDraft.cwd),
              controlsReadOnly: false,
            },
          });
          if (created) {
            draftsByCwd.delete(sendingDraft.cwd);
            if (activeDraft === sendingDraft) {
              activeDraft = undefined;
            }
            upsertSessionInWorkbenchState(created);
            syncPaneChrome();
            restoreComposerFocusIfUnclaimed();
            scheduleAfterMutationPoll();
          }
        } catch (e) {
          const msg = errMsg(e);
          if (msg.includes('STALE_CONTEXT_SEED')) {
            showStaleContextRecoveryBanner(controller, sendingDraft);
          }
        } finally {
          sendingDraft.submitting = false;
          if (activeDraft === sendingDraft) {
            syncPaneChrome();
          }
        }
        return;
      }

      const sid = bridge.getSessionIdForKey(sessionKey);
      if (!sid) return;
      const summary = findKnownSession(sid) ?? bridge.getActiveSummary();
      const role: SessionRole = summary?.role === 'subagent' ? 'subagent' : 'side_chat';
      try {
        const updated = await bridge.sendMessage(sessionKey, role);
        if (updated) {
          upsertSessionInWorkbenchState(updated);
        }
        syncPaneChrome();
        restoreComposerFocusIfUnclaimed();
        scheduleAfterMutationPoll();
      } catch {
        // Error surfaced by bridge
      }
    }

    async function attachPaneContextToMainChat() {
      const summary = bridge.getActiveSummary();
      const activeKey = bridge.store.activeSessionKey;
      const snap = activeKey ? bridge.store.getSessionSnapshot(activeKey) : null;
      const payload = formatSideChatModelContextPayload({ summary, snapshot: snap });
      const res = await app.updateModelContext(payload);
      if (!res.ok) {
        showError(res.error ?? 'Host rejected Attach to main chat.');
        return;
      }
      showNotice(
        res.truncated
          ? 'Attached Extra Side Chat context to main chat ([Truncated at 16 KiB...]).'
          : 'Attached Extra Side Chat context to main chat.',
      );
    }

    async function pollPane() {
      clearTimeout(pollTimer);
      if (
        closed ||
        pollStopped ||
        pollPausedForVisibility ||
        doc.hidden ||
        bridge.isShowingDraft() ||
        !bridge.getActiveSessionId()
      ) {
        return;
      }
      const gen = viewGeneration;
      try {
        const waitMs = resolvePollWaitMs(
          bridge.getActiveSummary()?.state ?? bridge.getActivePage()?.session?.state,
          bridge.getNextPollAfterSeq(),
        );
        const page = await bridge.pollActiveSession(
          (s) => resolveChoiceContextForSummary(s),
          { waitMs },
        );
        if (
          closed ||
          pollPausedForVisibility ||
          doc.hidden ||
          gen !== viewGeneration
        ) {
          return;
        }
        pollErrors = 0;
        const burstActive = burstPollsRemaining > 0;
        if (burstPollsRemaining > 0) {
          burstPollsRemaining -= 1;
        }
        const metrics = bridge.getLastPollMetrics();
        if (
          metrics &&
          metrics.requestedWaitMs > 0 &&
          !metrics.hadActivity &&
          !metrics.waited &&
          metrics.elapsedMs < 100
        ) {
          unwaitedFastEmptyStreak += 1;
        } else {
          unwaitedFastEmptyStreak = 0;
        }
        const delayMs = computeNextPollDelayMs({
          status: page?.status,
          sessionState: page?.session?.state,
          canSend: page?.session?.canSend,
          pendingRequestCount: page?.pendingRequests?.length ?? page?.session?.pendingRequestCount,
          needsConversationWake: page?.needsConversationWake,
          burstActive,
          hadRecentActivity: bridge.hadRecentActivity(),
          requestedWaitMs: metrics?.requestedWaitMs,
          waited: metrics?.waited,
          elapsedMs: metrics?.elapsedMs,
          unwaitedFastEmptyStreak,
        });
        if (delayMs !== null) {
          pollTimer = setTimeout(pollPane, delayMs);
        }
      } catch (e) {
        if (closed || gen !== viewGeneration) return;
        const msg = errMsg(e);
        if (msg.includes('UI_LEASE_EXPIRED') || msg.includes('UI_LEASE_REQUIRED')) {
          void silentReconnectLease();
          return;
        }
        pollErrors += 1;
        const backoff = computeNextPollDelayMs({ errorCount: pollErrors });
        if (backoff === null) {
          pollStopped = true;
          retryBanner.hidden = false;
          syncBannersVisibility();
        }
        showError(msg);
        if (backoff !== null && !pollStopped && !pollPausedForVisibility && !doc.hidden) {
          pollTimer = setTimeout(pollPane, backoff);
        }
      }
    }

    async function refreshDraftContextSeed(draft: EphemeralDraftRecord) {
      if (draft.contextSeed?.source === 'peer_session' && draft.contextSeed.sourceSessionId) {
        const next = await fetchContextSeedPreview({
          source: 'peer_session',
          sourceSessionId: draft.contextSeed.sourceSessionId,
        });
        if (closed || draftsByCwd.get(draft.cwd) !== draft) return;
        draft.contextSeed = next;
        draft.contextDismissed = !next;
      } else {
        const next = await fetchContextSeedPreview({ source: 'main_chat' });
        if (closed || draftsByCwd.get(draft.cwd) !== draft) return;
        draft.contextSeed = next;
        draft.contextDismissed = !next;
      }
      draft.submissionId = makeSubmissionId();
      if (activeDraft === draft) {
        syncContextSeedPill();
      }
    }

    function dismissDraftContextSeed(draft: EphemeralDraftRecord) {
      draft.contextSeed = null;
      draft.contextDismissed = true;
      draft.contextAffirmativelyChosen = false;
      draft.submissionId = makeSubmissionId();
      if (activeDraft === draft) {
        syncContextSeedPill();
      }
    }

    const controller: PaneController = {
      paneId,
      rootEl: paneEl,
      bridge,
      panel,
      identityHost,
      historyTriggerHost,
      getCurrentCwd: () => currentCwd,
      getActiveAgentId: () =>
        bridge.isShowingDraft() && activeDraft
          ? draftToSelection(activeDraft).agentId
          : bridge.getActiveSummary()?.agentId,
      attachDraftSeedIfUnstarted(cwd, seed) {
        const rec = draftsByCwd.get(cwd);
        if (!rec || rec.contextDismissed || rec.contextSeed) return;
        rec.contextSeed = seed;
        if (activeDraft === rec) {
          syncContextSeedPill();
        }
      },
      openOrReuseDraft,
      openSession,
      syncUpdatedSession(summary) {
        bridge.upsertSessions([summary], (s) => resolveChoiceContextForSummary(s));
        if (bridge.getActiveSessionId() === summary.sessionId) {
          syncPaneChrome(false);
        }
      },
      handleSessionDeleted(sessionId) {
        const wasActive = bridge.getActiveSessionId() === sessionId;
        bridge.removeSessionById(sessionId);
        if (wasActive) {
          viewGeneration += 1;
          clearTimeout(pollTimer);
          openOrReuseDraft(currentCwd);
        }
      },
      refreshChoiceOptions() {
        if (activeDraft && bridge.isShowingDraft()) {
          const sel = draftToSelection(activeDraft);
          bridge.updateDraftOptions(activeDraft.draftId, {
            selection: sel,
            targets: snapshot?.agents ?? [],
            catalog: lookupCatalog(sel.agentId, activeDraft.cwd),
          });
        }
        const activeSummary = bridge.getActiveSummary();
        const allKnown = [
          ...workspaceGroups.flatMap((g) => g.sessions),
          ...archivedSessions,
        ];
        if (activeSummary && !allKnown.some((s) => s.sessionId === activeSummary.sessionId)) {
          allKnown.push(activeSummary);
        }
        bridge.upsertSessions(allKnown, (s) => resolveChoiceContextForSummary(s));
        syncPaneChrome(false);
      },
      syncExternalChoiceChange(kind, sourceDraft) {
        let changedActiveDraft = false;
        for (const rec of draftsByCwd.values()) {
          if (rec === sourceDraft || rec.submitting) continue;
          if (bridge.hasNonEmptyDraftContent(rec.draftId)) continue;
          if (kind === 'agent') {
            delete rec.overrides.agentId;
            delete rec.overrides.model;
            delete rec.overrides.effort;
          } else if (kind === 'model') {
            delete rec.overrides.model;
            delete rec.overrides.effort;
          } else if (kind === 'effort') {
            delete rec.overrides.effort;
          } else if (kind === 'mode') {
            delete rec.overrides.permissionTier;
          }
          if (rec === activeDraft) {
            changedActiveDraft = true;
          }
        }
        if (changedActiveDraft || (activeDraft && activeDraft !== sourceDraft && bridge.isShowingDraft())) {
          const sel = draftToSelection(activeDraft!);
          bridge.updateDraftOptions(activeDraft!.draftId, {
            selection: sel,
            targets: snapshot?.agents ?? [],
            catalog: lookupCatalog(sel.agentId, activeDraft!.cwd),
          });
        }
      },
      syncWorkspaceItems() {
        syncWorkspacePickerState();
      },
      syncHeaderVisibility(layout) {
        if (paneId === 'primary') {
          if (sidebarExpandBtn) {
            sidebarExpandBtn.hidden = layout.isNarrow || layout.sidebarOpen;
          }
          if (splitToggleBtn) {
            splitToggleBtn.hidden = layout.isNarrow;
            splitToggleBtn.setAttribute('aria-pressed', String(layout.companionOpen));
          }
          if (primaryPrefsBtn) {
            primaryPrefsBtn.hidden = !layout.isNarrow && layout.sidebarOpen;
          }
        } else {
          const wasPaused = pollPausedForVisibility;
          pollPausedForVisibility = !layout.companionOpen;
          if (wasPaused && !pollPausedForVisibility) {
            void pollPane();
          } else if (pollPausedForVisibility) {
            viewGeneration += 1;
            clearTimeout(pollTimer);
          }
        }
      },
      refreshDraftContextSeed,
      dismissDraftContextSeed,
      pausePolling() {
        viewGeneration += 1;
        clearTimeout(pollTimer);
      },
      resumePolling() {
        pollStopped = false;
        pollErrors = 0;
        unwaitedFastEmptyStreak = 0;
        if (!pollPausedForVisibility) {
          void pollPane();
        }
      },
      destroy() {
        viewGeneration += 1;
        clearTimeout(pollTimer);
        wsPicker.destroy();
        panel.destroy();
        bridge.destroy();
        paneEl.remove();
      },
    };

    return controller;
  }

  async function fetchContextSeedPreview(
    params:
      | { readonly source: 'main_chat' }
      | { readonly source: 'peer_session'; readonly sourceSessionId: string },
  ): Promise<ContextSeedPreview | null> {
    const res = await app
      .callActionTool('app_preview_context_seed', params)
      .catch(() => undefined);
    if (!res || res.isError) return null;
    const preview = res.structuredContent?.preview as ContextSeedPreview | null | undefined;
    return preview && preview.messageCount > 0 ? preview : null;
  }

  async function toggleCompanionSplitFromPrimary() {
    if (!shell || !primaryPane || !companionPane) return;
    const nextOpen = shell.toggleCompanion();
    if (!nextOpen) return;

    const compBridge = companionPane.bridge;
    const existingDraftId = compBridge.getActiveDraftId();
    const hasExistingWork =
      Boolean(compBridge.getActiveSessionId()) ||
      Boolean(existingDraftId && compBridge.hasNonEmptyDraftContent(existingDraftId));

    if (!hasExistingWork) {
      const targetCwd =
        primaryPane.bridge.getActiveSummary()?.cwd ||
        primaryPane.getCurrentCwd() ||
        snapshot?.defaultWorkspaceCwd ||
        '/';
      const primarySid = primaryPane.bridge.getActiveSessionId();
      // Mount empty draft synchronously before awaiting preview so user typing during preview is preserved
      companionPane.openOrReuseDraft(targetCwd, null);
      companionPane.panel.focusComposer();
      if (!primarySid) return;
      const peerSeed = await fetchContextSeedPreview({
        source: 'peer_session',
        sourceSessionId: primarySid,
      });
      if (
        closed ||
        !shell ||
        !companionPane ||
        !primaryPane ||
        !shell.getLayout().companionOpen
      ) {
        return;
      }
      if (
        companionPane.bridge.getActiveSessionId() ||
        companionPane.getCurrentCwd() !== targetCwd ||
        primaryPane.bridge.getActiveSessionId() !== primarySid
      ) {
        return;
      }
      if (peerSeed) {
        companionPane.attachDraftSeedIfUnstarted(targetCwd, peerSeed);
      }
      return;
    }
    companionPane.panel.focusComposer();
  }

  function openSessionInCompanionSplit(sessionId: string) {
    if (!shell || !companionPane) return;
    shell.setCompanionOpen(true);
    companionPane.openSession(sessionId);
  }

  function ensureWorkbenchMounted() {
    container.dataset.readonlyToken = 'false';
    if (shell && primaryPane && companionPane && organizer) return;

    viewerPanel?.destroy();
    viewerPanel = undefined;
    viewerBridge?.destroy();
    viewerBridge = undefined;
    mainEl.replaceChildren();

    shell = mountWorkbenchShell({
      container: mainEl,
      doc,
      onLayoutChange(layout) {
        primaryPane?.syncHeaderVisibility(layout);
        companionPane?.syncHeaderVisibility(layout);
        syncWorkbenchOrganizer();
      },
    });

    // Left Sidebar Top Controls (DSH layout): Row 1 right-aligned `[Collapse]`, Row 2 full-width `[+ New session]`
    const topBarRow = el('div', 'aui-workbench__sidebar-topbar');
    const collapseBtn = createButton({
      label: '',
      variant: 'ghost',
      onClick: () => shell?.setSidebarOpen(false),
    });
    setButtonIcon(collapseBtn, 'sidebar-left', 'Collapse sidebar');
    collapseBtn.title = 'Collapse sidebar';
    collapseBtn.dataset.action = 'collapse-sidebar';
    topBarRow.appendChild(collapseBtn);

    const newSessionBtn = createButton({
      label: 'New session',
      onClick: () => {
        primaryPane?.openOrReuseDraft(primaryPane.getCurrentCwd());
        primaryPane?.panel.focusComposer();
      },
    });
    newSessionBtn.prepend(createIcon({ doc, name: 'new-chat', size: 15 }));
    newSessionBtn.classList.add('aui-workbench__new-session');
    newSessionBtn.dataset.action = 'sidebar-new-session';

    shell.sidebarTopHost.append(topBarRow, newSessionBtn);

    // Left Sidebar Bottom Footer: `[Settings]`
    const footerSettingsBtn = createButton({
      label: 'Settings',
      variant: 'ghost',
      onClick: () => openSettingsModal('general', footerSettingsBtn),
    });
    footerSettingsBtn.prepend(createIcon({ doc, name: 'sliders', size: 14 }));
    footerSettingsBtn.classList.add('panel-sidebar-footer-btn');
    footerSettingsBtn.dataset.action = 'sidebar-open-settings';
    shell.sidebarFooterHost.appendChild(footerSettingsBtn);

    primaryPane = createWorkbenchPane('primary', shell.primaryHost);
    companionPane = createWorkbenchPane('companion', shell.companionHost);

    organizer = mountSessionOrganizer({
      doc,
      layout: 'tree',
      treeHost: shell.sidebarBodyHost,
      dialogHost: container,
      identityHost: primaryPane.identityHost,
      triggerHost: primaryPane.historyTriggerHost,
      labels: {
        dialogTitle: 'Sessions',
        historyButton: 'Sessions',
        openInSplit: 'Open in Extra Side Chat',
        hideGroup: 'Hide from list',
      },
      onOpen: () => {
        void queryWorkbenchSessions();
        if (showArchived) void loadArchivedIfNeeded();
        void refreshNativeSessions();
      },
      onSelect: (id) => {
        const dialogEl = container.querySelector('dialog.aui-organizer');
        const fromCompanionDialog =
          dialogTargetPane === 'companion' && Boolean(dialogEl?.hasAttribute('open'));
        dialogTargetPane = 'primary';
        if (fromCompanionDialog && companionPane) {
          companionPane.openSession(id);
        } else {
          primaryPane?.openSession(id);
        }
      },
      onOpenInSplit: (id) => {
        openSessionInCompanionSplit(id);
      },
      onCopySessionId: (_id, _copiedValue, copied) => {
        if (!copied) {
          showError('Could not copy session ID.');
        }
      },
      onSearchChange: (q) => {
        searchQuery = q;
        clearTimeout(searchDebounceTimer);
        if (!q.trim()) {
          void queryWorkbenchSessions();
        } else {
          searchDebounceTimer = setTimeout(() => {
            void queryWorkbenchSessions();
          }, 120);
        }
      },
      onToggleFilter: (nextActive) => {
        includeSubagents = nextActive;
        void queryWorkbenchSessions();
      },
      onToggleShowArchived: (show) => {
        showArchived = show;
        if (show) void loadArchivedIfNeeded();
      },
      onAddWorkspace: (triggerBtn) => {
        openDirectoryModal(
          primaryPane?.getCurrentCwd() ?? snapshot?.defaultWorkspaceCwd,
          triggerBtn,
          (pickedPath) => {
            primaryPane?.openOrReuseDraft(pickedPath);
            primaryPane?.panel.focusComposer();
          },
        );
      },
      onNewInGroup: (groupCwd) => {
        primaryPane?.openOrReuseDraft(groupCwd);
        primaryPane?.panel.focusComposer();
      },
      onHideGroup: async (groupCwd) => {
        const res = await app.callActionTool('app_remove_workspace', { path: groupCwd });
        if (res.isError) {
          throw new Error(res.content?.[0]?.text ?? 'Could not hide workspace.');
        }
        await refreshWorkbenchState();
      },
      onLoadMoreGroup: async (groupCwd) => {
        const grp = workspaceGroups.find((g) => g.cwd === groupCwd);
        if (!grp?.nextCursor) return;
        const expectedQueryGen = queryGeneration;
        const expectedDaemonId = activeDaemonInstanceId;
        const trimmedSearch = searchQuery.trim();
        const res = await app.callActionTool('app_query_workbench_sessions', {
          cwd: groupCwd,
          cursor: grp.nextCursor,
          includeSubagents,
          ...(trimmedSearch ? { searchQuery: trimmedSearch } : {}),
        });
        if (res.isError) {
          throw new Error(res.content?.[0]?.text ?? 'Could not load more sessions.');
        }
        const page = res.structuredContent as unknown as QueryWorkbenchSessionsResult | undefined;
        if (!page || closed || expectedQueryGen !== queryGeneration) return;
        if (
          expectedDaemonId &&
          page.daemonInstanceId &&
          page.daemonInstanceId !== expectedDaemonId
        ) {
          return;
        }
        if (!acceptDaemonRevision(page.daemonInstanceId, page.stateRevision)) {
          return;
        }
        const incomingGrp = page.workspaceGroups.find((g) => g.cwd === groupCwd);
        if (incomingGrp) {
          workspaceGroups = workspaceGroups.map((existing) => {
            if (existing.cwd !== groupCwd) return existing;
            const seen = new Set(existing.sessions.map((s) => s.sessionId));
            const appended = incomingGrp.sessions.filter((s) => !seen.has(s.sessionId));
            return {
              ...incomingGrp,
              sessions: [...existing.sessions, ...appended],
            };
          });
          syncWorkbenchOrganizer();
        }
      },
      onRename: async (id, nextTitle) => {
        const res = await app.callActionTool('app_update_session_metadata', {
          sessionId: id,
          patch: { title: nextTitle },
        });
        if (res.isError) throw new Error(res.content?.[0]?.text ?? 'Rename failed.');
        const updated = res.structuredContent?.session as SessionSummary | undefined;
        if (updated) upsertSessionInWorkbenchState(updated);
      },
      onTogglePin: async (id, nextPinned) => {
        const res = await app.callActionTool('app_update_session_metadata', {
          sessionId: id,
          patch: { pinned: nextPinned },
        });
        if (res.isError) throw new Error(res.content?.[0]?.text ?? 'Pin update failed.');
        const updated = res.structuredContent?.session as SessionSummary | undefined;
        if (updated) upsertSessionInWorkbenchState(updated);
      },
      onToggleArchive: async (id, nextArchived) => {
        if (nextArchived) archivedLoaded = true;
        const res = await app.callActionTool('app_update_session_metadata', {
          sessionId: id,
          patch: { archived: nextArchived },
        });
        if (res.isError) throw new Error(res.content?.[0]?.text ?? 'Archive update failed.');
        const updated = res.structuredContent?.session as SessionSummary | undefined;
        if (updated) upsertSessionInWorkbenchState(updated);
      },
      onClose: async (id) => {
        const res = await app.callActionTool('app_session_action', {
          sessionId: id,
          action: 'close',
        });
        if (res.isError) throw new Error(res.content?.[0]?.text ?? 'Close failed.');
        const updated = res.structuredContent as unknown as SessionSummary | undefined;
        if (updated?.sessionId) upsertSessionInWorkbenchState(updated);
      },
      onDelete: async (id) => {
        const res = await app.callActionTool('app_delete_session', { sessionId: id });
        if (res.isError) throw new Error(res.content?.[0]?.text ?? 'Delete failed.');
        const deleted = res.structuredContent as
          | { readonly stateRevision?: number; readonly daemonInstanceId?: string }
          | undefined;
        if (typeof deleted?.stateRevision === 'number') {
          acceptDaemonRevision(deleted.daemonInstanceId, deleted.stateRevision);
        }
        removeSessionFromWorkbenchState(id);
      },
      onLoadNativeSessions: () => refreshNativeSessions(false),
      onLoadMoreNativeSessions: () => refreshNativeSessions(true),
      onToggleIncludeDeletedNative: async (includeDeleted) => {
        includeDeletedNative = includeDeleted;
        await refreshNativeSessions(false);
      },
      onImportNative: async (nativeRow) => {
        const cwd =
          nativeRow.cwd ||
          primaryPane?.getCurrentCwd() ||
          snapshot?.defaultWorkspaceCwd ||
          '/';
        const res = await app.callActionTool('app_import_native_session', {
          role: 'side_chat',
          agent: nativeRow.agentId,
          nativeSessionId: nativeRow.nativeSessionId,
          cwd,
          ...(nativeRow.title ? { title: nativeRow.title } : {}),
          ...(includeDeletedNative ? { includeDeleted: true } : {}),
        });
        if (res.isError) {
          throw new Error(res.content?.[0]?.text ?? 'Import failed.');
        }
        const imported = res.structuredContent?.session as SessionSummary | undefined;
        if (imported) {
          upsertSessionInWorkbenchState(imported);
          primaryPane?.openSession(imported.sessionId);
          await refreshNativeSessions();
        }
      },
      onReportError: showError,
    });

    const initialLayout = shell.getLayout();
    primaryPane.syncHeaderVisibility(initialLayout);
    companionPane.syncHeaderVisibility(initialLayout);
  }

  function syncWorkbenchOrganizer() {
    if (!organizer || !primaryPane || !shell) return;
    const layout = shell.getLayout();
    const activeSid = primaryPane.bridge.getActiveSessionId();
    const activeSummary = primaryPane.bridge.getActiveSummary();
    const isDraft = primaryPane.bridge.isShowingDraft();
    const rawGroupCwd = isDraft
      ? primaryPane.getCurrentCwd()
      : (activeSummary?.cwd ?? primaryPane.getCurrentCwd());
    const activeGroupKey = isFallbackRootCwd(rawGroupCwd) ? '' : rawGroupCwd;
    const activeTitle = isDraft ? 'New session' : activeSummary?.title;

    organizer.update(
      buildWorkbenchOrganizerData({
        activeSessionId: activeSid,
        ...(activeGroupKey ? { activeGroupKey } : {}),
        activeTitle,
        activeBadges:
          !isDraft && activeSummary?.role === 'subagent' ? ['Subagent'] : undefined,
        filterKey: `${includeSubagents ? 1 : 0}:${showArchived ? 1 : 0}:${searchQuery.trim()}`,
        searchQuery,
        readOnlyIdentity: isDraft || activeSummary?.role === 'subagent',
        hideTrigger: !layout.isNarrow && layout.sidebarOpen,
        allowOpenInSplit: !layout.isNarrow,
        workspaces: snapshot?.workspaces ?? [],
        workspaceGroups,
        archivedSessions,
        nativeSessions,
        ...(nativeScopeHint ? { nativeScopeHint } : {}),
        nativeHasMore: Boolean(nativeNextCursor),
        includeDeletedNative,
        activeAgentId:
          nativeScopeAgentId ??
          primaryPane.getActiveAgentId() ??
          snapshot?.activeAgentId,
        filterToggle: {
          label: 'Subagents',
          active: includeSubagents,
          defaultActive: true,
        },
      }),
    );
  }

  async function loadArchivedIfNeeded() {
    if (archivedLoaded || closed) return;
    const ok = await queryWorkbenchSessions(true);
    if (ok) {
      archivedLoaded = true;
    }
  }

  async function queryWorkbenchSessions(
    includeArchived = archivedLoaded || showArchived,
  ): Promise<boolean> {
    if (closed) return false;
    const gen = ++queryGeneration;
    const trimmedSearch = searchQuery.trim();
    const res = await app
      .callActionTool('app_query_workbench_sessions', {
        includeSubagents,
        includeArchived,
        ...(trimmedSearch ? { searchQuery: trimmedSearch } : {}),
      })
      .catch(() => undefined);
    if (!res || res.isError || closed || gen !== queryGeneration) return false;
    const page = res.structuredContent as unknown as QueryWorkbenchSessionsResult | undefined;
    if (!page || !acceptDaemonRevision(page.daemonInstanceId, page.stateRevision)) {
      return false;
    }
    workspaceGroups = [...page.workspaceGroups];
    if (page.archivedSessions) {
      archivedSessions = [...page.archivedSessions];
      if (includeArchived) archivedLoaded = true;
    }
    syncWorkbenchOrganizer();
    return true;
  }

  function resolveNativeDiscoveryAgent(): string | undefined {
    const activePaneAgent = primaryPane?.getActiveAgentId();
    if (activePaneAgent && activePaneAgent !== 'codex') {
      return activePaneAgent;
    }
    const prefAgent = snapshot?.preferences.global.effectiveDefaultAgent;
    if (prefAgent && prefAgent !== 'codex') {
      return prefAgent;
    }
    const availableAcp = snapshot?.agents.find((t) => t.driver === 'acp' && t.available);
    if (availableAcp) return availableAcp.id;
    return snapshot?.agents.find((t) => t.driver === 'acp')?.id;
  }

  async function refreshNativeSessions(append = false) {
    if (closed || !snapshot) return;
    const agent = resolveNativeDiscoveryAgent();
    const cwd = primaryPane?.getCurrentCwd() || snapshot.defaultWorkspaceCwd;
    const cwdLabel = cwd
      ? (distinguishingPathSuffixes([{ id: cwd, path: cwd }])[0]?.name ?? cwd)
      : 'all workspaces';
    if (!agent) {
      nativeSessions = [];
      nativeNextCursor = undefined;
      nativeScopeAgentId = undefined;
      nativeScopeHint = `No ACP CLI targets available · ${cwdLabel}`;
      syncWorkbenchOrganizer();
      return;
    }
    const agentLabel =
      snapshot.agents.find((t) => t.id === agent)?.label ?? agent;
    nativeScopeAgentId = agent;
    nativeScopeHint = `${agentLabel} · ${cwdLabel}`;

    const cursor = append ? nativeNextCursor : undefined;
    if (append && !cursor) return;
    const gen = ++nativeQueryGeneration;
    const res = await app
      .callActionTool('app_list_native_sessions', {
        agent,
        ...(cwd ? { cwd } : {}),
        ...(cursor ? { cursor } : {}),
        ...(includeDeletedNative ? { includeDeleted: true } : {}),
      })
      .catch(() => undefined);
    if (!res || res.isError || closed || gen !== nativeQueryGeneration) return;
    const page = res.structuredContent as unknown as NativeSessionListPage | undefined;
    if (page && Array.isArray(page.sessions)) {
      nativeNextCursor = page.nextCursor;
      if (append) {
        const seen = new Set(nativeSessions.map((n) => n.nativeSessionId));
        nativeSessions = [
          ...nativeSessions,
          ...page.sessions.filter((n) => !seen.has(n.nativeSessionId)),
        ];
      } else {
        nativeSessions = [...page.sessions];
      }
      syncWorkbenchOrganizer();
    }
  }

  function openDirectoryModal(
    initialPath: string | undefined,
    opener: HTMLElement | null,
    onChosen: (selectedPath: string) => void,
  ) {
    let pickerCallback = onChosen;
    if (!directoryPicker) {
      directoryPicker = mountDirectoryPicker({
        doc,
        dialogHost: container,
        listDirectory: async ({ path, showHidden }) => {
          const res = await app.callActionTool('app_list_directory', {
            ...(path ? { path } : {}),
            ...(showHidden !== undefined ? { showHidden } : {}),
          });
          if (res.isError) {
            throw new Error(res.content?.[0]?.text ?? 'Could not list directory.');
          }
          const raw = res.structuredContent as unknown as ListHostDirectoryResult;
          return {
            currentPath: raw.path,
            ...(raw.parentPath ? { parentPath: raw.parentPath } : {}),
            breadcrumbs: raw.crumbs,
            entries: raw.entries.map((e) => ({
              name: e.name,
              path: e.path,
              isHidden: e.hidden,
            })),
            truncated: raw.truncated,
          };
        },
        createDirectory: async ({ parentPath, name }) => {
          const res = await app.callActionTool('app_create_directory', {
            parentPath,
            name,
          });
          if (res.isError) {
            throw new Error(res.content?.[0]?.text ?? 'Could not create folder.');
          }
          return res.structuredContent as { readonly path: string; readonly name: string };
        },
        onPick: async (chosenPath) => {
          const regRes = await app.callActionTool('app_register_workspace', {
            path: chosenPath,
          });
          if (regRes.isError) {
            throw new Error(regRes.content?.[0]?.text ?? 'Could not register workspace.');
          }
          await refreshWorkbenchState(chosenPath);
          activeDirectoryPickCallback?.(chosenPath);
        },
      });
    }
    activeDirectoryPickCallback = (p) => pickerCallback(p);
    directoryPicker.open(initialPath, opener);
  }
  let activeDirectoryPickCallback: ((selectedPath: string) => void) | undefined;

  function buildScopeSettingsView(scopeView: ScopePreferencesView): SettingsScopeData {
    const agentId = scopeView.effectiveDefaultAgent;
    const activeDriver = agentId === 'codex' ? 'codex' : 'acp';
    const cat = lookupCatalog(agentId, snapshot?.defaultWorkspaceCwd);

    return {
      agentId,
      agentOverridden: scopeView.agentOverridden,
      ...(scopeView.defaultModel ? { modelId: scopeView.defaultModel } : {}),
      modelOverridden: scopeView.modelOverridden,
      ...(scopeView.defaultEffort ? { effortId: scopeView.defaultEffort } : {}),
      effortOverridden: scopeView.effortOverridden,
      supportsModelSelection: cat ? cat.supportsModelSelection !== false : true,
      supportsEffortSelection: cat ? Boolean(cat.supportsEffortSelection) : true,
      models: (cat?.models ?? []).map((m) => ({
        id: m.id,
        label: m.label || m.id,
        ...(m.description ? { description: m.description } : {}),
        ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
        efforts: m.efforts.map((e) => ({
          id: e.id,
          label: e.label || e.id,
          ...(e.description ? { description: e.description } : {}),
        })),
      })),
      ...(cat?.standaloneEfforts
        ? {
            standaloneEfforts: cat.standaloneEfforts.map((e) => ({
              id: e.id,
              label: e.label || e.id,
              ...(e.description ? { description: e.description } : {}),
            })),
          }
        : {}),
      permissionTier: scopeView.defaultPermissionTier,
      permissionTierOverridden: scopeView.permissionTierOverridden,
      permissionChoices: PERMISSION_TIERS.map((tier) => ({
        id: tier,
        label: formatTierTitle(tier, activeDriver, agentId),
        description: formatTierDescription(tier, activeDriver, agentId),
      })),
      ...(scopeView.workspaceNarrowedPermissionTier
        ? { workspaceNarrowedTo: scopeView.workspaceNarrowedPermissionTier }
        : {}),
    };
  }

  function buildSettingsDialogData(): SettingsDialogData | undefined {
    if (!snapshot) return undefined;
    const globalAgentId =
      optimisticDefaultAgent ?? snapshot.preferences.global.effectiveDefaultAgent;
    const activeDriver = globalAgentId === 'codex' ? 'codex' : 'acp';
    return {
      agents: snapshot.agents.map((t) => ({
        id: t.id,
        label: `${t.label || t.id}${t.available ? '' : ' (unavailable)'}`,
        ...(t.notes ? { description: t.notes } : {}),
      })),
      permissionChoices: PERMISSION_TIERS.map((tier) => ({
        id: tier,
        label: formatTierTitle(tier, activeDriver, globalAgentId),
        description: formatTierDescription(tier, activeDriver, globalAgentId),
      })),
      globalAgentId,
      subagent: buildScopeSettingsView(snapshot.preferences.subagent),
      general: {
        retainTranscripts: snapshot.preferences.general.retainTranscripts,
        codexRuntime: snapshot.preferences.general.codexRuntime,
        acpRuntime: snapshot.preferences.general.acpRuntime,
        runtimeChoices: RUNTIME_PREFERENCES.map((r) => ({ id: r, label: r })),
        configPath: snapshot.globalConfigPath,
        ...(snapshot.configError ? { configError: snapshot.configError } : {}),
      },
    };
  }

  function syncSettingsDialog() {
    if (!settingsDialog) return;
    const data = buildSettingsDialogData();
    if (data) settingsDialog.update(data);
  }

  function openSettingsModal(
    initialSection: 'general' | 'agent' = 'general',
    opener?: HTMLElement | null,
  ) {
    const data = buildSettingsDialogData();
    if (!data) return;
    if (snapshot) {
      void ensureAgentCatalogProbed(
        snapshot.preferences.subagent.effectiveDefaultAgent,
        snapshot.defaultWorkspaceCwd,
      );
    }
    if (!settingsDialog) {
      settingsDialog = mountSettingsDialog({
        doc,
        dialogHost: container,
        initialSection,
        initialData: data,
        onInspectAgentCatalog: (_scope, agentId) => {
          const existing = lookupCatalog(agentId, snapshot?.defaultWorkspaceCwd);
          if (isCatalogPopulated(existing)) {
            return undefined;
          }
          return ensureAgentCatalogProbed(agentId, snapshot?.defaultWorkspaceCwd, true).then(
            () => undefined,
          );
        },
        onChangeScope: async (change) => {
          const curScopeView = snapshot!.preferences.subagent;
          const targetAgent =
            (typeof change.agentId === 'string' ? change.agentId : undefined) ??
            curScopeView.effectiveDefaultAgent;

          const scopePatch: Record<string, unknown> = {};
          let acpTargetPatch: Record<string, unknown> | undefined;

          if (change.agentId !== undefined) {
            scopePatch.defaultAgent = change.agentId;
            if (change.agentId === null) {
              scopePatch.acp = { defaultTarget: null };
            }
          }
          if (change.permissionTier !== undefined) {
            scopePatch.defaultPermissionTier = change.permissionTier;
            if (change.permissionTier === null && targetAgent !== 'codex') {
              acpTargetPatch = { defaultPermissionTier: null };
            }
          }
          if (change.modelId !== undefined || change.effortId !== undefined) {
            if (targetAgent === 'codex') {
              scopePatch.codex = {
                ...(change.modelId !== undefined ? { defaultModel: change.modelId } : {}),
                ...(change.effortId !== undefined ? { defaultEffort: change.effortId } : {}),
              };
            } else {
              acpTargetPatch = {
                ...(acpTargetPatch ?? {}),
                ...(change.modelId !== undefined ? { defaultModel: change.modelId } : {}),
                ...(change.effortId !== undefined ? { defaultEffort: change.effortId } : {}),
              };
            }
          }
          if (acpTargetPatch) {
            scopePatch.acp = {
              ...((scopePatch.acp as Record<string, unknown> | undefined) ?? {}),
              targetDefaults: {
                [targetAgent]: acpTargetPatch,
              },
            };
          }

          await saveGlobalPreferencesPatch(
            { subagent: scopePatch } as GlobalPreferencesPatch,
            targetAgent,
          );
        },
        onChangeGeneral: async (change) => {
          const patch: Record<string, unknown> = {};
          if (change.retainTranscripts !== undefined) {
            patch.retainTranscripts = change.retainTranscripts;
          }
          if (change.codexRuntime !== undefined) {
            patch.codex = { runtime: change.codexRuntime as RuntimePreference };
          }
          if (change.acpRuntime !== undefined) {
            patch.acp = { runtime: change.acpRuntime as RuntimePreference };
          }
          await saveGlobalPreferencesPatch(patch as GlobalPreferencesPatch);
        },
        onOpenConfigFile: () => {
          if (snapshot?.globalConfigFileUri) {
            void app.openAuxFilePane(snapshot.globalConfigFileUri);
          }
        },
      });
    } else {
      settingsDialog.update(data);
    }
    settingsDialog.open(initialSection, opener);
  }

  async function saveGlobalPreferencesPatch(
    patch: GlobalPreferencesPatch,
    agentId?: string,
    cwdOverride?: string,
    seqOverride?: number,
  ) {
    const seq = seqOverride ?? ++choiceSaveSeq;
    const cwd = cwdOverride || primaryPane?.getCurrentCwd() || snapshot?.defaultWorkspaceCwd;
    try {
      const res = await app.callActionTool('app_set_global_preferences', {
        patch,
        ...(agentId ? { agentId } : {}),
        ...(cwd ? { cwd } : {}),
        includeSubagents,
      });
      if (res.isError) {
        throw new Error(res.content?.[0]?.text ?? 'Could not save preferences.');
      }
      const nextSnap = res.structuredContent as unknown as WorkbenchPanelSnapshot | undefined;
      if (nextSnap && nextSnap.scopeMode === 'workbench') {
        if (seq === choiceSaveSeq) {
          settledChoiceSaveSeq = seq;
          optimisticDefaultAgent = undefined;
          optimisticPermissionTier = undefined;
          optimisticAgentChoices.clear();
          workspaceEffectiveByCwd.clear();
        }
        applyWorkbenchSnapshot(nextSnap, true);
      } else if (seq === choiceSaveSeq) {
        settledChoiceSaveSeq = seq;
      }
    } catch (e) {
      if (seq === choiceSaveSeq) {
        settledChoiceSaveSeq = seq;
      }
      throw e;
    }
  }

  async function refreshWorkbenchState(cwdOverride?: string) {
    if (closed) return;
    const cwd = cwdOverride ?? primaryPane?.getCurrentCwd() ?? snapshot?.defaultWorkspaceCwd;
    const res = await app
      .callActionTool('app_get_workbench_state', {
        ...(cwd ? { cwd } : {}),
        includeSubagents,
      })
      .catch(() => undefined);
    if (!res || res.isError || closed) return;
    const nextSnap = res.structuredContent as unknown as WorkbenchPanelSnapshot | undefined;
    if (nextSnap && nextSnap.scopeMode === 'workbench') {
      applyWorkbenchSnapshot(nextSnap, true);
    }
  }

  function applyWorkbenchSnapshot(
    nextSnap: WorkbenchPanelSnapshot,
    preserveActiveSelection = false,
  ) {
    if (closed) return;
    if (!acceptDaemonRevision(nextSnap.daemonInstanceId, nextSnap.stateRevision)) {
      return;
    }

    activeViewClass = 'workbench';
    container.dataset.viewClass = 'workbench';
    snapshot = nextSnap;
    entrypoint = nextSnap.entrypoint;
    syncKnownAgentDefaultsFromSnapshot(nextSnap);
    if (nextSnap.defaultWorkspaceCwd) {
      workspaceEffectiveByCwd.set(nextSnap.defaultWorkspaceCwd, nextSnap.effectiveGlobal);
    }
    recordCatalog(
      nextSnap.catalog,
      nextSnap.catalog.targetId,
      nextSnap.defaultWorkspaceCwd,
    );
    workspaceGroups = [...nextSnap.workspaceGroups];

    ensureWorkbenchMounted();
    if (!primaryPane || !companionPane) return;

    const allKnown = [
      ...workspaceGroups.flatMap((g) => g.sessions),
      ...archivedSessions,
    ];
    primaryPane.bridge.upsertSessions(allKnown, (s) => resolveChoiceContextForSummary(s));
    if (shell?.getLayout().companionOpen || companionPane.bridge.getActiveSessionId()) {
      companionPane.bridge.upsertSessions(allKnown, (s) => resolveChoiceContextForSummary(s));
    }

    const hasActiveSelection =
      preserveActiveSelection &&
      (Boolean(primaryPane.bridge.getActiveSessionId()) || primaryPane.bridge.isShowingDraft());

    if (!hasActiveSelection) {
      if (nextSnap.focusedSessionId && findKnownSession(nextSnap.focusedSessionId)) {
        primaryPane.openSession(nextSnap.focusedSessionId);
      } else {
        const initialCwd =
          nextSnap.defaultWorkspaceCwd ??
          nextSnap.workspaces.find((w) => !w.hidden)?.path ??
          nextSnap.workspaceGroups[0]?.cwd ??
          '/';
        const initialSeed =
          nextSnap.entrypoint === 'aux_pane' &&
          (!nextSnap.defaultWorkspaceCwd || initialCwd === nextSnap.defaultWorkspaceCwd)
            ? (nextSnap.mainContextPreview ?? null)
            : null;
        primaryPane.openOrReuseDraft(initialCwd, initialSeed);
      }
    } else {
      primaryPane.syncWorkspaceItems();
      primaryPane.refreshChoiceOptions();
    }

    if (shell?.getLayout().companionOpen || companionPane.bridge.getActiveSessionId()) {
      companionPane.syncWorkspaceItems();
      companionPane.refreshChoiceOptions();
    }
    syncWorkbenchOrganizer();
    syncSettingsDialog();

    void ensureAgentCatalogProbed(
      primaryPane.getActiveAgentId() ?? nextSnap.preferences.global.effectiveDefaultAgent,
      primaryPane.getCurrentCwd() || nextSnap.defaultWorkspaceCwd,
    );
  }

  async function activateWorkbenchWithTicket(
    launchTicket: string,
    preserveActiveSelection = false,
  ) {
    const epoch = ++activationEpoch;
    await connectedPromise;
    if (closed || epoch !== activationEpoch) return;
    const actRes = await app.activateView(launchTicket);
    if (closed || epoch !== activationEpoch) return;
    if (actRes.isError) {
      throw new Error(actRes.content?.[0]?.text ?? 'Failed to activate Extra Harness workbench.');
    }
    hasActivatedOnce = true;
    needsSilentReconnect = false;
    const sc = actRes.structuredContent;
    const snap = sc?.snapshot as WorkbenchPanelSnapshot | undefined;
    if (snap && snap.scopeMode === 'workbench') {
      applyWorkbenchSnapshot(snap, preserveActiveSelection);
    }
  }

  function resumePolling() {
    if (activeViewClass === 'viewer') {
      viewerPollStopped = false;
      viewerPollErrors = 0;
      void pollViewer();
    } else {
      primaryPane?.resumePolling();
      companionPane?.resumePolling();
    }
  }

  function onVisibilityChange() {
    if (!doc.hidden) {
      retryBanner.hidden = true;
      syncBannersVisibility();
      if (hasActivatedOnce && (needsSilentReconnect || !app.hasActiveLease())) {
        void silentReconnectLease();
        return;
      }
      resumePolling();
      if (activeViewClass === 'workbench' && app.hasActiveLease()) {
        void queryWorkbenchSessions();
      }
    }
  }

  function destroy() {
    closed = true;
    clearTimeout(viewerPollTimer);
    clearTimeout(searchDebounceTimer);
    doc.removeEventListener('visibilitychange', onVisibilityChange);
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', destroy);
    }
    infoBanner?.destroy();
    settingsDialog?.destroy();
    directoryPicker?.destroy();
    organizer?.destroy();
    primaryPane?.destroy();
    companionPane?.destroy();
    shell?.destroy();
    viewerPanel?.destroy();
    viewerBridge?.destroy();
    app.dispose();
  }

  app.reconnectLease = () => silentReconnectLease();
  app.onleaseexpired = () => {
    void silentReconnectLease();
  };

  let pendingViewerInput:
    | { readonly uri?: string; readonly sessionId?: string }
    | undefined;

  app.ontoolinput = ({ arguments: args = {} }) => {
    if (typeof args.uri === 'string' || typeof args.sessionId === 'string') {
      pendingViewerInput = {
        ...(typeof args.uri === 'string' ? { uri: args.uri } : {}),
        ...(typeof args.sessionId === 'string' ? { sessionId: args.sessionId } : {}),
      };
    }
  };

  app.ontoolresult = (res) => {
    const data = res.structuredContent as Record<string, unknown> | undefined;
    if (!data) return;

    if (data.mode === 'boot' && typeof data.launchTicket === 'string') {
      pendingViewerInput = undefined;
      void activateWorkbenchWithTicket(data.launchTicket, false).catch((e) => {
        const msg = errMsg(e);
        if (msg.includes('UI_TICKET_INVALID')) {
          void silentReconnectLease();
          return;
        }
        showError(msg);
      });
      return;
    }

    if (data.mode === 'transcript_boot' && typeof data.launchTicket === 'string') {
      const rawUri =
        (typeof data.uri === 'string' ? data.uri : undefined) ?? pendingViewerInput?.uri;
      const explicitSid =
        (typeof data.sessionId === 'string' ? data.sessionId : undefined) ??
        pendingViewerInput?.sessionId ??
        extractSessionIdFromRoutingMetadata(app.getHostContext());
      pendingViewerInput = undefined;
      viewerUri = rawUri;
      viewerBoundSessionId = explicitSid;
      void activateViewerWithTicket(data.launchTicket, rawUri, explicitSid).catch((e) => {
        const msg = errMsg(e);
        if (msg.includes('UI_TICKET_INVALID')) {
          void silentReconnectLease();
          return;
        }
        showError(msg);
      });
      return;
    }

    // Direct WorkbenchPanelSnapshot injection for unit/integration tests
    if (data.scopeMode === 'workbench') {
      applyWorkbenchSnapshot(data as unknown as WorkbenchPanelSnapshot, false);
    }
  };

  doc.addEventListener('visibilitychange', onVisibilityChange);
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', destroy, { once: true });
  }
  connectedPromise = app
    .connect()
    .then(() => {
      appConnected = true;
      void appConnected;
    })
    .catch(() => {});

  return { destroy };
}

const mount = typeof document !== 'undefined' ? document.getElementById('app') : null;
if (mount) PanelApp(mount);

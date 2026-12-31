import { getActiveElementInScope, getOverlayRoot } from '@pretty-aui/core/dom';
import { formatComposerReferenceToken } from '@pretty-aui/session/composer';
import {
  extractSessionIdFromRoutingMetadata,
  parseRoutingStubInfo,
  parseSessionIdFromStubOrUri,
  PERMISSION_TIERS,
  RUNTIME_PREFERENCES,
  type ContextSeedCommit,
  type ContextSeedPreview,
  type DeleteWorkspaceEntryResult,
  type GlobalPreferencesPatch,
  type ListHostDirectoryResult,
  type ListSlashItemsResult,
  type ListWorkspaceDirectoryResult,
  type NativeSessionListPage,
  type NativeSessionSummary,
  type PermissionTier,
  type PinnedFileRecord,
  type QueryWorkbenchSessionsResult,
  type ReadTranscriptResult,
  type ReadWorkspaceFileResult,
  type RenameWorkspaceEntryResult,
  type RevealWorkspaceEntryResult,
  type RuntimePreference,
  type ScopePreferencesView,
  type SearchWorkspaceFilesResult,
  type SearchWorkspaceTextResult,
  type SessionRole,
  type SessionSummary,
  type TargetModelCatalog,
  type WorkbenchEntrypoint,
  type WorkbenchPanelSnapshot,
  type WorkbenchWorkspaceGroup,
  type WriteWorkspaceFileResult,
} from '@hagency/extra-core/browser';
import {
  buildWorkbenchOrganizerData,
  createPanelConversationBridge,
  type ChoiceContextInput,
  type ChoiceSelectionView,
  type DraftExplicitOverrides,
  type PanelConversationBridge,
} from './harness-conversation-bridge.js';
import { createMenu, type MountedMenu } from './ui/menu.js';
import { describeHostSurface, type McpAppClient } from './mcp-app-client.js';
import {
  claimAndSendWakeNotice,
  classifyFileReadMode,
  computeNextPollDelayMs,
  createWakeBanner,
  decodeBase64ToUint8Array,
  el,
  errMsg,
  formatSideChatModelContextPayload,
  formatTierDescription,
  formatTierTitle,
  makeCanonicalFileTabId,
  mkBanner,
  normalizeClientRelativePath,
  normalizeClientWorkspaceKey,
  parseWorkspaceFileError,
  resolveMarkdownWorkspaceLink,
  resolvePollWaitMs,
} from './panel-helpers.js';
import type {
  ComposerPopupItem,
  ComposerPopupTriggerMeta,
} from './ui/composer.js';
import { createBanner, type MountedBanner } from './ui/banner.js';
import { copyTextWithFallback, createButton } from './ui/button.js';
import {
  mountCompanionDock,
  mountCompanionGuide,
  type MountedCompanionDock,
  type MountedCompanionGuide,
} from './ui/companion-dock.js';
import {
  mountDirectoryPicker,
  type MountedDirectoryPicker,
} from './ui/directory-picker.js';
import {
  computeDisambiguatedFileDescriptions,
  createWorkspaceFileTreeController,
  getTreeParentRelativePath,
  joinWorkspaceAbsolutePath,
  type DisambiguatableFileEntry,
  type FileTreeEntryKind,
  type WorkspaceFileTreeController,
  type WorkspaceSearchPreferences,
} from './ui/file-tree-controller.js';
import {
  mountFileNavigator,
  mountFilesPage,
  openFileBreadcrumbPicker,
  type FileTreeDeleteOptions,
  type FileTreeMutationCallbacks,
  type MountedFileNavigator,
  type MountedFilesPage,
} from './ui/file-tree.js';
import {
  mountFileViewer,
  type FileViewerDocument,
  type FileViewerSelectionContext,
  type MountedFileViewer,
} from './ui/file-viewer.js';
import { classifyFileIcon, createIcon, setButtonIcon } from './ui/icons.js';
import type { MenuEntryDescriptor } from './ui/menu.js';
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

interface SidebarSelection {
  current: string;
  available: string[];
}

interface SidebarBoot {
  ticket: string;
  selection: SidebarSelection;
  snapshot: WorkbenchPanelSnapshot;
}

function environmentLabel(id: string) {
  return id === 'local' ? 'Windows Local' : 'WSL: ' + id.slice(4);
}

export interface PanelAppOptions {
  readonly viewClass?: 'workbench' | 'viewer';
  /** Hide the side-chat "Attach to main chat" action when the host has its own context handoff contract. */
  readonly hideAttachToMainChat?: boolean;
  /** Optional per-frame memory for hosts that remount a panel on session changes. */
  readonly draftCache?: { readonly scope: string; readonly texts: Map<string, string> };
}

export interface MountedPanelApp {
  destroy(): void;
  setExternalHidden?(hidden: boolean): void;
  hasDirtyFiles?(): boolean;
}

export function PanelApp(
  container: HTMLElement,
  app: McpAppClient,
  options: PanelAppOptions = {},
): MountedPanelApp {
  let externalHidden = false;
  let current = mountPanel(container, app, options, replace, undefined, externalHidden);
  function replace(next: McpAppClient, boot: SidebarBoot) {
    current.destroy();
    current = mountPanel(container, next, options, replace, boot, externalHidden);
  }
  return {
    destroy: () => current.destroy(),
    setExternalHidden: (hidden: boolean) => {
      externalHidden = hidden;
      current.setExternalHidden(hidden);
    },
    hasDirtyFiles: () => current.hasDirtyFiles(),
  };
}

function mountPanel(
  container: HTMLElement,
  app: McpAppClient,
  options: PanelAppOptions,
  replace: (next: McpAppClient, boot: SidebarBoot) => void,
  initial?: SidebarBoot,
  initialExternalHidden = false,
) {
  const doc = container.ownerDocument;
  const activeElementInScope = () => getActiveElementInScope(container);
  const { codexHost, threadPanel } = describeHostSurface(doc);
  let externalHidden = initialExternalHidden;
  const isSurfaceHidden = () => doc.hidden || externalHidden;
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
  let pinnedSessions: SessionSummary[] = [];
  let pinnedFiles: PinnedFileRecord[] = [];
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
      invalidateSlashItemsCache();
      sessionCommandsRevisionSeen.clear();
      referenceSearchCache.clear();
      lastOrganizerSignature = '';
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
  const GUIDE_TAB_ID = 'guide';
  const SIDE_CHAT_TAB_ID = 'side-chat';
  const FILES_TAB_ID = 'files';
  const MAX_MOUNTED_CLEAN_VIEWERS = 6;
  const INITIAL_FILE_READ_BYTES = 131_072;
  const MAX_EDITABLE_FILE_BYTES = 1_048_576;

  interface OpenFileTabRecord {
    tabId: string;
    workspaceCwd: string;
    /** Current navigation route for breadcrumbs, copy and relative links. */
    relativePath: string;
    /** Editor identity for tabs, pins and saves. External previews keep their logical route. */
    targetRelativePath: string;
    readOnly: boolean;
    readonly hostEl: HTMLDivElement;
    viewer: MountedFileViewer;
    loadGeneration: number;
    lastAccessedAt: number;
    needsInitialLoad?: boolean;
    pendingRevealLine?: number;
    lineTarget?: 'editor' | 'raw' | 'reload' | 'source';
    pendingScrollHeading?: string;
  }

  interface SessionDockState {
    companionOpen: boolean;
    companionFullscreen: boolean;
    hasExplicitOpenPreference: boolean;
    userExplicitlyClosedDock: boolean;
    tabOrder: string[];
    activeTabId: string | null;
    guideWorkspaceCwd?: string;
    filesWorkspaceCwd: string | null;
    inlineNavigatorOpen: boolean;
    inlineNavigatorWorkspaceCwd: string | null;
    sideChatSessionId: string | null;
    sideChatDraftCwd: string | null;
  }

  let shell: MountedWorkbenchShell | undefined;
  let companionDock: MountedCompanionDock | undefined;
  let guideParkHost: HTMLDivElement | undefined;
  let companionGuide: MountedCompanionGuide | undefined;
  let guideWorkspace: MountedWorkspacePicker | undefined;
  let companionParkHost: HTMLDivElement | undefined;
  let filesParkHost: HTMLDivElement | undefined;
  let fileTabsParkHost: HTMLDivElement | undefined;
  let filesPage: MountedFilesPage | undefined;
  let filesPageWorkspacePicker: MountedWorkspacePicker | undefined;
  let activeFilesWorkspaceCwd: string | null = null;
  const fileControllersByWsKey = new Map<string, WorkspaceFileTreeController>();
  const partialSearchNotes = new WeakMap<WorkspaceFileTreeController, string>();
  const limitLabels = {
    file: 'first 1 MiB per file', unreadable: 'unreadable entries',
    lines: 'match limit', entries: 'entry limit', bytes: 'scan size limit', time: 'time limit',
  };

  function searchLabels(currentWorkspace: () => string | undefined) {
    return {
      get partialSearch() {
        const cwd = currentWorkspace();
        const controller = cwd && fileControllersByWsKey.get(normalizeClientWorkspaceKey(cwd));
        const note = controller && partialSearchNotes.get(controller);
        return note ? 'Partial results · ' + note : 'Partial results';
      },
    };
  }
  let inlineNavigator: MountedFileNavigator | undefined;
  let inlineNavWorkspacePicker: MountedWorkspacePicker | undefined;
  let inlineNavigatorOpen = false;
  let inlineNavigatorWorkspaceCwd: string | null = null;
  const fileTabsById = new Map<string, OpenFileTabRecord>();
  const openPinnedFileTabIds = new Set<string>();
  const dockStateByContextKey = new Map<string, SessionDockState>();
  let activePrimaryContextKey: string | null = null;
  let companionBoundContextKey: string | null = null;
  let switchingDockContext = false;
  let fileTabAccessSeq = 0;
  let sideChatLastSessionId: string | undefined;
  let sideChatLastState: string | undefined;
  let sideChatUnreadAttention = false;
  let sideChatLastStatus: 'idle' | 'running' | 'requires_action' | 'attention' = 'idle';
  let cachedAuthWorkspacesSnapshot: WorkbenchPanelSnapshot | undefined;
  let cachedAuthWorkspacesGroups: readonly WorkbenchWorkspaceGroup[] | undefined;
  let cachedAuthWorkspacesPrimaryCwd: string | undefined;
  let cachedAuthWorkspacesCompanionCwd: string | undefined;
  let cachedAuthWorkspaces: readonly string[] = [];
  let userSelectedPrimaryWorkspace = false;
  let bootedAsFilesEntrypoint = false;
  let pendingWorkspace: MountedWorkspacePicker | undefined;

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
  let environments = initial?.selection;
  let sidebarTicket = initial?.ticket;
  let sidebarLaunch = Boolean(initial);
  let environmentMenu: MountedMenu | undefined;
  let switchingEnvironment = false;

  function showEnvironmentError(message: string, target: string) {
    if (closed) return;
    const banner = mkBanner('error', undefined, 'alert');
    banner.append(
      el('span', undefined, environmentLabel(target) + ' — ' + message),
      createButton({ label: 'Retry', onClick: () => void switchEnvironment(target) }),
    );
    if (target !== 'local' && !snapshot) {
      banner.append(createButton({ label: environmentLabel('local'), onClick: () => void switchEnvironment('local') }));
    }
    errorHost.replaceChildren(banner);
    errorHost.hidden = false;
    syncBannersVisibility();
  }

  async function switchEnvironment(target: string) {
    if (closed || switchingEnvironment || !sidebarTicket || !app.fork) return;
    if (target === environments?.current && snapshot) {
      clearError();
      await silentReconnectLease();
      return;
    }
    const dirtyTab = Array.from(fileTabsById.values()).find((tab) => tab.viewer.isDirty());
    if (dirtyTab) {
      if (shell && !shell.getLayout().companionOpen) {
        markCurrentDockOpenPreference(true, false);
        shell.setCompanionOpen(true);
      }
      mountFileRecordInDock(dirtyTab, true);
      syncCompanionDockVisibility();
      showError(`Save edits in "${dirtyTab.relativePath}" before switching environments.`);
      return;
    }
    if (
      primaryPane?.bridge.hasLockedSubmission() ||
      companionPane?.bridge.hasLockedSubmission()
    ) {
      showError('Wait for the active message submission to finish before switching environments.');
      return;
    }
    if (
      primaryPane?.bridge.hasUnsentContent() ||
      companionPane?.bridge.hasUnsentContent()
    ) {
      showError('Send or clear unsent drafts before switching environments.');
      return;
    }
    switchingEnvironment = true;
    mainEl.inert = true;
    mainEl.setAttribute('aria-busy', 'true');
    const next = app.fork();
    let switched = false;
    try {
      clearError();
      showNotice('Connecting to ' + environmentLabel(target) + '…', false, { persistent: true });
      await next.connect();
      const result = await next.activateView(sidebarTicket, undefined, {
        environment: target, rememberEnvironment: true,
      });
      if (closed) { next.dispose(); return; }
      const selection = result.structuredContent?.environments as SidebarSelection | undefined;
      const snap = result.structuredContent?.snapshot as WorkbenchPanelSnapshot | undefined;
      if (result.isError || selection?.current !== target || snap?.scopeMode !== 'workbench') {
        throw new Error(result.content?.[0]?.text ?? 'Could not connect to the workbench.');
      }
      switched = true;
      replace(next, { ticket: sidebarTicket, selection, snapshot: snap });
    } catch (error) {
      next.dispose();
      showEnvironmentError(errMsg(error), target);
    } finally {
      if (!switched && !closed) {
        infoBanner?.destroy();
        infoBanner = undefined;
        lastInfoText = '';
        noticeHost.hidden = true;
        syncBannersVisibility();
      }
      switchingEnvironment = false;
      mainEl.inert = false;
      mainEl.removeAttribute('aria-busy');
    }
  }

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
    if (environments && message.includes('WSL workbench disconnected')) {
      showEnvironmentError(message, environments.current);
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

  function showNotice(
    message: string,
    isError = false,
    noticeOpts?: { readonly persistent?: boolean },
  ) {
    if (closed) return;
    if (isError) {
      showError(message);
      return;
    }
    if (infoBanner?.element.isConnected && lastInfoText === message && !noticeOpts?.persistent) {
      infoBanner.timer?.reset();
      return;
    }
    infoBanner?.destroy();
    lastInfoText = message;
    infoBanner = createBanner({
      text: message,
      tone: 'info',
      dismissible: !noticeOpts?.persistent,
      durationMs: noticeOpts?.persistent ? 0 : 3600,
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
              ...(!codexHost && viewerUri ? { uri: viewerUri } : {}),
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
            const activeCwd = sidebarLaunch ? undefined : primaryPane?.getCurrentCwd() ?? snapshot?.defaultWorkspaceCwd;
            const bootRes = threadPanel && !activeCwd
              ? await app.callActionTool(bootedAsFilesEntrypoint ? 'open_files' : 'open_side_chat', {})
              : await app.callActionTool(codexHost ? 'open_workbench' : 'open_side_chat', {
              ...(codexHost ? { entrypoint: sidebarLaunch ? 'global' : 'thread' } : {}),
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
          if (!isSurfaceHidden()) {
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
    const pinnedHit = pinnedSessions.find((s) => s.sessionId === sessionId);
    if (pinnedHit) return pinnedHit;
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

    if (updated.pinned && !updated.archived && (includeSubagents || updated.role !== 'subagent')) {
      const idx = pinnedSessions.findIndex((s) => s.sessionId === updated.sessionId);
      pinnedSessions = (
        idx >= 0
          ? pinnedSessions.map((s, i) => (i === idx ? updated : s))
          : [updated, ...pinnedSessions]
      ).sort((a, b) => b.updatedAt - a.updatedAt);
    } else {
      pinnedSessions = pinnedSessions.filter((s) => s.sessionId !== updated.sessionId);
    }

    primaryPane?.syncUpdatedSession(updated);
    if (shell?.getLayout().companionOpen || companionPane?.bridge.getActiveSessionId()) {
      companionPane?.syncUpdatedSession(updated);
    }
    syncWorkbenchOrganizer();
    syncSideChatTabStatus();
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
    pinnedSessions = pinnedSessions.filter((s) => s.sessionId !== sessionId);
    archivedSessions = archivedSessions.filter((s) => s.sessionId !== sessionId);
    primaryPane?.handleSessionDeleted(sessionId);
    companionPane?.handleSessionDeleted(sessionId);
    cleanupDeletedSessionDockState(sessionId);
    syncWorkbenchOrganizer();
    syncSideChatTabStatus();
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

  const SLASH_ITEMS_FRESH_TTL_MS = 30_000;
  const SLASH_ITEMS_STALE_TTL_MS = 120_000;
  const SLASH_ITEMS_CACHE_MAX_ENTRIES = 32;

  interface CachedSlashItemsEntry {
    readonly key: string;
    readonly sessionId?: string;
    readonly cwd?: string;
    readonly data: ListSlashItemsResult;
    readonly fetchedAt: number;
  }

  interface InFlightSlashItemsRecord {
    readonly sessionId?: string;
    readonly cwd?: string;
    readonly promise: Promise<ListSlashItemsResult | undefined>;
    invalidated: boolean;
  }

  interface SlashItemsLookupParams {
    readonly sessionId?: string;
    readonly cwd?: string;
    readonly agentId?: string;
  }

  const slashItemsCache = new Map<string, CachedSlashItemsEntry>();
  const slashItemsInFlight = new Map<string, InFlightSlashItemsRecord>();
  const sessionCommandsRevisionSeen = new Map<string, number>();
  const SESSION_COMMANDS_REVISION_MAX = 128;

  const REFERENCE_SEARCH_DEBOUNCE_MS = 150;
  const REFERENCE_SEARCH_CACHE_TTL_MS = 8_000;
  const REFERENCE_SEARCH_CACHE_MAX = 16;
  const referenceSearchCache = new Map<
    string,
    { readonly expiresAt: number; readonly items: readonly ComposerPopupItem[] }
  >();
  let referenceSearchSeq = 0;
  let referenceSearchTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingReferenceResolve: ((items: readonly ComposerPopupItem[]) => void) | undefined;

  function clearPendingReferenceSearch(): void {
    if (referenceSearchTimer !== undefined) {
      clearTimeout(referenceSearchTimer);
      referenceSearchTimer = undefined;
    }
    if (pendingReferenceResolve) {
      const resolvePrev = pendingReferenceResolve;
      pendingReferenceResolve = undefined;
      resolvePrev([]);
    }
  }

  function mapWorkspaceSearchItemsToComposerPopup(
    found: SearchWorkspaceFilesResult | undefined,
  ): readonly ComposerPopupItem[] {
    if (!found?.items?.length) return [];
    const truncHint = found.truncated ? 'Workspace index capped at 20,000 entries' : undefined;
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
  }

  function searchWorkspaceReferencesDebounced(params: {
    readonly sessionId?: string;
    readonly cwd?: string;
    readonly query: string;
  }): Promise<readonly ComposerPopupItem[]> {
    const scopeKey = params.sessionId
      ? `s:${params.sessionId}`
      : params.cwd && !isFallbackRootCwd(params.cwd)
        ? `d:${normalizeClientWorkspaceKey(params.cwd) || params.cwd}`
        : '';
    if (closed || !scopeKey) return Promise.resolve([]);

    const cacheKey = `${scopeKey}\u0000${params.query}`;
    const now = Date.now();
    const cached = referenceSearchCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      referenceSearchCache.delete(cacheKey);
      referenceSearchCache.set(cacheKey, cached);
      clearPendingReferenceSearch();
      return Promise.resolve(cached.items);
    }

    clearPendingReferenceSearch();
    const mySeq = ++referenceSearchSeq;
    const isImmediate = params.query.length === 0 || params.query.endsWith('/');

    const runQuery = async (): Promise<readonly ComposerPopupItem[]> => {
      if (closed || mySeq !== referenceSearchSeq) return [];
      const res = await app
        .callActionTool('app_search_workspace_files', {
          ...(params.sessionId ? { sessionId: params.sessionId } : { cwd: params.cwd }),
          query: params.query,
          limit: 24,
        })
        .catch(() => undefined);
      if (closed || mySeq !== referenceSearchSeq || !res || res.isError) return [];
      const found = res.structuredContent as unknown as SearchWorkspaceFilesResult | undefined;
      const items = mapWorkspaceSearchItemsToComposerPopup(found);
      if (
        !referenceSearchCache.has(cacheKey) &&
        referenceSearchCache.size >= REFERENCE_SEARCH_CACHE_MAX
      ) {
        const oldest = referenceSearchCache.keys().next().value;
        if (oldest !== undefined) referenceSearchCache.delete(oldest);
      }
      referenceSearchCache.set(cacheKey, {
        expiresAt: Date.now() + REFERENCE_SEARCH_CACHE_TTL_MS,
        items,
      });
      return items;
    };

    if (isImmediate) {
      return runQuery();
    }

    return new Promise<readonly ComposerPopupItem[]>((resolve) => {
      pendingReferenceResolve = resolve;
      referenceSearchTimer = setTimeout(() => {
        referenceSearchTimer = undefined;
        if (pendingReferenceResolve === resolve) {
          pendingReferenceResolve = undefined;
        }
        void runQuery().then(resolve);
      }, REFERENCE_SEARCH_DEBOUNCE_MS);
    });
  }

  function makeSlashCacheKey(params: SlashItemsLookupParams): string | undefined {
    const scope = params.sessionId
      ? `s:${params.sessionId}`
      : params.cwd && !isFallbackRootCwd(params.cwd)
        ? `d:${normalizeClientWorkspaceKey(params.cwd) || params.cwd}`
        : '';
    if (!scope) return undefined;
    return `${scope}\u0000${params.agentId?.trim() ?? ''}`;
  }

  function matchesSlashScope(
    entry: { readonly sessionId?: string; readonly cwd?: string },
    scope: { readonly sessionId?: string; readonly cwd?: string },
  ): boolean {
    if (scope.sessionId && entry.sessionId === scope.sessionId) return true;
    if (scope.cwd) {
      const targetWsKey = normalizeClientWorkspaceKey(scope.cwd);
      const entryWsKey = entry.cwd ? normalizeClientWorkspaceKey(entry.cwd) : '';
      if (targetWsKey && entryWsKey && entryWsKey === targetWsKey) return true;
    }
    return false;
  }

  function hasCachedSlashItemsForSession(sessionId: string): boolean {
    for (const entry of slashItemsCache.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    return false;
  }

  function invalidateSlashItemsCache(scope?: {
    readonly sessionId?: string;
    readonly cwd?: string;
  }): void {
    referenceSearchCache.clear();
    if (!scope) {
      slashItemsCache.clear();
      for (const rec of slashItemsInFlight.values()) {
        rec.invalidated = true;
      }
      slashItemsInFlight.clear();
      return;
    }
    for (const [key, entry] of slashItemsCache) {
      if (matchesSlashScope(entry, scope)) {
        slashItemsCache.delete(key);
      }
    }
    for (const [key, rec] of slashItemsInFlight) {
      if (matchesSlashScope(rec, scope)) {
        rec.invalidated = true;
        slashItemsInFlight.delete(key);
      }
    }
  }

  function recordSlashItemsCache(
    key: string,
    params: SlashItemsLookupParams,
    data: ListSlashItemsResult,
  ): void {
    if (closed) return;
    if (slashItemsCache.has(key)) {
      slashItemsCache.delete(key);
    } else if (slashItemsCache.size >= SLASH_ITEMS_CACHE_MAX_ENTRIES) {
      const oldestKey = slashItemsCache.keys().next().value;
      if (oldestKey !== undefined) slashItemsCache.delete(oldestKey);
    }
    slashItemsCache.set(key, {
      key,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(data.cwd || params.cwd ? { cwd: data.cwd ?? params.cwd } : {}),
      data,
      fetchedAt: Date.now(),
    });
  }

  function fetchSlashItemsFromServer(
    key: string,
    params: SlashItemsLookupParams,
  ): Promise<ListSlashItemsResult | undefined> {
    const existing = slashItemsInFlight.get(key);
    if (existing) return existing.promise;

    const record: InFlightSlashItemsRecord = {
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.cwd ? { cwd: params.cwd } : {}),
      promise: Promise.resolve(undefined),
      invalidated: false,
    };

    const task = Promise.resolve(
      app.callActionTool('app_list_slash_items', {
        ...(params.sessionId ? { sessionId: params.sessionId } : { cwd: params.cwd }),
        ...(params.agentId ? { agentId: params.agentId } : {}),
        query: '',
      }),
    )
      .then((res) => {
        if (closed || !res || res.isError) return undefined;
        const found = res.structuredContent as unknown as ListSlashItemsResult | undefined;
        if (!found || !Array.isArray(found.skills)) return undefined;
        if (!record.invalidated) {
          recordSlashItemsCache(key, params, found);
        }
        return found;
      })
      .catch(() => undefined)
      .finally(() => {
        if (slashItemsInFlight.get(key) === record) {
          slashItemsInFlight.delete(key);
        }
      });

    const liveRecord: InFlightSlashItemsRecord = Object.assign(record, { promise: task });
    slashItemsInFlight.set(key, liveRecord);
    return task;
  }

  function lookupOrFetchSlashItems(
    params: SlashItemsLookupParams,
  ):
    | { readonly hit: true; readonly data: ListSlashItemsResult }
    | { readonly hit: false; readonly promise: Promise<ListSlashItemsResult | undefined> }
    | undefined {
    if (closed || viewerReadOnly) return undefined;
    const key = makeSlashCacheKey(params);
    if (!key) return undefined;
    const cached = slashItemsCache.get(key);
    if (cached) {
      const ageMs = Date.now() - cached.fetchedAt;
      if (ageMs < SLASH_ITEMS_FRESH_TTL_MS) {
        return { hit: true, data: cached.data };
      }
      if (ageMs < SLASH_ITEMS_STALE_TTL_MS) {
        void fetchSlashItemsFromServer(key, params);
        return { hit: true, data: cached.data };
      }
      slashItemsCache.delete(key);
    }
    return { hit: false, promise: fetchSlashItemsFromServer(key, params) };
  }

  function prefetchSlashItems(params: SlashItemsLookupParams): void {
    if (closed || viewerReadOnly) return;
    const key = makeSlashCacheKey(params);
    if (!key) return;
    const cached = slashItemsCache.get(key);
    if (cached && Date.now() - cached.fetchedAt < SLASH_ITEMS_FRESH_TTL_MS) {
      return;
    }
    void fetchSlashItemsFromServer(key, params);
  }

  function noteSessionCommandsRevision(page: ReadTranscriptResult): void {
    const pageSid = page.session?.sessionId;
    if (!pageSid || page.commandsRevision === undefined) return;
    const prevRev = sessionCommandsRevisionSeen.get(pageSid);
    if (sessionCommandsRevisionSeen.has(pageSid)) {
      sessionCommandsRevisionSeen.delete(pageSid);
    } else if (sessionCommandsRevisionSeen.size >= SESSION_COMMANDS_REVISION_MAX) {
      const oldest = sessionCommandsRevisionSeen.keys().next().value;
      if (oldest !== undefined) sessionCommandsRevisionSeen.delete(oldest);
    }
    sessionCommandsRevisionSeen.set(pageSid, page.commandsRevision);
    if (
      (prevRev !== undefined && prevRev !== page.commandsRevision) ||
      (prevRev === undefined &&
        page.commandsRevision > 0 &&
        hasCachedSlashItemsForSession(pageSid))
    ) {
      invalidateSlashItemsCache({ sessionId: pageSid });
      prefetchSlashItems({
        sessionId: pageSid,
        ...(page.session?.cwd ? { cwd: page.session.cwd } : {}),
        ...(page.session?.agentId ? { agentId: page.session.agentId } : {}),
      });
    }
  }

  function appendSlashItemsFromResult(
    items: ComposerPopupItem[],
    found: ListSlashItemsResult,
    opts: {
      readonly isSkillTrigger: boolean;
      readonly atPromptStart: boolean;
      readonly skillSigil: '$' | '/';
      readonly includeScopeLabel: boolean;
    },
  ): void {
    if (!opts.isSkillTrigger && opts.atPromptStart) {
      for (const cmd of found.commands ?? []) {
        const cmdDesc =
          cmd.description && cmd.inputHint
            ? `${cmd.description} · ${cmd.inputHint}`
            : (cmd.description ?? cmd.inputHint);
        items.push({
          id: `cmd:${cmd.name}`,
          label: `/${cmd.name}`,
          insertText: `/${cmd.name}`,
          kind: 'insert',
          section: 'Commands',
          icon: 'command',
          ...(cmdDesc ? { description: cmdDesc } : {}),
        });
      }
    }
    const truncHint = found.truncated
      ? 'Some skills omitted (128 directory limit)'
      : undefined;
    for (const sk of found.skills ?? []) {
      const scopeLabel = opts.includeScopeLabel
        ? sk.scope === 'user'
          ? 'User skill'
          : sk.scope === 'agent'
            ? 'Agent skill'
            : undefined
        : undefined;
      const desc =
        sk.description && scopeLabel
          ? `${sk.description} (${scopeLabel})`
          : (sk.description ?? scopeLabel);
      items.push({
        id: `skill:${sk.name}`,
        label: `${opts.skillSigil}${sk.name}`,
        insertText: `${opts.skillSigil}${sk.name}`,
        kind: 'insert',
        section: 'Skills',
        icon: 'skill',
        ...(desc ? { description: desc } : {}),
        ...(truncHint ? { truncatedHint: truncHint } : {}),
      });
    }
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
        noteSessionCommandsRevision(page);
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
      slashCommands: (
        query: string,
        meta: ComposerPopupTriggerMeta,
      ): readonly ComposerPopupItem[] | Promise<readonly ComposerPopupItem[]> => {
        if (viewerReadOnly || !viewerBoundSessionId) return [];
        const isSkillTrigger = meta.trigger === 'skill';
        const atPromptStart = meta.atPromptStart !== false;
        const skillSigil: '$' | '/' = isSkillTrigger ? '$' : '/';
        const qLower = query.trim().toLowerCase();
        const items: ComposerPopupItem[] = [];
        if (!isSkillTrigger && atPromptStart && meta.activeTurnId && 'interrupt'.includes(qLower)) {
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
        const activeSummary = bridge.getActiveSummary();
        const targetAgentId =
          meta.agentId?.trim() || activeSummary?.agentId || snapshot?.activeAgentId;
        const lookup = lookupOrFetchSlashItems({
          sessionId: viewerBoundSessionId,
          ...(activeSummary?.cwd ? { cwd: activeSummary.cwd } : {}),
          ...(targetAgentId ? { agentId: targetAgentId } : {}),
        });
        if (!lookup) return items;
        if (lookup.hit) {
          appendSlashItemsFromResult(items, lookup.data, {
            isSkillTrigger,
            atPromptStart,
            skillSigil,
            includeScopeLabel: false,
          });
          return items;
        }
        return lookup.promise.then((found) => {
          if (found) {
            appendSlashItemsFromResult(items, found, {
              isSkillTrigger,
              atPromptStart,
              skillSigil,
              includeScopeLabel: false,
            });
          }
          return items;
        });
      },
      references: (query: string): Promise<readonly ComposerPopupItem[]> => {
        if (viewerReadOnly || !viewerBoundSessionId) return Promise.resolve([]);
        return searchWorkspaceReferencesDebounced({
          sessionId: viewerBoundSessionId,
          query,
        });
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
      isSurfaceHidden() ||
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
      if (closed || isSurfaceHidden() || gen !== viewerViewGeneration) return;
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
      if (backoff !== null && !viewerPollStopped && !isSurfaceHidden()) {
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
    if (!viewerReadOnly) {
      prefetchSlashItems({
        sessionId: viewerBoundSessionId,
        ...(summary?.cwd ? { cwd: summary.cwd } : {}),
        ...(summary?.agentId ? { agentId: summary.agentId } : {}),
      });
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
    hasActiveDraftContent(): boolean;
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
    migrateDraftScope(fromScope: string, toScope: string): void;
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
    const draftMapKey = (cwd: string): string =>
      paneId === 'companion' ? `${activePrimaryContextKey ?? 'global'}\u0000${cwd}` : cwd;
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
        label: '',
        variant: 'ghost',
        onClick: () => {
          void toggleCompanionSplitFromPrimary();
        },
      });
      setButtonIcon(splitBtn, 'panel-right', 'Toggle right panel');
      splitBtn.title = 'Toggle right panel';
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

      headerTrailing.append(prefsBtn, splitBtn);
    }

    const bridge = createPanelConversationBridge({
      app,
      draftCache: options.draftCache && {
        ...options.draftCache,
        paneId,
        onRestoreDraft(id) {
          // A fresh snapshot must not silently attach new context to recovered text.
          for (const draft of draftsByCwd.values()) {
            if (draft.draftId !== id) continue;
            draft.contextSeed = null;
            draft.contextDismissed = true;
            draft.contextAffirmativelyChosen = false;
            break;
          }
        },
      },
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
        noteSessionCommandsRevision(page);
        syncPaneChrome(false);
      },
      onError: showError,
    });

    const wsPicker: MountedWorkspacePicker = mountWorkspacePicker({
      doc,
      overlayParent: getOverlayRoot(container),
      items: [],
      onSelect(item) {
        if (paneId === 'primary') {
          userSelectedPrimaryWorkspace = true;
        }
        switchDraftWorkspace(item.path);
      },
      onAddWorkspace() {
        openDirectoryModal(currentCwd || snapshot?.defaultWorkspaceCwd, wsPicker.trigger, (picked) => {
          if (paneId === 'primary') {
            userSelectedPrimaryWorkspace = true;
          }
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
      markdownDelegates: {
        isWorkspacePath: (candidate) => {
          const baseCwd =
            bridge.getActiveSummary()?.cwd || currentCwd || snapshot?.defaultWorkspaceCwd;
          return (
            resolveMarkdownWorkspaceLink({
              rawUri: candidate,
              ...(baseCwd ? { baseWorkspaceCwd: baseCwd } : {}),
              authorizedWorkspaces: getAuthorizedWorkspacesForLinks(),
            })?.kind === 'file'
          );
        },
        onOpenFile: (uri) => {
          const baseCwd =
            bridge.getActiveSummary()?.cwd || currentCwd || snapshot?.defaultWorkspaceCwd;
          handleMarkdownLinkClick(uri, baseCwd, undefined);
        },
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
      slashCommands: (
        query: string,
        meta: ComposerPopupTriggerMeta,
      ): readonly ComposerPopupItem[] | Promise<readonly ComposerPopupItem[]> => {
        const isSkillTrigger = meta.trigger === 'skill';
        const atPromptStart = meta.atPromptStart !== false;
        const skillSigil: '$' | '/' = isSkillTrigger ? '$' : '/';
        const qLower = query.trim().toLowerCase();
        const items: ComposerPopupItem[] = [];
        const sid = bridge.getSessionIdForKey(meta.sessionKey);
        const knownSession = sid ? findKnownSession(sid) : undefined;
        const canEditChoices = !meta.activeTurnId && knownSession?.allowedActions?.canEditChoices !== false;

        if (!isSkillTrigger && atPromptStart) {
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
          if (canEditChoices && 'model'.includes(qLower)) {
            items.push({
              id: 'act:model',
              label: '/model',
              insertText: '/model',
              kind: 'action',
              section: 'Actions',
              icon: 'command',
              description: 'Switch model for this session',
              onSelect: () => {
                const btn = paneEl.querySelector<HTMLButtonElement>('.aui-composer__model > button');
                btn?.click();
              },
            });
          }
          if (canEditChoices && 'plan'.includes(qLower)) {
            const capturedKey = meta.sessionKey;
            items.push({
              id: 'act:plan',
              label: '/plan',
              insertText: '/plan',
              kind: 'action',
              section: 'Actions',
              icon: 'command',
              description: 'Switch permissions to Read-only (Plan)',
              onSelect: () => {
                void handlePaneConfigChange(capturedKey, 'mode', 'read-only');
              },
            });
          }
          if (canEditChoices && !knownSession?.reviewLocked && 'full-access'.includes(qLower)) {
            const capturedKey = meta.sessionKey;
            items.push({
              id: 'act:full-access',
              label: '/full-access',
              insertText: '/full-access',
              kind: 'action',
              section: 'Actions',
              icon: 'command',
              description: 'Switch permissions to Full Access',
              onSelect: () => {
                void handlePaneConfigChange(capturedKey, 'mode', 'full-access');
              },
            });
          }
        }

        const targetCwd = sid
          ? (knownSession?.cwd ?? meta.workspaceKey ?? currentCwd)
          : (meta.workspaceKey || currentCwd);
        if (!sid && isFallbackRootCwd(targetCwd)) {
          return items;
        }
        const targetAgentId =
          meta.agentId?.trim() ||
          (sid ? knownSession?.agentId : activeDraft ? draftToSelection(activeDraft).agentId : undefined) ||
          snapshot?.activeAgentId;
        const lookup = lookupOrFetchSlashItems({
          ...(sid ? { sessionId: sid } : { cwd: targetCwd }),
          ...(sid && targetCwd ? { cwd: targetCwd } : {}),
          ...(targetAgentId ? { agentId: targetAgentId } : {}),
        });
        if (!lookup) return items;
        if (lookup.hit) {
          appendSlashItemsFromResult(items, lookup.data, {
            isSkillTrigger,
            atPromptStart,
            skillSigil,
            includeScopeLabel: true,
          });
          return items;
        }
        return lookup.promise.then((found) => {
          if (found) {
            appendSlashItemsFromResult(items, found, {
              isSkillTrigger,
              atPromptStart,
              skillSigil,
              includeScopeLabel: true,
            });
          }
          return items;
        });
      },
      references: (
        query: string,
        meta: ComposerPopupTriggerMeta,
      ): Promise<readonly ComposerPopupItem[]> => {
        const sid = bridge.getSessionIdForKey(meta.sessionKey);
        const targetCwd = sid
          ? (findKnownSession(sid)?.cwd ?? meta.workspaceKey ?? currentCwd)
          : (meta.workspaceKey || currentCwd);
        if (!sid && isFallbackRootCwd(targetCwd)) {
          return Promise.resolve([]);
        }
        return searchWorkspaceReferencesDebounced({
          ...(sid ? { sessionId: sid } : { cwd: targetCwd }),
          query,
        });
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
      const mapKey = draftMapKey(key);
      let rec = draftsByCwd.get(mapKey);
      if (!rec) {
        const canAutoSeedMainChat =
          paneId === 'primary' &&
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
          draftId: `draft:${paneId}:${mapKey}`,
          cwd: key,
          overrides: {},
          contextSeed: initialSeed,
          contextDismissed: false,
          contextAffirmativelyChosen: affirmativeSeed && Boolean(initialSeed),
          submissionId: makeSubmissionId(),
          submitting: false,
        };
        draftsByCwd.set(mapKey, rec);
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
      const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
      attachBtn.hidden = entrypoint !== 'aux_pane' || isDraft || isSubagent ||
        options.hideAttachToMainChat === true ||
        (codexHost && !caps?.updateModelContext);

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
      const hadExistingTargetDraft = draftsByCwd.has(draftMapKey(nextCwd));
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
      prefetchSlashItems({ cwd: nextCwd, agentId: sel.agentId });
      syncPaneChrome();
      if (paneId === 'primary') {
        switchPrimaryDockContext(makePrimaryDraftContextKey(nextCwd));
      } else {
        chooseGuideWorkspace(nextCwd);
      }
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
      prefetchSlashItems({ cwd: resolvedCwd, agentId: sel.agentId });
      syncPaneChrome();
      if (paneId === 'primary') {
        switchPrimaryDockContext(makePrimaryDraftContextKey(resolvedCwd));
      } else {
        syncSideChatTabStatus();
      }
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
      prefetchSlashItems({
        sessionId,
        ...(summary?.cwd ? { cwd: summary.cwd } : {}),
        ...(summary?.agentId ? { agentId: summary.agentId } : {}),
      });
      syncPaneChrome();
      if (paneId === 'primary') {
        switchPrimaryDockContext(makePrimarySessionContextKey(sessionId));
      } else {
        syncSideChatTabStatus();
      }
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
          prefetchSlashItems({ cwd: targetDraft.cwd, agentId: requestedAgent });
          void ensureAgentCatalogProbed(requestedAgent, targetDraft.cwd).then(() => {
            if (
              closed ||
              draftsByCwd.get(draftMapKey(targetDraft.cwd)) !== targetDraft ||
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
          prefetchSlashItems({
            sessionId: updated.sessionId,
            cwd: updated.cwd,
            agentId: updated.agentId,
          });
        }
        upsertSessionInWorkbenchState(updated);
      }
    }

    function restoreComposerFocusIfUnclaimed() {
      const activeEl = activeElementInScope();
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
          !isSurfaceHidden() &&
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
            for (const [k, v] of Array.from(draftsByCwd.entries())) {
              if (v === sendingDraft) draftsByCwd.delete(k);
            }
            if (activeDraft === sendingDraft) {
              activeDraft = undefined;
            }
            if (paneId === 'primary') {
              migratePrimaryDockContext(
                makePrimaryDraftContextKey(sendingDraft.cwd),
                makePrimarySessionContextKey(created.sessionId),
              );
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
        isSurfaceHidden() ||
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
          isSurfaceHidden() ||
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
        if (backoff !== null && !pollStopped && !pollPausedForVisibility && !isSurfaceHidden()) {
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
        if (closed || draftsByCwd.get(draftMapKey(draft.cwd)) !== draft) return;
        draft.contextSeed = next;
        draft.contextDismissed = !next;
      } else {
        const next = await fetchContextSeedPreview({ source: 'main_chat' });
        if (closed || draftsByCwd.get(draftMapKey(draft.cwd)) !== draft) return;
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
      hasActiveDraftContent: () =>
        Boolean(activeDraft && bridge.hasNonEmptyDraftContent(activeDraft.draftId)),
      attachDraftSeedIfUnstarted(cwd, seed) {
        const rec = draftsByCwd.get(draftMapKey(cwd));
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
          ...pinnedSessions,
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
            splitToggleBtn.hidden = bootedAsFilesEntrypoint;
            splitToggleBtn.setAttribute('aria-pressed', String(layout.companionOpen));
            splitToggleBtn.setAttribute('aria-expanded', String(layout.companionOpen));
          }
          if (primaryPrefsBtn) {
            primaryPrefsBtn.hidden = !layout.isNarrow && layout.sidebarOpen;
          }
        } else {
          const wasPaused = pollPausedForVisibility;
          const visible =
            layout.companionOpen && companionDock?.getActiveTabId() === SIDE_CHAT_TAB_ID;
          pollPausedForVisibility = !visible;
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
      migrateDraftScope(fromScope, toScope) {
        if (paneId !== 'companion' || fromScope === toScope) return;
        const fromPrefix = `${fromScope}\u0000`;
        const toPrefix = `${toScope}\u0000`;
        for (const [k, rec] of Array.from(draftsByCwd.entries())) {
          if (!k.startsWith(fromPrefix)) continue;
          const suffix = k.slice(fromPrefix.length);
          draftsByCwd.delete(k);
          draftsByCwd.set(`${toPrefix}${suffix}`, rec);
        }
      },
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

  function getAuthorizedWorkspacesForLinks(): readonly string[] {
    const primaryCwd = primaryPane?.getCurrentCwd();
    const companionCwd = companionPane?.getCurrentCwd();
    if (
      cachedAuthWorkspacesGroups === workspaceGroups &&
      cachedAuthWorkspacesSnapshot === snapshot &&
      cachedAuthWorkspacesPrimaryCwd === primaryCwd &&
      cachedAuthWorkspacesCompanionCwd === companionCwd
    ) {
      return cachedAuthWorkspaces;
    }
    const seen = new Set<string>();
    const out: string[] = [];
    const add = (p: string | undefined) => {
      if (!p || isFallbackRootCwd(p)) return;
      const key = normalizeClientWorkspaceKey(p);
      if (!key || seen.has(key)) return;
      seen.add(key);
      out.push(p);
    };
    add(snapshot?.defaultWorkspaceCwd);
    for (const ws of snapshot?.workspaces ?? []) {
      if (!ws.hidden) add(ws.path);
    }
    for (const grp of workspaceGroups) {
      if (!grp.hidden || grp.sessions.length > 0) add(grp.cwd);
    }
    add(primaryCwd);
    add(companionCwd);
    cachedAuthWorkspacesSnapshot = snapshot;
    cachedAuthWorkspacesGroups = workspaceGroups;
    cachedAuthWorkspacesPrimaryCwd = primaryCwd;
    cachedAuthWorkspacesCompanionCwd = companionCwd;
    cachedAuthWorkspaces = out;
    return out;
  }

  function isWorkspaceFilePinned(workspaceCwd: string, relativePath: string): boolean {
    const wsKey = normalizeClientWorkspaceKey(workspaceCwd);
    const rel = normalizeClientRelativePath(relativePath);
    if (!wsKey || !rel) return false;
    return pinnedFiles.some(
      (pf) =>
        normalizeClientWorkspaceKey(pf.workspaceCwd) === wsKey &&
        normalizeClientRelativePath(pf.relativePath) === rel,
    );
  }

  function isFileRecordPinned(rec: OpenFileTabRecord): boolean {
    return isWorkspaceFilePinned(rec.workspaceCwd, rec.targetRelativePath);
  }

  function getPinnedPathsForWorkspace(workspaceCwd: string | null): ReadonlySet<string> {
    const set = new Set<string>();
    if (!workspaceCwd) return set;
    const wsKey = normalizeClientWorkspaceKey(workspaceCwd);
    for (const pf of pinnedFiles) {
      if (normalizeClientWorkspaceKey(pf.workspaceCwd) === wsKey) {
        const rel = normalizeClientRelativePath(pf.relativePath);
        if (rel) set.add(rel);
      }
    }
    return set;
  }

  function getActiveFileTabRecord(): OpenFileTabRecord | undefined {
    const activeId = companionDock?.getActiveTabId();
    return activeId ? fileTabsById.get(activeId) : undefined;
  }

  function getActiveFileRelForWorkspace(workspaceCwd: string): string | null {
    const active = getActiveFileTabRecord();
    if (!active) return null;
    return normalizeClientWorkspaceKey(active.workspaceCwd) ===
      normalizeClientWorkspaceKey(workspaceCwd)
      ? active.relativePath
      : null;
  }

  function reconcileOpenPinnedFileTabs() {
    const mountedIds = new Set(companionDock?.getTabIds() ?? []);
    for (const tabId of mountedIds) {
      const rec = fileTabsById.get(tabId);
      if (rec && isFileRecordPinned(rec)) {
        openPinnedFileTabIds.add(tabId);
      }
    }
    for (const tabId of Array.from(openPinnedFileTabIds)) {
      const rec = fileTabsById.get(tabId);
      if (!rec || !isFileRecordPinned(rec)) {
        openPinnedFileTabIds.delete(tabId);
        // Keep unpinned file open in the current session's tabOrder if it was visible here
        if (mountedIds.has(tabId) && activePrimaryContextKey) {
          const curState = getOrCreateDockState(activePrimaryContextKey);
          if (!curState.tabOrder.includes(tabId)) {
            curState.tabOrder.push(tabId);
          }
        }
      }
    }
  }

  function syncPinnedFilesUi() {
    reconcileOpenPinnedFileTabs();
    syncWorkbenchOrganizer();
    if (filesPage && activeFilesWorkspaceCwd) {
      filesPage.setPinnedPaths(getPinnedPathsForWorkspace(activeFilesWorkspaceCwd));
    }
    if (inlineNavigator && inlineNavigatorWorkspaceCwd) {
      inlineNavigator.setPinnedPaths(getPinnedPathsForWorkspace(inlineNavigatorWorkspaceCwd));
    }
    for (const rec of fileTabsById.values()) {
      companionDock?.updateTab(rec.tabId, {
        pinned: isFileRecordPinned(rec),
      });
    }
  }

  async function togglePinWorkspaceFile(
    workspaceCwd: string,
    relativePath: string,
    nextPinned: boolean,
  ): Promise<void> {
    const res = await app.callActionTool('app_update_pinned_file', {
      workspaceCwd,
      relativePath,
      pinned: nextPinned,
    });
    if (res.isError) {
      const parsed = parseWorkspaceFileError(res);
      showError(parsed.message);
      return;
    }
    const sc = res.structuredContent as
      | {
          readonly stateRevision?: number;
          readonly daemonInstanceId?: string;
          readonly pinnedFiles?: readonly PinnedFileRecord[];
        }
      | undefined;
    if (typeof sc?.stateRevision === 'number') {
      acceptDaemonRevision(sc.daemonInstanceId, sc.stateRevision);
    }
    if (Array.isArray(sc?.pinnedFiles)) {
      pinnedFiles = [...sc.pinnedFiles];
    }
    syncPinnedFilesUi();
  }

  function setFileDisplayPath(rec: OpenFileTabRecord, path: string) {
    if (rec.relativePath === path) return;
    rec.relativePath = path;
    rec.viewer.setRelativePath(path);
    const fileName = path.split('/').at(-1) || path;
    companionDock?.updateTab(rec.tabId, {
      label: fileName,
      title: `${path} · ${rec.workspaceCwd}`,
      icon: classifyFileIcon(fileName),
      pinned: isFileRecordPinned(rec),
    });
    if (inlineNavigator && getActiveFileTabRecord() === rec) inlineNavigator.setActivePath(path);
  }

  function remapOpenFileTabsForRename(
    workspaceCwd: string,
    oldRelativePath: string,
    newRelativePath: string,
    kind: 'file' | 'directory',
    logicalOld: string,
    logicalNew: string,
  ): void {
    const wsKey = normalizeClientWorkspaceKey(workspaceCwd);
    const oldRel = normalizeClientRelativePath(oldRelativePath);
    const newRel = normalizeClientRelativePath(newRelativePath);
    if (!wsKey || !oldRel || !newRel || oldRel === newRel) return;

    const remap = (path: string, from: string, to: string) => {
      if (path === from) return to;
      if (kind === 'directory' && path.startsWith(`${from}/`)) return to + path.slice(from.length);
      return path;
    };
    for (const rec of Array.from(fileTabsById.values())) {
      if (normalizeClientWorkspaceKey(rec.workspaceCwd) !== wsKey) continue;
      const original = rec.targetRelativePath;
      const canonical = remap(original, oldRel, newRel);
      let nextRel = remap(rec.relativePath, logicalOld, logicalNew);
      if (nextRel === rec.relativePath) {
        if (canonical === original) continue;
        nextRel = canonical;
      }
      rec.targetRelativePath = canonical;
      const oldTabId = rec.tabId;
      const nextTabId = makeCanonicalFileTabId(rec.workspaceCwd, canonical);
      const wasMounted = companionDock?.getTabIds().includes(oldTabId) ?? false;
      const wasActive = companionDock?.getActiveTabId() === oldTabId;
      const wasPinnedOpen = openPinnedFileTabIds.has(oldTabId);

      if (oldTabId !== nextTabId) {
        fileTabsById.delete(oldTabId);
        openPinnedFileTabIds.delete(oldTabId);
        for (const st of dockStateByContextKey.values()) {
          const seen = new Set<string>();
          const remappedOrder: string[] = [];
          for (const id of st.tabOrder) {
            const mapped = id === oldTabId ? nextTabId : id;
            if (!seen.has(mapped)) {
              seen.add(mapped);
              remappedOrder.push(mapped);
            }
          }
          st.tabOrder = remappedOrder;
          if (st.activeTabId === oldTabId) {
            st.activeTabId = nextTabId;
          }
        }
        if (wasMounted) {
          companionDock?.removeTab(oldTabId);
        }
        rec.tabId = nextTabId;
        rec.relativePath = nextRel;
        fileTabsById.set(nextTabId, rec);
        if (wasPinnedOpen || isFileRecordPinned(rec)) {
          openPinnedFileTabIds.add(nextTabId);
        }
        rec.viewer.setRelativePath(nextRel);
        if (wasMounted) {
          mountFileRecordInDock(rec, wasActive);
        } else if (fileTabsParkHost) {
          fileTabsParkHost.appendChild(rec.hostEl);
        }
      } else {
        setFileDisplayPath(rec, nextRel);
      }
    }

    if (filesPage && activeFilesWorkspaceCwd) {
      filesPage.setActivePath(getActiveFileRelForWorkspace(activeFilesWorkspaceCwd));
    }
    if (inlineNavigator && inlineNavigatorWorkspaceCwd) {
      inlineNavigator.setActivePath(getActiveFileRelForWorkspace(inlineNavigatorWorkspaceCwd));
    }
    syncCompanionDockVisibility();
    syncWorkbenchOrganizer();
  }

  async function revealWorkspaceEntryInHostFileManager(
    workspaceCwd: string,
    relativePath?: string,
  ): Promise<void> {
    const res = await app.callActionTool('app_reveal_in_file_manager', {
      cwd: workspaceCwd,
      ...(relativePath ? { relativePath } : {}),
    });
    if (res.isError) {
      showError(parseWorkspaceFileError(res).message);
      return;
    }
    const revealed = res.structuredContent as unknown as RevealWorkspaceEntryResult | undefined;
    if (!revealed) return;
  }

  async function renameOrMoveWorkspaceEntry(
    workspaceCwd: string,
    oldRelativePath: string,
    newRelativePath: string,
    kind: FileTreeEntryKind,
  ): Promise<string> {
    const res = await app.callActionTool('app_rename_workspace_entry', {
      cwd: workspaceCwd,
      oldRelativePath,
      newRelativePath,
    });
    if (res.isError) {
      throw new Error(parseWorkspaceFileError(res).message);
    }
    const renamed = res.structuredContent as unknown as RenameWorkspaceEntryResult | undefined;
    const effectiveWs = renamed?.workspaceCwd ?? workspaceCwd;
    const effectiveOld = renamed?.oldRelativePath ?? oldRelativePath;
    const effectiveNew = renamed?.newRelativePath ?? newRelativePath;
    const effectiveKind = renamed?.kind ?? (kind === 'directory' ? 'directory' : 'file');

    if (typeof renamed?.stateRevision === 'number') {
      acceptDaemonRevision(renamed.daemonInstanceId, renamed.stateRevision);
    }
    if (Array.isArray(renamed?.pinnedFiles)) {
      pinnedFiles = [...renamed.pinnedFiles];
    }

    remapOpenFileTabsForRename(
      effectiveWs, effectiveOld, effectiveNew, effectiveKind, oldRelativePath, newRelativePath,
    );

    const controller = getOrCreateFileController(workspaceCwd);
    const oldParent = getTreeParentRelativePath(oldRelativePath);
    const newParent = getTreeParentRelativePath(newRelativePath);
    if (effectiveKind === 'directory') {
      controller.renameDirectoryPrefix(oldRelativePath, newRelativePath);
      if (effectiveOld !== oldRelativePath) {
        controller.renameDirectoryPrefix(effectiveOld, effectiveNew);
      }
    }
    if (newParent && newParent !== oldParent) {
      await controller.setDirectoryExpanded(newParent, true);
    }
    if (
      effectiveOld !== oldRelativePath ||
      effectiveNew !== newRelativePath ||
      (effectiveKind === 'directory' && controller.getState().expandedDirs.has(newRelativePath))
    ) {
      await controller.refreshAllExpanded();
    } else {
      await controller.loadDirectory(oldParent, { force: true });
      if (newParent !== oldParent) await controller.loadDirectory(newParent, { force: true });
    }
    syncPinnedFilesUi();
    invalidateSlashItemsCache({ cwd: effectiveWs });
    return newRelativePath;
  }

  function pathMatchesEntry(path: string, entry: string, kind: FileTreeEntryKind): boolean {
    return path === entry || (kind === 'directory' && path.startsWith(entry + '/'));
  }

  function tabsInWorkspace(workspaceCwd: string): OpenFileTabRecord[] {
    const wsKey = normalizeClientWorkspaceKey(workspaceCwd);
    return Array.from(fileTabsById.values()).filter(
      (rec) => normalizeClientWorkspaceKey(rec.workspaceCwd) === wsKey,
    );
  }

  function reconcileDeletedEntry(
    workspaceCwd: string,
    deletedPath: string,
    logicalPath: string,
    kind: FileTreeEntryKind,
  ): void {
    const toClose: OpenFileTabRecord[] = [];
    for (const rec of tabsInWorkspace(workspaceCwd)) {
      if (pathMatchesEntry(rec.targetRelativePath, deletedPath, kind)) {
        toClose.push(rec);
      } else if (
        pathMatchesEntry(rec.relativePath, logicalPath, kind) ||
        pathMatchesEntry(rec.relativePath, deletedPath, kind)
      ) {
        // Only the navigation route disappeared. The shared buffer still owns its target.
        setFileDisplayPath(rec, rec.targetRelativePath);
      }
    }
    if (toClose.length === 0) return;

    for (const rec of toClose) {
      const tabId = rec.tabId;
      openPinnedFileTabIds.delete(tabId);
      for (const st of dockStateByContextKey.values()) {
        st.tabOrder = st.tabOrder.filter((id) => id !== tabId);
        if (st.activeTabId === tabId) st.activeTabId = null;
      }
      destroyFileTabRecord(rec);
    }

    if (companionDock && companionDock.getTabIds().length === 0) {
      if (bootedAsFilesEntrypoint) {
        const targetWs = resolvePreferredFilesWorkspaceForDock();
        if (targetWs && !isFallbackRootCwd(targetWs)) {
          void openWorkspaceFilesTab(targetWs);
        }
      } else {
        markCurrentDockOpenPreference(false, true);
        shell?.setCompanionOpen(false);
      }
    }
  }

  async function deleteWorkspaceEntry(
    workspaceCwd: string,
    relativePath: string,
    kind: FileTreeEntryKind,
    opts: FileTreeDeleteOptions,
  ): Promise<void> {
    const effectiveMatchKind: 'file' | 'directory' = kind === 'directory' ? 'directory' : 'file';
    const controller = fileControllersByWsKey.get(normalizeClientWorkspaceKey(workspaceCwd));
    const entry = getCachedTreeEntry(workspaceCwd, relativePath);
    const target = opts.linkOnly ? relativePath : entry?.canonicalRelativePath ?? relativePath;
    const dirtyTabs = tabsInWorkspace(workspaceCwd).filter(
      (rec) => pathMatchesEntry(rec.targetRelativePath, target, effectiveMatchKind) && rec.viewer.isDirty(),
    );
    const prevActiveTabId = companionDock?.getActiveTabId() ?? null;
    for (const rec of dirtyTabs) {
      if (companionDock && !companionDock.getTabIds().includes(rec.tabId)) {
        mountFileRecordInDock(rec, true);
      } else {
        companionDock?.selectTab(rec.tabId);
      }
      const decision = await rec.viewer.confirmClose('close');
      if (decision === 'cancel') {
        throw new Error(`Deletion cancelled — unsaved changes in "${rec.relativePath}" were kept.`);
      }
    }

    const res = await app.callActionTool('app_delete_workspace_entry', {
      cwd: workspaceCwd,
      relativePath,
      permanent: opts.permanent,
      ...(opts.linkOnly ? { linkOnly: true } : {}),
    });
    if (res.isError) {
      throw new Error(parseWorkspaceFileError(res).message);
    }
    const deleted = res.structuredContent as unknown as DeleteWorkspaceEntryResult | undefined;
    const effectiveWs = deleted?.workspaceCwd ?? workspaceCwd;
    const effectiveRel = deleted?.relativePath ?? relativePath;
    const effectiveKind = opts.linkOnly ? effectiveMatchKind : deleted?.kind ?? effectiveMatchKind;

    if (typeof deleted?.stateRevision === 'number') {
      acceptDaemonRevision(deleted.daemonInstanceId, deleted.stateRevision);
    }
    if (Array.isArray(deleted?.pinnedFiles)) {
      pinnedFiles = [...deleted.pinnedFiles];
    }

    reconcileDeletedEntry(effectiveWs, effectiveRel, relativePath, effectiveKind);
    if (
      dirtyTabs.length > 0 &&
      prevActiveTabId &&
      companionDock &&
      companionDock.getTabIds().includes(prevActiveTabId) &&
      companionDock.getActiveTabId() !== prevActiveTabId
    ) {
      companionDock.selectTab(prevActiveTabId);
    }

    if (controller) {
      if (effectiveKind === 'directory') {
        controller.removeDirectoryPrefix(effectiveRel);
        if (effectiveRel !== relativePath) controller.removeDirectoryPrefix(relativePath);
      }
      await controller.loadDirectory(getTreeParentRelativePath(relativePath), { force: true });
      if (effectiveRel !== relativePath) {
        await controller.loadDirectory(getTreeParentRelativePath(effectiveRel), { force: true });
      }
    }

    syncPinnedFilesUi();
    syncCompanionDockVisibility();
    syncWorkbenchOrganizer();
    invalidateSlashItemsCache({ cwd: effectiveWs });
  }

  function buildFileTreeMutationHandlers(
    getTargetWorkspaceCwd: () => string,
  ): FileTreeMutationCallbacks {
    return {
      supportsTrash: Boolean(snapshot?.supportsRecycleBin),
      onTogglePinFile: (rel, nextPinned) =>
        togglePinWorkspaceFile(getTargetWorkspaceCwd(), rel, nextPinned),
      onCopyPath: (_copiedPath, copied) => {
        if (!copied) showError('Could not copy file path.');
      },
      onDelete: (rel, kind, opts) =>
        deleteWorkspaceEntry(getTargetWorkspaceCwd(), rel, kind, opts),
      onCreateFile: async (parentRel, name) => {
        const ws = getTargetWorkspaceCwd();
        const relativePath = parentRel ? `${parentRel}/${name}` : name;
        const res = await app.callActionTool('app_create_workspace_file', {
          cwd: ws,
          relativePath,
        });
        if (res.isError) {
          throw new Error(parseWorkspaceFileError(res).message);
        }
        const controller = getOrCreateFileController(ws);
        await controller.loadDirectory(parentRel, { force: true });
        if (name.includes('/')) {
          await controller.revealPath(relativePath);
        }
        void openWorkspaceFileTab(ws, relativePath);
        invalidateSlashItemsCache({ cwd: ws });
        return relativePath;
      },
      onCreateFolder: async (parentRel, name) => {
        const ws = getTargetWorkspaceCwd();
        const relativePath = parentRel ? `${parentRel}/${name}` : name;
        const res = await app.callActionTool('app_create_workspace_directory', {
          cwd: ws,
          relativePath,
        });
        if (res.isError) {
          throw new Error(parseWorkspaceFileError(res).message);
        }
        const controller = getOrCreateFileController(ws);
        await controller.loadDirectory(parentRel, { force: true });
        if (name.includes('/')) {
          await controller.revealPath(relativePath);
        }
        invalidateSlashItemsCache({ cwd: ws });
        return relativePath;
      },
      onRename: (oldRel, newRel, kind) =>
        renameOrMoveWorkspaceEntry(getTargetWorkspaceCwd(), oldRel, newRel, kind),
      onMove: (srcRel, dstRel, kind) =>
        renameOrMoveWorkspaceEntry(getTargetWorkspaceCwd(), srcRel, dstRel, kind),
      onRevealInFileManager: (rel) =>
        revealWorkspaceEntryInHostFileManager(getTargetWorkspaceCwd(), rel),
    };
  }

  async function runInlineTreeActionForFileTab(
    rec: OpenFileTabRecord,
    action: 'rename' | 'new-file' | 'new-folder',
  ): Promise<void> {
    if (!companionDock) return;
    if (companionDock.getActiveTabId() !== rec.tabId) {
      companionDock.selectTab(rec.tabId);
    }
    inlineNavigatorOpen = true;
    inlineNavigatorWorkspaceCwd = rec.workspaceCwd;
    if (activePrimaryContextKey) {
      getOrCreateDockState(activePrimaryContextKey).inlineNavigatorWorkspaceCwd = rec.workspaceCwd;
    }
    syncInlineNavigatorForActiveTab();
    const ctrl = getOrCreateFileController(rec.workspaceCwd);
    await ctrl.revealPath(rec.relativePath);
    if (closed || !inlineNavigator) return;
    inlineNavigator.syncNow();
    if (action === 'rename') {
      inlineNavigator.tree.startRename(rec.relativePath);
    } else if (action === 'new-file') {
      inlineNavigator.tree.startCreate('file', getTreeParentRelativePath(rec.relativePath));
    } else {
      inlineNavigator.tree.startCreate('directory', getTreeParentRelativePath(rec.relativePath));
    }
  }

  function resolveWorkspaceLabel(workspaceCwd: string): string {
    const known = [...getAuthorizedWorkspacesForLinks()];
    if (!known.some((p) => normalizeClientWorkspaceKey(p) === normalizeClientWorkspaceKey(workspaceCwd))) {
      known.push(workspaceCwd);
    }
    const dist = distinguishingPathSuffixes(known.map((path) => ({ id: path, path })));
    const match = dist.find(
      (d) => normalizeClientWorkspaceKey(d.path) === normalizeClientWorkspaceKey(workspaceCwd),
    );
    return match?.distinguishingSuffix || match?.name || workspaceCwd;
  }

  async function listFileTreeDirectory(workspaceCwd: string, relativePath: string) {
    const res = await app.callActionTool('app_list_workspace_directory', {
      cwd: workspaceCwd,
      ...(relativePath ? { relativePath } : {}),
    });
    if (res.isError) {
      throw new Error(parseWorkspaceFileError(res).message);
    }
    const raw = res.structuredContent as unknown as ListWorkspaceDirectoryResult | undefined;
    return {
      workspaceCwd: raw?.workspaceCwd ?? workspaceCwd,
      relativePath: raw?.relativePath ?? relativePath,
      entries: raw?.entries ?? [],
      truncated: Boolean(raw?.truncated),
    };
  }

  function getOrCreateFileController(workspaceCwd: string): WorkspaceFileTreeController {
    const wsKey = normalizeClientWorkspaceKey(workspaceCwd);
    const existing = fileControllersByWsKey.get(wsKey);
    if (existing) return existing;

    let activeSearchController: AbortController | undefined;
    async function search(
      query: string,
      prefs: WorkspaceSearchPreferences,
      signal: AbortSignal,
    ): Promise<{
      matches: { relativePath: string; name: string }[];
      truncated: boolean;
      indexTruncated: boolean;
    }>;
    async function search(
      query: string,
      prefs: WorkspaceSearchPreferences,
      signal: AbortSignal,
      folder: string,
    ): Promise<SearchWorkspaceTextResult>;
    async function search(
      query: string,
      prefs: WorkspaceSearchPreferences,
      signal: AbortSignal,
      folder?: string,
    ) {
      activeSearchController?.abort();
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const localController = new AbortController();
      activeSearchController = localController;
      const combinedSignal = AbortSignal.any([signal, localController.signal]);
      try {
        const excludeRules = prefs.rules.filter((r) => r.enabled).map((r) => r.pattern);
        const args = {
          cwd: workspaceCwd,
          query,
          includeHidden: prefs.showHidden,
          respectGitignore: prefs.respectGitignore,
          excludeRules,
        };
        const res = folder === undefined
          ? await app.callActionTool('app_search_workspace_files', { ...args, limit: 150 }, 30_000, combinedSignal)
          : await app.callActionTool('app_search_workspace_text', { ...args, relativePath: folder }, 30_000, combinedSignal);
        if (combinedSignal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        if (res.isError) {
          throw new Error(parseWorkspaceFileError(res).message);
        }
        if (folder !== undefined) {
          const found = res.structuredContent as unknown as SearchWorkspaceTextResult;
          partialSearchNotes.set(controller, found.partialReasons?.map(reason => limitLabels[reason]).join(', ') ?? '');
          return found;
        }
        const found = res.structuredContent as unknown as SearchWorkspaceFilesResult | undefined;
        return {
          matches: (found?.items ?? [])
            .filter((item) => item.kind !== 'directory')
            .map((item) => ({
              relativePath: item.path,
              name: item.path.split('/').at(-1) || item.path,
            })),
          truncated: Boolean(found?.truncated),
          indexTruncated: Boolean(found?.indexTruncated),
        };
      } finally {
        if (activeSearchController === localController) {
          activeSearchController = undefined;
        }
      }
    };
    const controller: WorkspaceFileTreeController = createWorkspaceFileTreeController({
      workspaceCwd,
      workspaceLabel: resolveWorkspaceLabel(workspaceCwd),
      initialPrefs: {
        showHidden: true,
        respectGitignore: false,
      },
      listDirectory: (relativePath) => listFileTreeDirectory(workspaceCwd, relativePath),
      searchFiles: search,
      searchText: (folder, query, prefs, signal) => search(query, prefs, signal, folder),
    });
    fileControllersByWsKey.set(wsKey, controller);
    return controller;
  }

  function getCachedTreeEntry(workspaceCwd: string, relativePath: string) {
    const controller = fileControllersByWsKey.get(normalizeClientWorkspaceKey(workspaceCwd));
    const parent = getTreeParentRelativePath(relativePath);
    return controller?.getState().dirCache.get(parent)?.entries.find(
      (entry) => entry.relativePath === relativePath,
    );
  }

  function buildFileTreeWorkspacePickerState(selectedCwd: string | null | undefined) {
    const primary = resolveActiveWorkspaceForDock();
    const paths = listSelectableWorkspacePaths(primary);
    if (
      selectedCwd &&
      !isFallbackRootCwd(selectedCwd) &&
      !paths.some((p) => normalizeClientWorkspaceKey(p) === normalizeClientWorkspaceKey(selectedCwd))
    ) {
      paths.push(selectedCwd);
    }
    const cleanPaths = paths.filter((path) => !isFallbackRootCwd(path));
    const effectiveSelected =
      selectedCwd && !isFallbackRootCwd(selectedCwd)
        ? selectedCwd
        : isFallbackRootCwd(primary)
          ? null
          : primary;
    return {
      items: cleanPaths.map((path) => ({ id: path, path })),
      selectedPath: effectiveSelected,
    };
  }

  function setSelectedFilesWorkspace(
    workspaceCwd: string,
    opts?: { readonly syncMountedFilesTab?: boolean },
  ) {
    if (!workspaceCwd || isFallbackRootCwd(workspaceCwd)) return;
    activeFilesWorkspaceCwd = workspaceCwd;
    inlineNavigatorWorkspaceCwd = workspaceCwd;
    if (activePrimaryContextKey) {
      const st = getOrCreateDockState(activePrimaryContextKey);
      st.filesWorkspaceCwd = workspaceCwd;
      st.inlineNavigatorWorkspaceCwd = workspaceCwd;
      st.guideWorkspaceCwd = workspaceCwd;
    }
    if (opts?.syncMountedFilesTab && companionDock?.getTabIds().includes(FILES_TAB_ID)) {
      const ctrl = ensureWorkspaceFilesDockTab(workspaceCwd, { activate: false });
      if (ctrl) {
        void ctrl.loadDirectory('');
      }
    }
  }

  function chooseInlineNavigatorWorkspace(cwd: string) {
    if (closed || !cwd || isFallbackRootCwd(cwd)) return;
    if (bootedAsFilesEntrypoint) {
      userSelectedPrimaryWorkspace = true;
    }
    setSelectedFilesWorkspace(cwd, { syncMountedFilesTab: true });
    syncGuideWorkspace();
    syncFilesPageWorkspace();
    syncInlineNavigatorForActiveTab();
    syncWorkbenchOrganizer();
  }

  function syncFilesPageWorkspace() {
    if (!filesPageWorkspacePicker) return;
    if (
      companionDock?.getActiveTabId() !== FILES_TAB_ID ||
      !shell?.getLayout().companionOpen
    ) {
      filesPageWorkspacePicker.close();
      return;
    }
    filesPageWorkspacePicker.update(
      buildFileTreeWorkspacePickerState(activeFilesWorkspaceCwd),
    );
  }

  function syncInlineNavigatorForActiveTab() {
    const layout = shell?.getLayout();
    const activeRec = getActiveFileTabRecord();

    for (const rec of fileTabsById.values()) {
      if (rec !== activeRec) {
        rec.viewer.setNavigatorOpen(false);
        rec.viewer.setBodyInert(false);
      }
    }

    if (!inlineNavigatorOpen || !activeRec || !layout?.companionOpen) {
      inlineNavWorkspacePicker?.close();
      if (inlineNavigator?.root.parentElement) {
        inlineNavigator.root.remove();
      }
      if (activeRec) {
        activeRec.viewer.setNavigatorOpen(false);
        activeRec.viewer.setBodyInert(false);
      }
      return;
    }

    const targetWs =
      inlineNavigatorWorkspaceCwd && !isFallbackRootCwd(inlineNavigatorWorkspaceCwd)
        ? inlineNavigatorWorkspaceCwd
        : activeRec.workspaceCwd;
    inlineNavigatorWorkspaceCwd = targetWs;

    if (!inlineNavWorkspacePicker) {
      const picker = mountWorkspacePicker({
        doc,
        overlayParent: getOverlayRoot(container),
        side: 'bottom',
        align: 'start',
        ...buildFileTreeWorkspacePickerState(targetWs),
        onSelect: (item) => {
          chooseInlineNavigatorWorkspace(item.path);
        },
        onAddWorkspace: () => {
          openDirectoryModal(
            inlineNavigatorWorkspaceCwd ?? activeRec.workspaceCwd,
            picker.trigger,
            (picked) => {
              chooseInlineNavigatorWorkspace(picked);
            },
          );
        },
      });
      inlineNavWorkspacePicker = picker;
    } else {
      inlineNavWorkspacePicker.update(buildFileTreeWorkspacePickerState(targetWs));
    }

    const controller = getOrCreateFileController(targetWs);
    const activeRel = getActiveFileRelForWorkspace(targetWs);
    const pinnedPaths = getPinnedPathsForWorkspace(targetWs);
    if (!inlineNavigator) {
      inlineNavigator = mountFileNavigator({
        container: activeRec.viewer.navigatorHost,
        labels: searchLabels(() => inlineNavigatorWorkspaceCwd ?? undefined),
        doc,
        controller,
        workspaceControl: inlineNavWorkspacePicker.element,
        page: false,
        searchBarVisible: true,
        showHiddenToggle: false,
        activeRelativePath: activeRel,
        pinnedPaths,
        onSelectFile: (rel, line) => {
          const selectedWs = inlineNavigatorWorkspaceCwd ?? activeRec.workspaceCwd;
          if (line !== undefined && inlineNavigator?.getMode() !== 'push') {
            inlineNavigatorOpen = false;
            syncInlineNavigatorForActiveTab();
          }
          return openWorkspaceFileTab(selectedWs, rel, line === undefined ? undefined : { line });
        },
        ...buildFileTreeMutationHandlers(
          () => inlineNavigatorWorkspaceCwd ?? activeRec.workspaceCwd,
        ),
        onClose: () => {
          inlineNavigatorOpen = false;
          syncInlineNavigatorForActiveTab();
        },
        onModeChange: (mode) => {
          const cur = getActiveFileTabRecord();
          cur?.viewer.setBodyInert(inlineNavigatorOpen && mode === 'fill');
        },
        getReturnFocusTarget: () => getActiveFileTabRecord()?.viewer.navigatorToggleBtn ?? null,
      });
    } else {
      if (inlineNavigator.root.parentElement !== activeRec.viewer.navigatorHost) {
        activeRec.viewer.navigatorHost.appendChild(inlineNavigator.root);
      }
      inlineNavigator.setController(controller);
      inlineNavigator.setActivePath(activeRel);
      inlineNavigator.setPinnedPaths(pinnedPaths);
    }

    activeRec.viewer.setNavigatorOpen(true);
    void controller.loadDirectory('');
    const mode = inlineNavigator.measureLayout();
    activeRec.viewer.setBodyInert(mode === 'fill');
    inlineNavigator.syncNow();
  }

  function syncSideChatTabStatus() {
    if (!companionDock || !companionDock.getTabIds().includes(SIDE_CHAT_TAB_ID)) {
      sideChatLastStatus = 'idle';
      sideChatUnreadAttention = false;
      return;
    }
    const sideChatActive =
      Boolean(shell?.getLayout().companionOpen) &&
      companionDock.getActiveTabId() === SIDE_CHAT_TAB_ID;
    const sideSessionId = companionPane?.bridge.getActiveSessionId();
    const summary = sideSessionId ? findKnownSession(sideSessionId) : undefined;
    if (sideSessionId !== sideChatLastSessionId) {
      sideChatLastSessionId = sideSessionId;
      sideChatLastState = summary?.state;
      sideChatUnreadAttention = false;
    } else if (sideChatActive) {
      sideChatUnreadAttention = false;
      sideChatLastState = summary?.state;
    } else if (summary) {
      const wasActive =
        sideChatLastState === 'running' ||
        sideChatLastState === 'starting' ||
        sideChatLastState === 'requires_action';
      const nowSettled =
        summary.state === 'idle' ||
        summary.state === 'failed' ||
        summary.state === 'closed';
      if (wasActive && nowSettled) {
        sideChatUnreadAttention = true;
      }
      sideChatLastState = summary.state;
    }

    let nextStatus: 'idle' | 'running' | 'requires_action' | 'attention' = 'idle';
    if (
      summary &&
      ((summary.pendingRequestCount ?? 0) > 0 || summary.state === 'requires_action')
    ) {
      nextStatus = 'requires_action';
    } else if (
      summary &&
      (summary.state === 'running' || summary.state === 'starting')
    ) {
      nextStatus = 'running';
    } else if (sideChatUnreadAttention && !sideChatActive) {
      nextStatus = 'attention';
    }

    if (nextStatus !== sideChatLastStatus) {
      sideChatLastStatus = nextStatus;
      companionDock.updateTab(SIDE_CHAT_TAB_ID, { status: nextStatus });
    }
  }

  function syncOpenFileTabDescriptions() {
    if (!companionDock) return;
    const mountedRecords: OpenFileTabRecord[] = [];
    for (const tabId of companionDock.getTabIds()) {
      const rec = fileTabsById.get(tabId);
      if (rec) mountedRecords.push(rec);
    }
    if (mountedRecords.length === 0) return;

    const allWsPaths: string[] = [...getAuthorizedWorkspacesForLinks()];
    const seenWsKeys = new Set(allWsPaths.map((p) => normalizeClientWorkspaceKey(p)));
    for (const rec of mountedRecords) {
      const k = normalizeClientWorkspaceKey(rec.workspaceCwd);
      if (k && !seenWsKeys.has(k)) {
        seenWsKeys.add(k);
        allWsPaths.push(rec.workspaceCwd);
      }
    }
    const dist = distinguishingPathSuffixes(allWsPaths.map((path) => ({ id: path, path })));
    const labelByWsKey = new Map(
      dist.map((d) => [normalizeClientWorkspaceKey(d.path), d.distinguishingSuffix || d.name]),
    );

    const entries: DisambiguatableFileEntry[] = mountedRecords.map((rec) => ({
      id: rec.tabId,
      workspaceCwd: rec.workspaceCwd,
      relativePath: rec.relativePath,
      name: rec.relativePath.split('/').at(-1) || rec.relativePath,
      workspaceLabel:
        labelByWsKey.get(normalizeClientWorkspaceKey(rec.workspaceCwd)) ||
        resolveWorkspaceLabel(rec.workspaceCwd),
    }));
    const descById = computeDisambiguatedFileDescriptions(entries);
    for (const rec of mountedRecords) {
      companionDock.updateTab(rec.tabId, {
        description: descById.get(rec.tabId) ?? '',
      });
    }
  }

  function syncCompanionDockVisibility() {
    if (!shell) return;
    const layout = shell.getLayout();
    primaryPane?.syncHeaderVisibility(layout);
    companionPane?.syncHeaderVisibility(layout);
    companionDock?.setCloseDockLabel(
      layout.companionMode === 'takeover' ? 'Back to conversation' : 'Close panel',
    );
    companionDock?.setFullscreenState(layout.companionMode === 'fullscreen', {
      hidden: layout.isNarrow || bootedAsFilesEntrypoint,
    });
    if (companionDock) {
      companionDock.closeDockBtn.hidden = bootedAsFilesEntrypoint;
    }
    companionDock?.setAddTabVisible(
      !companionDock.getTabIds().includes(GUIDE_TAB_ID),
    );
    syncOpenFileTabDescriptions();
    syncGuideWorkspace();
    syncFilesPageWorkspace();
    syncInlineNavigatorForActiveTab();
    syncSideChatTabStatus();
  }

  function resolveActiveWorkspaceForDock(): string {
    return (
      primaryPane?.bridge.getActiveSummary()?.cwd ||
      primaryPane?.getCurrentCwd() ||
      snapshot?.defaultWorkspaceCwd ||
      listSelectableWorkspacePaths()[0] ||
      ''
    );
  }

  function resolvePreferredFilesWorkspaceForDock(): string {
    const st = activePrimaryContextKey
      ? dockStateByContextKey.get(activePrimaryContextKey)
      : undefined;
    const candidates = [
      activeFilesWorkspaceCwd,
      inlineNavigatorWorkspaceCwd,
      st?.filesWorkspaceCwd,
      st?.inlineNavigatorWorkspaceCwd,
      st?.guideWorkspaceCwd,
      resolveActiveWorkspaceForDock(),
    ];
    for (const candidate of candidates) {
      if (candidate && !isFallbackRootCwd(candidate)) {
        return candidate;
      }
    }
    return '';
  }

  function guideWorkspaceState() {
    const primary = resolveActiveWorkspaceForDock();
    const chosen = activePrimaryContextKey
      ? dockStateByContextKey.get(activePrimaryContextKey)?.guideWorkspaceCwd
      : undefined;
    const paths = listSelectableWorkspacePaths(primary).filter(path => !isFallbackRootCwd(path));
    const selectedPath = chosen && paths.includes(chosen) ? chosen : primary;
    return {
      items: paths.map(path => ({ id: path, path })),
      selectedPath: isFallbackRootCwd(selectedPath) ? null : selectedPath,
    };
  }

  function syncGuideWorkspace() {
    if (!guideWorkspace) return;
    if (companionDock?.getActiveTabId() !== GUIDE_TAB_ID || !shell?.getLayout().companionOpen) {
      guideWorkspace.close();
      return;
    }
    guideWorkspace.update(guideWorkspaceState());
  }

  function chooseGuideWorkspace(cwd: string) {
    if (!activePrimaryContextKey || closed) return;
    getOrCreateDockState(activePrimaryContextKey).guideWorkspaceCwd = cwd;
    syncGuideWorkspace();
  }

  function parkCompanionGuideTab() {
    if (!companionDock) return;
    guideWorkspace?.close();
    if (companionDock.getTabIds().includes(GUIDE_TAB_ID)) {
      companionDock.removeTab(GUIDE_TAB_ID);
    }
    if (companionGuide && guideParkHost) {
      guideParkHost.appendChild(companionGuide.root);
    }
  }

  function makePrimaryDraftContextKey(cwd: string): string {
    return `draft:${normalizeClientWorkspaceKey(cwd || '/') || '/'}`;
  }

  function makePrimarySessionContextKey(sessionId: string): string {
    return `session:${sessionId}`;
  }

  function getOrCreateDockState(contextKey: string): SessionDockState {
    let st = dockStateByContextKey.get(contextKey);
    if (!st) {
      st = {
        companionOpen: false,
        companionFullscreen: false,
        hasExplicitOpenPreference: false,
        userExplicitlyClosedDock: false,
        tabOrder: [],
        activeTabId: null,
        filesWorkspaceCwd: null,
        inlineNavigatorOpen: false,
        inlineNavigatorWorkspaceCwd: null,
        sideChatSessionId: null,
        sideChatDraftCwd: null,
      };
      dockStateByContextKey.set(contextKey, st);
    }
    return st;
  }

  function markCurrentDockOpenPreference(open: boolean, explicitClose = false): void {
    if (!activePrimaryContextKey) return;
    const st = getOrCreateDockState(activePrimaryContextKey);
    st.companionOpen = open;
    st.hasExplicitOpenPreference = true;
    st.userExplicitlyClosedDock = explicitClose;
  }

  function mountFileRecordInDock(rec: OpenFileTabRecord, activate: boolean): void {
    if (!companionDock) return;
    const fileName = rec.relativePath.split('/').at(-1) || rec.relativePath;
    companionDock.upsertTab(
      {
        id: rec.tabId,
        label: fileName,
        title: `${rec.relativePath} · ${rec.workspaceCwd}`,
        icon: classifyFileIcon(fileName),
        closable: true,
        dirty: rec.viewer.isDirty(),
        pinned: isFileRecordPinned(rec),
        content: rec.hostEl,
      },
      { activate },
    );
    if (!switchingDockContext) {
      syncOpenFileTabDescriptions();
    }
  }

  function parkFileRecord(rec: OpenFileTabRecord): void {
    if (inlineNavigator?.root.parentElement === rec.viewer.navigatorHost) {
      inlineNavigator.root.remove();
    }
    companionDock?.removeTab(rec.tabId);
    if (fileTabsParkHost) {
      fileTabsParkHost.appendChild(rec.hostEl);
    }
  }

  function isFileTabReferencedByOtherSession(
    tabId: string,
    excludeContextKey: string | null,
  ): boolean {
    for (const [key, st] of dockStateByContextKey.entries()) {
      if (key === excludeContextKey) continue;
      if (st.tabOrder.includes(tabId)) return true;
    }
    return false;
  }

  function saveActiveDockState(contextKey: string): void {
    if (!shell || !companionDock) return;
    const layout = shell.getLayout();
    const st = getOrCreateDockState(contextKey);
    st.companionOpen = layout.desiredCompanionOpen;
    st.companionFullscreen = layout.companionFullscreen;
    const currentTabs = companionDock.getTabIds();
    // Keep session-local tabs in st.tabOrder; globally pinned open files live in openPinnedFileTabIds
    st.tabOrder = currentTabs.filter((id) => !openPinnedFileTabIds.has(id));
    st.activeTabId = companionDock.getActiveTabId();
    st.filesWorkspaceCwd = activeFilesWorkspaceCwd;
    st.inlineNavigatorOpen = inlineNavigatorOpen;
    st.inlineNavigatorWorkspaceCwd = inlineNavigatorWorkspaceCwd;
    if (companionBoundContextKey === contextKey) {
      st.sideChatSessionId = companionPane?.bridge.getActiveSessionId() ?? null;
      st.sideChatDraftCwd = companionPane?.getCurrentCwd() ?? null;
    }
  }

  function parkAllMountedDockTabs(): void {
    if (!companionDock) return;
    for (const id of companionDock.getTabIds()) {
      if (id === GUIDE_TAB_ID) {
        parkCompanionGuideTab();
      } else if (id === SIDE_CHAT_TAB_ID) {
        companionDock.removeTab(SIDE_CHAT_TAB_ID);
        if (companionPane && companionParkHost) {
          companionParkHost.appendChild(companionPane.rootEl);
        }
      } else if (id === FILES_TAB_ID) {
        companionDock.removeTab(FILES_TAB_ID);
        if (filesPage && filesParkHost) {
          filesParkHost.appendChild(filesPage.root);
        }
      } else {
        const rec = fileTabsById.get(id);
        if (rec) {
          parkFileRecord(rec);
        } else {
          companionDock.removeTab(id);
        }
      }
    }
  }

  function switchPrimaryDockContext(nextKey: string): void {
    if (!shell || !companionDock) {
      activePrimaryContextKey = nextKey;
      return;
    }
    if (activePrimaryContextKey === nextKey) {
      syncGuideWorkspace();
      return;
    }

    const prevKey = activePrimaryContextKey;
    const prevDockWasOpen = shell.getLayout().desiredCompanionOpen;
    const prevActiveTabId = companionDock.getActiveTabId();

    reconcileOpenPinnedFileTabs();
    if (prevKey) {
      saveActiveDockState(prevKey);
    }

    switchingDockContext = true;
    try {
      parkAllMountedDockTabs();
      activePrimaryContextKey = nextKey;

      const hadExistingState = dockStateByContextKey.has(nextKey);
      const nextState = getOrCreateDockState(nextKey);

      // Clean out any stale session-local file tabs that were destroyed
      nextState.tabOrder = nextState.tabOrder.filter((id) => {
        if (id === GUIDE_TAB_ID || id === SIDE_CHAT_TAB_ID || id === FILES_TAB_ID) return true;
        return fileTabsById.has(id);
      });

      const carriedPinnedTabIds: string[] = [];
      for (const pinnedTabId of openPinnedFileTabIds) {
        const rec = fileTabsById.get(pinnedTabId);
        if (rec && isFileRecordPinned(rec)) {
          carriedPinnedTabIds.push(pinnedTabId);
        } else {
          openPinnedFileTabIds.delete(pinnedTabId);
        }
      }

      const combinedTabIds: string[] = [];
      const seenTabs = new Set<string>();
      for (const id of nextState.tabOrder) {
        if (!seenTabs.has(id)) {
          seenTabs.add(id);
          combinedTabIds.push(id);
        }
      }
      for (const id of carriedPinnedTabIds) {
        if (!seenTabs.has(id)) {
          seenTabs.add(id);
          combinedTabIds.push(id);
        }
      }

      let nextActiveTabId: string | null =
        nextState.activeTabId && combinedTabIds.includes(nextState.activeTabId)
          ? nextState.activeTabId
          : null;
      if (
        !nextActiveTabId &&
        prevActiveTabId &&
        carriedPinnedTabIds.includes(prevActiveTabId)
      ) {
        nextActiveTabId = prevActiveTabId;
      }
      if (!nextActiveTabId) {
        nextActiveTabId = combinedTabIds[0] ?? null;
      }

      // Restore Files workspace and Side Chat pane bindings for the target session
      activeFilesWorkspaceCwd = nextState.filesWorkspaceCwd;
      inlineNavigatorOpen = nextState.inlineNavigatorOpen;
      inlineNavigatorWorkspaceCwd = nextState.inlineNavigatorWorkspaceCwd;

      for (const id of combinedTabIds) {
        const shouldActivate = id === nextActiveTabId;
        if (id === GUIDE_TAB_ID) {
          if (!companionGuide && guideParkHost) {
            openCompanionGuideTab(shouldActivate);
          } else if (companionGuide) {
            companionDock.upsertTab(
              {
                id: GUIDE_TAB_ID,
                label: 'Start',
                title: 'Start',
                icon: 'compass',
                closable: true,
                content: companionGuide.root,
              },
              { activate: shouldActivate },
            );
          }
        } else if (id === SIDE_CHAT_TAB_ID && companionPane) {
          companionBoundContextKey = nextKey;
          if (nextState.sideChatSessionId && findKnownSession(nextState.sideChatSessionId)) {
            if (companionPane.bridge.getActiveSessionId() !== nextState.sideChatSessionId) {
              companionPane.openSession(nextState.sideChatSessionId);
            }
          } else {
            const draftCwd = nextState.sideChatDraftCwd || resolveActiveWorkspaceForDock() || '/';
            companionPane.openOrReuseDraft(draftCwd);
          }
          companionDock.upsertTab(
            {
              id: SIDE_CHAT_TAB_ID,
              label: 'Side Chat',
              title: 'Extra Side Chat',
              icon: 'chat',
              closable: true,
              content: companionPane.rootEl,
            },
            { activate: shouldActivate },
          );
        } else if (id === FILES_TAB_ID) {
          const wsForFiles = nextState.filesWorkspaceCwd || resolveActiveWorkspaceForDock();
          if (wsForFiles && !isFallbackRootCwd(wsForFiles)) {
            const ctrl = ensureWorkspaceFilesDockTab(wsForFiles, { activate: shouldActivate });
            if (ctrl) {
              void ctrl.loadDirectory('');
            }
          }
        } else {
          const rec = fileTabsById.get(id);
          if (rec) {
            mountFileRecordInDock(rec, shouldActivate);
          }
        }
      }

      if (nextActiveTabId && companionDock.getTabIds().includes(nextActiveTabId)) {
        companionDock.selectTab(nextActiveTabId);
        const activeFile = fileTabsById.get(nextActiveTabId);
        if (activeFile?.viewer.isDehydrated()) {
          void activeFile.viewer.rehydrate();
        }
      }

      let nextCompanionOpen = false;
      if (hadExistingState && nextState.hasExplicitOpenPreference) {
        if (nextState.companionOpen && combinedTabIds.length > 0) {
          nextCompanionOpen = true;
        } else if (
          !nextState.userExplicitlyClosedDock &&
          carriedPinnedTabIds.length > 0 &&
          prevDockWasOpen
        ) {
          nextCompanionOpen = true;
        }
      } else if (carriedPinnedTabIds.length > 0 && prevDockWasOpen) {
        nextCompanionOpen = true;
      }

      shell.setCompanionOpen(nextCompanionOpen);
      shell.setCompanionFullscreen(nextCompanionOpen ? nextState.companionFullscreen : false);
    } finally {
      switchingDockContext = false;
    }

    syncCompanionDockVisibility();
    syncWorkbenchOrganizer();
  }

  function migratePrimaryDockContext(fromKey: string, toKey: string): void {
    if (fromKey === toKey) return;
    if (activePrimaryContextKey === fromKey) {
      saveActiveDockState(fromKey);
      activePrimaryContextKey = toKey;
    }
    if (companionBoundContextKey === fromKey) {
      companionBoundContextKey = toKey;
    }
    const existing = dockStateByContextKey.get(fromKey);
    if (existing) {
      dockStateByContextKey.delete(fromKey);
      dockStateByContextKey.set(toKey, existing);
    }
    companionPane?.migrateDraftScope(fromKey, toKey);
  }

  function cleanupDeletedSessionDockState(sessionId: string): void {
    const deletedKey = makePrimarySessionContextKey(sessionId);
    const removed = dockStateByContextKey.get(deletedKey);
    dockStateByContextKey.delete(deletedKey);
    for (const st of dockStateByContextKey.values()) {
      if (st.sideChatSessionId === sessionId) {
        st.sideChatSessionId = null;
      }
    }
    if (removed) {
      const mountedIds = new Set(companionDock?.getTabIds() ?? []);
      for (const tabId of removed.tabOrder) {
        if (
          tabId === GUIDE_TAB_ID ||
          tabId === SIDE_CHAT_TAB_ID ||
          tabId === FILES_TAB_ID ||
          openPinnedFileTabIds.has(tabId) ||
          mountedIds.has(tabId)
        ) {
          continue;
        }
        if (!isFileTabReferencedByOtherSession(tabId, null)) {
          const rec = fileTabsById.get(tabId);
          if (rec && !rec.viewer.isDirty()) {
            destroyFileTabRecord(rec);
          }
        }
      }
    }
  }

  function openCompanionGuideTab(activate = true) {
    if (!shell || !companionDock || !guideParkHost) return;
    if (!companionGuide) {
      const picker = mountWorkspacePicker({
        doc,
        container: shell.companionHost,
        side: 'bottom',
        ...guideWorkspaceState(),
        onSelect: item => chooseGuideWorkspace(item.path),
        onAddWorkspace() {
          const context = activePrimaryContextKey;
          openDirectoryModal(guideWorkspaceState().selectedPath ?? undefined, picker.trigger, cwd => {
            if (activePrimaryContextKey === context) chooseGuideWorkspace(cwd);
          });
        },
      });
      guideWorkspace = picker;
      companionGuide = mountCompanionGuide({
        container: guideParkHost,
        doc,
        ariaLabel: 'Right panel navigation',
        controls: picker.element,
        entries: [
          {
            id: 'side-chat',
            title: 'Side Chat',
            description: 'Open a separate conversation',
            icon: 'chat',
          },
          {
            id: 'files',
            title: 'Files',
            description: 'Browse, search, and edit files',
            icon: 'files',
          },
        ],
        onSelect: (entryId) => {
          const targetWs = guideWorkspaceState().selectedPath;
          if (entryId === 'side-chat') {
            void openSideChatFromPrimary(targetWs ?? '/');
            parkCompanionGuideTab();
            syncCompanionDockVisibility();
            return;
          }
          if (entryId === 'files') {
            if (!targetWs) {
              showNotice('Select a workspace first to browse files.');
              return;
            }
            parkCompanionGuideTab();
            void openFilesForWorkspace(targetWs);
          }
        },
      });
    }
    companionDock.upsertTab(
      {
        id: GUIDE_TAB_ID,
        label: 'Start',
        title: 'Start',
        icon: 'compass',
        closable: true,
        content: companionGuide.root,
      },
      { activate },
    );
    markCurrentDockOpenPreference(true, false);
    shell.setCompanionOpen(true);
    syncCompanionDockVisibility();
    syncWorkbenchOrganizer();
  }

  function ensureSideChatDockTab(activate = true) {
    if (!companionDock || !companionPane) return;
    companionDock.upsertTab(
      {
        id: SIDE_CHAT_TAB_ID,
        label: 'Side Chat',
        title: 'Extra Side Chat',
        icon: 'chat',
        closable: true,
        content: companionPane.rootEl,
      },
      { activate },
    );
    syncCompanionDockVisibility();
  }

  function enforceCleanViewerLruLimit(activeTabId: string | null) {
    const cleanMounted = Array.from(fileTabsById.values()).filter(
      (rec) => !rec.needsInitialLoad && !rec.viewer.isDehydrated() && !rec.viewer.isDirty(),
    );
    if (cleanMounted.length <= MAX_MOUNTED_CLEAN_VIEWERS) return;
    const evictable = cleanMounted
      .filter((rec) => rec.tabId !== activeTabId)
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
    let excess = cleanMounted.length - MAX_MOUNTED_CLEAN_VIEWERS;
    for (const candidate of evictable) {
      if (excess <= 0) break;
      if (candidate.viewer.dehydrate()) {
        excess -= 1;
      }
    }
  }

  function ensureWorkspaceFilesDockTab(
    workspaceCwd: string,
    opts?: { readonly activate?: boolean },
  ): WorkspaceFileTreeController | undefined {
    if (!shell || !companionDock || !filesParkHost || !workspaceCwd) return undefined;
    const controller = getOrCreateFileController(workspaceCwd);
    setSelectedFilesWorkspace(workspaceCwd);
    const pinnedPaths = getPinnedPathsForWorkspace(workspaceCwd);
    const activeRel = getActiveFileRelForWorkspace(workspaceCwd);

    if (!filesPageWorkspacePicker) {
      const picker = mountWorkspacePicker({
        doc,
        overlayParent: getOverlayRoot(container),
        side: 'bottom',
        align: 'start',
        ...buildFileTreeWorkspacePickerState(workspaceCwd),
        onSelect: (item) => {
          if (bootedAsFilesEntrypoint) {
            userSelectedPrimaryWorkspace = true;
          }
          void openWorkspaceFilesTab(item.path);
        },
        onAddWorkspace: () => {
          openDirectoryModal(
            activeFilesWorkspaceCwd ?? workspaceCwd,
            picker.trigger,
            (picked) => {
              if (bootedAsFilesEntrypoint) {
                userSelectedPrimaryWorkspace = true;
              }
              void openWorkspaceFilesTab(picked);
            },
          );
        },
      });
      filesPageWorkspacePicker = picker;
    } else {
      filesPageWorkspacePicker.update(buildFileTreeWorkspacePickerState(workspaceCwd));
    }

    if (!filesPage) {
      filesPage = mountFilesPage({
        labels: searchLabels(() => activeFilesWorkspaceCwd ?? undefined),
        showHiddenToggle: false,
        container: shell.companionHost,
        doc,
        controller,
        workspaceControl: filesPageWorkspacePicker.element,
        activeRelativePath: activeRel,
        pinnedPaths,
        onSelectFile: (rel, line) => {
          const targetWs = activeFilesWorkspaceCwd ?? workspaceCwd;
          return openWorkspaceFileTab(targetWs, rel, line === undefined ? undefined : { line });
        },
        ...buildFileTreeMutationHandlers(() => activeFilesWorkspaceCwd ?? workspaceCwd),
      });
    } else {
      filesPage.setController(controller);
      filesPage.setPinnedPaths(pinnedPaths);
      filesPage.setActivePath(activeRel);
    }

    companionDock.upsertTab(
      {
        id: FILES_TAB_ID,
        label: 'Files',
        title: `Files · ${workspaceCwd}`,
        icon: 'files',
        closable: true,
        content: filesPage.root,
      },
      { activate: opts?.activate !== false },
    );
    return controller;
  }

  async function openWorkspaceFilesTab(workspaceCwd: string, revealPath?: string): Promise<void> {
    if (!shell || !companionDock || !filesParkHost || !workspaceCwd) return;
    const controller = ensureWorkspaceFilesDockTab(workspaceCwd, { activate: true });
    if (!controller || !filesPage) return;
    markCurrentDockOpenPreference(true, false);
    shell.setCompanionOpen(true);
    syncCompanionDockVisibility();
    syncWorkbenchOrganizer();
    filesPage.syncNow();

    if (revealPath) {
      await filesPage.revealPath(revealPath);
    } else {
      await controller.loadDirectory('');
    }
    filesPage.syncNow();
  }

  async function openFilesForWorkspace(
    workspaceCwd: string,
    opts?: { readonly fullscreen?: boolean },
  ): Promise<void> {
    if (!shell || !companionDock || !workspaceCwd || isFallbackRootCwd(workspaceCwd)) return;
    setSelectedFilesWorkspace(workspaceCwd);
    const wsKey = normalizeClientWorkspaceKey(workspaceCwd);
    const wsPinned = pinnedFiles.filter(
      (pf) => normalizeClientWorkspaceKey(pf.workspaceCwd) === wsKey,
    );

    if (wsPinned.length === 0) {
      if (opts?.fullscreen) {
        shell.setCompanionFullscreen(true);
      }
      await openWorkspaceFilesTab(workspaceCwd);
      syncCompanionDockVisibility();
      return;
    }

    inlineNavigatorOpen = true;
    if (opts?.fullscreen) {
      shell.setCompanionFullscreen(true);
    }
    // Mount all workspace pinned tabs immediately in the tab bar, eagerly loading only the active
    // first tab while keeping the remaining pinned tabs lazy until clicked.
    const firstPin = wsPinned[0]!;
    const firstLoad = openWorkspaceFileTab(firstPin.workspaceCwd, firstPin.relativePath, {
      activate: true,
    });
    for (let idx = 1; idx < wsPinned.length; idx += 1) {
      const pf = wsPinned[idx]!;
      void openWorkspaceFileTab(pf.workspaceCwd, pf.relativePath, {
        activate: false,
        lazy: true,
      });
    }
    syncInlineNavigatorForActiveTab();
    if (inlineNavigator && inlineNavigator.getMode() === 'fill') {
      // On ultra-narrow (<400px) panes, auto-opening inline file tree in fill mode would completely cover the pinned file content.
      inlineNavigatorOpen = false;
      syncInlineNavigatorForActiveTab();
    }
    syncCompanionDockVisibility();
    syncWorkbenchOrganizer();
    await firstLoad;
  }

  function destroyFileTabRecord(record: OpenFileTabRecord) {
    if (inlineNavigator?.root.parentElement === record.viewer.navigatorHost) {
      inlineNavigator.root.remove();
    }
    fileTabsById.delete(record.tabId);
    companionDock?.removeTab(record.tabId);
    record.viewer.destroy();
    record.hostEl.remove();
  }

  async function revealFileLine(record: OpenFileTabRecord, line: number) {
    if (record.lineTarget === 'reload' && !record.viewer.isDirty()) {
      record.pendingRevealLine = line;
      await loadFileRecordFromDisk(record);
      return;
    }
    if (record.lineTarget === 'editor' && record.viewer.getMode() === 'view') {
      await record.viewer.enterEditMode();
    } else if (record.lineTarget === 'raw' && record.viewer.getMode() === 'view') {
      await record.viewer.enterRawMode();
    }
    record.viewer.revealLine(line);
  }

  async function loadFileRecordFromDisk(record: OpenFileTabRecord): Promise<void> {
    const gen = ++record.loadGeneration;
    const loadingLine = record.pendingRevealLine !== undefined;
    record.viewer.setLoading(true);
    const { readMode, viewerKindHint } = classifyFileReadMode(record.relativePath);
    const res: {
      readonly isError?: boolean;
      readonly content?: ReadonlyArray<{ readonly text?: string }>;
      readonly structuredContent?: Record<string, unknown>;
    } = await app
      .callActionTool('app_read_workspace_file', {
        cwd: record.workspaceCwd,
        relativePath: record.relativePath,
        mode: readMode,
        offset: 0,
        ...(readMode === 'text' ? { maxBytes: loadingLine ? MAX_EDITABLE_FILE_BYTES : INITIAL_FILE_READ_BYTES } : {}),
      })
      .catch((e) => ({
        isError: true,
        content: [{ type: 'text', text: errMsg(e) }],
      }));
    if (closed || gen !== record.loadGeneration || fileTabsById.get(record.tabId) !== record) {
      return;
    }

    if (res.isError) {
      const err = parseWorkspaceFileError(res);
      if (err.code === 'IS_DIRECTORY') {
        const ws = record.workspaceCwd;
        const rel = record.relativePath;
        const wasMounted = companionDock?.getTabIds().includes(record.tabId) ?? false;
        openPinnedFileTabIds.delete(record.tabId);
        for (const st of dockStateByContextKey.values()) {
          st.tabOrder = st.tabOrder.filter((id) => id !== record.tabId);
          if (st.activeTabId === record.tabId) st.activeTabId = null;
        }
        destroyFileTabRecord(record);
        if (wasMounted) {
          void openWorkspaceFilesTab(ws, rel);
        }
        return;
      }
      if (err.code === 'NOT_TEXT') {
        if (err.details?.readOnly) record.readOnly = true;
        const size = typeof err.details?.size === 'number' ? err.details.size : 0;
        const mimeType =
          typeof err.details?.mimeType === 'string' ? err.details.mimeType : undefined;
        record.viewer.setDocument({
          kind: 'binary',
          relativePath: record.relativePath,
          size,
          ...(mimeType ? { mimeType } : {}),
          message: err.message,
        });
        return;
      }
      record.viewer.setDocument({
        kind: 'error',
        relativePath: record.relativePath,
        ...(err.code ? { code: err.code } : {}),
        message: err.message,
      });
      return;
    }

    const data = res.structuredContent as unknown as ReadWorkspaceFileResult | undefined;
    if (!data) {
      record.viewer.setDocument({
        kind: 'error',
        relativePath: record.relativePath,
        message: 'Empty response while reading file.',
      });
      return;
    }

    // In-workspace aliases share a single editor and pin. Keep the selected path for navigation.
    record.readOnly = Boolean(data.readOnly);
    record.targetRelativePath = data.canonicalRelativePath ?? data.relativePath;
    const canonicalTabId = makeCanonicalFileTabId(data.workspaceCwd, record.targetRelativePath);
    if (canonicalTabId !== record.tabId && companionDock) {
      const wasMounted = companionDock.getTabIds().includes(record.tabId);
      const existingCanonical = fileTabsById.get(canonicalTabId);
      if (existingCanonical && existingCanonical !== record) {
        const pendingLine = record.pendingRevealLine;
        const pendingHeading = record.pendingScrollHeading;
        const oldId = record.tabId;
        openPinnedFileTabIds.delete(oldId);
        for (const st of dockStateByContextKey.values()) {
          st.tabOrder = st.tabOrder.map((id) => (id === oldId ? canonicalTabId : id));
          if (st.activeTabId === oldId) st.activeTabId = canonicalTabId;
        }
        destroyFileTabRecord(record);
        if (wasMounted) {
          setFileDisplayPath(existingCanonical, data.relativePath);
          existingCanonical.lastAccessedAt = ++fileTabAccessSeq;
          if (!companionDock.getTabIds().includes(existingCanonical.tabId)) {
            mountFileRecordInDock(existingCanonical, true);
          } else {
            companionDock.selectTab(existingCanonical.tabId);
          }
          companionDock.flashActivePane();
        }
        if (pendingLine !== undefined) await revealFileLine(existingCanonical, pendingLine);
        if (pendingHeading !== undefined) existingCanonical.viewer.scrollToHeading(pendingHeading);
        syncWorkbenchOrganizer();
        return;
      }
      const oldTabId = record.tabId;
      const wasActive = companionDock.getActiveTabId() === oldTabId;
      const wasPinnedOpen = openPinnedFileTabIds.has(oldTabId);
      fileTabsById.delete(oldTabId);
      openPinnedFileTabIds.delete(oldTabId);
      for (const st of dockStateByContextKey.values()) {
        st.tabOrder = st.tabOrder.map((id) => (id === oldTabId ? canonicalTabId : id));
        if (st.activeTabId === oldTabId) st.activeTabId = canonicalTabId;
      }
      companionDock.removeTab(oldTabId);
      record.tabId = canonicalTabId;
      record.workspaceCwd = data.workspaceCwd;
      record.relativePath = data.relativePath;
      fileTabsById.set(canonicalTabId, record);
      if (wasPinnedOpen || isFileRecordPinned(record)) {
        openPinnedFileTabIds.add(canonicalTabId);
      }
      if (wasMounted) {
        mountFileRecordInDock(record, wasActive);
      } else if (fileTabsParkHost) {
        fileTabsParkHost.appendChild(record.hostEl);
      }
      record.viewer.setRelativePath(data.relativePath);
    }

    let viewerDoc: FileViewerDocument;
    if (
      data.mode === 'bytes' &&
      viewerKindHint === 'image' &&
      typeof data.base64 === 'string'
    ) {
      viewerDoc = {
        kind: 'image',
        relativePath: record.relativePath,
        bytes: decodeBase64ToUint8Array(data.base64),
        mimeType: data.mimeType || 'application/octet-stream',
        size: data.size,
        version: data.version,
      };
    } else if (data.mode === 'text' && typeof data.content === 'string') {
      // Keep read-only Markdown in Preview/Raw mode when its content fits in memory;
      // oversized (>1 MiB) line jumps fall back to paged source lines.
      const previewMarkdown =
        viewerKindHint === 'markdown' && (!loadingLine || data.editable || data.eof);
      record.lineTarget =
        previewMarkdown && data.editable
          ? 'editor'
          : previewMarkdown && data.eof
            ? 'raw'
            : !loadingLine && !data.editable && (previewMarkdown || !data.eof)
              ? 'reload'
              : 'source';
      viewerDoc = {
        kind: previewMarkdown ? 'markdown' : 'text',
        relativePath: record.relativePath,
        content: data.content,
        size: data.size,
        eof: data.eof,
        ...(data.nextOffset !== undefined ? { nextOffset: data.nextOffset } : {}),
        version: data.eof && data.contentSha256 ? data.contentSha256 : data.version,
        editable: data.editable,
        ...(data.notEditableReason ? { notEditableReason: data.notEditableReason } : {}),
      };
    } else {
      viewerDoc = {
        kind: 'binary',
        relativePath: record.relativePath,
        size: data.size,
        mimeType: data.mimeType,
      };
    }

    record.viewer.setDocument(viewerDoc, data.readOnly ? { initialMode: 'raw' } : undefined);
    if (record.pendingRevealLine !== undefined) {
      const line = record.pendingRevealLine;
      record.pendingRevealLine = undefined;
      await revealFileLine(record, line);
    } else if (record.pendingScrollHeading !== undefined) {
      const heading = record.pendingScrollHeading;
      record.pendingScrollHeading = undefined;
      record.viewer.scrollToHeading(heading);
    }
    if (filesPage && activeFilesWorkspaceCwd) {
      filesPage.setActivePath(getActiveFileRelForWorkspace(activeFilesWorkspaceCwd));
    }
    syncWorkbenchOrganizer();
  }

  function handleMarkdownLinkClick(
    rawUri: string,
    baseWorkspaceCwd: string | undefined,
    baseRelativeFilePath: string | undefined,
    sourceViewer?: MountedFileViewer,
  ) {
    const resolved = resolveMarkdownWorkspaceLink({
      rawUri,
      ...(baseWorkspaceCwd ? { baseWorkspaceCwd } : {}),
      ...(baseRelativeFilePath ? { baseRelativeFilePath } : {}),
      authorizedWorkspaces: getAuthorizedWorkspacesForLinks(),
    });
    if (!resolved) {
      showNotice('Link target is outside authorized workspaces.');
      return;
    }
    if (resolved.kind === 'external') {
      void app.openExternalUrl(resolved.url);
      return;
    }
    if (resolved.kind === 'heading') {
      sourceViewer?.scrollToHeading(resolved.slug);
      return;
    }
    if (!resolved.relativePath) {
      void openWorkspaceFilesTab(resolved.workspaceCwd);
      return;
    }
    void openWorkspaceFileTab(resolved.workspaceCwd, resolved.relativePath, {
      ...(resolved.line !== undefined ? { line: resolved.line } : {}),
      ...(resolved.heading ? { heading: resolved.heading } : {}),
    });
  }

  async function openWorkspaceFileTab(
    workspaceCwd: string,
    relativePath: string,
    opts?: {
      readonly line?: number;
      readonly heading?: string;
      readonly activate?: boolean;
      readonly lazy?: boolean;
    },
  ): Promise<void> {
    if (!shell || !companionDock || !workspaceCwd) return;
    const shouldActivate = opts?.activate !== false;
    const isLazy = Boolean(opts?.lazy) && !shouldActivate;
    const reqRel = normalizeClientRelativePath(relativePath);
    if (reqRel === null) {
      showError('Cannot open file outside the workspace.');
      return;
    }
    if (!reqRel) {
      await openWorkspaceFilesTab(workspaceCwd);
      return;
    }

    // A listing can identify an editor we already own. New tabs still read the requested
    // path so the host verifies its current target and access before any edit.
    const entry = getCachedTreeEntry(workspaceCwd, reqRel);
    const knownTarget = entry?.kind === 'file' && !entry.readOnly && entry.canonicalRelativePath;
    const tabId = makeCanonicalFileTabId(workspaceCwd, reqRel);
    const existing = fileTabsById.get(
      knownTarget ? makeCanonicalFileTabId(workspaceCwd, knownTarget) : tabId,
    );
    if (existing) {
      if (shouldActivate) {
        setFileDisplayPath(existing, reqRel);
        existing.lastAccessedAt = ++fileTabAccessSeq;
      }
      if (opts?.line !== undefined) existing.pendingRevealLine = opts.line;
      if (opts?.heading !== undefined) existing.pendingScrollHeading = opts.heading;
      if (isFileRecordPinned(existing)) {
        openPinnedFileTabIds.add(existing.tabId);
      }
      if (!companionDock.getTabIds().includes(existing.tabId)) {
        mountFileRecordInDock(existing, shouldActivate);
      } else if (shouldActivate) {
        companionDock.selectTab(existing.tabId);
      }
      if (shouldActivate) {
        markCurrentDockOpenPreference(true, false);
        shell.setCompanionOpen(true);
        companionDock.flashActivePane();
      }
      syncCompanionDockVisibility();
      syncWorkbenchOrganizer();
      if (shouldActivate) {
        if (existing.needsInitialLoad) {
          existing.needsInitialLoad = false;
          await loadFileRecordFromDisk(existing);
        } else if (existing.viewer.isDehydrated()) {
          await existing.viewer.rehydrate();
        } else {
          if (existing.pendingRevealLine !== undefined) {
            const line = existing.pendingRevealLine;
            existing.pendingRevealLine = undefined;
            await revealFileLine(existing, line);
          }
          if (existing.pendingScrollHeading !== undefined) {
            const heading = existing.pendingScrollHeading;
            existing.pendingScrollHeading = undefined;
            existing.viewer.scrollToHeading(heading);
          }
        }
        enforceCleanViewerLruLimit(existing.tabId);
      }
      return;
    }

    const hostEl = el('div', 'panel-file-tab-host');
    const fileName = reqRel.split('/').at(-1) || reqRel;
    const record: OpenFileTabRecord = {
      tabId,
      workspaceCwd,
      relativePath: reqRel,
      targetRelativePath: reqRel,
      readOnly: Boolean(entry?.readOnly),
      hostEl,
      viewer: undefined as unknown as MountedFileViewer,
      loadGeneration: 0,
      lastAccessedAt: ++fileTabAccessSeq,
      ...(isLazy ? { needsInitialLoad: true } : {}),
      ...(opts?.line !== undefined ? { pendingRevealLine: opts.line } : {}),
      ...(opts?.heading !== undefined ? { pendingScrollHeading: opts.heading } : {}),
    };

    const quoteSelectionToPrimaryChat = (selection: FileViewerSelectionContext) => {
      if (bootedAsFilesEntrypoint || !primaryPane) return;
      const activeKey = primaryPane.bridge.store.activeSessionKey;
      if (!activeKey) return;
      const snap = primaryPane.bridge.store.composer.getSnapshot(activeKey);
      if (snap.locked) return;
      const lineSuffix =
        selection.startLine !== undefined
          ? selection.endLine !== undefined && selection.endLine > selection.startLine
            ? `:${selection.startLine}-${selection.endLine}`
            : `:${selection.startLine}`
          : '';
      const header = `\`${selection.relativePath}${lineSuffix}\``;
      const fence = selection.selectedText.includes('```') ? '````' : '```';
      const snippet = `${header}\n${fence}\n${selection.selectedText}\n${fence}`;
      const existing = snap.text;
      const nextText =
        existing.trim().length > 0
          ? `${existing.replace(/\s+$/, '')}\n\n${snippet}\n`
          : `${snippet}\n`;
      primaryPane.bridge.store.composer.setText(activeKey, nextText);
      primaryPane.panel.flushNow();
      const layout = shell?.getLayout();
      if (layout?.companionFullscreen) {
        shell?.setCompanionFullscreen(false);
      } else if (layout?.isNarrow && layout.companionOpen) {
        shell?.setCompanionOpen(false);
      }
      primaryPane.panel.focusComposer();
    };

    const viewer = mountFileViewer({
      container: hostEl,
      doc,
      relativePath: reqRel,
      getAbsolutePath: () => joinWorkspaceAbsolutePath(record.workspaceCwd, record.relativePath),
      openBreadcrumbPicker: (segment) =>
        openFileBreadcrumbPicker({
          ...segment,
          workspaceCwd: record.workspaceCwd,
          listDirectory: (path) => listFileTreeDirectory(record.workspaceCwd, path),
          onSelectFile: async (path) => {
            await openWorkspaceFileTab(record.workspaceCwd, path);
            const active = getActiveFileTabRecord();
            if (
              active?.workspaceCwd === record.workspaceCwd &&
              active.relativePath === path &&
              (activeElementInScope() === doc.body || activeElementInScope() === segment.trigger)
            ) {
              active.viewer.focusPath();
            }
          },
        }),
      defaultMode: 'edit',
      ...(!bootedAsFilesEntrypoint ? { onQuoteSelection: quoteSelectionToPrimaryChat } : {}),
      isWorkspacePath: (candidate) =>
        resolveMarkdownWorkspaceLink({
          rawUri: candidate,
          baseWorkspaceCwd: record.workspaceCwd,
          baseRelativeFilePath: record.relativePath,
          authorizedWorkspaces: getAuthorizedWorkspacesForLinks(),
        })?.kind === 'file',
      onOpenFile: (uri) => {
        handleMarkdownLinkClick(uri, record.workspaceCwd, record.relativePath, record.viewer);
      },
      onReload: () => loadFileRecordFromDisk(record),
      onLoadMore: async ({ offset, expectedVersion }) => {
        const res = await app.callActionTool('app_read_workspace_file', {
          cwd: record.workspaceCwd,
          relativePath: record.targetRelativePath,
          mode: 'text',
          offset,
          maxBytes: INITIAL_FILE_READ_BYTES,
          ...(expectedVersion ? { expectedVersion } : {}),
        });
        if (res.isError) {
          const parsed = parseWorkspaceFileError(res);
          if (parsed.code === 'CONFLICT_FILE_MODIFIED') {
            showNotice('File changed on disk — reloading.');
            void loadFileRecordFromDisk(record);
          }
          throw new Error(parsed.message);
        }
        const chunk = res.structuredContent as unknown as ReadWorkspaceFileResult;
        return {
          content: chunk.content ?? '',
          eof: chunk.eof,
          ...(chunk.nextOffset !== undefined ? { nextOffset: chunk.nextOffset } : {}),
          version: chunk.eof && chunk.contentSha256 ? chunk.contentSha256 : chunk.version,
          editable: chunk.editable,
          ...(chunk.notEditableReason ? { notEditableReason: chunk.notEditableReason } : {}),
        };
      },
      loadFullForEdit: async () => {
        const res = await app.callActionTool('app_read_workspace_file', {
          cwd: record.workspaceCwd,
          relativePath: record.targetRelativePath,
          mode: 'text',
          offset: 0,
          maxBytes: MAX_EDITABLE_FILE_BYTES,
        });
        if (res.isError) {
          throw new Error(parseWorkspaceFileError(res).message);
        }
        const full = res.structuredContent as unknown as ReadWorkspaceFileResult;
        if (full.mode !== 'text' || typeof full.content !== 'string') {
          throw new Error(full.notEditableReason ?? 'This file is read-only.');
        }
        const { viewerKindHint } = classifyFileReadMode(record.relativePath);
        return {
          kind: viewerKindHint === 'markdown' ? 'markdown' : 'text',
          relativePath: record.relativePath,
          content: full.content,
          size: full.size,
          eof: full.eof,
          ...(full.nextOffset !== undefined ? { nextOffset: full.nextOffset } : {}),
          version: full.eof && full.contentSha256 ? full.contentSha256 : full.version,
          editable: full.editable,
          ...(full.notEditableReason ? { notEditableReason: full.notEditableReason } : {}),
        };
      },
      onSave: async ({ content, expectedVersion, force }) => {
        if (record.readOnly) return { ok: false, message: 'This file is read-only.' };
        const res = await app.callActionTool('app_write_workspace_file', {
          cwd: record.workspaceCwd,
          relativePath: record.targetRelativePath,
          content,
          ...(expectedVersion ? { expectedSha256: expectedVersion } : {}),
          ...(force ? { force: true } : {}),
        });
        if (res.isError) {
          const parsed = parseWorkspaceFileError(res);
          return {
            ok: false,
            ...(parsed.code === 'CONFLICT_FILE_MODIFIED' ? { conflict: true } : {}),
            message: parsed.message,
          };
        }
        const saved = res.structuredContent as unknown as WriteWorkspaceFileResult;
        return {
          ok: true,
          version: saved.contentSha256,
          size: saved.size,
        };
      },
      onDirtyChange: (dirty) => {
        companionDock?.updateTab(record.tabId, { dirty });
      },
      onToggleNavigator: () => {
        inlineNavigatorOpen = !inlineNavigatorOpen;
        syncInlineNavigatorForActiveTab();
      },
    });
    record.viewer = viewer;
    fileTabsById.set(tabId, record);
    if (isWorkspaceFilePinned(workspaceCwd, reqRel)) {
      openPinnedFileTabIds.add(tabId);
    }

    mountFileRecordInDock(record, shouldActivate);
    if (shouldActivate) {
      markCurrentDockOpenPreference(true, false);
      shell.setCompanionOpen(true);
    }
    syncCompanionDockVisibility();
    syncWorkbenchOrganizer();
    if (isLazy) {
      return;
    }
    enforceCleanViewerLruLimit(companionDock.getActiveTabId());
    await loadFileRecordFromDisk(record);
  }

  async function handleRequestCloseDockTab(tabId: string): Promise<void> {
    if (!companionDock) return;
    if (tabId === GUIDE_TAB_ID) {
      parkCompanionGuideTab();
    } else if (tabId === SIDE_CHAT_TAB_ID) {
      companionDock.removeTab(SIDE_CHAT_TAB_ID);
      if (companionPane && companionParkHost) {
        companionParkHost.appendChild(companionPane.rootEl);
      }
    } else if (tabId === FILES_TAB_ID) {
      companionDock.removeTab(FILES_TAB_ID);
      if (filesPage && filesParkHost) {
        filesParkHost.appendChild(filesPage.root);
      }
    } else {
      const rec = fileTabsById.get(tabId);
      if (rec) {
        const isPinnedOpen =
          openPinnedFileTabIds.has(tabId) ||
          isFileRecordPinned(rec);
        const ownedByOtherSession = isFileTabReferencedByOtherSession(
          tabId,
          activePrimaryContextKey,
        );
        if (!isPinnedOpen && ownedByOtherSession) {
          parkFileRecord(rec);
        } else {
          if (rec.viewer.isDirty()) {
            const decision = await rec.viewer.confirmClose();
            if (decision === 'cancel') return;
          }
          openPinnedFileTabIds.delete(tabId);
          for (const st of dockStateByContextKey.values()) {
            st.tabOrder = st.tabOrder.filter((id) => id !== tabId);
            if (st.activeTabId === tabId) st.activeTabId = null;
          }
          destroyFileTabRecord(rec);
        }
      } else {
        companionDock.removeTab(tabId);
      }
    }

    if (companionDock.getTabIds().length === 0) {
      if (bootedAsFilesEntrypoint) {
        const targetWs = resolvePreferredFilesWorkspaceForDock();
        if (targetWs && !isFallbackRootCwd(targetWs)) {
          await openWorkspaceFilesTab(targetWs);
          return;
        }
      }
      if (activePrimaryContextKey) {
        const st = getOrCreateDockState(activePrimaryContextKey);
        st.companionOpen = false;
        st.hasExplicitOpenPreference = false;
        st.userExplicitlyClosedDock = false;
      }
      shell?.setCompanionOpen(false);
    }
    syncCompanionDockVisibility();
    syncWorkbenchOrganizer();
  }

  function evictHiddenWorkspaceFiles(hiddenCwd: string) {
    const hiddenKey = normalizeClientWorkspaceKey(hiddenCwd);
    const ctrl = fileControllersByWsKey.get(hiddenKey);
    if (ctrl) {
      ctrl.destroy();
      fileControllersByWsKey.delete(hiddenKey);
    }
    for (const st of dockStateByContextKey.values()) {
      if (st.guideWorkspaceCwd && normalizeClientWorkspaceKey(st.guideWorkspaceCwd) === hiddenKey) {
        delete st.guideWorkspaceCwd;
      }
      if (
        st.inlineNavigatorWorkspaceCwd &&
        normalizeClientWorkspaceKey(st.inlineNavigatorWorkspaceCwd) === hiddenKey
      ) {
        st.inlineNavigatorWorkspaceCwd = null;
      }
      if (
        st.filesWorkspaceCwd &&
        normalizeClientWorkspaceKey(st.filesWorkspaceCwd) === hiddenKey
      ) {
        st.filesWorkspaceCwd = null;
        st.tabOrder = st.tabOrder.filter((id) => id !== FILES_TAB_ID);
        if (st.activeTabId === FILES_TAB_ID) st.activeTabId = null;
      }
    }
    if (
      inlineNavigatorWorkspaceCwd &&
      normalizeClientWorkspaceKey(inlineNavigatorWorkspaceCwd) === hiddenKey
    ) {
      inlineNavigatorWorkspaceCwd = null;
    }
    if (
      activeFilesWorkspaceCwd &&
      normalizeClientWorkspaceKey(activeFilesWorkspaceCwd) === hiddenKey
    ) {
      activeFilesWorkspaceCwd = null;
      if (companionDock?.getTabIds().includes(FILES_TAB_ID)) {
        companionDock.removeTab(FILES_TAB_ID);
        if (filesPage && filesParkHost) {
          filesParkHost.appendChild(filesPage.root);
        }
      }
    }
    for (const rec of Array.from(fileTabsById.values())) {
      if (
        normalizeClientWorkspaceKey(rec.workspaceCwd) === hiddenKey &&
        !rec.viewer.isDirty()
      ) {
        openPinnedFileTabIds.delete(rec.tabId);
        for (const st of dockStateByContextKey.values()) {
          st.tabOrder = st.tabOrder.filter((id) => id !== rec.tabId);
          if (st.activeTabId === rec.tabId) st.activeTabId = null;
        }
        destroyFileTabRecord(rec);
      }
    }
    if (companionDock && companionDock.getTabIds().length === 0) {
      shell?.setCompanionOpen(false);
    }
    syncCompanionDockVisibility();
  }

  async function openSideChatFromPrimary(targetCwd: string) {
    if (!shell || !primaryPane || !companionPane || !companionDock) return;
    if (companionBoundContextKey !== activePrimaryContextKey) {
      const ctxState = activePrimaryContextKey
        ? getOrCreateDockState(activePrimaryContextKey)
        : undefined;
      companionBoundContextKey = activePrimaryContextKey;
      if (ctxState?.sideChatSessionId && findKnownSession(ctxState.sideChatSessionId)?.cwd === targetCwd) {
        companionPane.openSession(ctxState.sideChatSessionId);
      } else {
        companionPane.openOrReuseDraft(targetCwd);
      }
    } else if (companionPane.getCurrentCwd() !== targetCwd) {
      companionPane.openOrReuseDraft(targetCwd);
    }
    ensureSideChatDockTab(true);
    markCurrentDockOpenPreference(true, false);
    shell.setCompanionOpen(true);
    syncCompanionDockVisibility();
    syncWorkbenchOrganizer();

    const compBridge = companionPane.bridge;
    const existingDraftId = compBridge.getActiveDraftId();
    const hasExistingWork =
      Boolean(compBridge.getActiveSessionId()) ||
      Boolean(existingDraftId && compBridge.hasNonEmptyDraftContent(existingDraftId));

    if (!hasExistingWork) {
      const primarySid = primaryPane.bridge.getActiveSessionId();
      // Mount empty draft synchronously before awaiting preview so user typing during preview is preserved
      companionPane.openOrReuseDraft(targetCwd);
      if (companionDock.getActiveTabId() === SIDE_CHAT_TAB_ID) {
        companionPane.panel.focusComposer();
      }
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
    if (companionDock.getActiveTabId() === SIDE_CHAT_TAB_ID) {
      companionPane.panel.focusComposer();
    }
  }

  function toggleCompanionSplitFromPrimary() {
    if (!shell || !companionDock || bootedAsFilesEntrypoint) return;
    const layout = shell.getLayout();
    if (layout.companionOpen) {
      markCurrentDockOpenPreference(false, true);
      shell.setCompanionOpen(false);
      return;
    }
    if (companionDock.getTabIds().length === 0) {
      openCompanionGuideTab(true);
      return;
    }
    markCurrentDockOpenPreference(true, false);
    shell.setCompanionOpen(true);
    syncCompanionDockVisibility();
    syncWorkbenchOrganizer();
  }

  function openSessionInCompanionSplit(sessionId: string) {
    if (!shell || !companionPane || !companionDock) return;
    companionBoundContextKey = activePrimaryContextKey;
    ensureSideChatDockTab(true);
    markCurrentDockOpenPreference(true, false);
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
        if (switchingDockContext) return;
        if (bootedAsFilesEntrypoint && shell && companionDock) {
          if (!layout.companionOpen) {
            if (companionDock.getTabIds().length === 0) {
              const targetWs = resolvePreferredFilesWorkspaceForDock();
              if (targetWs && !isFallbackRootCwd(targetWs)) {
                void openFilesForWorkspace(targetWs, { fullscreen: true });
                return;
              }
            }
            shell.setCompanionOpen(true);
            if (!layout.isNarrow) {
              shell.setCompanionFullscreen(true);
            }
            return;
          }
          if (!layout.isNarrow && !layout.companionFullscreen) {
            shell.setCompanionFullscreen(true);
            return;
          }
        }
        syncCompanionDockVisibility();
        syncWorkbenchOrganizer();
      },
    });

    guideParkHost = doc.createElement('div');
    companionParkHost = doc.createElement('div');
    filesParkHost = doc.createElement('div');
    fileTabsParkHost = doc.createElement('div');
    companionDock = mountCompanionDock({
      container: shell.companionHost,
      doc,
      onActiveTabChange(tabId) {
        if (switchingDockContext) return;
        if (tabId === FILES_TAB_ID) {
          filesPage?.syncNow();
        } else if (tabId) {
          const rec = fileTabsById.get(tabId);
          if (rec) {
            rec.lastAccessedAt = ++fileTabAccessSeq;
            if (rec.needsInitialLoad) {
              rec.needsInitialLoad = false;
              void loadFileRecordFromDisk(rec);
            } else if (rec.viewer.isDehydrated()) {
              void rec.viewer.rehydrate();
            }
            enforceCleanViewerLruLimit(tabId);
            if (filesPage && activeFilesWorkspaceCwd) {
              filesPage.setActivePath(getActiveFileRelForWorkspace(activeFilesWorkspaceCwd));
            }
          }
        }
        syncCompanionDockVisibility();
        syncWorkbenchOrganizer();
      },
      onRequestAddTab() {
        openCompanionGuideTab(true);
      },
      onRequestCloseTab(tabId) {
        return handleRequestCloseDockTab(tabId);
      },
      onRequestCloseDock() {
        if (bootedAsFilesEntrypoint) return;
        markCurrentDockOpenPreference(false, true);
        shell?.setCompanionOpen(false);
      },
      onRequestToggleFullscreen() {
        shell?.toggleCompanionFullscreen();
      },
      getTabContextMenuItems(tabId): readonly MenuEntryDescriptor[] {
        if (tabId === FILES_TAB_ID && activeFilesWorkspaceCwd) {
          return [
            { id: 'new-file', label: 'New File…' },
            { id: 'new-folder', label: 'New Folder…' },
            { kind: 'separator' },
            { id: 'reveal-in-file-manager', label: 'Reveal in File Manager' },
            { id: 'find-in-folder', label: 'Find in Workspace…' },
            { kind: 'separator' },
            { id: 'copy-absolute-path', label: 'Copy Path' },
          ];
        }
        const rec = fileTabsById.get(tabId);
        if (!rec) return [];
        if (rec.readOnly) {
          return [
            { id: 'reveal-in-files', label: 'Reveal in Files' },
            { kind: 'separator' },
            { id: 'copy-absolute-path', label: 'Copy Path' },
            { id: 'copy-relative-path', label: 'Copy Relative Path' },
          ];
        }
        const isPinned = isFileRecordPinned(rec);
        return [
          {
            id: 'save',
            label: rec.viewer.isSaving() ? 'Saving…' : 'Save',
            disabled: !rec.viewer.canSave(),
          },
          {
            id: 'toggle-pin',
            label: isPinned ? 'Unpin' : 'Pin',
          },
          { kind: 'separator' },
          { id: 'new-file', label: 'New File…' },
          { id: 'new-folder', label: 'New Folder…' },
          { kind: 'separator' },
          { id: 'reveal-in-file-manager', label: 'Reveal in File Manager' },
          { id: 'reveal-in-files', label: 'Reveal in Files' },
          { kind: 'separator' },
          { id: 'copy-absolute-path', label: 'Copy Path' },
          { id: 'copy-relative-path', label: 'Copy Relative Path' },
          { kind: 'separator' },
          { id: 'rename', label: 'Rename' },
        ];
      },
      onTabContextMenuAction(tabId, actionId) {
        if (tabId === FILES_TAB_ID && activeFilesWorkspaceCwd) {
          const targetWs = activeFilesWorkspaceCwd;
          if (actionId === 'find-in-folder') {
            companionDock?.selectTab(FILES_TAB_ID);
            const controller = getOrCreateFileController(targetWs);
            const priorQuery = controller.getState().query;
            controller.setSearchFolder('');
            if (priorQuery.trim()) {
              controller.setQuery(priorQuery);
            }
            filesPage?.navigator.searchInput.focus({ preventScroll: true });
          } else if (actionId === 'new-file' || actionId === 'new-folder') {
            companionDock?.selectTab(FILES_TAB_ID);
            const controller = getOrCreateFileController(targetWs);
            if (controller.getState().searchFolder !== null) controller.setSearchFolder(null);
            filesPage?.navigator.tree.startCreate(
              actionId === 'new-file' ? 'file' : 'directory',
              '',
            );
          } else if (actionId === 'reveal-in-file-manager') {
            void revealWorkspaceEntryInHostFileManager(targetWs).catch((e) => showError(errMsg(e)));
          } else if (actionId === 'copy-absolute-path') {
            void copyTextWithFallback(targetWs, doc).then((copied) => {
              if (!copied) showError('Could not copy file path.');
            });
          }
          return;
        }
        const rec = fileTabsById.get(tabId);
        if (!rec) return;
        if (actionId === 'save') {
          void rec.viewer
            .save()
            .then((ok) => {
              if (!ok && !closed && companionDock?.getTabIds().includes(tabId)) {
                companionDock.selectTab(tabId);
              }
            })
            .catch((e) => showError(errMsg(e)));
          return;
        }
        if (actionId === 'toggle-pin') {
          const isPinned = isFileRecordPinned(rec);
          void togglePinWorkspaceFile(rec.workspaceCwd, rec.targetRelativePath, !isPinned).catch((e) =>
            showError(errMsg(e)),
          );
          return;
        }
        if (actionId === 'new-file' || actionId === 'new-folder' || actionId === 'rename') {
          void runInlineTreeActionForFileTab(rec, actionId).catch((e) => showError(errMsg(e)));
          return;
        }
        if (actionId === 'reveal-in-file-manager') {
          void revealWorkspaceEntryInHostFileManager(rec.workspaceCwd, rec.relativePath).catch(
            (e) => showError(errMsg(e)),
          );
          return;
        }
        if (actionId === 'reveal-in-files') {
          void openWorkspaceFilesTab(rec.workspaceCwd, rec.relativePath).catch((e) =>
            showError(errMsg(e)),
          );
          return;
        }
        if (actionId === 'copy-absolute-path') {
          const absPath = joinWorkspaceAbsolutePath(rec.workspaceCwd, rec.relativePath);
          void copyTextWithFallback(absPath, doc).then((copied) => {
            if (!copied) showError('Could not copy file path.');
          });
          return;
        }
        if (actionId === 'copy-relative-path') {
          void copyTextWithFallback(rec.relativePath, doc).then((copied) => {
            if (!copied) showError('Could not copy file path.');
          });
        }
      },
    });
    companionDock.addTabBtn.dataset.action = 'add-companion-tab';
    companionDock.fullscreenBtn.dataset.action = 'toggle-companion-fullscreen';
    companionDock.closeDockBtn.dataset.action = 'close-companion-split';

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

    // Only a global Desktop launch can select an execution environment.
    if (environments) {
      const { current, available } = environments;
      const trigger = createButton({ label: '', variant: 'ghost' });
      trigger.dataset.action = 'sidebar-environment';
      trigger.classList.add('panel-sidebar-footer-btn');
      trigger.append(
        createIcon({ doc, name: 'terminal', size: 14 }),
        el('span', 'panel-environment-name', environmentLabel(current)),
        createIcon({ doc, name: 'chevron-down', size: 12 }),
      );
      trigger.title = environmentLabel(current);
      shell.sidebarFooterHost.classList.add('panel-environment-footer');
      shell.sidebarFooterHost.appendChild(trigger);
      environmentMenu = createMenu({
        trigger, side: 'top', align: 'start',
        items: available.map(id => ({ id, label: environmentLabel(id), checked: current === id })),
        onAction: id => void switchEnvironment(id),
      });
    }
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
    companionPane = createWorkbenchPane('companion', companionParkHost);

    organizer = mountSessionOrganizer({
      doc,
      layout: 'tree',
      treeHost: shell.sidebarBodyHost,
      overlayParent: container,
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
          companionBoundContextKey = activePrimaryContextKey;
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
            userSelectedPrimaryWorkspace = true;
            primaryPane?.openOrReuseDraft(pickedPath);
            primaryPane?.panel.focusComposer();
          },
        );
      },
      onSelectPinnedFile: (file) => {
        void openWorkspaceFileTab(file.workspaceCwd, file.relativePath);
      },
      onUnpinFile: (file) =>
        togglePinWorkspaceFile(file.workspaceCwd, file.relativePath, false),
      onRevealPinnedFile: (file) => {
        void openWorkspaceFilesTab(file.workspaceCwd, file.relativePath);
      },
      onNewInGroup: (groupCwd) => {
        userSelectedPrimaryWorkspace = true;
        primaryPane?.openOrReuseDraft(groupCwd);
        primaryPane?.panel.focusComposer();
      },
      onHideGroup: async (groupCwd) => {
        const res = await app.callActionTool('app_remove_workspace', { path: groupCwd });
        if (res.isError) {
          throw new Error(res.content?.[0]?.text ?? 'Could not hide workspace.');
        }
        evictHiddenWorkspaceFiles(groupCwd);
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
    syncSideChatTabStatus();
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

    const activeDockTabId = layout.companionOpen ? (companionDock?.getActiveTabId() ?? null) : null;
    const activeFilesGroupKey =
      activeDockTabId === FILES_TAB_ID ? activeFilesWorkspaceCwd : null;
    const activeFileTabKey =
      activeDockTabId && fileTabsById.has(activeDockTabId) ? activeDockTabId : null;
    const openFiles: Array<{
      readonly workspaceCwd: string;
      readonly relativePath: string;
      readonly name: string;
    }> = [];
    for (const tabId of companionDock?.getTabIds() ?? []) {
      const rec = fileTabsById.get(tabId);
      if (rec) {
        openFiles.push({
          workspaceCwd: rec.workspaceCwd,
          relativePath: rec.relativePath,
          name: rec.relativePath.split('/').at(-1) || rec.relativePath,
        });
      }
    }

    const activeAgentId =
      nativeScopeAgentId ?? primaryPane.getActiveAgentId() ?? snapshot?.activeAgentId ?? '';
    const filterKey = `${includeSubagents ? 1 : 0}:${showArchived ? 1 : 0}:${searchQuery.trim()}`;
    const hideTrigger = !layout.isNarrow && layout.sidebarOpen;
    const allowOpenInSplit = !layout.isNarrow;
    const readOnlyIdentity = isDraft || activeSummary?.role === 'subagent';
    const wsList = snapshot?.workspaces ?? [];
    const orgSig = [
      activeSid ?? '',
      activeGroupKey,
      activeFilesGroupKey ?? '',
      activeFileTabKey ?? '',
      activeTitle ?? '',
      isDraft ? '1' : '0',
      activeSummary?.role ?? '',
      filterKey,
      searchQuery,
      readOnlyIdentity ? '1' : '0',
      hideTrigger ? '1' : '0',
      allowOpenInSplit ? '1' : '0',
      activeAgentId,
      nativeScopeHint ?? '',
      nativeNextCursor ?? '',
      includeDeletedNative ? '1' : '0',
      wsList.map((w) => `${w.path}\x1f${w.hidden ? 1 : 0}`).join('\x1e'),
      workspaceGroups
        .map(
          (g) =>
            `${g.cwd}\x1f${g.hidden ? 1 : 0}\x1f${g.sessionCount}\x1f${g.runningCount}\x1f${g.pendingActionCount}\x1f${g.hasMore ? 1 : 0}\x1f${g.nextCursor ?? ''}\x1f${g.sessions
              .map(
                (s) =>
                  `${s.sessionId}:${s.state}:${s.updatedAt}:${s.pinned ? 1 : 0}:${s.archived ? 1 : 0}:${s.pendingRequestCount}:${s.title ?? ''}:${s.agentId}:${s.role}:${s.turnCount}`,
              )
              .join(',')}`,
        )
        .join('\x1e'),
      pinnedSessions
        .map(
          (s) =>
            `${s.sessionId}:${s.state}:${s.updatedAt}:${s.pendingRequestCount}:${s.title ?? ''}:${s.cwd}:${s.agentId}:${s.role}:${s.turnCount}`,
        )
        .join('\x1e'),
      pinnedFiles.map((f) => `${f.workspaceCwd}\x1f${f.relativePath}\x1f${f.name}`).join('\x1e'),
      openFiles.map((f) => `${f.workspaceCwd}\x1f${f.relativePath}`).join('\x1e'),
      archivedSessions
        .map((s) => `${s.sessionId}:${s.updatedAt}:${s.title ?? ''}:${s.cwd}:${s.agentId}`)
        .join('\x1e'),
      nativeSessions
        .map(
          (n) =>
            `${n.targetId}:${n.nativeSessionId}:${n.updatedAt ?? ''}:${n.title ?? ''}:${n.cwd}:${n.deletedByUser ? 1 : 0}:${n.boundSessionId ?? ''}`,
        )
        .join('\x1e'),
    ].join('\x1d');
    if (orgSig === lastOrganizerSignature) {
      return;
    }
    lastOrganizerSignature = orgSig;

    organizer.update(
      buildWorkbenchOrganizerData({
        activeSessionId: activeSid,
        ...(activeGroupKey ? { activeGroupKey } : {}),
        activeFilesGroupKey,
        activeFileTabKey,
        activeTitle,
        activeBadges:
          !isDraft && activeSummary?.role === 'subagent' ? ['Subagent'] : undefined,
        filterKey,
        searchQuery,
        readOnlyIdentity,
        hideTrigger,
        allowOpenInSplit,
        workspaces: wsList,
        workspaceGroups,
        pinnedSessions,
        pinnedFiles,
        openFiles,
        archivedSessions,
        nativeSessions,
        ...(nativeScopeHint ? { nativeScopeHint } : {}),
        nativeHasMore: Boolean(nativeNextCursor),
        includeDeletedNative,
        activeAgentId: activeAgentId || undefined,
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
    pinnedSessions = [...page.pinnedSessions];
    pinnedFiles = [...page.pinnedFiles];
    if (page.archivedSessions) {
      archivedSessions = [...page.archivedSessions];
      if (includeArchived) archivedLoaded = true;
    }
    if (page.conversationWorkspaceCwd) {
      maybeAutoAlignConversationWorkspace(page.conversationWorkspaceCwd);
    }
    syncGuideWorkspace();
    syncPinnedFilesUi();
    syncSideChatTabStatus();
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
        overlayParent: container,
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
          if (snapshot) await refreshWorkbenchState(chosenPath);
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
        ...(m.group ? { group: m.group } : {}),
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
        overlayParent: container,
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
        onOpenConfigFile: codexHost ? undefined : () => {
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

  function decodeHostWorkspacePath(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith('file://')) {
      try {
        const u = new URL(trimmed);
        let p = decodeURIComponent(u.pathname);
        if (/^\/[a-zA-Z]:\//.test(p)) p = p.slice(1);
        return p || undefined;
      } catch {
        return undefined;
      }
    }
    return trimmed;
  }

  function extractWorkspaceFromHostContext(rawCtx: unknown): string | undefined {
    if (!rawCtx || typeof rawCtx !== 'object' || Array.isArray(rawCtx)) return undefined;
    const ctxObj = rawCtx as Record<string, unknown>;
    const pickArray = (list: unknown): string | undefined => {
      if (!Array.isArray(list)) return undefined;
      for (const item of list) {
        const direct = decodeHostWorkspacePath(item);
        if (direct) return direct;
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          for (const v of [rec.uri, rec.path, rec.cwd, rec.rootUri]) {
            const p = decodeHostWorkspacePath(v);
            if (p) return p;
          }
        }
      }
      return undefined;
    };
    const pickRec = (rec: Record<string, unknown>): string | undefined => {
      for (const v of [
        rec['antigravity.google/cwd'],
        rec['com.google.antigravity/cwd'],
        rec['antigravity.google/workspace_path'],
        rec['com.google.antigravity/workspace_path'],
        rec['antigravity.google/workspace_uri'],
        rec['com.google.antigravity/workspace_uri'],
        rec.cwd,
        rec.workspacePath,
        rec.workspaceUri,
        rec.workspaceRoot,
        rec.projectPath,
        rec.path,
        rec.uri,
      ]) {
        const p = decodeHostWorkspacePath(v);
        if (p) return p;
      }
      for (const list of [
        rec['antigravity.google/workspace_paths'],
        rec['com.google.antigravity/workspace_paths'],
        rec['antigravity.google/workspace_uris'],
        rec['com.google.antigravity/workspace_uris'],
        rec.workspacePaths,
        rec.workspaceUris,
        rec.workspaceRoots,
        rec.roots,
      ]) {
        const p = pickArray(list);
        if (p) return p;
      }
      return undefined;
    };
    const direct = pickRec(ctxObj);
    if (direct) return direct;
    for (const key of [
      'com.google.antigravity/workspace',
      'antigravity.google/workspace',
      'workspace',
      'project',
    ]) {
      const nested = ctxObj[key];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const p = pickRec(nested as Record<string, unknown>);
        if (p) return p;
      }
    }
    return undefined;
  }

  function resolveAuthorizedWorkspaceMatch(
    candidatePath: string | undefined,
    snapRef: WorkbenchPanelSnapshot | undefined = snapshot,
  ): string | undefined {
    if (!candidatePath || !snapRef) return undefined;
    const targetKey = normalizeClientWorkspaceKey(candidatePath);
    if (!targetKey) return undefined;
    if (
      snapRef.defaultWorkspaceCwd &&
      normalizeClientWorkspaceKey(snapRef.defaultWorkspaceCwd) === targetKey
    ) {
      return snapRef.defaultWorkspaceCwd;
    }
    for (const w of snapRef.workspaces) {
      if (!w.hidden && normalizeClientWorkspaceKey(w.path) === targetKey) {
        return w.path;
      }
    }
    for (const g of snapRef.workspaceGroups) {
      if (!g.hidden && normalizeClientWorkspaceKey(g.cwd) === targetKey) {
        return g.cwd;
      }
    }
    return undefined;
  }

  function maybeAutoAlignConversationWorkspace(authoritativeCwd: string | undefined): void {
    if (closed || entrypoint !== 'aux_pane' || !snapshot || !primaryPane) return;
    if (!authoritativeCwd || isFallbackRootCwd(authoritativeCwd)) return;
    const nextKey = normalizeClientWorkspaceKey(authoritativeCwd);
    if (!nextKey) return;

    const prevCwd = primaryPane.getCurrentCwd();
    const prevKey = normalizeClientWorkspaceKey(prevCwd);
    const prevKnownConvKey = normalizeClientWorkspaceKey(snapshot.conversationWorkspaceCwd ?? '');
    if (nextKey === prevKnownConvKey && nextKey === prevKey) return;

    snapshot = {
      ...snapshot,
      defaultWorkspaceCwd: authoritativeCwd,
      conversationWorkspaceCwd: authoritativeCwd,
    };

    if (userSelectedPrimaryWorkspace) return;
    if (!primaryPane.bridge.isShowingDraft()) return;
    if (primaryPane.hasActiveDraftContent()) return;

    if (nextKey !== prevKey) {
      const hadFilesOpenForPrev = Boolean(
        companionDock?.getTabIds().includes(FILES_TAB_ID) &&
          activeFilesWorkspaceCwd &&
          normalizeClientWorkspaceKey(activeFilesWorkspaceCwd) === prevKey,
      );
      primaryPane.openOrReuseDraft(authoritativeCwd, snapshot.mainContextPreview ?? null);
      if (bootedAsFilesEntrypoint) {
        void openFilesForWorkspace(authoritativeCwd, { fullscreen: true });
      } else if (hadFilesOpenForPrev) {
        void openWorkspaceFilesTab(authoritativeCwd);
      }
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
    pinnedSessions = [...nextSnap.pinnedSessions];
    pinnedFiles = [...nextSnap.pinnedFiles];

    ensureWorkbenchMounted();
    if (!primaryPane || !companionPane) return;

    const allKnown = [
      ...workspaceGroups.flatMap((g) => g.sessions),
      ...pinnedSessions,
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
      userSelectedPrimaryWorkspace = false;
      if (!threadPanel && nextSnap.focusedSessionId && findKnownSession(nextSnap.focusedSessionId)) {
        primaryPane.openSession(nextSnap.focusedSessionId);
      } else {
        const hostContextCwd =
          nextSnap.entrypoint === 'aux_pane'
            ? resolveAuthorizedWorkspaceMatch(
                extractWorkspaceFromHostContext(app.getHostContext()),
                nextSnap,
              )
            : undefined;
        const initialCwd =
          nextSnap.conversationWorkspaceCwd ??
          hostContextCwd ??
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
    const trashSupported = Boolean(nextSnap.supportsRecycleBin);
    filesPage?.setSupportsTrash(trashSupported);
    inlineNavigator?.setSupportsTrash(trashSupported);
    syncPinnedFilesUi();
    syncSideChatTabStatus();
    syncSettingsDialog();

    void ensureAgentCatalogProbed(
      primaryPane.getActiveAgentId() ?? nextSnap.preferences.global.effectiveDefaultAgent,
      primaryPane.getCurrentCwd() || nextSnap.defaultWorkspaceCwd,
    );
    const primaryActiveSid = primaryPane.bridge.getActiveSessionId();
    const primaryCwd = primaryPane.getCurrentCwd() || nextSnap.defaultWorkspaceCwd;
    const primaryAgentId =
      primaryPane.getActiveAgentId() ?? nextSnap.preferences.global.effectiveDefaultAgent;
    prefetchSlashItems({
      ...(primaryActiveSid ? { sessionId: primaryActiveSid } : {}),
      ...(primaryCwd ? { cwd: primaryCwd } : {}),
      ...(primaryAgentId ? { agentId: primaryAgentId } : {}),
    });
  }

  function showThreadWorkspacePicker(snap: WorkbenchPanelSnapshot) {
    // A blank Desktop chat can predate both the thread record and the first hook.
    // History remains available for explicit selection, never as an implicit cwd.
    const paths = new Set([
      ...snap.workspaces.filter(w => !w.hidden).map(w => w.path),
      ...snap.workspaceGroups.filter(g => !g.hidden).map(g => g.cwd),
    ]);
    function choose(cwd: string) {
      if (closed || pendingWorkspace !== picker) return;
      picker.destroy();
      pendingWorkspace = undefined;
      applyWorkbenchSnapshot({ ...snap, conversationWorkspaceCwd: cwd, mainContextPreview: undefined });
      userSelectedPrimaryWorkspace = true;
      if (bootedAsFilesEntrypoint) void openFilesForWorkspace(cwd, { fullscreen: true });
    }
    const picker = mountWorkspacePicker({
      doc, overlayParent: getOverlayRoot(container), side: 'bottom',
      items: [...paths].map(path => ({ id: path, path })),
      onSelect: item => choose(item.path),
      onAddWorkspace: () => openDirectoryModal(undefined, picker.trigger, choose),
    });
    pendingWorkspace = picker;
    const prompt = el('div', 'panel-thread-workspace');
    prompt.append(
      el('span', undefined, 'This chat has no workspace yet.'),
      picker.element,
      createButton({ label: 'Retry', onClick: () => void silentReconnectLease() }),
    );
    mainEl.replaceChildren(prompt);
  }

  async function activateWorkbenchWithTicket(
    launchTicket: string,
    preserveActiveSelection = false,
    initialView?: 'files',
  ) {
    const epoch = ++activationEpoch;
    await connectedPromise;
    if (closed || epoch !== activationEpoch) return;
    const actRes = await app.activateView(launchTicket, undefined,
      environments ? { environment: environments.current } : undefined);
    if (closed || epoch !== activationEpoch) return;
    const selection = actRes.structuredContent?.environments as SidebarSelection | undefined;
    if (selection) {
      environments = selection;
      sidebarLaunch = true;
      sidebarTicket = launchTicket;
    }
    if (actRes.isError) {
      const msg = actRes.content?.[0]?.text ?? 'Failed to activate Extra Harness workbench.';
      if (selection) {
        showEnvironmentError(msg, selection.current);
        return;
      }
      throw new Error(msg);
    }
    hasActivatedOnce = true;
    needsSilentReconnect = false;
    const sc = actRes.structuredContent;
    const snap = sc?.snapshot as WorkbenchPanelSnapshot | undefined;
    if (snap && snap.scopeMode === 'workbench') {
      if (!preserveActiveSelection) bootedAsFilesEntrypoint = initialView === 'files';
      pendingWorkspace?.destroy();
      pendingWorkspace = undefined;
      if (threadPanel && !primaryPane && !snap.conversationWorkspaceCwd &&
          !resolveAuthorizedWorkspaceMatch(extractWorkspaceFromHostContext(app.getHostContext()), snap)) {
        showThreadWorkspacePicker(snap);
        return;
      }
      const openFiles = bootedAsFilesEntrypoint && !primaryPane;
      applyWorkbenchSnapshot(snap, preserveActiveSelection);
      if (initialView === 'files' || openFiles) {
        const targetWs = resolveActiveWorkspaceForDock();
        if (targetWs && !isFallbackRootCwd(targetWs)) {
          await openFilesForWorkspace(targetWs, { fullscreen: true });
        }
      }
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
    if (!isSurfaceHidden()) {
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

  function setExternalHidden(nextHidden: boolean) {
    if (closed || externalHidden === nextHidden) return;
    externalHidden = nextHidden;
    if (externalHidden) {
      clearTimeout(viewerPollTimer);
      primaryPane?.pausePolling();
      companionPane?.pausePolling();
    } else {
      onVisibilityChange();
    }
  }

  function hasDirtyFiles(): boolean {
    for (const rec of fileTabsById.values()) {
      if (rec.viewer.isDirty()) return true;
    }
    return false;
  }

  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    if (closed) return;
    for (const rec of fileTabsById.values()) {
      if (rec.viewer.isDirty()) {
        event.preventDefault();
        event.returnValue = '';
        return;
      }
    }
  };

  function destroy() {
    closed = true;
    pendingWorkspace?.destroy();
    clearTimeout(viewerPollTimer);
    clearTimeout(searchDebounceTimer);
    clearPendingReferenceSearch();
    sessionCommandsRevisionSeen.clear();
    referenceSearchCache.clear();
    lastOrganizerSignature = '';
    doc.removeEventListener('visibilitychange', onVisibilityChange);
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', destroy);
    }
    infoBanner?.destroy();
    environmentMenu?.destroy();
    settingsDialog?.destroy();
    directoryPicker?.destroy();
    inlineNavigator?.destroy();
    inlineNavWorkspacePicker?.destroy();
    guideWorkspace?.destroy();
    companionGuide?.destroy();
    filesPage?.destroy();
    filesPageWorkspacePicker?.destroy();
    for (const ctrl of fileControllersByWsKey.values()) {
      ctrl.destroy();
    }
    fileControllersByWsKey.clear();
    for (const rec of fileTabsById.values()) {
      rec.viewer.destroy();
    }
    fileTabsById.clear();
    companionDock?.destroy();
    organizer?.destroy();
    primaryPane?.destroy();
    companionPane?.destroy();
    shell?.destroy();
    viewerPanel?.destroy();
    viewerBridge?.destroy();
    app.dispose();
  }

  app.reconnectLease = () => silentReconnectLease();
  app.onhosterror = (message) => {
    if (!closed) showError(message);
  };
  app.onleaseexpired = () => {
    void silentReconnectLease();
  };
  app.onhostcontextchanged = (nextCtx) => {
    if (closed || activeViewClass !== 'workbench' || entrypoint !== 'aux_pane') return;
    const hostWs = resolveAuthorizedWorkspaceMatch(extractWorkspaceFromHostContext(nextCtx));
    if (hostWs) {
      maybeAutoAlignConversationWorkspace(hostWs);
    }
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
      sidebarLaunch = data.sidebar === true || Boolean(environments);
      pendingViewerInput = undefined;
      const initialView = data.initialView === 'files' ? 'files' : undefined;
      void activateWorkbenchWithTicket(data.launchTicket, false, initialView).catch((e) => {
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

    // Direct WorkbenchPanelSnapshot injection for unit/integration tests and in-place host view switches
    if (data.scopeMode === 'workbench') {
      const initialView = data.initialView === 'files' ? 'files' : undefined;
      if (initialView === 'files') {
        bootedAsFilesEntrypoint = true;
      }
      const preserveSelection =
        Boolean(snapshot) &&
        data.resetSelection !== true &&
        (data.ownerConversationId ?? undefined) === (snapshot?.ownerConversationId ?? undefined);
      applyWorkbenchSnapshot(data as unknown as WorkbenchPanelSnapshot, preserveSelection);
      if (initialView === 'files') {
        const targetWs = resolveActiveWorkspaceForDock();
        if (targetWs && !isFallbackRootCwd(targetWs)) {
          void openFilesForWorkspace(targetWs, { fullscreen: true });
        }
      }
    }
  };

  doc.addEventListener('visibilitychange', onVisibilityChange);
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', destroy, { once: true });
  }
  connectedPromise = app
    .connect()
    .then(() => {
      appConnected = true;
      void appConnected;
    })
    .catch(() => {});

  if (initial) {
    hasActivatedOnce = true;
    applyWorkbenchSnapshot(initial.snapshot, false);
  }
  return { destroy, setExternalHidden, hasDirtyFiles };
}

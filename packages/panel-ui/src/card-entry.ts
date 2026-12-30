import type { PermissionTier, ReadTranscriptResult } from '@hagency/extra-core/browser';
import { createCardSessionBridge, type CardSessionBridge } from './harness-conversation-bridge.js';
import {
  createMcpAppClient,
  describeHostSurface,
  isLeaseExpiredMessage,
  type McpAppClient,
} from './mcp-app-client.js';
import {
  claimAndSendWakeNotice,
  computeNextPollDelayMs,
  createWakeBanner,
  deriveCardVisualState,
  el,
  errMsg,
  formatElapsedSeconds,
  formatTierTitle,
  mkBanner,
  resolvePollWaitMs,
} from './panel-helpers.js';
import { createBadge } from './ui/badge.js';
import { createButton } from './ui/button.js';
import { mountSessionCard, type MountedSessionCard } from './ui/session-card.js';

export interface CardBootstrap {
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly launchTicket?: string;
  readonly status?: string;
  readonly driver?: string;
  readonly agentId?: string;
  readonly targetId?: string;
  readonly name?: string;
  readonly label?: string;
  readonly permissionTier?: PermissionTier;
  readonly reviewLocked?: boolean;
  readonly model?: string;
  readonly effort?: string;
  readonly runtime?: string;
  readonly createdAt?: number;
  readonly completedAt?: number;
  readonly stopReason?: string;
  readonly diagnostic?: string;
  readonly transcriptFileUri?: string;
}

export function CardApp(
  container: HTMLElement,
  app: McpAppClient = createMcpAppClient(
    { name: 'Hagency Extra Agent Card', version: '0.1.0' },
    { autoResize: true },
  ),
) {
  const { codexHost } = describeHostSurface(container.ownerDocument);
  container.classList.add('aui-root', 'card-shell');
  const metaBar = el('div', 'card-meta-bar');
  const titleRow = el('div', 'row-between');
  const titleEl = el('strong');
  const elapsedEl = el('time');
  const pillsHost = el('div', 'row-inline');
  titleRow.append(titleEl, elapsedEl);
  metaBar.append(titleRow, pillsHost);

  const errorBanner = mkBanner('error', undefined, 'alert');
  errorBanner.hidden = true;
  const retryBtn = createButton({
    label: 'Retry',
    onClick: () => {
      stopped = false;
      pollError = '';
      pollFailCount = 0;
      if (!app.hasActiveLease() && lastLaunchTicket) {
        void activateWithTicket(lastLaunchTicket);
        return;
      }
      void refresh();
    },
  });
  retryBtn.hidden = true;
  const wake = createWakeBanner(() => void notify());
  const cardHost = el('div');

  container.replaceChildren(metaBar, errorBanner, retryBtn, wake.banner, cardHost);

  let boot: CardBootstrap = {};
  let bridge: CardSessionBridge | undefined;
  let mountedCard: MountedSessionCard | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let clock: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let closed = false;
  let pollError = '';
  let pollFailCount = 0;
  let unwaitedFastEmptyStreak = 0;
  let stoppedAt: number | undefined;
  let active = true;
  let start: number | undefined;
  let end: number | undefined;
  let lastTagsKey = '';
  let lastLaunchTicket: string | undefined;
  let activationEpoch = 0;
  let connectedPromise: Promise<void> | undefined;

  const updateTime = () => {
    elapsedEl.hidden = start === undefined;
    if (start !== undefined) elapsedEl.textContent = formatElapsedSeconds(start, end ?? Date.now());
  };

  function render(page?: ReadTranscriptResult) {
    const s = page?.session;
    const turns = bridge?.adapter.getSnapshot().turns ?? [];
    const turn = boot.turnId ? turns.find((t) => t.turnId === boot.turnId) : turns.at(-1);
    const turnSettled = Boolean(
      turn && (turn.completedAt !== undefined || turn.stopReason !== undefined),
    );
    const historical = Boolean(boot.turnId && turnSettled && s?.activeTurnId !== boot.turnId);
    const reason = historical
      ? (turn?.stopReason ?? 'completed')
      : (turn?.stopReason ?? s?.lastStopReason ?? boot.stopReason);
    const visual = deriveCardVisualState({
      rawState: s?.state ?? boot.status,
      stopReason: reason,
      isPinnedHistoricalTurn: historical,
      isTurnSettled:
        turnSettled ||
        boot.completedAt !== undefined ||
        (reason !== undefined && !s?.activeTurnId),
      pollStopped: stopped,
    });
    active = visual.isActive;
    const lbl = s?.label ?? boot.label;
    const nm = s?.name ?? boot.name;
    titleEl.textContent =
      lbl && nm && lbl !== nm ? `${lbl} (${nm})` : (lbl ?? nm ?? 'Extra Subagent');

    const agentId = s?.agentId ?? s?.targetId ?? boot.agentId ?? boot.targetId;
    const tier = (turn?.permissionTier ?? s?.permissionTier ?? boot.permissionTier) as
      | PermissionTier
      | undefined;
    const reviewLocked = Boolean(s?.reviewLocked ?? boot.reviewLocked);
    const tags = [
      agentId,
      turn?.model ?? s?.model ?? boot.model,
      turn?.effort ?? s?.effort ?? boot.effort,
      reviewLocked
        ? 'Read-only (Review)'
        : tier
          ? formatTierTitle(tier, s?.driver ?? boot.driver, agentId)
          : '',
      s?.resolvedRuntime ?? boot.runtime,
    ].filter((t): t is string => Boolean(t));
    const key = tags.join('\0');
    if (key !== lastTagsKey) {
      lastTagsKey = key;
      pillsHost.replaceChildren(...tags.map((text) => createBadge({ text })));
    }

    if (turn?.timingProvenance === 'unmeasured') {
      start = undefined;
      end = undefined;
    } else {
      start = turn?.startedAt ?? s?.createdAt ?? boot.createdAt;
      end =
        turn?.completedAt ??
        boot.completedAt ??
        (!active ? (s?.updatedAt ?? stoppedAt) : undefined);
      if (start !== undefined && end !== undefined && end < start) {
        start = undefined;
        end = undefined;
      }
    }
    if (clock && (!active || document.hidden)) {
      clearInterval(clock);
      clock = undefined;
    } else if (!clock && active && start !== undefined && !document.hidden) {
      clock = setInterval(updateTime, 1000);
    }
    updateTime();

    retryBtn.hidden = !stopped || (!app.hasActiveLease() && !lastLaunchTicket) || page?.status === 'expired';
    wake.banner.hidden = !(page?.needsConversationWake && app.getHostCapabilities()?.message);

    const alertText =
      pollError ||
      (visual.isFailed ? (turn?.diagnostic ?? s?.lastDiagnostic ?? boot.diagnostic ?? '') : '');
    errorBanner.hidden = !alertText;
    errorBanner.textContent = alertText;
  }

  async function refresh() {
    clearTimeout(timer);
    const owner = bridge;
    if (!owner || closed || stopped || document.hidden || (!app.hasActiveLease() && !lastLaunchTicket)) {
      return;
    }
    const prevPage = owner.latestPage();
    const waitMs = resolvePollWaitMs(
      prevPage?.session?.state ?? boot.status,
      owner.adapter.getNextPollParams().afterSeq,
    );
    await owner.poll({ waitMs });
    if (!closed && owner === bridge && !stopped && !document.hidden) {
      const latest = owner.latestPage();
      const metrics = owner.lastPollMetrics();
      if (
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
        status: latest?.status,
        sessionState: latest?.session?.state,
        canSend: latest?.session?.canSend,
        pendingRequestCount: latest?.pendingRequests?.length ?? latest?.session?.pendingRequestCount,
        needsConversationWake: latest?.needsConversationWake,
        isPinnedTurnSettled: !active,
        hadRecentActivity: owner.hadRecentActivity(),
        requestedWaitMs: metrics.requestedWaitMs,
        waited: metrics.waited,
        elapsedMs: metrics.elapsedMs,
        unwaitedFastEmptyStreak,
        errorCount: pollFailCount,
      });
      if (delayMs !== null) {
        timer = setTimeout(refresh, delayMs);
      }
    }
  }

  async function openTranscript() {
    if (!boot.sessionId) return;
    if (codexHost) {
      const sent = await app.sendConversationMessage(
        `Open the Extra Harness transcript for delegated session ${boot.sessionId} using view_transcript.`,
      );
      if (!sent) {
        pollError = 'Ask Codex to open the transcript in chat.';
        render(bridge?.latestPage());
      }
      return;
    }
    const uri = bridge?.latestPage()?.session?.transcriptFileUri ?? boot.transcriptFileUri;
    if (!uri) {
      pollError = 'Transcript link is unavailable (transcript retention is disabled).';
      render(bridge?.latestPage());
      return;
    }
    try {
      await app.callActionTool('app_focus_transcript', { sessionId: boot.sessionId });
      if (!(await app.openAuxFilePane(uri))) {
        pollError = 'Host could not open the transcript viewer.';
        render(bridge?.latestPage());
      }
    } catch (e) {
      pollError = errMsg(e);
      render(bridge?.latestPage());
    }
  }

  function ensureCardMounted(sessionId: string, pinnedTurnId?: string): CardSessionBridge {
    if (
      bridge &&
      boot.sessionId === sessionId &&
      boot.turnId === pinnedTurnId &&
      mountedCard
    ) {
      return bridge;
    }
    mountedCard?.destroy();
    mountedCard = undefined;
    bridge?.destroy();
    bridge = undefined;
    cardHost.replaceChildren();

    const currentBridge = createCardSessionBridge({
      app,
      sessionId,
      pinnedTurnId,
      onPage(page) {
        pollError = '';
        pollFailCount = 0;
        stopped = page.status === 'expired';
        render(page);
      },
      onError(msg) {
        if (isLeaseExpiredMessage(msg)) {
          if (!closed && lastLaunchTicket) {
            void activateWithTicket(lastLaunchTicket, true);
          }
          return;
        }
        pollFailCount += 1;
        if (pollFailCount >= 3) {
          stopped = true;
          stoppedAt = Date.now();
        }
        pollError = msg;
        render(currentBridge.latestPage());
      },
    });
    bridge = currentBridge;
    mountedCard = mountSessionCard({
      container: cardHost,
      store: currentBridge.store,
      sessionKey: currentBridge.store.sessionKey,
      ...(pinnedTurnId ? { pinnedTurnId } : {}),
      labels: {
        openPanel: codexHost ? 'Request transcript in chat' : 'Open Live Transcript',
        outputTruncated: 'Output truncated.',
        interrupt: 'Stop',
        deny: 'Deny action',
        cancel: 'Cancel turn',
      },
      onInterrupt: (_sk, expectedTurnId) => {
        void currentBridge.interrupt(expectedTurnId ?? boot.turnId);
      },
      onOpenPanel: !codexHost || app.getHostCapabilities()?.message
        ? () => { void openTranscript(); }
        : undefined,
    });
    return currentBridge;
  }

  async function activateWithTicket(ticket: string, silent = false): Promise<boolean> {
    const epoch = ++activationEpoch;
    try {
      await connectedPromise;
      if (closed || epoch !== activationEpoch) return false;
      const actRes = await app.activateView(ticket);
      if (closed || epoch !== activationEpoch) return false;
      if (actRes.isError) {
        throw new Error(actRes.content?.[0]?.text ?? 'Failed to activate card view.');
      }
      stopped = false;
      pollError = '';
      pollFailCount = 0;
      const sc = actRes.structuredContent;
      const boundId =
        (typeof sc?.boundSessionId === 'string' ? sc.boundSessionId : undefined) ??
        boot.sessionId;
      const turnId =
        (typeof sc?.turnId === 'string' ? sc.turnId : undefined) ?? boot.turnId;
      if (boundId) {
        boot = { ...boot, sessionId: boundId, ...(turnId ? { turnId } : {}) };
        const activeBridge = ensureCardMounted(boundId, turnId);
        const initialTranscript = sc?.transcript as ReadTranscriptResult | undefined;
        if (initialTranscript) {
          activeBridge.applyInitialPage(initialTranscript);
        }
      }
      render(bridge?.latestPage());
      if (!silent) {
        void refresh();
      }
      return app.hasActiveLease();
    } catch (e) {
      if (closed || epoch !== activationEpoch) return false;
      if (!silent) {
        stopped = true;
        stoppedAt = Date.now();
        pollError = errMsg(e);
        render(bridge?.latestPage());
      }
      return false;
    }
  }

  async function applyBootstrap(patch: CardBootstrap, isPreviewInput = false) {
    const { launchTicket, ...rest } = patch;
    if (launchTicket) {
      lastLaunchTicket = launchTicket;
    }
    const prevSessionId = boot.sessionId;
    const prevTurnId = boot.turnId;
    boot = { ...boot, ...rest };
    const sessionOrTurnChanged =
      boot.sessionId !== prevSessionId || boot.turnId !== prevTurnId;

    if (boot.sessionId && (sessionOrTurnChanged || !bridge)) {
      stopped = false;
      pollError = '';
      pollFailCount = 0;
      stoppedAt = undefined;
      ensureCardMounted(boot.sessionId, boot.turnId);
    }
    render(bridge?.latestPage());

    if (isPreviewInput) return;

    if (launchTicket) {
      await activateWithTicket(launchTicket);
      return;
    }

    if (boot.sessionId && app.hasActiveLease()) {
      void refresh();
    }
  }

  async function notify() {
    if (!boot.sessionId || wake.button.disabled) return;
    wake.button.disabled = true;
    try {
      const res = await claimAndSendWakeNotice({
        app,
        sessionId: boot.sessionId,
        wakeTurnId: boot.turnId ?? bridge?.latestPage()?.session?.lastTurnId,
        nameTag: boot.name ?? boot.sessionId,
      });
      if (res.error) {
        pollError = res.error;
        render(bridge?.latestPage());
      }
      if (res.cleared) wake.banner.hidden = true;
    } catch (e) {
      pollError = errMsg(e);
      render(bridge?.latestPage());
    } finally {
      wake.button.disabled = false;
    }
  }

  function visibility() {
    if (!document.hidden) {
      if (!app.hasActiveLease() && lastLaunchTicket) {
        void activateWithTicket(lastLaunchTicket);
        return;
      }
      stopped = false;
      pollError = '';
      pollFailCount = 0;
    }
    render(bridge?.latestPage());
    void refresh();
  }

  function destroy() {
    closed = true;
    clearTimeout(timer);
    clearInterval(clock);
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('pagehide', destroy);
    mountedCard?.destroy();
    bridge?.destroy();
    app.dispose();
  }

  app.reconnectLease = async () => {
    if (closed || !lastLaunchTicket) return false;
    return activateWithTicket(lastLaunchTicket, true);
  };
  app.onleaseexpired = () => {
    if (!closed && lastLaunchTicket) {
      void activateWithTicket(lastLaunchTicket, true);
    }
  };

  app.ontoolinput = ({ arguments: args = {} }) => {
    const strings: Record<string, string> = {};
    for (const k of ['sessionId', 'turnId', 'label', 'name', 'agent']) {
      if (typeof args[k] === 'string') {
        strings[k === 'agent' ? 'agentId' : k] = args[k];
      }
    }
    void applyBootstrap(strings, true);
  };
  app.ontoolresult = (res) => {
    if (res.structuredContent && typeof res.structuredContent === 'object') {
      void applyBootstrap(res.structuredContent as CardBootstrap, false);
    }
  };
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('pagehide', destroy, { once: true });
  connectedPromise = app.connect().catch(() => {});
  return { destroy };
}

const mount = typeof document !== 'undefined' ? document.getElementById('app') : null;
if (mount) CardApp(mount);

import { render } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  PendingActionResolution,
  PermissionTier,
  ReadTranscriptResult,
} from '../../core/src/types.js';
import {
  applyLoadedTurnSlice,
  claimAndSendWakeNotice,
  deriveCardVisualState,
  ElapsedTimer,
  formatTierTitle,
  mergeTranscriptSnapshot,
  PendingActionForm,
  WakeNoticeBanner,
} from './components.js';
import { SafeMarkdown } from './markdown.js';
import { createMcpAppClient } from './mcp-app-client.js';

export interface CardBootstrap {
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly status?: string;
  readonly driver?: string;
  readonly targetId?: string;
  readonly name?: string;
  readonly label?: string;
  readonly permissionTier?: PermissionTier;
  readonly model?: string;
  readonly effort?: string;
  readonly runtime?: string;
  readonly createdAt?: number;
  readonly completedAt?: number;
  readonly stopReason?: string;
  readonly diagnostic?: string;
  readonly transcriptFileUri?: string;
  readonly viewToken?: string;
}

const app = createMcpAppClient(
  { name: 'Hagency Subagent Card', version: '0.1.0' },
  { autoResize: true },
);

function CardApp() {
  const [boot, setBoot] = useState<CardBootstrap>({});
  const [transcript, setTranscript] = useState<ReadTranscriptResult | undefined>(undefined);
  const [answerExpanded, setAnswerExpanded] = useState(true);
  const [busyAction, setBusyAction] = useState(false);
  const [loadingTurns, setLoadingTurns] = useState<ReadonlySet<string>>(() => new Set());
  const [errorText, setErrorText] = useState<string | undefined>(undefined);
  const [pollStopped, setPollStopped] = useState(false);
  const [pollStoppedAt, setPollStoppedAt] = useState<number | undefined>(undefined);
  const [visible, setVisible] = useState(
    typeof document !== 'undefined' ? document.visibilityState === 'visible' : true,
  );
  const turnsVersionRef = useRef<string | undefined>(undefined);
  const consecutiveErrorsRef = useRef(0);
  const notifyingWakeRef = useRef(false);
  const openBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    app.ontoolinput = (params) => {
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      setBoot((prev) => ({
        ...prev,
        ...(typeof args.sessionId === 'string' ? { sessionId: args.sessionId } : {}),
        ...(typeof args.turnId === 'string' ? { turnId: args.turnId } : {}),
        ...(typeof args.label === 'string' ? { label: args.label } : {}),
        ...(typeof args.name === 'string' ? { name: args.name } : {}),
      }));
    };
    app.ontoolresult = (result) => {
      const sc = result.structuredContent as CardBootstrap | undefined;
      if (sc && typeof sc === 'object') {
        setBoot((prev) => ({ ...prev, ...sc }));
      }
    };
    void app.connect().catch(() => {});

    const onVis = () => {
      const isVis = document.visibilityState === 'visible';
      if (isVis) {
        consecutiveErrorsRef.current = 0;
        setPollStopped(false);
      }
      setVisible(isVis);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      app.dispose();
    };
  }, []);

  const sessionId = transcript?.session?.sessionId ?? boot.sessionId;
  const targetTurn = useMemo(() => {
    if (!transcript?.turns || transcript.turns.length === 0) return undefined;
    if (boot.turnId) {
      return transcript.turns.find((t) => t.turnId === boot.turnId);
    }
    return transcript.turns[transcript.turns.length - 1];
  }, [transcript?.turns, boot.turnId]);

  const rawLiveState = transcript?.session?.state ?? boot.status ?? 'starting';
  const isPinnedHistoricalTurn = Boolean(
    boot.turnId &&
      targetTurn?.completedAt !== undefined &&
      transcript?.session?.activeTurnId !== boot.turnId,
  );
  const effectiveStopReason = isPinnedHistoricalTurn
    ? (targetTurn?.stopReason ?? 'completed')
    : (targetTurn?.stopReason ?? transcript?.session?.lastStopReason ?? boot.stopReason);
  const isTurnSettled =
    targetTurn?.completedAt !== undefined ||
    boot.completedAt !== undefined ||
    (effectiveStopReason !== undefined && transcript?.session?.activeTurnId === undefined);
  const visual = deriveCardVisualState({
    rawState: rawLiveState,
    stopReason: effectiveStopReason,
    isPinnedHistoricalTurn,
    isTurnSettled,
    pollStopped,
  });
  const isActive = visual.isActive;

  useEffect(() => {
    turnsVersionRef.current = undefined;
    consecutiveErrorsRef.current = 0;
    setPollStopped(false);
    setPollStoppedAt(undefined);
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId || !visible) return;
    let cancelled = false;

    const fetchOnce = async () => {
      try {
        const res = await app.callPollTool('app_read_transcript', {
          sessionId,
          afterSeq: 0,
          scope: 'card',
          ...(boot.turnId ? { focusTurnId: boot.turnId } : {}),
          ...(turnsVersionRef.current ? { knownTurnsVersion: turnsVersionRef.current } : {}),
          ...(boot.viewToken ? { viewToken: boot.viewToken } : {}),
        });
        if (res?.isError) {
          if (!cancelled) {
            setErrorText(res.content?.[0]?.text ?? 'Failed to poll subagent transcript.');
            setPollStopped(true);
            setPollStoppedAt((prev) => prev ?? Date.now());
          }
          return;
        }
        const data = res?.structuredContent as unknown as ReadTranscriptResult | undefined;
        if (!cancelled && data && typeof data === 'object' && 'status' in data) {
          consecutiveErrorsRef.current = 0;
          setPollStopped(false);
          setErrorText(undefined);
          if (data.turnsVersion) turnsVersionRef.current = data.turnsVersion;
          setTranscript((prev) => mergeTranscriptSnapshot(prev, data, 64));
          if (data.status === 'expired') {
            setPollStopped(true);
            setPollStoppedAt((prev) => prev ?? Date.now());
          }
        }
      } catch (err: unknown) {
        consecutiveErrorsRef.current += 1;
        if (!cancelled && consecutiveErrorsRef.current >= 2) {
          setErrorText(err instanceof Error ? err.message : String(err));
          setPollStopped(true);
          setPollStoppedAt((prev) => prev ?? Date.now());
        }
      }
    };

    if (pollStopped) return;
    if (!isActive && turnsVersionRef.current) return;
    void fetchOnce();
    if (!isActive) {
      return () => {
        cancelled = true;
      };
    }

    const timer = setInterval(() => {
      void fetchOnce();
    }, 1_600);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [sessionId, visible, isActive, pollStopped, boot.turnId, boot.viewToken]);

  const handleOpenTranscript = async () => {
    const uri = transcript?.session?.transcriptFileUri ?? boot.transcriptFileUri;
    if (!uri) {
      setErrorText('Transcript link is unavailable (transcript retention is disabled).');
      return;
    }
    if (sessionId) {
      await app.callActionTool('app_focus_transcript', { sessionId }).catch(() => {});
    }
    const opened = await app.openAuxFilePane(uri);
    if (!opened) {
      setErrorText('Host does not support opening the side-pane transcript viewer.');
    }
  };

  const handleLoadTurnOutput = async (turnId: string, currentOffset: number) => {
    if (!sessionId) return;
    const reqSessionId = sessionId;
    setLoadingTurns((prev) => new Set(prev).add(turnId));
    try {
      const res = await app.callActionTool('app_read_turn_output', {
        sessionId: reqSessionId,
        turnId,
        outputOffset: currentOffset,
        outputLimit: 65_536,
        ...(boot.viewToken ? { viewToken: boot.viewToken } : {}),
      });
      if (res.isError) return;
      const sc = res.structuredContent as
        | { outputSlice?: string; outputTotalChars?: number; outputHasMore?: boolean }
        | undefined;
      if (sc) {
        setTranscript((prev) =>
          applyLoadedTurnSlice(prev, turnId, currentOffset, sc, reqSessionId),
        );
      }
    } catch {} finally {
      setLoadingTurns((prev) => {
        const next = new Set(prev);
        next.delete(turnId);
        return next;
      });
    }
  };

  const handleRespond = async (requestId: string, resolution: PendingActionResolution) => {
    if (!sessionId) return;
    setBusyAction(true);
    setErrorText(undefined);
    try {
      const actionRes = await app.callActionTool('app_respond_session', {
        sessionId,
        requestId,
        resolution,
      });
      if (actionRes.isError) {
        setErrorText(actionRes.content?.[0]?.text ?? 'Failed to resolve action');
        return;
      }
      turnsVersionRef.current = undefined;
      const refreshed = await app.callPollTool('app_read_transcript', {
        sessionId,
        afterSeq: 0,
        scope: 'card',
        ...(boot.turnId ? { focusTurnId: boot.turnId } : {}),
        ...(boot.viewToken ? { viewToken: boot.viewToken } : {}),
      });
      const data = refreshed?.structuredContent as unknown as ReadTranscriptResult | undefined;
      if (data && 'status' in data) {
        if (data.turnsVersion) turnsVersionRef.current = data.turnsVersion;
        setTranscript((prev) => mergeTranscriptSnapshot(prev, data, 64));
      }
      openBtnRef.current?.focus();
    } catch (err: unknown) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleNotifyWake = async () => {
    if (!sessionId || notifyingWakeRef.current) return;
    notifyingWakeRef.current = true;
    try {
      const res = await claimAndSendWakeNotice({
        app,
        sessionId,
        wakeTurnId: targetTurn?.turnId ?? transcript?.session?.lastTurnId ?? boot.turnId,
        nameTag: summary?.name ?? boot.name ?? sessionId.slice(0, 8),
      });
      if (res.error) setErrorText(res.error);
      else if (res.cleared) {
        setTranscript((prev) => (prev ? { ...prev, needsConversationWake: false } : prev));
      }
    } catch (err: unknown) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      notifyingWakeRef.current = false;
    }
  };

  const linkHandlers = useMemo(
    () => ({
      onOpenHttpUrl: (url: string) => void app.openExternalUrl(url),
      onOpenFileUri: (uri: string) => void app.openAuxFilePane(uri),
    }),
    [],
  );

  const summary = transcript?.session;
  const title = summary?.label ?? boot.label ?? summary?.name ?? boot.name ?? 'Subagent';
  const alias = summary?.name ?? boot.name;
  const model = targetTurn?.model ?? summary?.model ?? boot.model;
  const effort = targetTurn?.effort ?? summary?.effort ?? boot.effort;
  const tier = targetTurn?.permissionTier ?? summary?.permissionTier ?? boot.permissionTier;
  const runtime = summary?.resolvedRuntime ?? boot.runtime;
  const driver = summary?.driver ?? boot.driver;
  const targetId = summary?.targetId ?? boot.targetId;
  const finalOutput = targetTurn?.outputText;
  const failureDiagnostic = visual.isFailed
    ? (targetTurn?.diagnostic ?? summary?.lastDiagnostic ?? boot.diagnostic)
    : undefined;
  const canSendHostMessage = Boolean(app.getHostCapabilities()?.message);
  const effectiveCompletedAt =
    targetTurn?.completedAt ??
    (!isActive ? (summary?.updatedAt ?? boot.completedAt ?? pollStoppedAt) : undefined);
  const bannerMessage = errorText ?? failureDiagnostic;
  const cardPendingRequests = (transcript?.pendingRequests ?? []).filter(
    (r) => !boot.turnId || !r.turnId || r.turnId === boot.turnId,
  );
  const firstPendingReq = cardPendingRequests[0];

  return (
    <div class="card-shell">
      <div class="row-between">
        <div class="row-inline">
          <span class={`status-dot status-${visual.dotClass}`} />
          <strong style={{ fontSize: '13.5px' }}>{title}</strong>
          {alias && alias !== title ? <span class="pill">{alias}</span> : null}
          <span class="pill">{visual.label}</span>
        </div>
        <div class="row-inline">
          <ElapsedTimer
            startedAt={targetTurn?.startedAt ?? summary?.createdAt ?? boot.createdAt}
            completedAt={effectiveCompletedAt}
            active={isActive}
          />
          <button
            ref={openBtnRef}
            type="button"
            class="btn btn-primary"
            disabled={!sessionId}
            onClick={() => void handleOpenTranscript()}
          >
            Open Live Transcript →
          </button>
        </div>
      </div>

      <div class="row-inline">
        {targetId ? <span class="pill">{targetId}</span> : null}
        {model ? <span class="pill">{model}</span> : null}
        {effort ? <span class="pill">{effort}</span> : null}
        {tier ? <span class="pill">{formatTierTitle(tier, driver, targetId)}</span> : null}
        {runtime ? <span class="pill">{runtime}</span> : null}
      </div>

      {bannerMessage ? (
        <div class="banner banner-err" role="alert">
          <div class="row-between">
            <span>{bannerMessage}</span>
            <div class="row-inline">
              {pollStopped && transcript?.status !== 'expired' ? (
                <button
                  type="button"
                  class="btn"
                  onClick={() => {
                    consecutiveErrorsRef.current = 0;
                    turnsVersionRef.current = undefined;
                    setErrorText(undefined);
                    setPollStopped(false);
                  }}
                >
                  Retry
                </button>
              ) : null}
              {errorText ? (
                <button type="button" class="btn btn-ghost" onClick={() => setErrorText(undefined)}>
                  Dismiss
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {transcript?.needsConversationWake && canSendHostMessage ? (
        <WakeNoticeBanner onNotify={() => void handleNotifyWake()} />
      ) : null}

      {firstPendingReq ? (
        <PendingActionForm
          key={firstPendingReq.requestId}
          req={firstPendingReq}
          busy={busyAction}
          onResolve={(reqId, res) => void handleRespond(reqId, res)}
        />
      ) : null}

      {finalOutput && !isActive ? (
        <div>
          <div class="row-between" style={{ marginBottom: '4px' }}>
            <span style={{ fontSize: '11.5px', fontWeight: 600, color: 'var(--fg-2)' }}>
              Final Response
            </span>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => setAnswerExpanded((v) => !v)}
            >
              {answerExpanded ? 'Collapse' : 'Expand'}
            </button>
          </div>
          {answerExpanded ? (
            <>
              <SafeMarkdown text={finalOutput} handlers={linkHandlers} />
              {targetTurn?.outputTruncated &&
              (targetTurn.outputTotalChars ?? 0) > finalOutput.length ? (
                <div style={{ marginTop: '6px' }}>
                  <button
                    type="button"
                    class="btn"
                    disabled={loadingTurns.has(targetTurn.turnId)}
                    onClick={() => void handleLoadTurnOutput(targetTurn.turnId, finalOutput.length)}
                  >
                    {loadingTurns.has(targetTurn.turnId)
                      ? 'Loading...'
                      : `Load more (${finalOutput.length} / ${targetTurn.outputTotalChars} chars)`}
                  </button>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export { CardApp };

const rootEl =
  typeof document !== 'undefined' && typeof document.getElementById === 'function'
    ? document.getElementById('app')
    : null;
if (rootEl) {
  render(<CardApp />, rootEl);
}

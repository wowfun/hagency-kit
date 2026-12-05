import { render } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  PendingActionResolution,
  PermissionTier,
  ReadTranscriptResult,
} from '../../core/src/types.js';
import {
  ElapsedTimer,
  formatSessionStateLabel,
  formatTierTitle,
  mergeTranscriptSnapshot,
  PendingActionForm,
  TranscriptStreamView,
} from './components.js';
import { SafeMarkdown } from './markdown.js';
import { McpAppClient } from './mcp-app-client.js';

interface CardBootstrap {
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
  readonly transcriptFileUri?: string;
}

const app = new McpAppClient(
  { name: 'Hagency Subagent Card', version: '0.1.0' },
  { autoResize: true },
);

function CardApp() {
  const [boot, setBoot] = useState<CardBootstrap>({});
  const [transcript, setTranscript] = useState<ReadTranscriptResult | undefined>(undefined);
  const [expandedInline, setExpandedInline] = useState(false);
  const [answerExpanded, setAnswerExpanded] = useState(true);
  const [busyAction, setBusyAction] = useState(false);
  const [loadingTurns, setLoadingTurns] = useState<ReadonlySet<string>>(() => new Set());
  const [errorText, setErrorText] = useState<string | undefined>(undefined);
  const [visible, setVisible] = useState(
    typeof document !== 'undefined' ? document.visibilityState === 'visible' : true,
  );
  const cursorRef = useRef(0);
  const turnsVersionRef = useRef<string | undefined>(undefined);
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

    const onVis = () => setVisible(document.visibilityState === 'visible');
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
  const liveState = isPinnedHistoricalTurn
    ? targetTurn?.stopReason === 'error'
      ? 'failed'
      : 'completed'
    : rawLiveState;
  const isActive =
    !isPinnedHistoricalTurn &&
    (liveState === 'starting' || liveState === 'running' || liveState === 'requires_action');

  useEffect(() => {
    cursorRef.current = 0;
    turnsVersionRef.current = undefined;
  }, [sessionId, expandedInline]);

  useEffect(() => {
    if (!sessionId || !visible) return;
    let cancelled = false;

    const fetchOnce = async () => {
      try {
        const res = await app.callPollTool('app_read_transcript', {
          sessionId,
          afterSeq: expandedInline ? cursorRef.current : 0,
          scope: expandedInline ? 'full' : 'card',
          ...(boot.turnId ? { focusTurnId: boot.turnId } : {}),
          ...(turnsVersionRef.current ? { knownTurnsVersion: turnsVersionRef.current } : {}),
        });
        const data = res?.structuredContent as unknown as ReadTranscriptResult | undefined;
        if (!cancelled && data && typeof data === 'object' && 'status' in data) {
          if (expandedInline) {
            cursorRef.current = data.cursor;
          }
          if (data.turnsVersion) turnsVersionRef.current = data.turnsVersion;
          setTranscript((prev) => mergeTranscriptSnapshot(prev, data, 400));
        }
      } catch {}
    };

    void fetchOnce();
    if (!isActive) return;

    const timer = setInterval(() => {
      void fetchOnce();
    }, 1_600);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [sessionId, visible, isActive, expandedInline, boot.turnId]);

  const handleOpenTranscript = async () => {
    const uri = transcript?.session?.transcriptFileUri ?? boot.transcriptFileUri;
    if (uri) {
      const opened = await app.openAuxFilePane(uri);
      if (opened) return;
    }
    setExpandedInline((v) => !v);
  };

  const handleLoadTurnOutput = async (turnId: string, currentOffset: number) => {
    if (!sessionId) return;
    setLoadingTurns((prev) => new Set(prev).add(turnId));
    try {
      const res = await app.callActionTool('app_read_turn_output', {
        sessionId,
        turnId,
        outputOffset: currentOffset,
        outputLimit: 65_536,
      });
      if (res.isError) return;
      const sc = res.structuredContent as
        | { outputSlice?: string; outputTotalChars?: number; outputHasMore?: boolean }
        | undefined;
      if (!sc || typeof sc.outputSlice !== 'string') return;
      setTranscript((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          turns: prev.turns.map((t) => {
            if (t.turnId !== turnId) return t;
            const combined =
              currentOffset === 0 ? sc.outputSlice! : `${t.outputText ?? ''}${sc.outputSlice!}`;
            return {
              ...t,
              outputText: combined,
              outputTotalChars: sc.outputTotalChars ?? combined.length,
              outputTruncated: Boolean(sc.outputHasMore),
            };
          }),
        };
      });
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
        afterSeq: expandedInline ? cursorRef.current : 0,
        scope: expandedInline ? 'full' : 'card',
        ...(boot.turnId ? { focusTurnId: boot.turnId } : {}),
      });
      const data = refreshed?.structuredContent as unknown as ReadTranscriptResult | undefined;
      if (data && 'status' in data) {
        if (expandedInline) cursorRef.current = data.cursor;
        if (data.turnsVersion) turnsVersionRef.current = data.turnsVersion;
        setTranscript((prev) => mergeTranscriptSnapshot(prev, data, 400));
      }
      openBtnRef.current?.focus();
    } catch (err: unknown) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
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
  const cardPendingRequests = (transcript?.pendingRequests ?? []).filter(
    (r) => !boot.turnId || !r.turnId || r.turnId === boot.turnId,
  );
  const firstPendingReq = cardPendingRequests[0];

  return (
    <div class="card-shell">
      <div class="row-between">
        <div class="row-inline">
          <span class={`status-dot status-${liveState}`} />
          <strong style={{ fontSize: '13.5px' }}>{title}</strong>
          {alias && alias !== title ? <span class="pill">{alias}</span> : null}
          <span class="pill">{formatSessionStateLabel(liveState)}</span>
        </div>
        <div class="row-inline">
          <ElapsedTimer
            startedAt={targetTurn?.startedAt ?? summary?.createdAt ?? boot.createdAt}
            completedAt={targetTurn?.completedAt}
            active={isActive}
          />
          <button
            ref={openBtnRef}
            type="button"
            class="btn btn-primary"
            disabled={!sessionId}
            onClick={() => void handleOpenTranscript()}
          >
            {expandedInline ? 'Hide Live Transcript' : 'Open Live Transcript →'}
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

      {errorText ? (
        <div class="banner banner-err" role="alert">
          <div class="row-between">
            <span>{errorText}</span>
            <button type="button" class="btn btn-ghost" onClick={() => setErrorText(undefined)}>
              Dismiss
            </button>
          </div>
        </div>
      ) : null}

      {firstPendingReq && !expandedInline ? (
        <PendingActionForm
          key={firstPendingReq.requestId}
          req={firstPendingReq}
          busy={busyAction}
          onResolve={(reqId, res) => void handleRespond(reqId, res)}
        />
      ) : null}

      {finalOutput && !isActive && !expandedInline ? (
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

      {expandedInline && transcript ? (
        <TranscriptStreamView
          transcript={transcript}
          busyAction={busyAction}
          canSendHostMessage={Boolean(app.getHostCapabilities()?.message)}
          onRespond={(reqId, res) => void handleRespond(reqId, res)}
          onLoadTurnOutput={(tid, offset) => void handleLoadTurnOutput(tid, offset)}
          loadingTurnIds={loadingTurns}
          linkHandlers={linkHandlers}
          focusReturnRef={openBtnRef}
        />
      ) : null}
    </div>
  );
}

const rootEl = document.getElementById('app');
if (rootEl) {
  render(<CardApp />, rootEl);
}

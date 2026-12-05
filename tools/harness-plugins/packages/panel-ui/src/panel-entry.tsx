import { render } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { parseSessionIdFromStubOrUri, tierRank } from '../../core/src/pure/contracts.js';
import type {
  ConversationPanelSnapshot,
  GlobalPanelSnapshot,
  PanelSnapshot,
  PendingActionResolution,
  PermissionTier,
  ReadTranscriptResult,
  RuntimePreference,
  SessionSummary,
  TargetModelCatalog,
} from '../../core/src/types.js';
import {
  AutoDismissNoticeBanner,
  formatCatalogOriginLabel,
  formatProvenanceLabel,
  formatSessionStateLabel,
  formatTierTitle,
  mergeTranscriptSnapshot,
  PermissionTierGrid,
  TranscriptStreamView,
  type AutoDismissNotice,
} from './components.js';
import { McpAppClient } from './mcp-app-client.js';

const app = new McpAppClient(
  { name: 'Hagency Subagent Panel', version: '0.1.0' },
  { autoResize: false },
);

const FALLBACK_EFFORTS = [
  { id: 'low', label: 'low' },
  { id: 'medium', label: 'medium' },
  { id: 'high', label: 'high' },
  { id: 'xhigh', label: 'xhigh' },
] as const;

function PanelApp() {
  const [tab, setTab] = useState<'controls' | 'transcript' | 'global'>('controls');
  const [lockedTranscriptOnly, setLockedTranscriptOnly] = useState(false);
  const [panelState, setPanelState] = useState<PanelSnapshot | undefined>(undefined);
  const [selectedSessionId, setSelectedSessionId] = useState<string | undefined>(undefined);
  const [transcript, setTranscript] = useState<ReadTranscriptResult | undefined>(undefined);
  const [composerText, setComposerText] = useState('');
  const [customModelInput, setCustomModelInput] = useState('');
  const [pendingCeilingWiden, setPendingCeilingWiden] = useState<PermissionTier | undefined>(
    undefined,
  );
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [probing, setProbing] = useState(false);
  const [busySessionIds, setBusySessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const [loadingTurnIds, setLoadingTurnIds] = useState<ReadonlySet<string>>(() => new Set());
  const [bannerError, setBannerError] = useState<string | undefined>(undefined);
  const [bannerNotice, setBannerNotice] = useState<AutoDismissNotice | undefined>(undefined);
  const [visible, setVisible] = useState(
    typeof document !== 'undefined' ? document.visibilityState === 'visible' : true,
  );

  const cursorRef = useRef(0);
  const turnsVersionRef = useRef<string | undefined>(undefined);
  const noticeSeqRef = useRef(0);
  const composerRef = useRef<HTMLInputElement>(null);

  const showNotice = (message: string) => {
    noticeSeqRef.current += 1;
    setBannerNotice({ id: noticeSeqRef.current, message });
  };

  const dismissNotice = (noticeId?: number) => {
    setBannerNotice((prev) =>
      prev && (noticeId === undefined || prev.id === noticeId) ? undefined : prev,
    );
  };

  const markSessionBusy = (id: string, active: boolean) => {
    setBusySessionIds((prev) => {
      const next = new Set(prev);
      if (active) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const resolveFileEntrypointUri = async (uri: string) => {
    const direct = parseSessionIdFromStubOrUri(uri);
    if (direct && !uri.startsWith('antigravity-file:')) {
      setSelectedSessionId(direct);
      setTab('transcript');
      setLockedTranscriptOnly(true);
      return;
    }
    try {
      const text = await app.readResourceText(uri);
      const parsedId = text ? parseSessionIdFromStubOrUri(text) : direct;
      if (parsedId) {
        setSelectedSessionId(parsedId);
        setTab('transcript');
        setLockedTranscriptOnly(true);
      } else {
        setBannerError('Unable to parse session identifier from transcript stub file.');
      }
    } catch (err: unknown) {
      if (direct) {
        setSelectedSessionId(direct);
        setTab('transcript');
        setLockedTranscriptOnly(true);
      } else {
        setBannerError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  useEffect(() => {
    let pendingUriFromInput: string | undefined;

    app.ontoolinput = (params) => {
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      if (typeof args.sessionId === 'string' && args.sessionId.trim()) {
        setSelectedSessionId(args.sessionId.trim());
        setTab('transcript');
      } else if (typeof args.uri === 'string' && args.uri.trim()) {
        pendingUriFromInput = args.uri.trim();
      }
    };

    app.ontoolresult = (result) => {
      const sc = result.structuredContent as Record<string, unknown> | undefined;
      if (!sc) return;
      if (sc.mode === 'transcript') {
        if (typeof sc.sessionId === 'string' && sc.sessionId) {
          setSelectedSessionId(sc.sessionId);
          setTab('transcript');
          setLockedTranscriptOnly(true);
        } else if (typeof sc.uri === 'string' && sc.uri) {
          void resolveFileEntrypointUri(sc.uri);
        }
        return;
      }
      if (sc.scopeMode === 'global' || sc.scopeMode === 'conversation') {
        const snap = sc as unknown as PanelSnapshot;
        setPanelState(snap);
        if (snap.scopeMode === 'global') {
          setTab('global');
        }
      }
    };

    void app
      .connect()
      .then(() => {
        if (pendingUriFromInput) {
          void resolveFileEntrypointUri(pendingUriFromInput);
        }
      })
      .catch((err: unknown) => {
        setBannerError(err instanceof Error ? err.message : String(err));
      });

    const onVis = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      app.dispose();
    };
  }, []);

  // Reset transcript cursor ONLY when switching to a different `selectedSessionId`
  useEffect(() => {
    cursorRef.current = 0;
    turnsVersionRef.current = undefined;
    setTranscript(undefined);
  }, [selectedSessionId]);

  const transcriptActive =
    transcript?.session?.state === 'starting' ||
    transcript?.session?.state === 'running' ||
    transcript?.session?.state === 'requires_action';

  const transcriptSettledTerminal =
    transcript?.status === 'retained' ||
    transcript?.status === 'expired' ||
    transcript?.session?.state === 'closed' ||
    transcript?.session?.state === 'failed';

  // Poll transcript when on transcript tab & visible; stop interval once retained/expired/closed
  useEffect(() => {
    if (tab !== 'transcript' || !selectedSessionId || !visible) return;
    if (transcriptSettledTerminal && transcript?.session?.sessionId === selectedSessionId) return;
    let cancelled = false;

    const pollOnce = async () => {
      try {
        const res = await app.callPollTool('app_read_transcript', {
          sessionId: selectedSessionId,
          afterSeq: cursorRef.current,
          scope: 'full',
          ...(turnsVersionRef.current ? { knownTurnsVersion: turnsVersionRef.current } : {}),
        });
        if (res?.isError) {
          const errText = res.content?.[0]?.text ?? 'Failed to read transcript';
          if (!cancelled) setBannerError(errText);
          return;
        }
        const data = res?.structuredContent as unknown as ReadTranscriptResult | undefined;
        if (!cancelled && data && typeof data === 'object' && 'status' in data) {
          cursorRef.current = data.cursor;
          if (data.turnsVersion) turnsVersionRef.current = data.turnsVersion;
          setTranscript((prev) => mergeTranscriptSnapshot(prev, data, 1_200));
          setBannerError(undefined);
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setBannerError(err instanceof Error ? err.message : String(err));
        }
      }
    };

    void pollOnce();
    const interval = setInterval(() => {
      void pollOnce();
    }, 1_500);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [tab, selectedSessionId, visible, transcriptSettledTerminal]);

  const hasLiveConversationSessions =
    panelState?.scopeMode === 'conversation' &&
    panelState.sessions.some((s) => s.state !== 'closed' && s.state !== 'failed');

  // Lightweight session-summary poll on Controls tab (`0` config `stat`s, `0` `listTargets` scans)
  useEffect(() => {
    if (tab !== 'controls' || panelState?.scopeMode !== 'conversation' || !visible) return;
    let cancelled = false;

    const refreshSessionsOnly = async () => {
      try {
        const res = await app.callPollTool('app_list_conversation_sessions', {
          includeClosed: true,
        });
        const sc = res?.structuredContent as { sessions?: readonly SessionSummary[] } | undefined;
        if (!cancelled && sc && Array.isArray(sc.sessions)) {
          setPanelState((prev) =>
            prev && prev.scopeMode === 'conversation' ? { ...prev, sessions: sc.sessions! } : prev,
          );
        }
      } catch {}
    };

    void refreshSessionsOnly();
    if (!hasLiveConversationSessions) return;

    const id = setInterval(() => {
      void refreshSessionsOnly();
    }, 3_500);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [tab, panelState?.scopeMode, hasLiveConversationSessions, visible]);

  const reloadPanelState = async (targetId?: string) => {
    setBannerError(undefined);
    if (panelState?.scopeMode === 'conversation') {
      const res = await app.callActionTool('app_get_conversation_state', {
        ...(panelState.cwd ? { cwd: panelState.cwd } : {}),
        ...(targetId ? { targetId } : {}),
      });
      if (res.isError) {
        setBannerError(res.content?.[0]?.text ?? 'Failed to reload conversation state');
        return;
      }
      const snap = res.structuredContent as unknown as ConversationPanelSnapshot | undefined;
      if (snap && snap.scopeMode === 'conversation') setPanelState(snap);
    } else {
      const res = await app.callActionTool('app_get_global_state', {
        ...(targetId ? { targetId } : {}),
      });
      if (res.isError) {
        setBannerError(res.content?.[0]?.text ?? 'Failed to reload global state');
        return;
      }
      const snap = res.structuredContent as unknown as GlobalPanelSnapshot | undefined;
      if (snap && snap.scopeMode === 'global') setPanelState(snap);
    }
  };

  const runCatalogProbe = async (targetId: string) => {
    if (!panelState) return;
    setProbing(true);
    setBannerError(undefined);
    dismissNotice();
    try {
      const res = await app.callActionTool('app_probe_catalog', {
        targetId,
        ...(panelState.scopeMode === 'conversation' && panelState.cwd
          ? { cwd: panelState.cwd }
          : {}),
        force: true,
      });
      if (res.isError) {
        setBannerError(res.content?.[0]?.text ?? 'Model catalog probe failed');
        return;
      }
      const cat = res.structuredContent as unknown as TargetModelCatalog | undefined;
      if (cat && Array.isArray(cat.models)) {
        setPanelState((prev) =>
          prev && prev.activeTargetId === targetId ? { ...prev, catalog: cat } : prev,
        );
        if (cat.diagnostic) {
          setBannerError(
            `Target "${targetId}" probe failed: ${cat.diagnostic}${
              panelState.driver === 'acp'
                ? ' (sign in to the CLI in a terminal or switch to another target harness).'
                : ''
            }`,
          );
        } else {
          showNotice(
            cat.models.length > 0
              ? `Discovered ${cat.models.length} model(s) for ${targetId}.`
              : `Target "${targetId}" did not advertise a model list; enter a custom model ID if supported.`,
          );
        }
      }
    } catch (err: unknown) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setProbing(false);
    }
  };

  const handleLoadTurnOutput = async (turnId: string, currentOffset: number) => {
    if (!selectedSessionId) return;
    setLoadingTurnIds((prev) => new Set(prev).add(turnId));
    try {
      const res = await app.callActionTool('app_read_turn_output', {
        sessionId: selectedSessionId,
        turnId,
        outputOffset: currentOffset,
        outputLimit: 65_536,
      });
      if (res.isError) {
        setBannerError(res.content?.[0]?.text ?? 'Failed to load turn output');
        return;
      }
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
    } catch (err: unknown) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingTurnIds((prev) => {
        const next = new Set(prev);
        next.delete(turnId);
        return next;
      });
    }
  };

  const handleUpdateConversationPatch = async (
    patch: Record<string, unknown>,
    changingModel = false,
  ) => {
    if (!panelState || panelState.scopeMode !== 'conversation') return;
    setSavingPrefs(true);
    setBannerError(undefined);
    try {
      const nextTargetId =
        typeof patch.defaultTarget === 'string' && patch.defaultTarget.trim()
          ? patch.defaultTarget.trim()
          : panelState.activeTargetId;
      const res = await app.callActionTool('app_set_conversation_defaults', {
        patch,
        ...(panelState.cwd ? { cwd: panelState.cwd } : {}),
        targetId: nextTargetId,
        ...(changingModel ? { changingModel: true } : {}),
      });
      if (res.isError) {
        setBannerError(res.content?.[0]?.text ?? 'Failed to update conversation defaults');
        return;
      }
      const snap = res.structuredContent as unknown as ConversationPanelSnapshot | undefined;
      if (snap && snap.scopeMode === 'conversation') {
        setPanelState(snap);
        if (snap.applyWarning) {
          setBannerError(snap.applyWarning);
        }
        const retiredCount = snap.retiredSessionIds?.length ?? 0;
        const hasRunning = snap.sessions.some(
          (s) => s.state === 'running' || s.state === 'starting',
        );
        if (!snap.applyWarning || retiredCount > 0) {
          showNotice(
            retiredCount > 0
              ? `Updated conversation defaults; closed ${retiredCount} idle session(s) whose prior permission grants could not downgrade in-place.`
              : hasRunning
                ? 'Saved for next turn; active running turn continues with its current settings.'
                : 'Updated conversation defaults.',
          );
        }
      }
    } catch (err: unknown) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleUpdateGlobalPatch = async (
    patch: Record<string, unknown>,
    explicitTargetId?: string,
  ) => {
    if (!panelState) return;
    setSavingPrefs(true);
    setBannerError(undefined);
    const targetToLoad = explicitTargetId ?? panelState.activeTargetId;
    try {
      const res = await app.callActionTool('app_set_global_preferences', {
        expectedRevision: panelState.configRevision,
        patch,
        targetId: targetToLoad,
      });
      if (res.isError) {
        const text = res.content?.[0]?.text ?? 'Failed to save global preferences';
        setBannerError(text);
        if (text.includes('CONFIG_REVISION_CONFLICT')) {
          await reloadPanelState(targetToLoad);
        }
        return;
      }
      setPendingCeilingWiden(undefined);
      const globalSnap = res.structuredContent as unknown as GlobalPanelSnapshot | undefined;
      if (globalSnap) {
        if (panelState.scopeMode === 'conversation') {
          await reloadPanelState(targetToLoad);
        } else {
          setPanelState(globalSnap);
        }
        showNotice('Saved global defaults to harness-plugins.json.');
      }
    } catch (err: unknown) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleRespondTranscript = async (
    requestId: string,
    resolution: PendingActionResolution,
  ) => {
    if (!selectedSessionId) return;
    markSessionBusy(selectedSessionId, true);
    setBannerError(undefined);
    try {
      const res = await app.callActionTool('app_respond_session', {
        sessionId: selectedSessionId,
        requestId,
        resolution,
      });
      if (res.isError) {
        setBannerError(res.content?.[0]?.text ?? 'Failed to respond to pending action');
      }
    } catch (err: unknown) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      markSessionBusy(selectedSessionId, false);
    }
  };

  const handleSendComposer = async () => {
    if (!selectedSessionId || !composerText.trim()) return;
    const text = composerText.trim();
    const curState = transcript?.session?.state;
    const mode = curState === 'running' ? 'steer' : 'resume';
    markSessionBusy(selectedSessionId, true);
    setBannerError(undefined);
    try {
      const res = await app.callActionTool('app_send_session_message', {
        sessionId: selectedSessionId,
        message: text,
        mode,
        ...(transcript?.session?.activeTurnId
          ? { expectedTurnId: transcript.session.activeTurnId }
          : {}),
      });
      if (res.isError) {
        setBannerError(res.content?.[0]?.text ?? `Failed to ${mode} session`);
        return;
      }
      setComposerText('');
      if (mode === 'resume') {
        turnsVersionRef.current = undefined;
        setTranscript((prev) =>
          prev && prev.session
            ? { ...prev, session: { ...prev.session, state: 'running' } }
            : prev,
        );
      }
    } catch (err: unknown) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      markSessionBusy(selectedSessionId, false);
    }
  };

  const handleSessionAction = async (sessionId: string, action: 'interrupt' | 'close') => {
    markSessionBusy(sessionId, true);
    setBannerError(undefined);
    try {
      const res = await app.callActionTool('app_session_action', { sessionId, action });
      if (res.isError) {
        setBannerError(res.content?.[0]?.text ?? `Failed to ${action} session`);
      } else if (panelState?.scopeMode === 'conversation') {
        const listRes = await app.callPollTool('app_list_conversation_sessions', {
          includeClosed: true,
        });
        const sc = listRes?.structuredContent as
          | { sessions?: readonly SessionSummary[] }
          | undefined;
        if (sc && Array.isArray(sc.sessions)) {
          setPanelState((prev) =>
            prev && prev.scopeMode === 'conversation' ? { ...prev, sessions: sc.sessions! } : prev,
          );
        }
      }
    } catch (err: unknown) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      markSessionBusy(sessionId, false);
    }
  };

  const handleNotifyWake = async () => {
    if (!selectedSessionId) return;
    try {
      const name = transcript?.session?.name ?? selectedSessionId.slice(0, 8);
      const sent = await app.sendConversationMessage(
        `Subagent session ${name} (${selectedSessionId}) finished after approval in the Side Panel; collect its settled answer.`,
      );
      if (sent) {
        await app.callActionTool('app_session_action', {
          sessionId: selectedSessionId,
          action: 'ack_wake',
        });
        setTranscript((prev) => (prev ? { ...prev, needsConversationWake: false } : prev));
      }
    } catch (err: unknown) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  const linkHandlers = useMemo(
    () => ({
      onOpenHttpUrl: (url: string) => void app.openExternalUrl(url),
      onOpenFileUri: (uri: string) => void app.openAuxFilePane(uri),
    }),
    [],
  );

  const convSnap = panelState?.scopeMode === 'conversation' ? panelState : undefined;
  const ceiling = panelState?.maxPermissionTier ?? 'workspace-write';
  const globalFileCeiling = panelState?.globalMaxPermissionTier ?? ceiling;
  const effectiveGlobalTierCeiling =
    tierRank(ceiling) < tierRank(globalFileCeiling) ? ceiling : globalFileCeiling;
  const activeCatalog = panelState?.catalog;
  const modelSelectionSupported = activeCatalog?.supportsModelSelection !== false;
  const effortSelectionSupported = activeCatalog?.supportsEffortSelection !== false;

  const selectedModelId =
    tab === 'controls' && convSnap
      ? (convSnap.effective.model ?? '')
      : (panelState?.defaultModel ?? '');
  const selectedEffortId =
    tab === 'controls' && convSnap
      ? (convSnap.effective.effort ?? '')
      : (panelState?.defaultEffort ?? '');
  const matchedModelObj = activeCatalog?.models.find((m) => m.id === selectedModelId);
  const discoveredEfforts =
    matchedModelObj && matchedModelObj.efforts.length > 0
      ? matchedModelObj.efforts
      : (activeCatalog?.standaloneEfforts ?? []);
  const effortButtonsToShow = !effortSelectionSupported
    ? []
    : discoveredEfforts.length > 0
      ? discoveredEfforts
      : !activeCatalog || activeCatalog.origin === 'unknown'
        ? FALLBACK_EFFORTS
        : [];

  const selectedTranscriptBusy = selectedSessionId ? busySessionIds.has(selectedSessionId) : false;
  const canSteerSelected =
    transcript?.status === 'live' &&
    transcript.session?.state === 'running' &&
    Boolean(transcript.session.capabilities.steer);
  const canResumeSelected =
    transcript?.status === 'live' &&
    transcript.session?.state === 'idle' &&
    Boolean(transcript.session.capabilities.resume);
  const showTranscriptFooter =
    tab === 'transcript' &&
    Boolean(selectedSessionId) &&
    transcript?.status === 'live' &&
    (canSteerSelected || canResumeSelected || transcriptActive);

  return (
    <div class="panel-layout">
      <header class="panel-header">
        <div class="row-between">
          <div class="row-inline">
            <strong style={{ fontSize: '14px' }}>
              {panelState?.driver === 'acp' ? 'ACP Subagents' : 'Codex Subagents'}
            </strong>
            {panelState?.scopeMode === 'global' ? (
              <span class="pill pill-info">Global Settings</span>
            ) : convSnap ? (
              <span class="pill pill-ok">Conversation Scope</span>
            ) : (
              <span class="pill">Live Transcript</span>
            )}
          </div>

          {!lockedTranscriptOnly && panelState ? (
            <div class="row-inline">
              {convSnap ? (
                <button
                  type="button"
                  aria-pressed={tab === 'controls'}
                  class={tab === 'controls' ? 'btn btn-primary' : 'btn'}
                  onClick={() => setTab('controls')}
                >
                  Controls ({convSnap.sessions.length})
                </button>
              ) : null}
              {selectedSessionId ? (
                <button
                  type="button"
                  aria-pressed={tab === 'transcript'}
                  class={tab === 'transcript' ? 'btn btn-primary' : 'btn'}
                  onClick={() => setTab('transcript')}
                >
                  Transcript
                </button>
              ) : null}
              <button
                type="button"
                aria-pressed={tab === 'global'}
                class={tab === 'global' ? 'btn btn-primary' : 'btn'}
                onClick={() => setTab('global')}
              >
                Global Defaults
              </button>
            </div>
          ) : null}
        </div>

        {tab === 'transcript' && convSnap && convSnap.sessions.length > 1 ? (
          <div class="row-inline">
            <label htmlFor="session-switcher-select" style={{ fontSize: '11.5px', color: 'var(--fg-2)' }}>
              Session:
            </label>
            <select
              id="session-switcher-select"
              class="input-ctrl"
              style={{ width: 'auto' }}
              value={selectedSessionId ?? ''}
              onChange={(e) =>
                setSelectedSessionId((e.currentTarget as HTMLSelectElement).value || undefined)
              }
            >
              {convSnap.sessions.map((s) => (
                <option key={s.sessionId} value={s.sessionId}>
                  {s.name ?? s.sessionId.slice(0, 8)} — {formatSessionStateLabel(s.state)} ({s.turnCount}t)
                </option>
              ))}
            </select>
          </div>
        ) : null}
      </header>

      <main class="panel-scroll">
        {bannerError ? (
          <div class="banner banner-err" role="alert">
            <div class="row-between">
              <span>{bannerError}</span>
              <button type="button" class="btn btn-ghost" onClick={() => setBannerError(undefined)}>
                Dismiss
              </button>
            </div>
          </div>
        ) : null}

        <AutoDismissNoticeBanner notice={bannerNotice} onDismiss={dismissNotice} />

        {panelState?.configError ? (
          <div class="banner banner-err" role="alert">
            <strong>Configuration Hold / Warning</strong>
            <span>{panelState.configError}</span>
          </div>
        ) : null}

        {tab === 'transcript' ? (
          transcript ? (
            <TranscriptStreamView
              transcript={transcript}
              busyAction={selectedTranscriptBusy}
              canSendHostMessage={Boolean(app.getHostCapabilities()?.message)}
              onRespond={(reqId, res) => void handleRespondTranscript(reqId, res)}
              onNotifyWake={() => void handleNotifyWake()}
              onLoadTurnOutput={(tid, offset) => void handleLoadTurnOutput(tid, offset)}
              loadingTurnIds={loadingTurnIds}
              linkHandlers={linkHandlers}
              focusReturnRef={composerRef}
            />
          ) : (
            <div style={{ color: 'var(--fg-3)' }}>Loading subagent transcript...</div>
          )
        ) : null}

        {tab === 'controls' && convSnap ? (
          <>
            <div class="banner">
              <div class="row-between">
                <strong>Effective Next-Turn Configuration</strong>
                <div class="row-inline">
                  <button
                    type="button"
                    class="btn btn-ghost"
                    disabled={savingPrefs}
                    onClick={() => void reloadPanelState(convSnap.activeTargetId)}
                  >
                    Refresh
                  </button>
                  {convSnap.conversationOverrides ? (
                    <button
                      type="button"
                      class="btn btn-ghost"
                      disabled={savingPrefs}
                      onClick={() => void handleUpdateConversationPatch({ resetAll: true })}
                    >
                      Reset Overrides
                    </button>
                  ) : (
                    <span class="pill">Inheriting Defaults</span>
                  )}
                </div>
              </div>
              <div class="row-inline">
                <span class="pill pill-info">
                  Tier: {formatTierTitle(convSnap.effective.effectiveTier, convSnap.driver, convSnap.activeTargetId)} ({formatProvenanceLabel(convSnap.effective.tierProvenance)})
                </span>
                <span class="pill">
                  Ceiling: {formatTierTitle(convSnap.effective.effectiveMaxTier, convSnap.driver, convSnap.activeTargetId)} ({formatProvenanceLabel(convSnap.effective.maxTierProvenance)})
                </span>
                {convSnap.effective.model ? (
                  <span class="pill">
                    Model: {convSnap.effective.model} ({formatProvenanceLabel(convSnap.effective.modelProvenance)})
                  </span>
                ) : null}
                {convSnap.effective.effort ? (
                  <span class="pill">
                    Effort: {convSnap.effective.effort} ({formatProvenanceLabel(convSnap.effective.effortProvenance)})
                  </span>
                ) : null}
                <span class="pill">
                  Runtime: {convSnap.effective.runtime} ({formatProvenanceLabel(convSnap.effective.runtimeProvenance)})
                </span>
              </div>
            </div>

            {convSnap.driver === 'acp' ? (
              <div class="field-group">
                <label class="field-label" htmlFor="conv-acp-target-select">
                  ACP Target Harness
                </label>
                <div class="row-inline">
                  <select
                    id="conv-acp-target-select"
                    class="input-ctrl"
                    style={{ flex: 1 }}
                    value={convSnap.activeTargetId}
                    disabled={savingPrefs}
                    onChange={(e) => {
                      const nextTarget = (e.currentTarget as HTMLSelectElement).value;
                      void handleUpdateConversationPatch({ defaultTarget: nextTarget });
                    }}
                  >
                    {convSnap.targets.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label} ({t.available ? t.runtime : 'not installed'})
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    class="btn"
                    disabled={probing}
                    onClick={() => void runCatalogProbe(convSnap.activeTargetId)}
                  >
                    {probing
                      ? 'Probing...'
                      : activeCatalog?.origin === 'unknown'
                        ? 'Load Models'
                        : 'Refresh Models'}
                  </button>
                </div>
              </div>
            ) : (
              <div class="row-between">
                <span class="field-label">Model &amp; Reasoning Effort</span>
                <button
                  type="button"
                  class="btn"
                  disabled={probing}
                  onClick={() => void runCatalogProbe(convSnap.activeTargetId)}
                >
                  {probing
                    ? 'Probing...'
                    : activeCatalog?.origin === 'unknown'
                      ? 'Load Models'
                      : 'Refresh Models'}
                </button>
              </div>
            )}

            <div class="field-group">
              <label class="field-label" htmlFor="conv-model-select">
                Model ({probing ? 'Probing...' : formatCatalogOriginLabel(activeCatalog?.origin)})
              </label>
              {modelSelectionSupported ? (
                <>
                  <select
                    id="conv-model-select"
                    class="input-ctrl"
                    value={selectedModelId}
                    disabled={savingPrefs}
                    onChange={(e) => {
                      const val = (e.currentTarget as HTMLSelectElement).value;
                      void handleUpdateConversationPatch(
                        {
                          targetOverrides: {
                            [convSnap.activeTargetId]: { model: val || null },
                          },
                        },
                        true,
                      );
                    }}
                  >
                    <option value="">Inherit / CLI Default</option>
                    {(activeCatalog?.models ?? []).map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.group ? `${m.group} / ${m.label}` : m.label}
                      </option>
                    ))}
                  </select>
                  <div class="row-inline">
                    <input
                      id="conv-custom-model-input"
                      type="text"
                      aria-label="Custom conversation model slug"
                      class="input-ctrl"
                      style={{ flex: 1 }}
                      placeholder="Or enter custom model slug..."
                      value={customModelInput}
                      onInput={(e) =>
                        setCustomModelInput((e.currentTarget as HTMLInputElement).value)
                      }
                    />
                    <button
                      type="button"
                      class="btn"
                      disabled={savingPrefs || !customModelInput.trim()}
                      onClick={() => {
                        const slug = customModelInput.trim();
                        setCustomModelInput('');
                        void handleUpdateConversationPatch(
                          {
                            targetOverrides: {
                              [convSnap.activeTargetId]: { model: slug },
                            },
                          },
                          true,
                        );
                      }}
                    >
                      Apply Custom
                    </button>
                  </div>
                </>
              ) : (
                <div style={{ fontSize: '12px', color: 'var(--fg-3)' }}>
                  Target "{convSnap.activeTargetId}" does not advertise runtime model selection.
                </div>
              )}
            </div>

            {effortSelectionSupported && effortButtonsToShow.length > 0 ? (
              <div class="field-group">
                <span class="field-label">Reasoning Effort</span>
                <div class="row-inline">
                  <button
                    type="button"
                    aria-pressed={!selectedEffortId}
                    class={!selectedEffortId ? 'btn btn-primary' : 'btn'}
                    disabled={savingPrefs}
                    onClick={() =>
                      void handleUpdateConversationPatch({
                        targetOverrides: { [convSnap.activeTargetId]: { effort: null } },
                      })
                    }
                  >
                    Default
                  </button>
                  {effortButtonsToShow.map((eff) => (
                    <button
                      key={eff.id}
                      type="button"
                      aria-pressed={selectedEffortId === eff.id}
                      class={selectedEffortId === eff.id ? 'btn btn-primary' : 'btn'}
                      disabled={savingPrefs}
                      onClick={() =>
                        void handleUpdateConversationPatch({
                          targetOverrides: { [convSnap.activeTargetId]: { effort: eff.id } },
                        })
                      }
                    >
                      {eff.label}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            <div class="field-group">
              <div class="row-between">
                <span class="field-label">
                  Conversation Permission Tier (Ceiling:{' '}
                  {formatTierTitle(ceiling, convSnap.driver, convSnap.activeTargetId)})
                </span>
                <div class="row-inline">
                  {ceiling !== 'full-access' ? (
                    <button
                      type="button"
                      class="btn btn-ghost"
                      onClick={() => setTab('global')}
                    >
                      Adjust Safety Ceiling →
                    </button>
                  ) : null}
                  <button
                    type="button"
                    class="btn btn-ghost"
                    onClick={() => void app.openAuxFilePane(convSnap.globalConfigFileUri)}
                  >
                    Open harness-plugins.json
                  </button>
                </div>
              </div>
              <PermissionTierGrid
                selectedTier={convSnap.effective.effectiveTier}
                ceiling={ceiling}
                driver={convSnap.driver}
                targetId={convSnap.activeTargetId}
                disabled={savingPrefs}
                onSelect={(tier) => void handleUpdateConversationPatch({ permissionTier: tier })}
              />
            </div>

            <div class="field-group">
              <span class="field-label">Subagents in This Conversation</span>
              {convSnap.sessions.length === 0 ? (
                <div style={{ fontSize: '12px', color: 'var(--fg-3)' }}>
                  No subagents started in this conversation yet.
                </div>
              ) : (
                convSnap.sessions.map((s) => {
                  const rowBusy = busySessionIds.has(s.sessionId);
                  return (
                    <div key={s.sessionId} class="session-item">
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                        <div class="row-inline">
                          <span class={`status-dot status-${s.state}`} />
                          <strong>{s.label ?? s.name ?? s.sessionId.slice(0, 8)}</strong>
                          {s.name ? <span class="pill">{s.name}</span> : null}
                          <span class="pill">{formatSessionStateLabel(s.state)}</span>
                          <span class="pill">
                            {formatTierTitle(s.permissionTier, s.driver, s.targetId)}
                          </span>
                        </div>
                        {s.lastOutputPreview ? (
                          <span style={{ fontSize: '11.5px', color: 'var(--fg-2)' }}>
                            {s.lastOutputPreview.slice(0, 90)}
                          </span>
                        ) : null}
                      </div>
                      <div class="row-inline">
                        <button
                          type="button"
                          class="btn btn-primary"
                          onClick={() => {
                            setSelectedSessionId(s.sessionId);
                            setTab('transcript');
                          }}
                        >
                          Transcript
                        </button>
                        {s.state === 'running' ||
                        s.state === 'starting' ||
                        s.state === 'requires_action' ? (
                          <button
                            type="button"
                            class="btn btn-danger"
                            disabled={rowBusy}
                            onClick={() => void handleSessionAction(s.sessionId, 'interrupt')}
                          >
                            Stop
                          </button>
                        ) : null}
                        {s.state !== 'closed' ? (
                          <button
                            type="button"
                            class="btn"
                            disabled={rowBusy}
                            onClick={() => void handleSessionAction(s.sessionId, 'close')}
                          >
                            Close
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </>
        ) : null}

        {tab === 'global' && panelState ? (
          <>
            {panelState.driver === 'acp' ? (
              <div class="field-group">
                <label class="field-label" htmlFor="global-acp-target-select">
                  Global Default ACP Target Harness
                </label>
                <div class="row-inline">
                  <select
                    id="global-acp-target-select"
                    class="input-ctrl"
                    style={{ flex: 1 }}
                    value={panelState.activeTargetId}
                    disabled={savingPrefs}
                    onChange={(e) => {
                      const nextTarget = (e.currentTarget as HTMLSelectElement).value;
                      void handleUpdateGlobalPatch(
                        { acp: { defaultTarget: nextTarget } },
                        nextTarget,
                      );
                    }}
                  >
                    {panelState.targets.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label} ({t.available ? t.runtime : 'not installed'})
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    class="btn"
                    disabled={probing}
                    onClick={() => void runCatalogProbe(panelState.activeTargetId)}
                  >
                    {probing
                      ? 'Probing...'
                      : activeCatalog?.origin === 'unknown'
                        ? 'Load Models'
                        : 'Refresh Models'}
                  </button>
                </div>
              </div>
            ) : null}

            <div class="banner">
              <div class="row-between">
                <strong>Safety Ceiling (maxPermissionTier)</strong>
                <span class="pill pill-warn">
                  Active Ceiling: {formatTierTitle(globalFileCeiling, panelState.driver, panelState.activeTargetId)}
                </span>
              </div>
              <span style={{ fontSize: '11.5px', color: 'var(--fg-2)' }}>
                Hard cap on model-requested and default permissions across every <code>run</code> and{' '}
                <code>resume</code>. Raise this ceiling explicitly to unlock Auto-Review or Full Access below.
              </span>
              <PermissionTierGrid
                selectedTier={pendingCeilingWiden ?? globalFileCeiling}
                driver={panelState.driver}
                targetId={panelState.activeTargetId}
                disabled={savingPrefs}
                onSelect={(tier) => {
                  if (tierRank(tier) > tierRank(globalFileCeiling)) {
                    setPendingCeilingWiden(tier);
                  } else {
                    setPendingCeilingWiden(undefined);
                    void handleUpdateGlobalPatch({ maxPermissionTier: tier });
                  }
                }}
              />
              {pendingCeilingWiden && tierRank(pendingCeilingWiden) > tierRank(globalFileCeiling) ? (
                <div class="banner banner-warn" role="alert">
                  <span>
                    Confirm widening global <code>maxPermissionTier</code> from{' '}
                    <strong>{globalFileCeiling}</strong> to <strong>{pendingCeilingWiden}</strong>?
                  </span>
                  <div class="row-inline">
                    <button
                      type="button"
                      class="btn btn-primary"
                      disabled={savingPrefs}
                      onClick={() =>
                        void handleUpdateGlobalPatch({
                          maxPermissionTier: pendingCeilingWiden,
                          confirmWidenCeiling: true,
                        })
                      }
                    >
                      Confirm Raise Ceiling
                    </button>
                    <button
                      type="button"
                      class="btn"
                      disabled={savingPrefs}
                      onClick={() => setPendingCeilingWiden(undefined)}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : null}
            </div>

            <div class="field-group">
              <span class="field-label">
                Global Default Permission Tier (clamped &lt;={' '}
                {formatTierTitle(effectiveGlobalTierCeiling, panelState.driver, panelState.activeTargetId)})
              </span>
              <PermissionTierGrid
                selectedTier={panelState.defaultPermissionTier}
                ceiling={effectiveGlobalTierCeiling}
                driver={panelState.driver}
                targetId={panelState.activeTargetId}
                disabled={savingPrefs}
                onSelect={(tier) => void handleUpdateGlobalPatch({ defaultPermissionTier: tier })}
              />
            </div>

            <div class="field-group">
              <div class="row-between">
                <label class="field-label" htmlFor="global-model-select">
                  Global Default Model ({panelState.activeTargetId} —{' '}
                  {probing ? 'Probing...' : formatCatalogOriginLabel(activeCatalog?.origin)})
                </label>
                {panelState.driver === 'codex' ? (
                  <button
                    type="button"
                    class="btn"
                    disabled={probing}
                    onClick={() => void runCatalogProbe(panelState.activeTargetId)}
                  >
                    {probing
                      ? 'Probing...'
                      : activeCatalog?.origin === 'unknown'
                        ? 'Load Models'
                        : 'Refresh Models'}
                  </button>
                ) : null}
              </div>
              {modelSelectionSupported ? (
                <>
                  <select
                    id="global-model-select"
                    class="input-ctrl"
                    value={panelState.defaultModel ?? ''}
                    disabled={savingPrefs}
                    onChange={(e) => {
                      const val = (e.currentTarget as HTMLSelectElement).value || null;
                      void handleUpdateGlobalPatch(
                        panelState.driver === 'codex'
                          ? { codex: { defaultModel: val } }
                          : {
                              acp: {
                                targetDefaults: {
                                  [panelState.activeTargetId]: { defaultModel: val },
                                },
                              },
                            },
                      );
                    }}
                  >
                    <option value="">CLI Built-in Default</option>
                    {(activeCatalog?.models ?? []).map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.group ? `${m.group} / ${m.label}` : m.label}
                      </option>
                    ))}
                  </select>
                  <div class="row-inline">
                    <input
                      id="global-custom-model-input"
                      type="text"
                      aria-label="Custom global default model slug"
                      class="input-ctrl"
                      style={{ flex: 1 }}
                      placeholder="Or enter custom default model slug..."
                      value={customModelInput}
                      onInput={(e) =>
                        setCustomModelInput((e.currentTarget as HTMLInputElement).value)
                      }
                    />
                    <button
                      type="button"
                      class="btn"
                      disabled={savingPrefs || !customModelInput.trim()}
                      onClick={() => {
                        const slug = customModelInput.trim();
                        setCustomModelInput('');
                        void handleUpdateGlobalPatch(
                          panelState.driver === 'codex'
                            ? { codex: { defaultModel: slug } }
                            : {
                                acp: {
                                  targetDefaults: {
                                    [panelState.activeTargetId]: { defaultModel: slug },
                                  },
                                },
                              },
                        );
                      }}
                    >
                      Apply Custom
                    </button>
                  </div>
                </>
              ) : (
                <div style={{ fontSize: '12px', color: 'var(--fg-3)' }}>
                  Target "{panelState.activeTargetId}" does not advertise runtime model selection.
                </div>
              )}
            </div>

            {effortSelectionSupported && effortButtonsToShow.length > 0 ? (
              <div class="field-group">
                <span class="field-label">
                  Global Default Reasoning Effort ({panelState.activeTargetId})
                </span>
                <div class="row-inline">
                  <button
                    type="button"
                    aria-pressed={!panelState.defaultEffort}
                    class={!panelState.defaultEffort ? 'btn btn-primary' : 'btn'}
                    disabled={savingPrefs}
                    onClick={() =>
                      void handleUpdateGlobalPatch(
                        panelState.driver === 'codex'
                          ? { codex: { defaultEffort: null } }
                          : {
                              acp: {
                                targetDefaults: {
                                  [panelState.activeTargetId]: { defaultEffort: null },
                                },
                              },
                            },
                      )
                    }
                  >
                    Default
                  </button>
                  {effortButtonsToShow.map((eff) => (
                    <button
                      key={eff.id}
                      type="button"
                      aria-pressed={panelState.defaultEffort === eff.id}
                      class={panelState.defaultEffort === eff.id ? 'btn btn-primary' : 'btn'}
                      disabled={savingPrefs}
                      onClick={() =>
                        void handleUpdateGlobalPatch(
                          panelState.driver === 'codex'
                            ? { codex: { defaultEffort: eff.id } }
                            : {
                                acp: {
                                  targetDefaults: {
                                    [panelState.activeTargetId]: { defaultEffort: eff.id },
                                  },
                                },
                              },
                        )
                      }
                    >
                      {eff.label}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            <div class="field-group">
              <label class="field-label" htmlFor="global-runtime-select">
                Global Default Runtime Preference
              </label>
              <select
                id="global-runtime-select"
                class="input-ctrl"
                value={panelState.runtime}
                disabled={savingPrefs}
                onChange={(e) => {
                  const rt = (e.currentTarget as HTMLSelectElement).value as RuntimePreference;
                  void handleUpdateGlobalPatch(
                    panelState.driver === 'codex'
                      ? { codex: { runtime: rt } }
                      : { acp: { runtime: rt } },
                  );
                }}
              >
                <option value="auto">Auto (native preferred, WSL -&gt; Windows fallback)</option>
                <option value="native">Native host OS only</option>
                <option value="wsl">WSL / Linux</option>
                <option value="windows">Windows</option>
              </select>
            </div>

            <div class="banner">
              <strong>Transcript Retention Policy</strong>
              <label class="row-inline" style={{ cursor: 'pointer' }}>
                <input
                  id="retain-transcripts-checkbox"
                  type="checkbox"
                  checked={panelState.retainTranscripts !== false}
                  disabled={savingPrefs}
                  onChange={(e) =>
                    void handleUpdateGlobalPatch({
                      retainTranscripts: (e.currentTarget as HTMLInputElement).checked,
                    })
                  }
                />
                <span style={{ fontSize: '12px', color: 'var(--fg-2)' }}>
                  Retain closed turn transcripts on disk (24h TTL / 64 closed sessions; unchecking
                  purges live sessions' disk transcripts and links upon <code>close()</code>)
                </span>
              </label>
              {convSnap ? (
                <div>
                  <button
                    type="button"
                    class="btn"
                    onClick={() => void app.openAuxFilePane(panelState.globalConfigFileUri)}
                  >
                    Open harness-plugins.json in Editor
                  </button>
                </div>
              ) : null}
            </div>
          </>
        ) : null}
      </main>

      {showTranscriptFooter && selectedSessionId ? (
        <footer class="panel-footer">
          <div class="row-inline">
            {canSteerSelected || canResumeSelected ? (
              <>
                <input
                  id="transcript-composer-input"
                  aria-label={canSteerSelected ? 'Steer running subagent' : 'Resume idle subagent'}
                  ref={composerRef}
                  type="text"
                  class="input-ctrl"
                  style={{ flex: 1 }}
                  placeholder={
                    canSteerSelected
                      ? 'Steer running subagent mid-turn...'
                      : 'Send follow-up prompt (resume)...'
                  }
                  value={composerText}
                  disabled={selectedTranscriptBusy}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSendComposer();
                    }
                  }}
                  onInput={(e) => setComposerText((e.currentTarget as HTMLInputElement).value)}
                />
                <button
                  type="button"
                  class="btn btn-primary"
                  disabled={selectedTranscriptBusy || !composerText.trim()}
                  onClick={() => void handleSendComposer()}
                >
                  {canSteerSelected ? 'Steer' : 'Resume'}
                </button>
              </>
            ) : null}
            {transcriptActive ? (
              <button
                type="button"
                class="btn btn-danger"
                disabled={selectedTranscriptBusy}
                onClick={() => void handleSessionAction(selectedSessionId, 'interrupt')}
              >
                Stop ■
              </button>
            ) : null}
          </div>
        </footer>
      ) : null}
    </div>
  );
}

const rootEl = document.getElementById('app');
if (rootEl) {
  render(<PanelApp />, rootEl);
}

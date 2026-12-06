import { render } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  extractSessionIdFromRoutingMetadata,
  parseRoutingStubInfo,
  parseSessionIdFromStubOrUri,
  tierRank,
} from '../../core/src/pure/contracts.js';
import type {
  ConversationPanelSnapshot,
  GlobalPanelSnapshot,
  NativeSessionListPage,
  NativeSessionSummary,
  PanelSnapshot,
  PendingActionResolution,
  PermissionTier,
  ReadTranscriptResult,
  RuntimePreference,
  SessionSummary,
  TargetModelCatalog,
} from '../../core/src/types.js';
import {
  applyLoadedTurnSlice,
  AutoDismissNoticeBanner,
  claimAndSendWakeNotice,
  formatCatalogOriginLabel,
  formatProvenanceLabel,
  formatSessionStateLabel,
  formatTierTitle,
  mergeTranscriptSnapshot,
  PermissionTierGrid,
  TranscriptStreamView,
  type AutoDismissNotice,
} from './components.js';
import { createMcpAppClient } from './mcp-app-client.js';

const app = createMcpAppClient(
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
  const [bootDriver, setBootDriver] = useState<string | undefined>(undefined);
  const [transcriptBootSessions, setTranscriptBootSessions] = useState<readonly SessionSummary[]>(
    [],
  );
  const [transcriptBootReady, setTranscriptBootReady] = useState(false);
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
  const [showNativeBrowser, setShowNativeBrowser] = useState(false);
  const [nativeCwdInput, setNativeCwdInput] = useState('');
  const [nativePage, setNativePage] = useState<NativeSessionListPage | undefined>(undefined);
  const [loadingNative, setLoadingNative] = useState(false);
  const [importingNativeId, setImportingNativeId] = useState<string | undefined>(undefined);
  const [busySessionIds, setBusySessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const [loadingTurnKeys, setLoadingTurnKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [transcriptPollStopped, setTranscriptPollStopped] = useState(false);
  const [bannerError, setBannerError] = useState<string | undefined>(undefined);
  const [bannerNotice, setBannerNotice] = useState<AutoDismissNotice | undefined>(undefined);
  const [visible, setVisible] = useState(
    typeof document !== 'undefined' ? document.visibilityState === 'visible' : true,
  );

  const selectedSessionIdRef = useRef<string | undefined>(undefined);
  selectedSessionIdRef.current = selectedSessionId;
  const cursorRef = useRef(0);
  const turnsVersionRef = useRef<string | undefined>(undefined);
  const transcriptConsecutiveErrRef = useRef(0);
  const viewTokensRef = useRef<Map<string, string>>(new Map());
  const notifyingWakeSessionsRef = useRef<Set<string>>(new Set());
  const nativeCwdSeededRef = useRef(false);
  const nativeQueryCtxRef = useRef<{ cwd?: string; targetId?: string }>({});
  const nativeLoadSeqRef = useRef(0);
  const noticeSeqRef = useRef(0);
  const composerRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLElement>(null);
  const needsBottomScrollRef = useRef(true);
  const stickToBottomRef = useRef(true);

  const scrollToBottomNow = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const cur = scrollRef.current;
        if (cur) cur.scrollTop = cur.scrollHeight;
      });
    }
  };

  const requestScrollToBottom = () => {
    needsBottomScrollRef.current = true;
    stickToBottomRef.current = true;
    scrollToBottomNow();
  };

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
    if (direct && !uri.startsWith('antigravity-file:') && viewTokensRef.current.has(direct)) {
      setSelectedSessionId(direct);
      setTab('transcript');
      setLockedTranscriptOnly(true);
      return;
    }
    try {
      const text = await app.readResourceText(uri);
      const stubInfo = text ? parseRoutingStubInfo(text) : undefined;
      const parsedId = stubInfo?.sessionId ?? direct;
      if (parsedId) {
        if (stubInfo?.viewToken) {
          viewTokensRef.current.set(parsedId, stubInfo.viewToken);
        }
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
    let bootedScopeMode: string | undefined;

    app.ontoolinput = (params) => {
      requestScrollToBottom();
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      if (typeof args.sessionId === 'string' && args.sessionId.trim()) {
        setSelectedSessionId(args.sessionId.trim());
        setTab('transcript');
      } else if (typeof args.uri === 'string' && args.uri.trim()) {
        pendingUriFromInput = args.uri.trim();
      } else {
        const metaSessionId = extractSessionIdFromRoutingMetadata(args);
        if (metaSessionId) {
          setSelectedSessionId(metaSessionId);
          setTab('transcript');
        }
      }
    };

    app.ontoolresult = (result) => {
      const sc = result.structuredContent as Record<string, unknown> | undefined;
      if (!sc) return;
      if (sc.mode === 'transcript') {
        requestScrollToBottom();
        if (typeof sc.driver === 'string' && sc.driver) {
          setBootDriver(sc.driver);
        }
        if (Array.isArray(sc.recentSessions)) {
          setTranscriptBootSessions(sc.recentSessions as SessionSummary[]);
        }
        setTab('transcript');
        setLockedTranscriptOnly(true);
        setTranscriptBootReady(true);
        if (typeof sc.sessionId === 'string' && sc.sessionId) {
          if (typeof sc.viewToken === 'string' && sc.viewToken) {
            viewTokensRef.current.set(sc.sessionId, sc.viewToken);
          }
          setSelectedSessionId(sc.sessionId);
        } else if (typeof sc.uri === 'string' && sc.uri) {
          void resolveFileEntrypointUri(sc.uri);
        } else {
          const ctxSessionId = extractSessionIdFromRoutingMetadata(app.getHostContext());
          if (ctxSessionId) {
            setSelectedSessionId(ctxSessionId);
          }
        }
        return;
      }
      if (sc.scopeMode === 'global' || sc.scopeMode === 'conversation') {
        bootedScopeMode = String(sc.scopeMode);
        const snap = sc as unknown as PanelSnapshot;
        setBootDriver(snap.driver);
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
        } else if (!bootedScopeMode) {
          const ctxSessionId = extractSessionIdFromRoutingMetadata(app.getHostContext());
          if (ctxSessionId) {
            setSelectedSessionId((prev) => prev ?? ctxSessionId);
            setTab('transcript');
          }
        }
      })
      .catch((err: unknown) => {
        setBannerError(err instanceof Error ? err.message : String(err));
      });

    const onVis = () => {
      const isVis = document.visibilityState === 'visible';
      if (isVis && stickToBottomRef.current) {
        scrollToBottomNow();
      }
      setVisible(isVis);
    };
    const onFocus = () => {
      if (stickToBottomRef.current) {
        scrollToBottomNow();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', onFocus);
      app.dispose();
    };
  }, []);

  // Reset transcript cursor ONLY when switching to a different `selectedSessionId`
  useEffect(() => {
    cursorRef.current = 0;
    turnsVersionRef.current = undefined;
    transcriptConsecutiveErrRef.current = 0;
    setTranscriptPollStopped(false);
    requestScrollToBottom();
    setTranscript(undefined);
  }, [selectedSessionId]);

  useEffect(() => {
    if (tab === 'transcript') {
      transcriptConsecutiveErrRef.current = 0;
      setTranscriptPollStopped(false);
      requestScrollToBottom();
    }
  }, [tab]);

  // Scroll `.panel-scroll` to bottom whenever opening/switching a transcript (and follow live output while pinned)
  useEffect(() => {
    if (tab !== 'transcript' || !visible || !transcript) return;
    if (
      selectedSessionId &&
      transcript.session?.sessionId &&
      transcript.session.sessionId !== selectedSessionId
    ) {
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    if (needsBottomScrollRef.current || stickToBottomRef.current) {
      needsBottomScrollRef.current = false;
      scrollToBottomNow();
    }
  }, [tab, visible, selectedSessionId, transcript]);

  const transcriptActive =
    transcript?.session?.state === 'starting' ||
    transcript?.session?.state === 'running' ||
    transcript?.session?.state === 'requires_action';

  const transcriptExpired = transcript?.status === 'expired';
  const transcriptSettledTerminal =
    !transcriptExpired &&
    transcript?.session?.sessionId === selectedSessionId &&
    (transcript?.status === 'retained' ||
      transcript?.session?.state === 'closed' ||
      transcript?.session?.state === 'failed');

  // Poll transcript when on transcript tab & visible; stop on `expired` or repeated errors, and slow-poll settled sessions for external cold resumes
  useEffect(() => {
    if (tab !== 'transcript' || !selectedSessionId || !visible) return;
    if (transcriptExpired || transcriptPollStopped) return;
    let cancelled = false;
    const reqSessionId = selectedSessionId;

    const pollOnce = async (forceFullReset = false) => {
      try {
        const activeViewToken = viewTokensRef.current.get(reqSessionId);
        const reqAfterSeq = forceFullReset ? 0 : cursorRef.current;
        const reqTurnsVer = forceFullReset ? undefined : turnsVersionRef.current;
        const res = await app.callPollTool('app_read_transcript', {
          sessionId: reqSessionId,
          afterSeq: reqAfterSeq,
          scope: 'full',
          ...(reqTurnsVer ? { knownTurnsVersion: reqTurnsVer } : {}),
          ...(activeViewToken ? { viewToken: activeViewToken } : {}),
        });
        if (cancelled || selectedSessionIdRef.current !== reqSessionId) return;
        if (res?.isError) {
          transcriptConsecutiveErrRef.current += 1;
          const errText = res.content?.[0]?.text ?? 'Failed to read transcript';
          setBannerError(errText);
          if (transcriptConsecutiveErrRef.current >= 3) {
            setTranscriptPollStopped(true);
          }
          return;
        }
        const data = res?.structuredContent as unknown as ReadTranscriptResult | undefined;
        if (data && typeof data === 'object' && 'status' in data) {
          transcriptConsecutiveErrRef.current = 0;
          if (!forceFullReset && reqAfterSeq > 0 && data.cursor < reqAfterSeq) {
            cursorRef.current = 0;
            turnsVersionRef.current = undefined;
            void pollOnce(true);
            return;
          }
          cursorRef.current = data.cursor;
          if (data.turnsVersion) turnsVersionRef.current = data.turnsVersion;
          setTranscript((prev) => mergeTranscriptSnapshot(prev, data, 1_200));
          setBannerError(undefined);
        }
      } catch (err: unknown) {
        if (!cancelled && selectedSessionIdRef.current === reqSessionId) {
          transcriptConsecutiveErrRef.current += 1;
          setBannerError(err instanceof Error ? err.message : String(err));
          if (transcriptConsecutiveErrRef.current >= 3) {
            setTranscriptPollStopped(true);
          }
        }
      }
    };

    if (!transcriptSettledTerminal) {
      void pollOnce();
    }
    const pollMs = transcriptSettledTerminal ? 10_000 : 1_500;
    const interval = setInterval(() => {
      void pollOnce();
    }, pollMs);
    const onWinFocus = () => {
      void pollOnce();
    };
    window.addEventListener('focus', onWinFocus);

    return () => {
      cancelled = true;
      clearInterval(interval);
      window.removeEventListener('focus', onWinFocus);
    };
  }, [
    tab,
    selectedSessionId,
    visible,
    transcriptExpired,
    transcriptSettledTerminal,
    transcriptPollStopped,
  ]);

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
    const pollMs = hasLiveConversationSessions ? 3_500 : 10_000;
    const id = setInterval(() => {
      void refreshSessionsOnly();
    }, pollMs);
    const onWindowFocus = () => {
      void refreshSessionsOnly();
    };
    window.addEventListener('focus', onWindowFocus);
    return () => {
      cancelled = true;
      clearInterval(id);
      window.removeEventListener('focus', onWindowFocus);
    };
  }, [tab, panelState?.scopeMode, hasLiveConversationSessions, visible]);

  useEffect(() => {
    if (
      !nativeCwdSeededRef.current &&
      panelState?.scopeMode === 'conversation' &&
      panelState.cwd
    ) {
      nativeCwdSeededRef.current = true;
      setNativeCwdInput(panelState.cwd);
    }
  }, [panelState?.scopeMode, panelState?.scopeMode === 'conversation' ? panelState.cwd : undefined]);

  useEffect(() => {
    setNativePage(undefined);
  }, [panelState?.activeTargetId]);

  const handleLoadNativeSessions = async (cursor?: string, cwdOverride?: string) => {
    if (!panelState || panelState.scopeMode !== 'conversation') return;
    const effectiveCwd = cursor
      ? nativeQueryCtxRef.current.cwd
      : (cwdOverride ?? nativeCwdInput).trim() || undefined;
    const effectiveTargetId = cursor
      ? (nativeQueryCtxRef.current.targetId ?? panelState.activeTargetId)
      : panelState.activeTargetId;
    if (!cursor) {
      nativeQueryCtxRef.current = { cwd: effectiveCwd, targetId: effectiveTargetId };
    }
    const mySeq = ++nativeLoadSeqRef.current;
    setLoadingNative(true);
    setBannerError(undefined);
    try {
      const res = await app.callActionTool('app_list_native_sessions', {
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        targetId: effectiveTargetId,
        ...(cursor ? { cursor } : {}),
      });
      if (nativeLoadSeqRef.current !== mySeq) return;
      if (res.isError) {
        setBannerError(res.content?.[0]?.text ?? 'Failed to list native sessions');
        return;
      }
      const page = res.structuredContent as unknown as NativeSessionListPage | undefined;
      if (page && Array.isArray(page.sessions)) {
        setNativePage((prev) =>
          cursor && prev
            ? { ...page, sessions: [...prev.sessions, ...page.sessions] }
            : page,
        );
      }
    } catch (err: unknown) {
      if (nativeLoadSeqRef.current === mySeq) {
        setBannerError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (nativeLoadSeqRef.current === mySeq) {
        setLoadingNative(false);
      }
    }
  };

  const handleImportNativeSession = async (item: {
    readonly nativeSessionId: string;
    readonly cwd: string;
    readonly targetId?: string;
    readonly title?: string;
  }) => {
    setImportingNativeId(item.nativeSessionId);
    setBannerError(undefined);
    try {
      const res = await app.callActionTool('app_import_native_session', {
        nativeSessionId: item.nativeSessionId,
        cwd: item.cwd,
        ...(item.targetId ? { targetId: item.targetId } : {}),
        ...(item.title ? { title: item.title } : {}),
      });
      if (res.isError) {
        setBannerError(res.content?.[0]?.text ?? 'Failed to import native session');
        return;
      }
      const sc = res.structuredContent as { session?: SessionSummary } | undefined;
      const imported = sc?.session;
      if (!imported) return;
      setPanelState((prev) => {
        if (!prev || prev.scopeMode !== 'conversation') return prev;
        const others = prev.sessions.filter((s) => s.sessionId !== imported.sessionId);
        return { ...prev, sessions: [imported, ...others] };
      });
      setNativePage((prev) =>
        prev
          ? {
              ...prev,
              sessions: prev.sessions.map((s) =>
                s.nativeSessionId === item.nativeSessionId
                  ? {
                      ...s,
                      boundSessionId: imported.sessionId,
                      ...(imported.name ? { boundSessionName: imported.name } : {}),
                      historyHydrated: true,
                    }
                  : s,
              ),
            }
          : prev,
      );
      cursorRef.current = 0;
      turnsVersionRef.current = undefined;
      setTranscript(undefined);
      setSelectedSessionId(imported.sessionId);
      setTab('transcript');
      showNotice(`Loaded native session ${imported.name ?? imported.sessionId.slice(0, 8)}.`);
    } catch (err: unknown) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingNativeId(undefined);
    }
  };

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
    const reqSessionId = selectedSessionId;
    const turnKey = `${reqSessionId}::${turnId}`;
    setLoadingTurnKeys((prev) => new Set(prev).add(turnKey));
    try {
      const activeViewToken = viewTokensRef.current.get(reqSessionId);
      const res = await app.callActionTool('app_read_turn_output', {
        sessionId: reqSessionId,
        turnId,
        outputOffset: currentOffset,
        outputLimit: 65_536,
        ...(activeViewToken ? { viewToken: activeViewToken } : {}),
      });
      if (selectedSessionIdRef.current !== reqSessionId) return;
      if (res.isError) {
        setBannerError(res.content?.[0]?.text ?? 'Failed to load turn output');
        return;
      }
      const sc = res.structuredContent as
        | { outputSlice?: string; outputTotalChars?: number; outputHasMore?: boolean }
        | undefined;
      if (!sc || typeof sc.outputSlice !== 'string') return;
      setTranscript((prev) =>
        applyLoadedTurnSlice(prev, turnId, currentOffset, sc, reqSessionId),
      );
    } catch (err: unknown) {
      if (selectedSessionIdRef.current === reqSessionId) {
        setBannerError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setLoadingTurnKeys((prev) => {
        const next = new Set(prev);
        next.delete(turnKey);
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
    const reqSessionId = selectedSessionId;
    markSessionBusy(reqSessionId, true);
    setBannerError(undefined);
    try {
      const res = await app.callActionTool('app_respond_session', {
        sessionId: reqSessionId,
        requestId,
        resolution,
      });
      if (res.isError && selectedSessionIdRef.current === reqSessionId) {
        setBannerError(res.content?.[0]?.text ?? 'Failed to respond to pending action');
      }
    } catch (err: unknown) {
      if (selectedSessionIdRef.current === reqSessionId) {
        setBannerError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      markSessionBusy(reqSessionId, false);
    }
  };

  const handleSendComposer = async () => {
    if (!selectedSessionId || !composerText.trim()) return;
    const reqSessionId = selectedSessionId;
    const text = composerText.trim();
    const curState = transcript?.session?.state;
    const mode = curState === 'running' ? 'steer' : 'resume';
    markSessionBusy(reqSessionId, true);
    setBannerError(undefined);
    try {
      const res = await app.callActionTool('app_send_session_message', {
        sessionId: reqSessionId,
        message: text,
        mode,
        ...(transcript?.session?.activeTurnId
          ? { expectedTurnId: transcript.session.activeTurnId }
          : {}),
      });
      if (res.isError) {
        if (selectedSessionIdRef.current === reqSessionId) {
          setBannerError(res.content?.[0]?.text ?? `Failed to ${mode} session`);
        }
        return;
      }
      if (selectedSessionIdRef.current === reqSessionId) {
        setComposerText('');
        if (mode === 'resume') {
          turnsVersionRef.current = undefined;
          setTranscriptPollStopped(false);
          setTranscript((prev) =>
            prev && prev.session && prev.session.sessionId === reqSessionId
              ? { ...prev, status: 'live', session: { ...prev.session, state: 'running' } }
              : prev,
          );
        }
      }
    } catch (err: unknown) {
      if (selectedSessionIdRef.current === reqSessionId) {
        setBannerError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      markSessionBusy(reqSessionId, false);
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
    if (!selectedSessionId || notifyingWakeSessionsRef.current.has(selectedSessionId)) return;
    const reqSessionId = selectedSessionId;
    notifyingWakeSessionsRef.current.add(reqSessionId);
    try {
      const res = await claimAndSendWakeNotice({
        app,
        sessionId: reqSessionId,
        wakeTurnId: transcript?.session?.lastTurnId,
        nameTag: transcript?.session?.name ?? reqSessionId.slice(0, 8),
      });
      if (selectedSessionIdRef.current !== reqSessionId) return;
      if (res.error) setBannerError(res.error);
      else if (res.cleared) {
        setTranscript((prev) =>
          prev && prev.session?.sessionId === reqSessionId
            ? { ...prev, needsConversationWake: false }
            : prev,
        );
      }
    } catch (err: unknown) {
      if (selectedSessionIdRef.current === reqSessionId) {
        setBannerError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      notifyingWakeSessionsRef.current.delete(reqSessionId);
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
  const selectedLoadingTurnIds = useMemo(() => {
    const out = new Set<string>();
    if (!selectedSessionId) return out;
    const prefix = `${selectedSessionId}::`;
    for (const k of loadingTurnKeys) {
      if (k.startsWith(prefix)) out.add(k.slice(prefix.length));
    }
    return out;
  }, [loadingTurnKeys, selectedSessionId]);
  const canSteerSelected =
    transcript?.status === 'live' &&
    transcript.session?.state === 'running' &&
    Boolean(transcript.session.capabilities.steer);
  const canColdResumeSelected =
    transcript?.session?.driver === 'acp' &&
    (transcript.session.state === 'closed' ||
      (transcript.session.state === 'failed' && transcript.session.turnCount >= 1)) &&
    Boolean(transcript.session.nativeSessionId);
  const canResumeSelected =
    (transcript?.status === 'live' &&
      transcript.session?.state === 'idle' &&
      Boolean(transcript.session.capabilities.resume)) ||
    canColdResumeSelected;
  const showTranscriptFooter =
    tab === 'transcript' &&
    Boolean(selectedSessionId) &&
    (transcript?.status === 'live' || canColdResumeSelected) &&
    (canSteerSelected || canResumeSelected || transcriptActive);

  const effectiveDriver = panelState?.driver ?? bootDriver ?? transcript?.session?.driver;
  const switcherSessions = convSnap?.sessions ?? transcriptBootSessions;

  return (
    <div class="panel-layout">
      <header class="panel-header">
        <div class="row-between">
          <div class="row-inline">
            <strong style={{ fontSize: '14px' }}>
              {effectiveDriver === 'acp'
                ? 'ACP Subagents'
                : effectiveDriver === 'codex'
                  ? 'Codex Subagents'
                  : 'Subagents'}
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

        {tab === 'transcript' && switcherSessions.length > 1 ? (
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
              {switcherSessions.map((s) => (
                <option key={s.sessionId} value={s.sessionId}>
                  {s.name ?? s.sessionId.slice(0, 8)} — {formatSessionStateLabel(s.state)} ({s.turnCount}t)
                </option>
              ))}
            </select>
          </div>
        ) : null}
      </header>

      <main
        ref={scrollRef}
        class="panel-scroll"
        onScroll={(e) => {
          if (tab !== 'transcript' || needsBottomScrollRef.current) return;
          const el = e.currentTarget as HTMLElement;
          stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
        }}
      >
        {bannerError ? (
          <div class="banner banner-err" role="alert">
            <div class="row-between">
              <span>{bannerError}</span>
              <div class="row-inline">
                {transcriptPollStopped ? (
                  <button
                    type="button"
                    class="btn"
                    onClick={() => {
                      transcriptConsecutiveErrRef.current = 0;
                      setBannerError(undefined);
                      setTranscriptPollStopped(false);
                    }}
                  >
                    Retry
                  </button>
                ) : null}
                <button type="button" class="btn btn-ghost" onClick={() => setBannerError(undefined)}>
                  Dismiss
                </button>
              </div>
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
            <>
              {transcript.session?.driver === 'acp' &&
              transcript.session.nativeSessionId &&
              transcript.events.length === 0 &&
              (transcript.session.state === 'closed' || transcript.session.state === 'failed') ? (
                <div class="banner banner-info">
                  <div class="row-between">
                    <span>
                      Local event history is empty for native session{' '}
                      <code>{transcript.session.nativeSessionId}</code>.
                    </span>
                    <button
                      type="button"
                      class="btn btn-primary"
                      disabled={Boolean(importingNativeId)}
                      onClick={() =>
                        void handleImportNativeSession({
                          nativeSessionId: transcript.session!.nativeSessionId,
                          cwd: transcript.session!.cwd,
                          targetId: transcript.session!.targetId,
                          title: transcript.session!.label,
                        })
                      }
                    >
                      {importingNativeId === transcript.session.nativeSessionId
                        ? 'Loading...'
                        : 'Load Native History'}
                    </button>
                  </div>
                </div>
              ) : null}
              <TranscriptStreamView
                transcript={transcript}
                busyAction={selectedTranscriptBusy}
                canSendHostMessage={Boolean(app.getHostCapabilities()?.message)}
                onRespond={(reqId, res) => void handleRespondTranscript(reqId, res)}
                onNotifyWake={() => void handleNotifyWake()}
                onLoadTurnOutput={(tid, offset) => void handleLoadTurnOutput(tid, offset)}
                loadingTurnIds={selectedLoadingTurnIds}
                linkHandlers={linkHandlers}
                focusReturnRef={composerRef}
              />
            </>
          ) : selectedSessionId || !transcriptBootReady ? (
            <div style={{ color: 'var(--fg-3)' }}>Loading subagent transcript...</div>
          ) : (
            <div class="banner">
              <strong>No active or retained subagent transcripts found</strong>
              <span>
                Start a delegated {effectiveDriver === 'acp' ? 'ACP' : 'Codex'} subagent turn to
                view its live transcript here.
              </span>
            </div>
          )
        ) : null}

        {tab === 'controls' && !convSnap && !panelState ? (
          <div style={{ color: 'var(--fg-3)' }}>Loading subagent panel...</div>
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
              <div class="row-between">
                <span class="field-label">Subagents in This Conversation</span>
                {convSnap.driver === 'acp' ? (
                  <button
                    type="button"
                    class="btn"
                    disabled={loadingNative}
                    onClick={() => {
                      const nextOpen = !showNativeBrowser;
                      setShowNativeBrowser(nextOpen);
                      if (nextOpen && !nativePage) {
                        void handleLoadNativeSessions(undefined, nativeCwdInput || convSnap.cwd);
                      }
                    }}
                  >
                    {showNativeBrowser ? 'Hide Native Sessions' : 'Browse Native Sessions'}
                  </button>
                ) : null}
              </div>

              {convSnap.driver === 'acp' && showNativeBrowser ? (
                <div class="banner">
                  <div class="row-inline">
                    <input
                      id="native-sessions-cwd-input"
                      type="text"
                      aria-label="Workspace path filter for native ACP sessions"
                      class="input-ctrl"
                      style={{ flex: 1 }}
                      placeholder="Optional workspace path filter (e.g. /mnt/d/Projects/...)..."
                      value={nativeCwdInput}
                      onInput={(e) =>
                        setNativeCwdInput((e.currentTarget as HTMLInputElement).value)
                      }
                    />
                    <button
                      type="button"
                      class="btn btn-primary"
                      disabled={loadingNative}
                      onClick={() => void handleLoadNativeSessions()}
                    >
                      {loadingNative ? 'Loading...' : 'Query session/list'}
                    </button>
                  </div>
                  {nativePage ? (
                    nativePage.sessions.length === 0 ? (
                      <span style={{ fontSize: '12px', color: 'var(--fg-3)' }}>
                        No native sessions reported by {nativePage.targetId}.
                      </span>
                    ) : (
                      <div class="field-group" style={{ maxHeight: '220px', overflowY: 'auto' }}>
                        {nativePage.sessions.map((ns: NativeSessionSummary) => {
                          const importingThis = importingNativeId === ns.nativeSessionId;
                          const alreadyHydrated = Boolean(ns.boundSessionId && ns.historyHydrated);
                          return (
                            <div key={ns.nativeSessionId} class="session-item">
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                                <div class="row-inline">
                                  <strong>{ns.title ?? ns.nativeSessionId}</strong>
                                  <span class="pill">{ns.nativeSessionId.slice(0, 14)}</span>
                                  {ns.boundSessionName ? (
                                    <span class="pill pill-ok">{ns.boundSessionName}</span>
                                  ) : null}
                                </div>
                                <span style={{ fontSize: '11px', color: 'var(--fg-3)' }}>
                                  {ns.cwd}
                                  {ns.updatedAt ? ` · ${ns.updatedAt.slice(0, 19)}` : ''}
                                </span>
                              </div>
                              <div class="row-inline">
                                {ns.boundElsewhere ? (
                                  <span class="pill">Bound elsewhere</span>
                                ) : alreadyHydrated && ns.boundSessionId ? (
                                  <button
                                    type="button"
                                    class="btn"
                                    onClick={() => {
                                      setSelectedSessionId(ns.boundSessionId);
                                      setTab('transcript');
                                    }}
                                  >
                                    Open
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    class="btn btn-primary"
                                    disabled={Boolean(importingNativeId)}
                                    onClick={() => void handleImportNativeSession(ns)}
                                  >
                                    {importingThis
                                      ? 'Loading...'
                                      : ns.boundSessionId
                                        ? 'Load History'
                                        : 'Import'}
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                        {nativePage.nextCursor ? (
                          <div>
                            <button
                              type="button"
                              class="btn"
                              disabled={loadingNative}
                              onClick={() => void handleLoadNativeSessions(nativePage.nextCursor)}
                            >
                              {loadingNative ? 'Loading...' : 'Load More'}
                            </button>
                          </div>
                        ) : null}
                      </div>
                    )
                  ) : null}
                </div>
              ) : null}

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
                <code>send</code>. Raise this ceiling explicitly to unlock Auto-Review or Full Access below.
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
                  Retain closed turn transcripts on disk (7d TTL / 64 closed sessions; unchecking
                  purges live sessions' disk transcripts and links when cancelled or closed)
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
                  aria-label={canSteerSelected ? 'Steer running subagent' : 'Send follow-up prompt'}
                  ref={composerRef}
                  type="text"
                  class="input-ctrl"
                  style={{ flex: 1 }}
                  placeholder={
                    canSteerSelected
                      ? 'Steer running subagent mid-turn...'
                      : 'Send follow-up prompt...'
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
                  {canSteerSelected ? 'Steer' : 'Send'}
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

export { PanelApp };

const rootEl =
  typeof document !== 'undefined' && typeof document.getElementById === 'function'
    ? document.getElementById('app')
    : null;
if (rootEl) {
  render(<PanelApp />, rootEl);
}

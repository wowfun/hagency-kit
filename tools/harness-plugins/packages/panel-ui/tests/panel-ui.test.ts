import { build } from 'esbuild';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type {
  PendingActionRequest,
  PendingActionResolution,
  ReadTranscriptResult,
} from '../../core/src/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(__dirname, '..');

/**
 * Minimal deterministic DOM shim sufficient for Preact 11 `render()`, `useEffect()`,
 * `aria-*` attributes, form input events, and button clicks under strict zero-network isolation.
 */
function createMiniDom() {
  class MiniNode {
    nodeType = 1;
    parentNode: MiniElement | null = null;
    childNodes: MiniNode[] = [];

    get firstChild(): MiniNode | null {
      return this.childNodes[0] ?? null;
    }

    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
        ? this.parentNode.childNodes[idx + 1]!
        : null;
    }

    remove(): void {
      if (this.parentNode) {
        this.parentNode.removeChild(this);
      }
    }

    get textContent(): string {
      return this.childNodes.map((c) => c.textContent).join('');
    }

    set textContent(val: string) {
      this.childNodes = val ? [new MiniText(val)] : [];
      for (const c of this.childNodes) c.parentNode = this as unknown as MiniElement;
    }
  }

  class MiniText extends MiniNode {
    override nodeType = 3;
    data: string;
    constructor(text: string) {
      super();
      this.data = String(text);
    }
    override get textContent(): string {
      return this.data;
    }
    override set textContent(val: string) {
      this.data = String(val);
    }
  }

  class MiniElement extends MiniNode {
    override nodeType = 1;
    localName: string;
    tagName: string;
    namespaceURI = 'http://www.w3.org/1999/xhtml';
    attributes = new Map<string, string>();
    listeners = new Map<string, Set<(ev: unknown) => void>>();
    style: Record<string, unknown> & { setProperty(k: string, v: string): void; cssText: string } = {
      cssText: '',
      setProperty(k: string, v: string) {
        (this as Record<string, unknown>)[k] = v;
      },
    };
    value = '';
    checked = false;
    disabled = false;
    ownerDocument: unknown;

    constructor(tag: string, doc: unknown) {
      super();
      this.localName = tag.toLowerCase();
      this.tagName = tag.toUpperCase();
      this.ownerDocument = doc;
    }

    setAttribute(name: string, val: unknown): void {
      this.attributes.set(name, String(val));
    }

    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null;
    }

    getBoundingClientRect(): { width: number; height: number } {
      return { width: 800, height: 120 };
    }

    removeAttribute(name: string): void {
      this.attributes.delete(name);
    }

    insertBefore(child: MiniNode, ref: MiniNode | null): MiniNode {
      child.remove();
      child.parentNode = this;
      if (!ref) {
        this.childNodes.push(child);
      } else {
        const idx = this.childNodes.indexOf(ref);
        if (idx === -1) this.childNodes.push(child);
        else this.childNodes.splice(idx, 0, child);
      }
      return child;
    }

    appendChild(child: MiniNode): MiniNode {
      return this.insertBefore(child, null);
    }

    removeChild(child: MiniNode): MiniNode {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }

    addEventListener(type: string, fn: (ev: unknown) => void): void {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }

    removeEventListener(type: string, fn: (ev: unknown) => void): void {
      this.listeners.get(type)?.delete(fn);
    }

    dispatch(type: string, extra: Record<string, unknown> = {}): void {
      const ev = {
        type,
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() {},
        ...extra,
      };
      for (const fn of [...(this.listeners.get(type) ?? [])]) {
        fn.call(this, ev);
      }
    }

    queryAll(pred: (el: MiniElement) => boolean): MiniElement[] {
      const out: MiniElement[] = [];
      const visit = (n: MiniNode) => {
        if (n instanceof MiniElement) {
          if (pred(n)) out.push(n);
          for (const c of n.childNodes) visit(c);
        }
      };
      visit(this);
      return out;
    }
  }

  const docEl = new MiniElement('html', null);
  const headEl = new MiniElement('head', null);
  const bodyEl = new MiniElement('body', null);
  docEl.appendChild(headEl);
  docEl.appendChild(bodyEl);

  const doc = {
    nodeType: 9,
    visibilityState: 'visible',
    documentElement: docEl,
    head: headEl,
    body: bodyEl,
    getElementById(_id: string) {
      return null;
    },
    createElement(tag: string) {
      return new MiniElement(tag, doc);
    },
    createElementNS(_ns: string, tag: string) {
      return new MiniElement(tag, doc);
    },
    createTextNode(text: string) {
      return new MiniText(text);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  docEl.ownerDocument = doc;
  headEl.ownerDocument = doc;
  bodyEl.ownerDocument = doc;

  return { doc, MiniElement };
}

async function loadPanelUiModule() {
  const res = await build({
    stdin: {
      contents: `
        export { h, render } from 'preact';
        export { SafeMarkdown } from './src/markdown.tsx';
        export {
          applyLoadedTurnSlice,
          AutoDismissNoticeBanner,
          claimAndSendWakeNotice,
          coalesceTurnEventsForDisplay,
          DEFAULT_NOTICE_AUTO_DISMISS_MS,
          deriveCardVisualState,
          mergeTranscriptSnapshot,
          PendingActionForm,
          PermissionTierGrid,
          TranscriptStreamView,
        } from './src/components.tsx';
        export { CardApp } from './src/card-entry.tsx';
        export { PanelApp } from './src/panel-entry.tsx';
      `,
      resolveDir: pkgDir,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    jsx: 'automatic',
    jsxImportSource: 'preact',
  });
  const code = res.outputFiles[0]!.text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return import(dataUrl) as Promise<{
    h: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
    render: (vnode: unknown, parent: unknown) => void;
    DEFAULT_NOTICE_AUTO_DISMISS_MS: number;
    applyLoadedTurnSlice: (
      prev: ReadTranscriptResult | undefined,
      turnId: string,
      currentOffset: number,
      sc: { outputSlice?: string; outputTotalChars?: number; outputHasMore?: boolean },
      expectedSessionId?: string,
    ) => ReadTranscriptResult | undefined;
    claimAndSendWakeNotice: (params: {
      app: {
        callActionTool: (
          name: string,
          args: Record<string, unknown>,
        ) => Promise<{
          isError?: boolean;
          content?: Array<{ text?: string }>;
          structuredContent?: Record<string, unknown>;
        }>;
        sendConversationMessage: (text: string) => Promise<boolean>;
      };
      sessionId: string;
      wakeTurnId?: string;
      nameTag: string;
    }) => Promise<{ cleared: boolean; error?: string }>;
    coalesceTurnEventsForDisplay: (events: Array<Record<string, unknown>>) => Array<{
      seq: number;
      timestamp: number;
      payload: Record<string, unknown>;
    }>;
    deriveCardVisualState: (params: {
      rawState: string | undefined;
      stopReason?: string;
      isPinnedHistoricalTurn?: boolean;
      isTurnSettled?: boolean;
      pollStopped?: boolean;
    }) => {
      dotClass: string;
      label: string;
      isActive: boolean;
      isFailed: boolean;
    };
    AutoDismissNoticeBanner: (props: {
      notice: { id: number; message: string } | undefined;
      onDismiss: (noticeId?: number) => void;
      autoDismissMs?: number;
    }) => unknown;
    SafeMarkdown: (props: { text: string }) => unknown;
    mergeTranscriptSnapshot: (
      prev: ReadTranscriptResult | undefined,
      next: ReadTranscriptResult,
      maxEvents?: number,
    ) => ReadTranscriptResult;
    PendingActionForm: (props: {
      req: PendingActionRequest;
      busy: boolean;
      onResolve: (requestId: string, resolution: PendingActionResolution) => void;
    }) => unknown;
    PermissionTierGrid: (props: {
      selectedTier: 'read-only' | 'workspace-write' | 'auto-review' | 'full-access';
      ceiling?: 'read-only' | 'workspace-write' | 'auto-review' | 'full-access';
      onSelect: (tier: string) => void;
    }) => unknown;
    CardApp: () => unknown;
    PanelApp: () => unknown;
    TranscriptStreamView: (props: {
      transcript: ReadTranscriptResult;
      busyAction: boolean;
      canSendHostMessage: boolean;
      onRespond: (requestId: string, resolution: PendingActionResolution) => void;
      onNotifyWake?: () => void;
    }) => unknown;
  }>;
}

describe('panel-ui components: SafeMarkdown, retained transcript merge, and approval forms', () => {
  it('renders level-5/6 headings and #issue references in SafeMarkdown without hanging, preserves events across live->retained transition, and isolates consecutive PendingActionForms', async () => {
    const { doc } = createMiniDom();
    const prevDocument = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = doc;

    try {
      const ui = await loadPanelUiModule();

      // 1. SafeMarkdown: level-5/6 headings, bare `#`, and `#123` issue reference at line start terminate immediately!
      const mdRoot = doc.createElement('div');
      const t0 = performance.now();
      ui.render(
        ui.h(ui.SafeMarkdown, {
          text: [
            '# Heading 1',
            '##### Heading Level 5',
            '###### Heading Level 6',
            '#',
            '#123 issue reference at start of paragraph',
            '####### Seven hashes falls back to paragraph cleanly',
            '[bad](javascript:alert(1)) and [ok](https://example.com)',
          ].join('\n\n'),
        }),
        mdRoot,
      );
      expect(performance.now() - t0).toBeLessThan(200);
      expect(mdRoot.textContent).toContain('Heading Level 5');
      expect(mdRoot.textContent).toContain('#123 issue reference at start of paragraph');
      expect(mdRoot.textContent).toContain('Seven hashes falls back to paragraph cleanly');
      const blockedSpans = mdRoot.queryAll((el) => el.getAttribute('class') === 'md-blocked-link');
      expect(blockedSpans).toHaveLength(1);

      // 2. Live -> retained transition with `afterSeq` incremental empty `events: []` preserves live thoughts & tool calls!
      const liveSnap: ReadTranscriptResult = {
        status: 'live',
        session: {
          sessionId: 'sess-1',
          driver: 'codex',
          targetId: 'codex',
          nativeSessionId: 'thr-1',
          cwd: '/tmp',
          permissionTier: 'read-only',
          state: 'running',
          capabilities: { steer: true, resume: true },
          turnCount: 1,
          latestSeq: 3,
          pendingRequestCount: 0,
          createdAt: 100,
          updatedAt: 200,
        },
        cursor: 3,
        events: [
          { seq: 1, timestamp: 101, payload: { type: 'turn_started', turnId: 'turn-1' } },
          { seq: 2, timestamp: 102, payload: { type: 'thought_delta', text: 'Deep reasoning trace' } },
          {
            seq: 3,
            timestamp: 103,
            payload: {
              type: 'tool_call',
              toolCallId: 'tc-1',
              title: 'rg pattern',
              status: 'completed',
            },
          },
        ],
        turns: [
          {
            turnId: 'turn-1',
            turnNumber: 1,
            origin: 'worker',
            promptText: 'Audit code',
            permissionTier: 'read-only',
            startedAt: 100,
          },
        ],
        pendingRequests: [],
      };

      const retainedIncremental: ReadTranscriptResult = {
        status: 'retained',
        session: { ...liveSnap.session!, state: 'closed' },
        cursor: 4,
        events: [
          {
            seq: 4,
            timestamp: 150,
            payload: {
              type: 'turn_completed',
              turnId: 'turn-1',
              stopReason: 'completed',
              finalText: 'Done',
            },
          },
        ],
        turns: [
          {
            ...liveSnap.turns[0]!,
            completedAt: 150,
            stopReason: 'completed',
            outputText: 'Final retained answer',
          },
        ],
        pendingRequests: [],
      };

      const afterTransition = ui.mergeTranscriptSnapshot(liveSnap, retainedIncremental);
      // Even a second retained poll with `afterSeq: 4` -> `events: []` MUST keep seqs 1..4!
      const afterEmptyPoll = ui.mergeTranscriptSnapshot(afterTransition, {
        ...retainedIncremental,
        events: [],
        turnsOmitted: true,
        turns: [],
      });
      expect(afterEmptyPoll.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
      expect(afterEmptyPoll.turns[0]?.outputText).toBe('Final retained answer');

      // 3. PermissionTierGrid exposes `aria-pressed` on the selected tier
      const gridRoot = doc.createElement('div');
      ui.render(
        ui.h(ui.PermissionTierGrid, {
          selectedTier: 'workspace-write',
          ceiling: 'workspace-write',
          onSelect: () => {},
        }),
        gridRoot,
      );
      const tierBtns = gridRoot.queryAll((el) => el.localName === 'button');
      expect(tierBtns).toHaveLength(4);
      expect(tierBtns[0]!.getAttribute('aria-pressed')).toBe('false');
      expect(tierBtns[1]!.getAttribute('aria-pressed')).toBe('true');
      expect(tierBtns[3]!.disabled).toBe(true);

      // 4. Consecutive PendingActionForm requests: typed `schemaFields` with `)` in description,
      //    untouched required boolean submitted as `false`, and zero answer carry-over into request 2!
      const formRoot = doc.createElement('div');
      const submitted: Array<{ requestId: string; resolution: PendingActionResolution }> = [];

      const req1: PendingActionRequest = {
        requestId: 'req-1',
        sessionId: 'sess-1',
        kind: 'elicitation',
        title: 'Configure server (port)',
        schemaFields: [
          {
            id: 'confirmTls',
            type: 'boolean',
            description: 'Enable TLS (recommended: true)',
            required: true,
          },
          {
            id: 'hostName',
            type: 'string',
            description: 'Target host (e.g. localhost:8080)',
            required: true,
          },
        ],
        createdAt: 100,
      };

      ui.render(
        ui.h(ui.PendingActionForm, {
          key: req1.requestId,
          req: req1,
          busy: false,
          onResolve: (requestId, resolution) => submitted.push({ requestId, resolution }),
        }),
        formRoot,
      );
      await new Promise((r) => setTimeout(r, 20));

      // Type into `hostName` (`f-req-1-hostName`), leave required boolean `confirmTls` untouched!
      const textInput1 = formRoot.queryAll((el) => el.getAttribute('id') === 'f-req-1-hostName')[0]!;
      expect(textInput1).toBeDefined();
      textInput1.value = 'api.internal';
      textInput1.dispatch('input');
      await new Promise((r) => setTimeout(r, 20));

      const submitBtn1 = formRoot.queryAll(
        (el) => el.localName === 'button' && el.textContent === 'Submit Answer',
      )[0]!;
      submitBtn1.dispatch('click');

      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toEqual({
        requestId: 'req-1',
        resolution: {
          outcome: 'answers',
          answers: {
            confirmTls: false,
            hostName: 'api.internal',
          },
        },
      });

      // Advance to `req-2` with the same field name `hostName` -> previous `'api.internal'` MUST NOT bleed!
      const req2: PendingActionRequest = {
        requestId: 'req-2',
        sessionId: 'sess-1',
        kind: 'elicitation',
        title: 'Second server prompt',
        schemaFields: [
          {
            id: 'hostName',
            type: 'string',
            required: true,
          },
        ],
        createdAt: 200,
      };
      ui.render(
        ui.h(ui.PendingActionForm, {
          key: req2.requestId,
          req: req2,
          busy: false,
          onResolve: (requestId, resolution) => submitted.push({ requestId, resolution }),
        }),
        formRoot,
      );
      await new Promise((r) => setTimeout(r, 50));

      const submitBtn2 = formRoot.queryAll(
        (el) => el.localName === 'button' && el.textContent === 'Submit Answer',
      )[0]!;
      submitBtn2.dispatch('click');

      expect(submitted).toHaveLength(2);
      expect(submitted[1]).toEqual({
        requestId: 'req-2',
        resolution: {
          outcome: 'answers',
          answers: {},
        },
      });

      // 5. AutoDismissNoticeBanner: defaults to 3_000ms, auto-dismisses normal notices, and resets timer on repeated identical messages!
      expect(ui.DEFAULT_NOTICE_AUTO_DISMISS_MS).toBe(3_000);
      const noticeRoot = doc.createElement('div');
      const dismissedIds: Array<number | undefined> = [];
      ui.render(
        ui.h(ui.AutoDismissNoticeBanner, {
          notice: { id: 1, message: 'Discovered 8 model(s) for agy.' },
          autoDismissMs: 120,
          onDismiss: (id) => dismissedIds.push(id),
        }),
        noticeRoot,
      );
      expect(noticeRoot.textContent).toContain('Discovered 8 model(s) for agy.');
      await new Promise((r) => setTimeout(r, 70));
      expect(dismissedIds).toEqual([]);

      // Re-trigger same message text with incremented id=2 before id=1 expires -> id=1 timer is cancelled and countdown resets!
      ui.render(
        ui.h(ui.AutoDismissNoticeBanner, {
          notice: { id: 2, message: 'Discovered 8 model(s) for agy.' },
          autoDismissMs: 120,
          onDismiss: (id) => dismissedIds.push(id),
        }),
        noticeRoot,
      );
      await new Promise((r) => setTimeout(r, 95));
      // 165ms after id=1 render (past id=1's ~155ms deadline), proving id=1's timer was cancelled!
      expect(dismissedIds).toEqual([]);
      await new Promise((r) => setTimeout(r, 95));
      expect(dismissedIds).toEqual([2]);

      // 6. deriveCardVisualState covers every (rawState, stopReason) combination cleanly (including .status-cancelled)
      expect(
        ui.deriveCardVisualState({ rawState: 'idle', stopReason: 'completed' }),
      ).toEqual({ dotClass: 'completed', label: 'Completed', isActive: false, isFailed: false });
      expect(
        ui.deriveCardVisualState({ rawState: 'closed', stopReason: 'completed' }),
      ).toEqual({ dotClass: 'completed', label: 'Completed', isActive: false, isFailed: false });
      expect(
        ui.deriveCardVisualState({ rawState: 'idle', stopReason: 'cancelled' }),
      ).toEqual({ dotClass: 'cancelled', label: 'Cancelled', isActive: false, isFailed: false });
      expect(
        ui.deriveCardVisualState({ rawState: 'closed', stopReason: 'cancelled' }),
      ).toEqual({ dotClass: 'cancelled', label: 'Cancelled', isActive: false, isFailed: false });
      expect(
        ui.deriveCardVisualState({ rawState: 'idle', stopReason: 'max_tokens' }),
      ).toEqual({ dotClass: 'cancelled', label: 'Max Tokens', isActive: false, isFailed: false });
      expect(
        ui.deriveCardVisualState({ rawState: 'idle', stopReason: 'max_turn_requests' }),
      ).toEqual({ dotClass: 'cancelled', label: 'Turn Limit', isActive: false, isFailed: false });
      expect(
        ui.deriveCardVisualState({ rawState: 'idle', stopReason: 'refusal' }),
      ).toEqual({ dotClass: 'cancelled', label: 'Refused', isActive: false, isFailed: false });
      expect(
        ui.deriveCardVisualState({ rawState: 'failed', stopReason: 'error' }),
      ).toEqual({ dotClass: 'failed', label: 'Failed', isActive: false, isFailed: true });
      expect(
        ui.deriveCardVisualState({
          rawState: 'running',
          stopReason: 'completed',
          isPinnedHistoricalTurn: true,
        }),
      ).toEqual({ dotClass: 'completed', label: 'Completed', isActive: false, isFailed: false });

      // 7. TranscriptStreamView renders Prompt / Subagent Prompt / User Follow-up origin labels and Notify conversation banner
      let notifyClicks = 0;
      const streamRoot = doc.createElement('div');
      ui.render(
        ui.h(ui.TranscriptStreamView, {
          transcript: {
            ...afterTransition,
            needsConversationWake: true,
            turns: [
              {
                turnId: 'turn-1',
                turnNumber: 1,
                origin: 'parent',
                promptText: 'Direct MCP prompt',
                permissionTier: 'read-only',
                startedAt: 100,
                completedAt: 120,
              },
              {
                turnId: 'turn-2',
                turnNumber: 2,
                origin: 'worker',
                promptText: 'Nested subagent prompt',
                permissionTier: 'read-only',
                startedAt: 130,
                completedAt: 140,
              },
              {
                turnId: 'turn-3',
                turnNumber: 3,
                origin: 'user_resume',
                promptText: 'Side panel follow-up',
                permissionTier: 'read-only',
                startedAt: 150,
                completedAt: 160,
              },
            ],
          },
          busyAction: false,
          canSendHostMessage: true,
          onRespond: () => {},
          onNotifyWake: () => {
            notifyClicks += 1;
          },
        }),
        streamRoot,
      );
      expect(streamRoot.textContent).toContain('Prompt');
      expect(streamRoot.textContent).toContain('Subagent Prompt');
      expect(streamRoot.textContent).toContain('User Follow-up');
      const wakeBtn = streamRoot.queryAll(
        (el) => el.localName === 'button' && el.textContent.includes('Notify conversation'),
      )[0]!;
      expect(wakeBtn).toBeDefined();
      wakeBtn.dispatch('click');
      expect(notifyClicks).toBe(1);

      for (const root of [mdRoot, gridRoot, formRoot, noticeRoot, streamRoot]) {
        ui.render(null, root);
      }
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      (globalThis as Record<string, unknown>).document = prevDocument;
    }
  });

  it('boots PanelApp into ACP Subagents transcript tab on empty {} file entrypoint and stops CardApp Running state on poll error', async () => {
    const { doc } = createMiniDom();
    const prevDocument = (globalThis as Record<string, unknown>).document;
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame;
    const prevCaf = (globalThis as Record<string, unknown>).cancelAnimationFrame;

    const winListeners = new Set<(ev: { source: unknown; data: unknown }) => void>();
    const parentTarget = {
      postMessage(rawMsg: Record<string, unknown>) {
        if (rawMsg.method === 'ui/initialize') {
          queueMicrotask(() => {
            for (const fn of [...winListeners]) {
              fn({
                source: parentTarget,
                data: {
                  jsonrpc: '2.0',
                  id: rawMsg.id,
                  result: { hostCapabilities: {}, hostContext: { theme: 'dark' } },
                },
              });
            }
          });
        } else if (rawMsg.method === 'tools/call') {
          const params = rawMsg.params as { name: string };
          if (params.name === 'app_read_transcript') {
            queueMicrotask(() => {
              for (const fn of [...winListeners]) {
                fn({
                  source: parentTarget,
                  data: {
                    jsonrpc: '2.0',
                    id: rawMsg.id,
                    result: {
                      isError: true,
                      content: [{ type: 'text', text: 'Daemon session unreachable' }],
                    },
                  },
                });
              }
            });
          }
        }
      },
    };

    (globalThis as Record<string, unknown>).document = doc;
    (globalThis as Record<string, unknown>).window = {
      innerWidth: 800,
      parent: parentTarget,
      addEventListener(type: string, fn: (ev: { source: unknown; data: unknown }) => void) {
        if (type === 'message') winListeners.add(fn);
      },
      removeEventListener(type: string, fn: (ev: { source: unknown; data: unknown }) => void) {
        if (type === 'message') winListeners.delete(fn);
      },
    };
    (globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) =>
      setTimeout(cb, 0);
    (globalThis as Record<string, unknown>).cancelAnimationFrame = (id: unknown) =>
      clearTimeout(id as ReturnType<typeof setTimeout>);

    const panelHost = doc.createElement('div');
    const cardHost = doc.createElement('div');
    let uiMod: Awaited<ReturnType<typeof loadPanelUiModule>> | undefined;

    try {
      uiMod = await loadPanelUiModule();

      // 1. PanelApp: `{ mode: 'transcript', driver: 'acp', recentSessions: [] }` renders `ACP Subagents` + empty state (never blank `Codex Subagents`)!
      uiMod.render(uiMod.h(uiMod.PanelApp, null), panelHost);
      await new Promise((r) => setTimeout(r, 130));
      for (const fn of [...winListeners]) {
        fn({
          source: parentTarget,
          data: {
            jsonrpc: '2.0',
            method: 'ui/notifications/tool-result',
            params: {
              structuredContent: {
                mode: 'transcript',
                driver: 'acp',
                recentSessions: [],
              },
            },
          },
        });
      }
      await new Promise((r) => setTimeout(r, 130));
      expect(panelHost.textContent).toContain('ACP Subagents');
      expect(panelHost.textContent).not.toContain('Codex Subagents');
      expect(panelHost.textContent).toContain('No active or retained subagent transcripts found');

      // 2. CardApp: when `app_read_transcript` returns `isError: true`, CardApp transitions out of `Running` into `Failed` and displays the error banner!
      uiMod.render(uiMod.h(uiMod.CardApp, null), cardHost);
      await new Promise((r) => setTimeout(r, 130));
      for (const fn of [...winListeners]) {
        fn({
          source: parentTarget,
          data: {
            jsonrpc: '2.0',
            method: 'ui/notifications/tool-result',
            params: {
              structuredContent: {
                sessionId: '11111111-2222-4333-8444-555555555555',
                turnId: 'turn-1',
                status: 'running',
                driver: 'acp',
                targetId: 'opencode',
                label: 'Test Card',
                createdAt: Date.now() - 5_000,
              },
            },
          },
        });
      }
      await new Promise((r) => setTimeout(r, 260));
      expect(cardHost.textContent).toContain('Disconnected');
      expect(cardHost.textContent).toContain('Retry');
      expect(cardHost.textContent).not.toContain('Running');
      expect(cardHost.textContent).toContain('Daemon session unreachable');

      // Historical completed turn card stays `Completed` even if a later turn on the same session failed!
      const pinnedHistVisual = uiMod.deriveCardVisualState({
        rawState: 'failed',
        stopReason: 'completed',
        isPinnedHistoricalTurn: true,
        isTurnSettled: true,
      });
      expect(pinnedHistVisual.label).toBe('Completed');
      expect(pinnedHistVisual.isFailed).toBe(false);

      // `mergeTranscriptSnapshot` preserves dropped `(turnId, toolCallId)` title/kind & prepends a `gap` marker on `maxEvents` cap!
      const cappedSnap = uiMod.mergeTranscriptSnapshot(
        undefined,
        {
          status: 'live',
          cursor: 5,
          turns: [],
          events: [
            { seq: 1, timestamp: 1, turnId: 'turn-1', payload: { type: 'turn_started', turnId: 'turn-1' } },
            {
              seq: 2,
              timestamp: 2,
              turnId: 'turn-1',
              payload: { type: 'tool_call', toolCallId: 'tc-big', title: 'pnpm test', kind: 'execute', status: 'in_progress' },
            },
            { seq: 3, timestamp: 3, turnId: 'turn-1', payload: { type: 'thought_delta', text: 'a' } },
            { seq: 4, timestamp: 4, turnId: 'turn-1', payload: { type: 'thought_delta', text: 'b' } },
            {
              seq: 5,
              timestamp: 5,
              turnId: 'turn-1',
              payload: { type: 'tool_call', toolCallId: 'tc-big', status: 'completed', outputDelta: 'ok' },
            },
          ],
          pendingRequests: [],
        },
        3,
      );
      expect(cappedSnap.events[0]?.payload.type).toBe('gap');
      const survivingTc = cappedSnap.events.find(
        (e) => e.payload.type === 'tool_call' && e.payload.toolCallId === 'tc-big',
      );
      expect(survivingTc?.payload).toMatchObject({
        type: 'tool_call',
        toolCallId: 'tc-big',
        title: 'pnpm test',
        kind: 'execute',
        status: 'completed',
      });

      // 3. coalesceTurnEventsForDisplay merges interleaved parallel tool_call updates & adjacent thought_delta chunks
      const coalesced = uiMod.coalesceTurnEventsForDisplay([
        { seq: 1, timestamp: 1, payload: { type: 'thought_delta', text: 'Part 1. ' } },
        { seq: 2, timestamp: 2, payload: { type: 'thought_delta', text: 'Part 2.' } },
        {
          seq: 3,
          timestamp: 3,
          payload: { type: 'tool_call', toolCallId: 'c1', title: 'read', kind: 'read', status: 'pending' },
        },
        {
          seq: 4,
          timestamp: 4,
          payload: { type: 'tool_call', toolCallId: 'c2', title: 'glob', kind: 'search', status: 'pending' },
        },
        {
          seq: 5,
          timestamp: 5,
          payload: {
            type: 'tool_call',
            toolCallId: 'c1',
            title: 'tool',
            status: 'completed',
            locations: ['/repo/package.json'],
            outputDelta: 'Read 10 lines',
          },
        },
        {
          seq: 6,
          timestamp: 6,
          payload: { type: 'tool_call', toolCallId: 'c2', title: 'glob', status: 'completed' },
        },
      ]);
      expect(coalesced).toHaveLength(3);
      expect(coalesced[0]!.payload).toEqual({ type: 'thought_delta', text: 'Part 1. Part 2.' });
      expect(coalesced[1]!.payload).toEqual({
        type: 'tool_call',
        toolCallId: 'c1',
        title: 'read',
        kind: 'read',
        status: 'completed',
        locations: ['/repo/package.json'],
        outputDelta: 'Read 10 lines',
      });
      expect(coalesced[2]!.payload).toEqual({
        type: 'tool_call',
        toolCallId: 'c2',
        title: 'glob',
        kind: 'search',
        status: 'completed',
      });

      // Repeated identical streaming `outputDelta` chunks (`"x"` + `"x"`) append to `"xx"`, whereas `outputSnapshot` replaces!
      const deltaVsSnapshot = uiMod.coalesceTurnEventsForDisplay([
        {
          seq: 1,
          timestamp: 1,
          payload: { type: 'tool_call', toolCallId: 'stream-1', title: 'echo', status: 'in_progress', outputDelta: 'x' },
        },
        {
          seq: 2,
          timestamp: 2,
          payload: { type: 'tool_call', toolCallId: 'stream-1', status: 'completed', outputDelta: 'x' },
        },
        {
          seq: 3,
          timestamp: 3,
          payload: { type: 'tool_call', toolCallId: 'snap-1', title: 'cat', status: 'in_progress', outputSnapshot: 'line 1' },
        },
        {
          seq: 4,
          timestamp: 4,
          payload: { type: 'tool_call', toolCallId: 'snap-1', status: 'completed', outputSnapshot: 'line 1\nline 2' },
        },
      ]);
      expect(deltaVsSnapshot[0]!.payload).toMatchObject({
        type: 'tool_call',
        toolCallId: 'stream-1',
        outputDelta: 'xx',
      });
      expect(deltaVsSnapshot[1]!.payload).toMatchObject({
        type: 'tool_call',
        toolCallId: 'snap-1',
        outputSnapshot: 'line 1\nline 2',
      });

      // 4. TranscriptStreamView clips multi-line shell tool_call titles in <summary> and keeps full command in .trace-body
      const streamHost = doc.createElement('div');
      const longCmd = 'uv run --frozen python -m unittest discover -s tests\nif ($LASTEXITCODE) { exit $LASTEXITCODE }';
      uiMod.render(
        uiMod.h(uiMod.TranscriptStreamView, {
          transcript: {
            status: 'live',
            cursor: 4,
            turns: [
              {
                turnId: 'turn-1',
                origin: 'parent',
                promptText: 'Run tests',
                permissionTier: 'full-access',
                startedAt: 1000,
              },
            ],
            events: [
              { seq: 1, timestamp: 1000, payload: { type: 'turn_started', turnId: 'turn-1' } },
              {
                seq: 2,
                timestamp: 1001,
                payload: { type: 'tool_call', toolCallId: 'sh-1', title: longCmd, kind: 'execute', status: 'in_progress' },
              },
            ],
            pendingRequests: [],
          },
          busyAction: false,
          canSendHostMessage: false,
          onRespond: () => {},
        }),
        streamHost,
      );
      const summaries = streamHost.queryAll((el) => el.tagName === 'SUMMARY');
      const toolSummary = summaries.find((el) => el.textContent.includes('Ran uv run'));
      expect(toolSummary).toBeDefined();
      expect(toolSummary!.textContent).not.toContain('\n');
      const traceBodies = streamHost.queryAll((el) => el.attributes.get('class') === 'trace-body');
      expect(traceBodies.some((el) => el.textContent.includes('$ uv run --frozen'))).toBe(true);
      uiMod.render(null, streamHost);

      // 5. Two-phase leased `claimAndSendWakeNotice`: acquires `lease: true` first, releases on send failure, and confirms permanently on success!
      const actionCalls: Array<Record<string, unknown>> = [];
      let shouldSendSucceed = false;
      const mockApp = {
        async callActionTool(_name: string, args: Record<string, unknown>) {
          actionCalls.push(args);
          return { structuredContent: { claimed: true, turnId: 'turn-7' } };
        },
        async sendConversationMessage(_text: string) {
          return shouldSendSucceed;
        },
      };
      const failedWake = await uiMod.claimAndSendWakeNotice({
        app: mockApp,
        sessionId: 'sess-wake-1',
        wakeTurnId: 'turn-7',
        nameTag: 'worker-a',
      });
      expect(failedWake.cleared).toBe(false);
      expect(actionCalls).toEqual([
        { sessionId: 'sess-wake-1', action: 'ack_wake', lease: true, turnId: 'turn-7' },
        { sessionId: 'sess-wake-1', action: 'ack_wake', turnId: 'turn-7', release: true },
      ]);

      actionCalls.length = 0;
      shouldSendSucceed = true;
      const okWake = await uiMod.claimAndSendWakeNotice({
        app: mockApp,
        sessionId: 'sess-wake-1',
        wakeTurnId: 'turn-7',
        nameTag: 'worker-a',
      });
      expect(okWake.cleared).toBe(true);
      expect(actionCalls).toEqual([
        { sessionId: 'sess-wake-1', action: 'ack_wake', lease: true, turnId: 'turn-7' },
        { sessionId: 'sess-wake-1', action: 'ack_wake', turnId: 'turn-7' },
      ]);

      // 6. Cross-session `applyLoadedTurnSlice` guard, `historyEpoch` / cursor reset in `mergeTranscriptSnapshot`, and `7d` expired banner!
      const sessBTranscript = {
        status: 'live' as const,
        cursor: 3,
        turnsVersion: 'live:0:1:turn-1:100:5:false',
        session: {
          sessionId: 'sess-B',
          driver: 'acp',
          targetId: 'opencode',
          cwd: '/tmp',
          permissionTier: 'read-only' as const,
          state: 'idle' as const,
          canSend: true,
          capabilities: { steer: false, resume: true },
          turnCount: 1,
          latestSeq: 3,
          pendingRequestCount: 0,
          createdAt: 100,
          updatedAt: 100,
        },
        turns: [
          {
            turnId: 'turn-1',
            origin: 'parent' as const,
            promptText: 'B prompt',
            outputText: 'Bhead',
            outputTotalChars: 10,
            outputTruncated: true,
            permissionTier: 'read-only' as const,
            startedAt: 100,
          },
        ],
        events: [
          { seq: 10, timestamp: 100, payload: { type: 'thought_delta' as const, text: 'stale-seq-10' } },
        ],
        pendingRequests: [],
      };
      // Slice from `sess-A` MUST NOT overwrite `sess-B`!
      const crossSliceIgnored = uiMod.applyLoadedTurnSlice(
        sessBTranscript,
        'turn-1',
        5,
        { outputSlice: 'WRONG_SESSION_SLICE', outputTotalChars: 24, outputHasMore: false },
        'sess-A',
      );
      expect(crossSliceIgnored?.turns[0]?.outputText).toBe('Bhead');

      // Matching `sess-B` + matching `currentOffset=5` appends cleanly, while duplicate `currentOffset=5` is ignored!
      const validSliceApplied = uiMod.applyLoadedTurnSlice(
        sessBTranscript,
        'turn-1',
        5,
        { outputSlice: '_tail', outputTotalChars: 10, outputHasMore: false },
        'sess-B',
      );
      expect(validSliceApplied?.turns[0]?.outputText).toBe('Bhead_tail');
      const dupSliceIgnored = uiMod.applyLoadedTurnSlice(
        validSliceApplied,
        'turn-1',
        5,
        { outputSlice: '_dup', outputTotalChars: 14, outputHasMore: false },
        'sess-B',
      );
      expect(dupSliceIgnored?.turns[0]?.outputText).toBe('Bhead_tail');

      // `mergeTranscriptSnapshot` drops stale `seq: 10` when `historyEpoch` increments (`live:0:...` -> `live:1:...`)!
      const resetSnap = uiMod.mergeTranscriptSnapshot(sessBTranscript, {
        ...sessBTranscript,
        cursor: 2,
        turnsVersion: 'live:1:1:turn-1:100:5:false',
        events: [
          { seq: 1, timestamp: 200, payload: { type: 'thought_delta' as const, text: 'hydrated-seq-1' } },
        ],
      });
      expect(resetSnap.events.map((e) => e.seq)).toEqual([1]);

      const expiredHost = doc.createElement('div');
      uiMod.render(
        uiMod.h(uiMod.TranscriptStreamView, {
          transcript: {
            status: 'expired',
            cursor: 0,
            turns: [],
            events: [],
            pendingRequests: [],
          },
          busyAction: false,
          canSendHostMessage: false,
          onRespond: () => {},
        }),
        expiredHost,
      );
      expect(expiredHost.textContent).toContain('7d / 64 closed sessions');
      uiMod.render(null, expiredHost);
    } finally {
      if (uiMod) {
        uiMod.render(null, panelHost);
        uiMod.render(null, cardHost);
        await new Promise((r) => setTimeout(r, 50));
      }
      (globalThis as Record<string, unknown>).document = prevDocument;
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf;
      (globalThis as Record<string, unknown>).cancelAnimationFrame = prevCaf;
    }
  });
});

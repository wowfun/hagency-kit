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

  const doc = {
    nodeType: 9,
    visibilityState: 'visible',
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

  return { doc, MiniElement };
}

async function loadPanelUiModule() {
  const res = await build({
    stdin: {
      contents: `
        export { h, render } from 'preact';
        export { SafeMarkdown } from './src/markdown.tsx';
        export {
          AutoDismissNoticeBanner,
          DEFAULT_NOTICE_AUTO_DISMISS_MS,
          mergeTranscriptSnapshot,
          PendingActionForm,
          PermissionTierGrid,
        } from './src/components.tsx';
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
    } finally {
      (globalThis as Record<string, unknown>).document = prevDocument;
    }
  });
});

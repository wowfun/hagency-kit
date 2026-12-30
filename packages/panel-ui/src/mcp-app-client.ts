import type {
  McpUiHostCapabilities,
  McpUiHostContext,
  McpUiToolCancelledNotification,
  McpUiToolInputNotification,
  McpUiToolResultNotification,
} from '@modelcontextprotocol/ext-apps';

export const MCP_UI_PROTOCOL_VERSION = '2026-01-26';
export const MAX_MODEL_CONTEXT_BYTES = 16 * 1024;
export const MODEL_CONTEXT_TRUNCATION_MARKER = '\n\n[Truncated at 16 KiB...]';

export const VIEW_AUTH_ARG_KEY = '__viewAuth';
export const META_ACTIVATE_KEY = 'extra.hagency/activate';
export const META_LEASE_TOKEN_KEY = 'extra.hagency/leaseToken';
export const MAX_CONCURRENT_POLLS = 6;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export function truncateModelContextUtf8(
  rawText: string,
  maxBytes = MAX_MODEL_CONTEXT_BYTES,
): { readonly text: string; readonly truncated: boolean; readonly bytes: number } {
  const encoded = utf8Encoder.encode(rawText);
  if (encoded.byteLength <= maxBytes) {
    return { text: rawText, truncated: false, bytes: encoded.byteLength };
  }
  const markerBytes = utf8Encoder.encode(MODEL_CONTEXT_TRUNCATION_MARKER);
  const targetPrefixBytes = Math.max(0, maxBytes - markerBytes.byteLength);
  let cut = targetPrefixBytes;
  while (cut > 0 && (encoded[cut]! & 0xc0) === 0x80) {
    cut -= 1;
  }
  const prefix = utf8Decoder.decode(encoded.subarray(0, cut));
  const combined = `${prefix}${MODEL_CONTEXT_TRUNCATION_MARKER}`;
  return {
    text: combined,
    truncated: true,
    bytes: utf8Encoder.encode(combined).byteLength,
  };
}

export interface StructuredToolResult {
  readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
}

export interface UpdateModelContextResult {
  readonly ok: boolean;
  readonly truncated: boolean;
  readonly bytes: number;
  readonly error?: string;
}

export function readBootNonceFromDocument(
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
  scrub = false,
): string {
  if (!doc) return '';
  const metaEl = doc.querySelector<HTMLMetaElement>('meta[name="extra-view-boot"]');
  const val = metaEl?.content?.trim() ?? '';
  if (scrub && val && metaEl) {
    metaEl.remove();
  }
  return val;
}

export function isLeaseExpiredMessage(text: string | undefined): boolean {
  if (!text) return false;
  return text.includes('UI_LEASE_EXPIRED') || text.includes('UI_LEASE_REQUIRED');
}

export function applyDocumentTheme(theme: 'light' | 'dark'): void {
  const el = document.documentElement;
  el.setAttribute('data-theme', theme);
  el.setAttribute('data-aui-theme', theme);
  el.style.colorScheme = theme;
}

export function applyHostStyleVariables(
  vars: Readonly<Record<string, string | undefined>>,
  root: HTMLElement = document.documentElement,
): void {
  for (const [k, v] of Object.entries(vars)) {
    if (typeof v === 'string') root.style.setProperty(k, v);
  }
}

export function applyHostFonts(fontCss: string): void {
  if (!fontCss || document.getElementById('__mcp-host-fonts')) return;
  const s = document.createElement('style');
  s.id = '__mcp-host-fonts';
  s.textContent = fontCss;
  document.head.appendChild(s);
}

export function inferThemeFromCssColor(rawColor: string | undefined): 'light' | 'dark' | undefined {
  if (!rawColor) return undefined;
  const trimmed = rawColor.trim();
  let r: number;
  let g: number;
  let b: number;
  const hexMatch = /^#([0-9a-f]{3,8})$/i.exec(trimmed);
  if (hexMatch?.[1]) {
    const hex = hexMatch[1];
    if (hex.length === 3 || hex.length === 4) {
      r = parseInt(hex[0]! + hex[0]!, 16);
      g = parseInt(hex[1]! + hex[1]!, 16);
      b = parseInt(hex[2]! + hex[2]!, 16);
    } else if (hex.length === 6 || hex.length === 8) {
      r = parseInt(hex.slice(0, 2), 16);
      g = parseInt(hex.slice(2, 4), 16);
      b = parseInt(hex.slice(4, 6), 16);
    } else {
      return undefined;
    }
  } else {
    const rgbMatch = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/i.exec(trimmed);
    if (!rgbMatch) return undefined;
    r = Number(rgbMatch[1]);
    g = Number(rgbMatch[2]);
    b = Number(rgbMatch[3]);
  }
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return undefined;
  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luma < 128 ? 'dark' : 'light';
}

function syncTheme(ctx?: McpUiHostContext): void {
  if (!ctx) return;
  const vars = ctx.styles?.variables as Record<string, string | undefined> | undefined;
  if (ctx.theme === 'dark' || ctx.theme === 'light') {
    applyDocumentTheme(ctx.theme);
  } else if (vars) {
    const inferred = inferThemeFromCssColor(vars['--color-background-primary']);
    if (inferred) applyDocumentTheme(inferred);
  }
  if (vars) {
    applyHostStyleVariables(vars);
  }
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

export const META_BOOTSTRAP_KEY = 'extra.hagency/bootstrap';

export interface HostSurfaceDescription {
  readonly codexHost: boolean;
  readonly threadPanel: boolean;
}

export function describeHostSurface(doc?: Document): HostSurfaceDescription {
  const dataset = doc?.documentElement?.dataset;
  const codexHost = dataset?.host === 'codex';
  return {
    codexHost,
    threadPanel: codexHost && dataset?.threadPanel === 'true',
  };
}

export interface EnvironmentChoice {
  readonly environment: string;
  readonly rememberEnvironment?: boolean;
}

export interface McpAppClient {
  ontoolinput?: (params: McpUiToolInputNotification['params']) => void;
  ontoolresult?: (params: McpUiToolResultNotification['params']) => void;
  ontoolcancelled?: (params: McpUiToolCancelledNotification['params']) => void;
  onhostcontextchanged?: (ctx: McpUiHostContext) => void;
  /** Host-specific transport failure that should surface before the first snapshot. */
  onhosterror?: (message: string) => void;
  onleaseexpired?: (message: string) => void;
  reconnectLease?: () => Promise<boolean>;
  getHostCapabilities(): McpUiHostCapabilities | undefined;
  getHostContext(): McpUiHostContext | undefined;
  hasActiveLease(): boolean;
  fork?(): McpAppClient;
  activateView(launchTicket: string, bootNonceOverride?: string, choice?: EnvironmentChoice): Promise<StructuredToolResult>;
  connect(): Promise<void>;
  dispose(): void;
  callPollTool(
    name: string,
    args?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<StructuredToolResult | undefined>;
  callActionTool(
    name: string,
    args?: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<StructuredToolResult>;
  readResourceText(uri: string): Promise<string | undefined>;
  openExternalUrl(url: string): Promise<void>;
  sendConversationMessage(text: string): Promise<boolean>;
  updateModelContext(text: string): Promise<UpdateModelContextResult>;
  openAuxFilePane(fileUri: string): Promise<boolean>;
}

// Old responses may arrive while a new environment is taking over the iframe.
let nextId = 1;

export function createMcpAppClient(
  appInfo: { readonly name: string; readonly version: string },
  options: { readonly autoResize?: boolean } = {},
  inherited?: { nonce: string; caps?: McpUiHostCapabilities; ctx?: McpUiHostContext },
): McpAppClient {
  const hostSurface = describeHostSurface(typeof document !== 'undefined' ? document : undefined);
  const codex = hostSurface.codexHost;
  // Codex withholds result metadata from the model. Both initial delivery and
  // an app-initiated reconnect must recover the same private bootstrap.
  function normalizeResult(result: unknown): unknown {
    if (!codex || !result || typeof result !== 'object') return result;
    const { _meta } = result as { _meta?: Record<string, unknown> };
    const boot = _meta?.[META_BOOTSTRAP_KEY];
    return boot && typeof boot === 'object' ? { ...result, structuredContent: boot } : result;
  }

  let connected = false;
  let caps: McpUiHostCapabilities | undefined;
  let ctx: McpUiHostContext | undefined;
  let activeLeaseToken: string | undefined;
  let cachedBootNonce = inherited?.nonce ?? '';
  let sidebar = false;
  let leaseEpoch = 0;

  const pending = new Map<
    number | string,
    {
      timer: ReturnType<typeof setTimeout>;
      cleanupAbort?: () => void;
      resolve(v: unknown): void;
      reject(e: Error): void;
    }
  >();
  let resizeOff: (() => void) | undefined;
  let closed = false;
  let activePolls = 0;
  const inFlightTranscriptPolls = new Map<string, Promise<StructuredToolResult | undefined>>();
  interface ActionWaiter {
    readonly timer: ReturnType<typeof setTimeout>;
    resolve(): void;
    reject(err: Error): void;
  }
  let fgActions = 0;
  const fgWaiters: ActionWaiter[] = [];
  let bgActions = 0;
  const bgWaiters: ActionWaiter[] = [];
  let reconnectInFlight: Promise<boolean> | null = null;

  const isLeaseProtectedTool = (name: string): boolean =>
    name.startsWith('app_') && name !== 'app_activate_view';

  const isImmediateLifecycleAction = (name: string): boolean =>
    name === 'app_session_action' ||
    name === 'app_respond_session' ||
    name === 'open_side_chat' ||
    name === 'open_workbench' ||
    name === 'open_files' ||
    name === 'view_transcript';

  const isBackgroundProbeAction = (name: string): boolean =>
    name === 'app_probe_catalog' || name === 'app_list_native_sessions';

  const acquireActionSlot = async (
    isBackground: boolean,
    timeoutMs: number,
    name: string,
    signal?: AbortSignal,
  ): Promise<() => void> => {
    signal?.throwIfAborted();
    const maxSlots = isBackground ? 2 : 4;
    const queue = isBackground ? bgWaiters : fgWaiters;
    const getActive = () => (isBackground ? bgActions : fgActions);
    const adjustActive = (delta: number) => {
      if (isBackground) bgActions = Math.max(0, bgActions + delta);
      else fgActions = Math.max(0, fgActions + delta);
    };

    if (getActive() >= maxSlots) {
      await new Promise<void>((resolve, reject) => {
        let onAbort: (() => void) | undefined;
        const cleanup = () => {
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        };
        const waiter: ActionWaiter = {
          timer: setTimeout(() => {
            cleanup();
            const idx = queue.indexOf(waiter);
            if (idx >= 0) queue.splice(idx, 1);
            reject(new Error(`Host RPC "tools/call:${name}" timed out waiting for action slot`));
          }, timeoutMs),
          resolve: () => {
            cleanup();
            clearTimeout(waiter.timer);
            resolve();
          },
          reject: (err) => {
            cleanup();
            clearTimeout(waiter.timer);
            reject(err);
          },
        };
        if (signal) {
          onAbort = () => {
            clearTimeout(waiter.timer);
            const idx = queue.indexOf(waiter);
            if (idx >= 0) queue.splice(idx, 1);
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new DOMException('Aborted', 'AbortError'),
            );
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }
        queue.push(waiter);
      });
    }
    signal?.throwIfAborted();
    if (closed) {
      throw new Error('MCP App closed');
    }
    adjustActive(1);
    return () => {
      adjustActive(-1);
      queue.shift()?.resolve();
    };
  };

  const post = (payload: Record<string, unknown>) => {
    if (typeof window !== 'undefined' && window.parent) {
      window.parent.postMessage({ jsonrpc: '2.0', ...payload }, '*');
    }
  };

  const rpc = (
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => {
    if (closed) return Promise.reject(new Error('MCP App closed'));
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException('Aborted', 'AbortError'),
      );
    }
    const id = nextId++;
    return new Promise<unknown>((resolve, reject) => {
      let cleanupAbort: (() => void) | undefined;
      const timer = setTimeout(() => {
        const entry = pending.get(id);
        if (entry) {
          entry.cleanupAbort?.();
          pending.delete(id);
          post({ method: 'notifications/cancelled', params: { requestId: id } });
          reject(new Error(`Host RPC "${method}" timed out`));
        }
      }, timeoutMs);
      if (signal) {
        const onAbort = () => {
          const entry = pending.get(id);
          if (entry) {
            clearTimeout(entry.timer);
            pending.delete(id);
            post({ method: 'notifications/cancelled', params: { requestId: id } });
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new DOMException('Aborted', 'AbortError'),
            );
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }
      pending.set(id, { timer, cleanupAbort, resolve, reject });
      post({ id, method, params });
    });
  };

  const ensureReconnected = (): Promise<boolean> => {
    if (closed || !client.reconnectLease) return Promise.resolve(false);
    if (!reconnectInFlight) {
      const p = Promise.resolve()
        .then(() => client.reconnectLease!())
        .then((ok) => Boolean(ok && !closed && activeLeaseToken))
        .catch(() => false)
        .finally(() => {
          if (reconnectInFlight === p) {
            reconnectInFlight = null;
          }
        });
      reconnectInFlight = p;
    }
    return reconnectInFlight;
  };

  const invokeToolWithSilentLeaseRetry = async (
    name: string,
    args: Record<string, unknown>,
    getTimeoutMs: () => number,
    signal?: AbortSignal,
  ): Promise<StructuredToolResult> => {
    const leaseProtected = isLeaseProtectedTool(name);
    if (leaseProtected && !activeLeaseToken && client.reconnectLease) {
      await ensureReconnected();
    }
    signal?.throwIfAborted();

    const usedToken = activeLeaseToken;
    let firstRes: StructuredToolResult | undefined;
    let firstRpcErr: Error | undefined;
    let leaseErrText: string | undefined;

    try {
      firstRes = (await rpc(
        'tools/call',
        buildCallParams(name, args),
        getTimeoutMs(),
        signal,
      )) as StructuredToolResult;
      if (firstRes?.isError) {
        const text = firstRes.content?.[0]?.text ?? '';
        if (isLeaseExpiredMessage(text)) {
          leaseErrText = text;
        }
      }
    } catch (err: unknown) {
      const e = err instanceof Error ? err : new Error(String(err));
      if (isLeaseExpiredMessage(e.message)) {
        firstRpcErr = e;
        leaseErrText = e.message;
      } else {
        throw e;
      }
    }

    if (leaseErrText === undefined) {
      return firstRes!;
    }

    if (activeLeaseToken === usedToken) {
      activeLeaseToken = undefined;
    }

    if (leaseProtected && client.reconnectLease) {
      const ready = Boolean(activeLeaseToken) || (await ensureReconnected());
      if (ready && !closed && activeLeaseToken) {
        signal?.throwIfAborted();
        const retryToken = activeLeaseToken;
        try {
          const retryRes = (await rpc(
            'tools/call',
            buildCallParams(name, args),
            Math.max(1_000, getTimeoutMs()),
            signal,
          )) as StructuredToolResult;
          if (retryRes?.isError) {
            const retryText = retryRes.content?.[0]?.text ?? '';
            if (isLeaseExpiredMessage(retryText)) {
              if (activeLeaseToken === retryToken) {
                activeLeaseToken = undefined;
              }
              client.onleaseexpired?.(retryText);
            }
          }
          return retryRes;
        } catch (retryErr: unknown) {
          const e = retryErr instanceof Error ? retryErr : new Error(String(retryErr));
          if (isLeaseExpiredMessage(e.message)) {
            if (activeLeaseToken === retryToken) {
              activeLeaseToken = undefined;
            }
            client.onleaseexpired?.(e.message);
          }
          throw e;
        }
      }
    }

    client.onleaseexpired?.(leaseErrText);
    if (firstRpcErr) {
      throw firstRpcErr;
    }
    return firstRes!;
  };

  const resolveBootNonce = (bootNonceOverride?: string): string => {
    if (bootNonceOverride && bootNonceOverride.trim()) {
      return bootNonceOverride.trim();
    }
    if (!cachedBootNonce) {
      cachedBootNonce = readBootNonceFromDocument(
        typeof document !== 'undefined' ? document : undefined,
        true,
      );
    }
    return cachedBootNonce;
  };

  const buildCallParams = (name: string, args: Record<string, unknown>): Record<string, unknown> => {
    if (activeLeaseToken && name.startsWith('app_') && name !== 'app_activate_view') {
      return {
        name,
        arguments: {
          ...args,
          [VIEW_AUTH_ARG_KEY]: {
            leaseToken: activeLeaseToken,
          },
        },
      };
    }
    return { name, arguments: args };
  };

  const onMsg = (ev: MessageEvent): void => {
    if (ev.source !== window.parent) return;
    const msg = ev.data as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    const hasId = msg.id !== undefined && msg.id !== null;
    const method = typeof msg.method === 'string' ? msg.method : '';

    if (hasId && !method) {
      const entry = pending.get(msg.id as number | string);
      if (!entry) return;
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      pending.delete(msg.id as number | string);
      if (msg.error && typeof msg.error === 'object') {
        const err = msg.error as { message?: unknown; code?: unknown };
        const errText = `${String(err.message ?? 'RPC error')}${err.code !== undefined ? ` (${String(err.code)})` : ''}`;
        entry.reject(new Error(errText));
      } else {
        entry.resolve(normalizeResult(msg.result));
      }
      return;
    }

    if (hasId && method) {
      post(
        method === 'ping' || method === 'ui/resource-teardown'
          ? { id: msg.id, result: {} }
          : { id: msg.id, error: { code: -32601, message: `Unsupported: ${method}` } },
      );
      return;
    }

    if (method) {
      const p =
        msg.params && typeof msg.params === 'object'
          ? (msg.params as Record<string, unknown>)
          : {};
      if (method === 'ui/notifications/tool-input') {
        client.ontoolinput?.(p as McpUiToolInputNotification['params']);
      } else if (method === 'ui/notifications/tool-result') {
        client.ontoolresult?.(normalizeResult(p) as McpUiToolResultNotification['params']);
      } else if (method === 'ui/notifications/tool-cancelled') {
        client.ontoolcancelled?.(p as McpUiToolCancelledNotification['params']);
      } else if (method === 'ui/notifications/host-context-changed') {
        ctx = { ...(ctx ?? {}), ...(p as Partial<McpUiHostContext>) };
        syncTheme(ctx);
        client.onhostcontextchanged?.(ctx);
      }
    }
  };

  const client: McpAppClient = {
    getHostCapabilities: () => caps,
    getHostContext: () => ctx,
    hasActiveLease: () => Boolean(activeLeaseToken),

    fork: () => createMcpAppClient(appInfo, options, { nonce: resolveBootNonce(), caps, ctx }),

    async activateView(launchTicket, bootNonceOverride, choice) {
      const bootNonce = resolveBootNonce(bootNonceOverride);
      const rawCaps = caps as Record<string, unknown> | undefined;
      const hostSurfaceCaps = {
        message: Boolean(caps?.message),
        updateModelContext: Boolean(rawCaps?.updateModelContext),
        openLink: Boolean(caps?.openLinks),
      };
      const rawRes = (await rpc(
        'tools/call',
        {
          name: 'app_activate_view',
          arguments: {
            [VIEW_AUTH_ARG_KEY]: {
              bootNonce,
              launchTicket,
              hostSurfaceCaps,
              ...choice,
            },
          },
        },
        codex ? 45_000 : 15_000,
      )) as StructuredToolResult;

      if (!rawRes?.isError && rawRes?.structuredContent) {
        const sc = rawRes.structuredContent;
        if (typeof sc.leaseToken === 'string' && sc.leaseToken.length > 0) {
          if (sidebar && activeLeaseToken && activeLeaseToken !== sc.leaseToken) {
            post({ id: nextId++, method: 'tools/call', params: buildCallParams('app_release_view', {}) });
          }
          sidebar = Boolean(sc.environments);
          activeLeaseToken = sc.leaseToken;
          leaseEpoch += 1;
          // Strip raw leaseToken before handing structuredContent to UI controllers.
          const { leaseToken: _consumed, ...sanitized } = sc;
          return {
            ...rawRes,
            structuredContent: sanitized,
          };
        }
      }
      return rawRes;
    },

    async connect() {
      if (connected) return;
      window.addEventListener('message', onMsg);
      if (inherited) {
        caps = inherited.caps;
        ctx = inherited.ctx;
        connected = true;
        return;
      }
      const init = (await rpc(
        'ui/initialize',
        {
          appInfo,
          appCapabilities: codex ? { availableDisplayModes: ['inline', 'fullscreen'] } : {},
          protocolVersion: MCP_UI_PROTOCOL_VERSION,
        },
        10_000,
      )) as { hostCapabilities?: McpUiHostCapabilities; hostContext?: McpUiHostContext };
      caps = init?.hostCapabilities;
      ctx = init?.hostContext;
      syncTheme(ctx);
      post({ method: 'ui/notifications/initialized', params: {} });
      connected = true;
      if (
        codex && !document.documentElement.dataset.threadPanel && document.documentElement.dataset.viewClass !== 'card' &&
        ctx?.displayMode !== 'fullscreen' && ctx?.availableDisplayModes?.includes('fullscreen')
      ) {
        void rpc('ui/request-display-mode', { mode: 'fullscreen' }, 5_000).catch(() => {});
      }
      if (options.autoResize) {
        let sched = false;
        let lw = 0;
        let lh = 0;
        const measure = () => {
          if (sched) return;
          sched = true;
          requestAnimationFrame(() => {
            sched = false;
            const root = document.documentElement;
            const bodyEl = document.body;
            const h = Math.ceil(
              bodyEl
                ? Math.max(bodyEl.scrollHeight, bodyEl.getBoundingClientRect().height)
                : root.scrollHeight,
            );
            const w = Math.ceil(window.innerWidth);
            if (w !== lw || h !== lh) {
              lw = w;
              lh = h;
              post({ method: 'ui/notifications/size-changed', params: { width: w, height: h } });
            }
          });
        };
        measure();
        if (typeof ResizeObserver !== 'undefined') {
          const ro = new ResizeObserver(measure);
          ro.observe(document.body ?? document.documentElement);
          resizeOff = () => ro.disconnect();
        }
      }
    },

    dispose() {
      if (sidebar && activeLeaseToken) {
        post({ id: nextId++, method: 'tools/call', params: buildCallParams('app_release_view', {}) });
      }
      closed = true;
      activeLeaseToken = undefined;
      inFlightTranscriptPolls.clear();
      if (typeof window !== 'undefined') window.removeEventListener('message', onMsg);
      resizeOff?.();
      resizeOff = undefined;
      for (const w of fgWaiters.splice(0)) {
        w.reject(new Error('MCP App closed'));
      }
      for (const w of bgWaiters.splice(0)) {
        w.reject(new Error('MCP App closed'));
      }
      for (const e of pending.values()) {
        clearTimeout(e.timer);
        e.cleanupAbort?.();
        e.reject(new Error('MCP App closed'));
      }
      pending.clear();
    },

    async callPollTool(name, args = {}, timeoutMs = 10_000) {
      const isTranscriptPoll = name === 'app_read_transcript';
      const kb =
        isTranscriptPoll && args.knownBaseline && typeof args.knownBaseline === 'object'
          ? (args.knownBaseline as {
              readonly epochId?: unknown;
              readonly scopeKey?: unknown;
              readonly turnsRevision?: unknown;
            })
          : undefined;
      const kbKey = kb
        ? `${String(kb.epochId ?? '')}|${String(kb.scopeKey ?? '')}|${String(kb.turnsRevision ?? '')}`
        : '';
      const coalesceKey = isTranscriptPoll
        ? `${leaseEpoch}:${String(args.sessionId ?? '')}:${String(args.scope ?? 'full')}:${String(args.focusTurnId ?? '')}:${String(args.turnsLimit ?? '')}:${String(args.afterSeq ?? 0)}:${kbKey}:${String(args.knownCommandsRevision ?? '')}:${String(args.waitMs ?? 0)}`
        : '';

      if (coalesceKey) {
        const shared = inFlightTranscriptPolls.get(coalesceKey);
        if (shared) return shared;
      }

      if (activePolls >= MAX_CONCURRENT_POLLS) {
        return undefined;
      }

      activePolls += 1;
      const runPoll = (async (): Promise<StructuredToolResult | undefined> => {
        try {
          return await invokeToolWithSilentLeaseRetry(name, args, () => timeoutMs);
        } finally {
          activePolls = Math.max(0, activePolls - 1);
          if (coalesceKey) {
            inFlightTranscriptPolls.delete(coalesceKey);
          }
        }
      })();

      if (coalesceKey) {
        inFlightTranscriptPolls.set(coalesceKey, runPoll);
      }
      return runPoll;
    },

    async callActionTool(name, args = {}, timeoutMs = 30_000, signal) {
      if (closed) throw new Error('MCP App closed');
      signal?.throwIfAborted();
      if (isImmediateLifecycleAction(name)) {
        return invokeToolWithSilentLeaseRetry(name, args, () => timeoutMs, signal);
      }
      const deadline = Date.now() + timeoutMs;
      const release = await acquireActionSlot(
        isBackgroundProbeAction(name),
        timeoutMs,
        name,
        signal,
      );
      try {
        return await invokeToolWithSilentLeaseRetry(
          name,
          args,
          () => Math.max(250, deadline - Date.now()),
          signal,
        );
      } finally {
        release();
      }
    },

    async readResourceText(uri) {
      const res = (await rpc('resources/read', { uri }, 10_000)) as {
        contents?: ReadonlyArray<{ text?: string }>;
      };
      return res?.contents?.[0]?.text;
    },

    async openExternalUrl(url) {
      if (caps?.openLinks) await rpc('ui/open-link', { url }, 5_000).catch(() => {});
    },

    async sendConversationMessage(text) {
      if (!caps?.message) return false;
      try {
        const res = (await rpc(
          'ui/message',
          { role: 'user', content: [{ type: 'text', text }] },
          10_000,
        )) as { isError?: boolean };
        return !res?.isError;
      } catch {
        return false;
      }
    },

    async updateModelContext(text) {
      const bounded = truncateModelContextUtf8(text, MAX_MODEL_CONTEXT_BYTES);
      const rawCaps = caps as Record<string, unknown> | undefined;
      if (!rawCaps?.updateModelContext) {
        return {
          ok: false,
          truncated: bounded.truncated,
          bytes: bounded.bytes,
          error: 'Host does not advertise ui/update-model-context support.',
        };
      }
      try {
        const res = (await rpc(
          'ui/update-model-context',
          { content: [{ type: 'text', text: bounded.text }] },
          10_000,
        )) as { isError?: boolean; error?: string } | undefined;
        if (res?.isError) {
          return {
            ok: false,
            truncated: bounded.truncated,
            bytes: bounded.bytes,
            error:
              typeof res.error === 'string' ? res.error : 'Host rejected model context update.',
          };
        }
        return {
          ok: true,
          truncated: bounded.truncated,
          bytes: bounded.bytes,
        };
      } catch (err: unknown) {
        return {
          ok: false,
          truncated: bounded.truncated,
          bytes: bounded.bytes,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async openAuxFilePane(uri) {
      try {
        const res = (await rpc(
          'com.google.antigravity/toggle-aux-pane',
          { tabType: 'fileView', uri },
          5_000,
        )) as { isError?: boolean };
        return !res?.isError;
      } catch {
        return false;
      }
    },
  };
  return client;
}

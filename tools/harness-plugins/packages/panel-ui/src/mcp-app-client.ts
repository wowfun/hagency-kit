import type {
  McpUiHostCapabilities,
  McpUiHostContext,
  McpUiToolCancelledNotification,
  McpUiToolInputNotification,
  McpUiToolResultNotification,
} from '@modelcontextprotocol/ext-apps';

export const MCP_UI_PROTOCOL_VERSION = '2026-01-26';

export interface StructuredToolResult {
  readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
}

export function applyDocumentTheme(theme: 'light' | 'dark'): void {
  const el = document.documentElement;
  el.setAttribute('data-theme', theme);
  el.style.colorScheme = theme;
}

export function applyHostStyleVariables(
  vars: Readonly<Record<string, string | undefined>>,
  root: HTMLElement = document.documentElement,
): void {
  for (const [key, value] of Object.entries(vars)) {
    if (typeof value === 'string') {
      root.style.setProperty(key, value);
    }
  }
}

export function applyHostFonts(fontCss: string): void {
  if (!fontCss || document.getElementById('__mcp-host-fonts')) return;
  const styleEl = document.createElement('style');
  styleEl.id = '__mcp-host-fonts';
  styleEl.textContent = fontCss;
  document.head.appendChild(styleEl);
}

function syncThemeFromContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme === 'dark' || ctx.theme === 'light') {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables as Record<string, string | undefined>);
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
}

interface PendingHostRpc {
  readonly timer: ReturnType<typeof setTimeout>;
  resolve(value: unknown): void;
  reject(err: Error): void;
}

export interface McpAppClient {
  ontoolinput?: (params: McpUiToolInputNotification['params']) => void;
  ontoolresult?: (params: McpUiToolResultNotification['params']) => void;
  ontoolcancelled?: (params: McpUiToolCancelledNotification['params']) => void;
  onhostcontextchanged?: (ctx: McpUiHostContext) => void;
  getHostCapabilities(): McpUiHostCapabilities | undefined;
  getHostContext(): McpUiHostContext | undefined;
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
  ): Promise<StructuredToolResult>;
  readResourceText(uri: string): Promise<string | undefined>;
  openExternalUrl(url: string): Promise<void>;
  sendConversationMessage(text: string): Promise<boolean>;
  openAuxFilePane(fileUri: string): Promise<boolean>;
}

/**
 * SEP-1865 (`@modelcontextprotocol/ext-apps` v2.0.4) compliant iframe bridge with:
 * - Zero `eval` / `new Function` under `default-src 'none'` CSP.
 * - Built-in `1 poll + 2 action <= 3` concurrent `tools/call` governor
 *   so background polling never exhausts Antigravity's 4-call iframe budget.
 */
export function createMcpAppClient(
  appInfo: { readonly name: string; readonly version: string },
  options: { readonly autoResize?: boolean } = {},
): McpAppClient {
  let nextId = 1;
  let connected = false;
  let hostCapabilities: McpUiHostCapabilities | undefined;
  let hostContext: McpUiHostContext | undefined;
  const pending = new Map<number | string, PendingHostRpc>();
  let resizeCleanup: (() => void) | undefined;
  let activePolls = 0;
  let activeActions = 0;
  const actionWaitQueue: Array<() => void> = [];

  const rawNotify = (method: string, params?: Record<string, unknown>): void => {
    if (typeof window === 'undefined' || !window.parent) return;
    window.parent.postMessage(
      params !== undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method },
      '*',
    );
  };

  const rawRequest = (
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> => {
    const id = nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) {
          reject(new Error(`Host RPC "${method}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      pending.set(id, { timer, resolve, reject });
      window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
    });
  };

  const handleWindowMessage = (event: MessageEvent): void => {
    if (event.source !== window.parent) return;
    const msg = event.data as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;

    const hasId = 'id' in msg && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    if (hasId && !hasMethod) {
      const entry = pending.get(msg.id as number | string);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(msg.id as number | string);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { message?: unknown; code?: unknown };
        entry.reject(
          new Error(
            `${String(errObj.message ?? 'Host JSON-RPC error')}${
              errObj.code !== undefined ? ` (${String(errObj.code)})` : ''
            }`,
          ),
        );
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (hasId && hasMethod) {
      const reqId = msg.id;
      const method = msg.method as string;
      window.parent.postMessage(
        method === 'ping' || method === 'ui/resource-teardown'
          ? { jsonrpc: '2.0', id: reqId, result: {} }
          : {
              jsonrpc: '2.0',
              id: reqId,
              error: { code: -32601, message: `Unsupported app method: ${method}` },
            },
        '*',
      );
      return;
    }

    if (hasMethod) {
      const method = msg.method as string;
      const params =
        msg.params && typeof msg.params === 'object'
          ? (msg.params as Record<string, unknown>)
          : {};
      if (method === 'ui/notifications/tool-input') {
        client.ontoolinput?.(params as McpUiToolInputNotification['params']);
      } else if (method === 'ui/notifications/tool-result') {
        client.ontoolresult?.(params as McpUiToolResultNotification['params']);
      } else if (method === 'ui/notifications/tool-cancelled') {
        client.ontoolcancelled?.(params as McpUiToolCancelledNotification['params']);
      } else if (method === 'ui/notifications/host-context-changed') {
        hostContext = { ...(hostContext ?? {}), ...(params as Partial<McpUiHostContext>) };
        syncThemeFromContext(hostContext);
        client.onhostcontextchanged?.(hostContext);
      }
    }
  };

  const setupAutoResize = (): (() => void) => {
    let scheduled = false;
    let lastW = 0;
    let lastH = 0;
    const measure = (): void => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        const root = document.documentElement;
        const prev = root.style.height;
        root.style.height = 'max-content';
        const h = Math.ceil(root.getBoundingClientRect().height);
        root.style.height = prev;
        const w = Math.ceil(window.innerWidth);
        if (w !== lastW || h !== lastH) {
          lastW = w;
          lastH = h;
          rawNotify('ui/notifications/size-changed', { width: w, height: h });
        }
      });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return () => {};
    const observer = new ResizeObserver(measure);
    observer.observe(document.documentElement);
    if (document.body) observer.observe(document.body);
    return () => observer.disconnect();
  };

  const client: McpAppClient = {
    getHostCapabilities: () => hostCapabilities,
    getHostContext: () => hostContext,
    async connect() {
      if (connected) return;
      window.addEventListener('message', handleWindowMessage);
      const initRes = (await rawRequest(
        'ui/initialize',
        { appInfo, appCapabilities: {}, protocolVersion: MCP_UI_PROTOCOL_VERSION },
        10_000,
      )) as { hostCapabilities?: McpUiHostCapabilities; hostContext?: McpUiHostContext };
      hostCapabilities = initRes?.hostCapabilities;
      hostContext = initRes?.hostContext;
      syncThemeFromContext(hostContext);
      rawNotify('ui/notifications/initialized', {});
      connected = true;
      if (options.autoResize) resizeCleanup = setupAutoResize();
    },
    dispose() {
      if (typeof window !== 'undefined') window.removeEventListener('message', handleWindowMessage);
      resizeCleanup?.();
      resizeCleanup = undefined;
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error('MCP App view closed'));
      }
      pending.clear();
    },
    async callPollTool(name, args = {}, timeoutMs = 15_000) {
      if (activePolls >= 1) return undefined;
      activePolls += 1;
      try {
        return (await rawRequest('tools/call', { name, arguments: args }, timeoutMs)) as StructuredToolResult;
      } finally {
        activePolls = Math.max(0, activePolls - 1);
      }
    },
    async callActionTool(name, args = {}, timeoutMs = 30_000) {
      if (activeActions >= 2) {
        await new Promise<void>((resolve) => {
          actionWaitQueue.push(resolve);
        });
      }
      activeActions += 1;
      try {
        return (await rawRequest('tools/call', { name, arguments: args }, timeoutMs)) as StructuredToolResult;
      } finally {
        activeActions = Math.max(0, activeActions - 1);
        actionWaitQueue.shift()?.();
      }
    },
    async readResourceText(uri) {
      const res = (await rawRequest('resources/read', { uri }, 10_000)) as {
        contents?: ReadonlyArray<{ text?: string }>;
      };
      return res?.contents?.[0]?.text;
    },
    async openExternalUrl(url) {
      if (!hostCapabilities?.openLinks) return;
      await rawRequest('ui/open-link', { url }, 5_000).catch(() => {});
    },
    async sendConversationMessage(text) {
      if (!hostCapabilities?.message) return false;
      try {
        const res = (await rawRequest(
          'ui/message',
          { role: 'user', content: [{ type: 'text', text }] },
          10_000,
        )) as { isError?: boolean };
        return !res?.isError;
      } catch {
        return false;
      }
    },
    async openAuxFilePane(fileUri) {
      try {
        const res = (await rawRequest(
          'com.google.antigravity/toggle-aux-pane',
          { tabType: 'fileView', uri: fileUri },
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

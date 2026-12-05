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

/**
 * SEP-1865 (`@modelcontextprotocol/ext-apps` v2.0.4) compliant iframe bridge with:
 * - Zero `eval` / `new Function` under `default-src 'none'` CSP.
 * - Built-in `1 poll + 2 action <= 3` concurrent `tools/call` governor
 *   so background polling never exhausts Antigravity's 4-call iframe budget.
 */
export class McpAppClient {
  private nextId = 1;
  private connected = false;
  private hostCapabilities: McpUiHostCapabilities | undefined;
  private hostContext: McpUiHostContext | undefined;
  private readonly pending = new Map<number | string, PendingHostRpc>();
  private resizeCleanup: (() => void) | undefined;

  private activePolls = 0;
  private activeActions = 0;
  private readonly actionWaitQueue: Array<() => void> = [];

  ontoolinput?: (params: McpUiToolInputNotification['params']) => void;
  ontoolresult?: (params: McpUiToolResultNotification['params']) => void;
  ontoolcancelled?: (params: McpUiToolCancelledNotification['params']) => void;
  onhostcontextchanged?: (ctx: McpUiHostContext) => void;

  constructor(
    private readonly appInfo: { readonly name: string; readonly version: string },
    private readonly options: { readonly autoResize?: boolean } = {},
  ) {}

  getHostCapabilities(): McpUiHostCapabilities | undefined {
    return this.hostCapabilities;
  }

  getHostContext(): McpUiHostContext | undefined {
    return this.hostContext;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    window.addEventListener('message', this.handleWindowMessage);

    const initRes = (await this.rawRequest(
      'ui/initialize',
      {
        appInfo: this.appInfo,
        appCapabilities: {},
        protocolVersion: MCP_UI_PROTOCOL_VERSION,
      },
      10_000,
    )) as {
      hostCapabilities?: McpUiHostCapabilities;
      hostContext?: McpUiHostContext;
    };

    this.hostCapabilities = initRes?.hostCapabilities;
    this.hostContext = initRes?.hostContext;
    syncThemeFromContext(this.hostContext);

    this.rawNotify('ui/notifications/initialized', {});
    this.connected = true;

    if (this.options.autoResize) {
      this.resizeCleanup = this.setupAutoResize();
    }
  }

  dispose(): void {
    window.removeEventListener('message', this.handleWindowMessage);
    this.resizeCleanup?.();
    this.resizeCleanup = undefined;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('MCP App view closed'));
    }
    this.pending.clear();
  }

  /**
   * Executes a background polling `tools/call` using the single dedicated poll slot (`max 1`).
   * Returns `undefined` if a poll is already in flight.
   */
  async callPollTool(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs = 15_000,
  ): Promise<StructuredToolResult | undefined> {
    if (this.activePolls >= 1) return undefined;
    this.activePolls += 1;
    try {
      return (await this.rawRequest(
        'tools/call',
        { name, arguments: args },
        timeoutMs,
      )) as StructuredToolResult;
    } finally {
      this.activePolls = Math.max(0, this.activePolls - 1);
    }
  }

  /**
   * Executes a user-initiated action `tools/call` within the 2-slot action pool (`1 poll + 2 actions <= 3`).
   */
  async callActionTool(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<StructuredToolResult> {
    if (this.activeActions >= 2) {
      await new Promise<void>((resolve) => {
        this.actionWaitQueue.push(resolve);
      });
    }
    this.activeActions += 1;
    try {
      return (await this.rawRequest(
        'tools/call',
        { name, arguments: args },
        timeoutMs,
      )) as StructuredToolResult;
    } finally {
      this.activeActions = Math.max(0, this.activeActions - 1);
      const next = this.actionWaitQueue.shift();
      next?.();
    }
  }

  async readResourceText(uri: string): Promise<string | undefined> {
    const res = (await this.rawRequest('resources/read', { uri }, 10_000)) as {
      contents?: ReadonlyArray<{ text?: string }>;
    };
    return res?.contents?.[0]?.text;
  }

  async openExternalUrl(url: string): Promise<void> {
    if (!this.hostCapabilities?.openLinks) return;
    await this.rawRequest('ui/open-link', { url }, 5_000).catch(() => {});
  }

  async sendConversationMessage(text: string): Promise<boolean> {
    if (!this.hostCapabilities?.message) return false;
    try {
      const res = (await this.rawRequest(
        'ui/message',
        {
          role: 'user',
          content: [{ type: 'text', text }],
        },
        10_000,
      )) as { isError?: boolean };
      return !res?.isError;
    } catch {
      return false;
    }
  }

  async openAuxFilePane(fileUri: string): Promise<boolean> {
    try {
      const res = (await this.rawRequest(
        'com.google.antigravity/toggle-aux-pane',
        {
          tabType: 'fileView',
          uri: fileUri,
        },
        5_000,
      )) as { isError?: boolean };
      return !res?.isError;
    } catch {
      return false;
    }
  }

  private rawNotify(method: string, params?: Record<string, unknown>): void {
    if (typeof window === 'undefined' || !window.parent) return;
    window.parent.postMessage(
      params !== undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method },
      '*',
    );
  }

  private rawRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`Host RPC "${method}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      this.pending.set(id, { timer, resolve, reject });
      window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
    });
  }

  private readonly handleWindowMessage = (event: MessageEvent): void => {
    if (event.source !== window.parent) return;
    const msg = event.data as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;

    const hasId = 'id' in msg && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    if (hasId && !hasMethod) {
      const entry = this.pending.get(msg.id as number | string);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(msg.id as number | string);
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
      if (method === 'ping' || method === 'ui/resource-teardown') {
        window.parent.postMessage({ jsonrpc: '2.0', id: reqId, result: {} }, '*');
      } else {
        window.parent.postMessage(
          {
            jsonrpc: '2.0',
            id: reqId,
            error: { code: -32601, message: `Unsupported app method: ${method}` },
          },
          '*',
        );
      }
      return;
    }

    if (hasMethod) {
      const method = msg.method as string;
      const params =
        msg.params && typeof msg.params === 'object'
          ? (msg.params as Record<string, unknown>)
          : {};
      switch (method) {
        case 'ui/notifications/tool-input':
          this.ontoolinput?.(params as McpUiToolInputNotification['params']);
          break;
        case 'ui/notifications/tool-result':
          this.ontoolresult?.(params as McpUiToolResultNotification['params']);
          break;
        case 'ui/notifications/tool-cancelled':
          this.ontoolcancelled?.(params as McpUiToolCancelledNotification['params']);
          break;
        case 'ui/notifications/host-context-changed': {
          this.hostContext = {
            ...(this.hostContext ?? {}),
            ...(params as Partial<McpUiHostContext>),
          };
          syncThemeFromContext(this.hostContext);
          this.onhostcontextchanged?.(this.hostContext);
          break;
        }
      }
    }
  };

  private setupAutoResize(): () => void {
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
          this.rawNotify('ui/notifications/size-changed', { width: w, height: h });
        }
      });
    };

    measure();
    if (typeof ResizeObserver === 'undefined') {
      return () => {};
    }
    const observer = new ResizeObserver(measure);
    observer.observe(document.documentElement);
    if (document.body) observer.observe(document.body);
    return () => observer.disconnect();
  }
}

import type {
  McpAppClient,
  StructuredToolResult,
  UpdateModelContextResult,
} from '../../panel-ui/src/mcp-app-client.js';

export interface DshViewContext {
  readonly surface: 'page' | 'side-chat' | 'files';
  readonly sessionId?: string;
}

export interface DshAppClient extends McpAppClient {
  setView(nextView: DshViewContext): Promise<void>;
}

function resultText(result: StructuredToolResult | undefined, fallback: string): string {
  const text = result?.content
    ?.map((part) => (typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
  return text || fallback;
}

function endpointUrl(): string {
  return new URL('extra-harness/rpc', document.baseURI).href;
}

export function createDshClient(initialView: DshViewContext): DshAppClient {
  let view: DshViewContext = initialView;
  let viewEpoch = 0;
  let connected = false;
  let activeLease = false;
  let disposed = false;
  let connection: Promise<void> | undefined;
  const inFlight = new Set<AbortController>();
  let hostContext: ReturnType<McpAppClient['getHostContext']>;

  async function request(
    action: string,
    args: Record<string, unknown> = {},
    timeoutMs?: number,
    externalSignal?: AbortSignal,
    snapshotView: DshViewContext = view,
  ): Promise<StructuredToolResult> {
    if (disposed) throw new Error('Extra Harness is closed.');
    externalSignal?.throwIfAborted();
    if (snapshotView.surface === 'files' && typeof snapshotView.sessionId !== 'string') {
      throw new Error('Extra Files requires the current DSH session.');
    }
    const conversational =
      (snapshotView.surface === 'side-chat' || snapshotView.surface === 'files') &&
      typeof snapshotView.sessionId === 'string';
    const surface = conversational ? 'side-chat' : 'page';
    const controller = new AbortController();
    inFlight.add(controller);
    const onExternalAbort = () => controller.abort(externalSignal?.reason ?? 'aborted');
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    const timer =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => controller.abort('timeout'), timeoutMs)
        : undefined;
    try {
      const response = await fetch(endpointUrl(), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action,
          args,
          surface,
          ...(conversational ? { sessionId: snapshotView.sessionId } : {}),
        }),
        signal: controller.signal,
      });
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        parsed = undefined;
      }
      if (!response.ok) {
        const reason =
          parsed && typeof parsed === 'object' && 'content' in parsed
            ? resultText(parsed as StructuredToolResult, `HTTP ${response.status}`)
            : `HTTP ${response.status}`;
        throw new Error(reason);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Extra Harness returned an invalid response.');
      }
      return parsed as StructuredToolResult;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      inFlight.delete(controller);
    }
  }

  async function loadSnapshot(targetView: DshViewContext = view): Promise<Record<string, unknown>> {
    const result = await request('app_get_workbench_state', {}, undefined, undefined, targetView);
    if (result.isError) {
      throw new Error(resultText(result, 'Could not load Extra Harness.'));
    }
    const rawSnapshot = result.structuredContent;
    if (!rawSnapshot || rawSnapshot.scopeMode !== 'workbench') {
      throw new Error('Extra Harness returned no workbench snapshot.');
    }
    const snapshot =
      targetView.surface === 'files' ? { ...rawSnapshot, initialView: 'files' } : rawSnapshot;
    const cwd =
      typeof snapshot.conversationWorkspaceCwd === 'string'
        ? snapshot.conversationWorkspaceCwd
        : typeof snapshot.defaultWorkspaceCwd === 'string'
          ? snapshot.defaultWorkspaceCwd
          : undefined;
    hostContext = cwd ? { cwd } : undefined;
    return snapshot;
  }

  const client: DshAppClient = {
    getHostCapabilities: () => ({ openLinks: {} }),
    getHostContext: () => hostContext,
    hasActiveLease: () => activeLease,
    async setView(nextView: DshViewContext) {
      if (disposed) return;
      if (view.surface === nextView.surface && view.sessionId === nextView.sessionId) {
        return;
      }
      view = nextView;
      const epoch = ++viewEpoch;
      if (!connected) return;
      if (nextView.surface === 'files' && typeof nextView.sessionId !== 'string') {
        return;
      }
      try {
        const snapshot = await loadSnapshot(nextView);
        if (disposed || epoch !== viewEpoch) return;
        activeLease = true;
        client.ontoolresult?.({
          content: [],
          structuredContent: { ...snapshot, resetSelection: true },
        });
      } catch (error) {
        if (disposed || epoch !== viewEpoch) return;
        const message = error instanceof Error ? error.message : String(error);
        client.onhosterror?.(message);
      }
    },
    async connect() {
      if (connected || disposed) return;
      if (!connection) {
        connection = (async () => {
          const epoch = viewEpoch;
          try {
            const snapshot = await loadSnapshot(view);
            if (disposed) return;
            connected = true;
            activeLease = true;
            if (epoch === viewEpoch) {
              client.ontoolresult?.({ content: [], structuredContent: snapshot });
            } else {
              const latest = await loadSnapshot(view);
              if (!disposed) {
                client.ontoolresult?.({
                  content: [],
                  structuredContent: { ...latest, resetSelection: true },
                });
              }
            }
          } catch (error) {
            connection = undefined;
            const message = error instanceof Error ? error.message : String(error);
            client.onhosterror?.(message);
            throw error;
          }
        })();
      }
      await connection;
    },
    async activateView() {
      const snapshot = await loadSnapshot(view);
      if (disposed) throw new Error('Extra Harness is closed.');
      activeLease = true;
      return { structuredContent: { snapshot } };
    },
    async callActionTool(name, args = {}, timeoutMs, signal) {
      return await request(name, args, timeoutMs, signal);
    },
    async callPollTool(name, args = {}, timeoutMs) {
      return await request(name, args, timeoutMs);
    },
    async readResourceText() {
      return undefined;
    },
    async openExternalUrl(url) {
      globalThis.open?.(url, '_blank', 'noopener,noreferrer');
    },
    async sendConversationMessage() {
      return false;
    },
    async updateModelContext(): Promise<UpdateModelContextResult> {
      return {
        ok: false,
        truncated: false,
        bytes: 0,
        error: 'Attaching an extra chat to a DSH conversation is not available in this version.',
      };
    },
    async openAuxFilePane() {
      return false;
    },
    dispose() {
      disposed = true;
      connected = false;
      activeLease = false;
      for (const controller of inFlight) controller.abort('disposed');
      inFlight.clear();
    },
  };

  return client;
}

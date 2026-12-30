import {
  lookupDshSession,
  normalizeDshSessionId,
  resolveDshViewIdentity,
  type DshContext,
} from './dsh-runtime.js';
import type { DshEngine } from './model-tools.js';

export const UI_RPC_PATH = '/extra-harness/rpc';
const MAX_BODY_BYTES = 32 * 1024 * 1024;

interface UiRpcRequest {
  readonly action?: unknown;
  readonly args?: unknown;
  readonly surface?: unknown;
  readonly sessionId?: unknown;
}

function sendJson(res: any, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body, 'utf8'),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function fail(res: any, status: number, message: string): void {
  sendJson(res, status, {
    content: [{ type: 'text', text: message }],
    isError: true,
  });
}

function sameOrigin(req: any): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  const host = req.headers.host;
  if (typeof host !== 'string' || !host) return false;
  try {
    const protocol = req.socket?.encrypted ? 'https://' : 'http://';
    return origin === new URL(protocol + host).origin;
  } catch {
    return false;
  }
}

async function readBody(req: any): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator?.({ destroyOnReturn: false }) ?? req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Register the owner-only RPC channel used by the DSH Extra Harness client.
 * The channel only exposes the app_* user operations; model tools remain on
 * ctx.tools and are never reachable through this route.
 */
export function installUiRoute(ctx: DshContext, getEngine: () => Promise<DshEngine>): void {
  const host = ctx as any;
  const webPlugin = {
    name: 'dsh-extra-harness-web',
    inject: ['webServer', 'connection', 'connection.authentication'],
    apply(webCtx: any): void {
      const webServer = webCtx.webServer;
      const connection = webCtx.connection;
      webCtx.effect(
        () =>
          webServer.register({
            auth: 'anonymous',
            kind: 'exact',
            path: UI_RPC_PATH,
            handler: async (req: any, res: any) => {
              const admission = connection.admit(req);
              if (admission && 'rejection' in admission) {
                fail(res, admission.rejection, 'Extra Harness requires an authenticated DSH connection.');
                return;
              }
              if (admission?.peer?.principal?.kind !== 'owner') {
                fail(res, 403, 'Extra Harness is available only to the local DSH owner.');
                return;
              }
              if (req.method !== 'POST') {
                fail(res, 405, 'Method not allowed.');
                return;
              }
              if (!sameOrigin(req)) {
                fail(res, 403, 'Extra Harness requires a same-origin request.');
                return;
              }
              const mediaType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
              if (mediaType !== 'application/json') {
                fail(res, 415, 'Extra Harness requires application/json.');
                return;
              }
              let raw: string | undefined;
              try {
                raw = await readBody(req);
              } catch {
                fail(res, 400, 'Could not read the Extra Harness request.');
                return;
              }
              if (raw === undefined) {
                req.resume?.();
                fail(res, 413, 'The Extra Harness request is too large.');
                return;
              }
              let parsed: UiRpcRequest;
              try {
                parsed = JSON.parse(raw) as UiRpcRequest;
              } catch {
                fail(res, 400, 'Invalid JSON.');
                return;
              }
              if (!isPlainObject(parsed)) {
                fail(res, 400, 'Invalid request.');
                return;
              }
              const action = typeof parsed.action === 'string' ? parsed.action : '';
              if (!/^app_[a-z0-9_]+$/.test(action)) {
                fail(res, 400, 'Unsupported Extra Harness UI action.');
                return;
              }
              if (parsed.args !== undefined && !isPlainObject(parsed.args)) {
                fail(res, 400, 'Extra Harness action arguments must be an object.');
                return;
              }
              if (parsed.surface !== 'side-chat' && parsed.surface !== 'page' && parsed.surface !== undefined) {
                fail(res, 400, 'Invalid Extra Harness surface.');
                return;
              }
              let session: ReturnType<typeof lookupDshSession>;
              if (parsed.surface === 'side-chat') {
                const sessionId = normalizeDshSessionId(parsed.sessionId);
                if (!sessionId) {
                  fail(res, 400, 'The Extra Side Chat tab is missing a valid DSH session.');
                  return;
                }
                session = lookupDshSession(ctx, sessionId);
                if (!session || normalizeDshSessionId(session.id) !== sessionId) {
                  fail(res, 404, 'The selected DSH session is no longer available.');
                  return;
                }
              }
              const view = resolveDshViewIdentity(ctx, session);
              const controller = new AbortController();
              res.once('close', () => {
                if (!res.writableEnded) controller.abort();
              });
              try {
                const engine = await getEngine();
                const result = await engine.callUiTool(action, parsed.args ?? {}, view.identity, {
                  ...(view.hasConversationSurface ? { hasConversationSurface: true } : {}),
                  ...(view.identity.workspaceCwd
                    ? { defaultWorkspaceCwd: view.identity.workspaceCwd }
                    : {}),
                  signal: controller.signal,
                });
                sendJson(res, 200, result);
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                fail(res, 200, message);
              }
            },
          }),
        'dsh-extra-harness: owner RPC route',
      );
    },
  };
  host.plugin(webPlugin);
}

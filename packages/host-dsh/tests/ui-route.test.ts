import { describe, expect, it } from 'vitest';
import { installUiRoute, UI_RPC_PATH } from '../src/ui-route.js';
import type { DshEngine } from '../src/model-tools.js';

function makeResponse() {
  let status = 0;
  let body = '';
  const res: any = {
    writableEnded: false,
    headers: undefined as unknown,
    once() {},
    writeHead(code: number, headers?: unknown) {
      status = code;
      res.headers = headers;
    },
    end(data?: string) {
      body = data ?? '';
      res.writableEnded = true;
    },
  };
  return {
    res,
    get status() {
      return status;
    },
    get body() {
      return body;
    },
    json() {
      return JSON.parse(body) as Record<string, unknown>;
    },
  };
}

function makeRequest(method: string, payload?: unknown) {
  return {
    method,
    url: UI_RPC_PATH,
    headers: {
      host: 'localhost:5500', origin: 'http://localhost:5500',
      'sec-fetch-site': 'same-origin', 'content-type': 'application/json; charset=utf-8',
    },
    async *[Symbol.asyncIterator]() {
      if (payload !== undefined) yield Buffer.from(JSON.stringify(payload));
    },
  };
}

function setup(options: {
  readonly admission: unknown;
  readonly session?: unknown;
  readonly engine?: DshEngine;
}) {
  let webPlugin: any;
  const hostCtx: any = {
    plugin(definition: any) {
      webPlugin = definition;
    },
    get(name: string) {
      if (name === 'workingDirectory') {
        return {
          defaultDirectory: '/workspace',
          get: () => '/workspace',
        };
      }
      if (name === 'sessions') {
        return { get: (id: string) => (options.session && (options.session as any).id === id ? options.session : undefined) };
      }
      return undefined;
    },
  };
  const calls: any[] = [];
  const engine = options.engine ?? ({
    close: () => {},
    async callTool() {
      return { content: [] };
    },
    async callUiTool(...args: any[]) {
      calls.push(args);
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: { scopeMode: 'workbench' } };
    },
    async interruptOwner() {
      return { interruptedCount: 0 };
    },
  } as DshEngine);
  installUiRoute(hostCtx, async () => engine);
  expect(webPlugin?.name).toBe('dsh-extra-harness-web');
  expect(webPlugin.inject).toEqual(['webServer', 'connection', 'connection.authentication']);
  let route: any;
  webPlugin.apply({
    webServer: {
      register(candidate: any) {
        route = candidate;
        return () => {};
      },
    },
    connection: {
      admit() {
        return options.admission;
      },
    },
    effect(callback: () => unknown) {
      return callback();
    },
  });
  expect(route?.path).toBe(UI_RPC_PATH);
  expect(route?.auth).toBe('anonymous');
  return { route, calls };
}

describe('DSH Extra Harness owner RPC route', () => {
  it('rejects unauthenticated and non-owner peers before reading actions', async () => {
    const unauth = setup({ admission: { rejection: 401 } });
    await unauth.route.handler(makeRequest('POST', { action: 'app_get_workbench_state' }), makeResponse().res);
    expect(unauth.calls).toHaveLength(0);

    const guest = setup({ admission: { peer: { principal: { kind: 'guest' } } } });
    const response = makeResponse();
    await guest.route.handler(
      makeRequest('POST', { action: 'app_get_workbench_state', surface: 'page' }),
      response.res,
    );
    expect(response.status).toBe(403);
    expect(guest.calls).toHaveLength(0);
  });

  it.each([
    [{ origin: 'https://localhost:5500' }, 403],
    [{ origin: 'http://localhost:5501' }, 403],
    [{ origin: 'null' }, 403],
    [{ 'sec-fetch-site': 'same-site' }, 403],
    [{ 'content-type': 'text/plain' }, 415],
    [{ 'content-type': undefined }, 415],
  ])('rejects invalid browser headers %j even for owners', async (headers, status) => {
    const { route, calls } = setup({ admission: { peer: { principal: { kind: 'owner' } } } });
    const req = makeRequest('POST', { action: 'app_get_workbench_state' });
    Object.assign(req.headers, headers);
    const response = makeResponse();
    await route.handler(req, response.res);
    expect(response.status).toBe(status);
    expect(calls).toHaveLength(0);
  });

  it('drains oversized requests without destroying the response socket', async () => {
    const { Readable } = await import('node:stream');
    const { route, calls } = setup({ admission: { peer: { principal: { kind: 'owner' } } } });
    const source = Readable.from([Buffer.alloc(32 * 1024 * 1024 + 1), Buffer.from('tail')]);
    const req = makeRequest('POST');
    Object.assign(source, { method: req.method, headers: req.headers });
    const response = makeResponse();
    await route.handler(source, response.res);
    expect(response.status).toBe(413);
    const { finished } = await import('node:stream/promises');
    await finished(source);
    expect(source.readableEnded).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('calls only app operations and carries the DSH page workspace', async () => {
    const { route, calls } = setup({ admission: { peer: { principal: { kind: 'owner' } } } });
    const response = makeResponse();
    await route.handler(
      makeRequest('POST', {
        action: 'app_get_workbench_state',
        args: { includeSubagents: false },
        surface: 'page',
      }),
      response.res,
    );
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe('app_get_workbench_state');
    expect(calls[0][1]).toEqual({ includeSubagents: false });
    expect(calls[0][2]).toMatchObject({ workspaceCwd: '/workspace' });
    expect(calls[0][2]).not.toHaveProperty('ownerId');
    expect(calls[0][3]).toMatchObject({ defaultWorkspaceCwd: '/workspace' });
    expect(calls[0][3]).not.toHaveProperty('hasConversationSurface');

    const rejected = setup({ admission: { peer: { principal: { kind: 'owner' } } } });
    const bad = makeResponse();
    await rejected.route.handler(makeRequest('POST', { action: 'run', args: {} }), bad.res);
    expect(bad.status).toBe(400);
    expect(rejected.calls).toHaveLength(0);
  });

  it('binds a side-chat tab to its DSH session and refuses a missing session', async () => {
    const session = { id: 'session-root', header: { cwd: '/workspace' } };
    const { route, calls } = setup({
      admission: { peer: { principal: { kind: 'owner' } } },
      session,
    });
    const response = makeResponse();
    await route.handler(
      makeRequest('POST', {
        action: 'app_preview_context_seed',
        args: { source: 'main_chat' },
        surface: 'side-chat',
        sessionId: 'session-root',
      }),
      response.res,
    );
    expect(response.status).toBe(200);
    expect(calls[0][2]).toMatchObject({
      ownerId: 'dsh-session-root',
      workspaceCwd: '/workspace',
    });
    expect(calls[0][3]).toMatchObject({ hasConversationSurface: true });

    const missing = setup({ admission: { peer: { principal: { kind: 'owner' } } } });
    const missingResponse = makeResponse();
    await missing.route.handler(
      makeRequest('POST', {
        action: 'app_get_workbench_state',
        surface: 'side-chat',
        sessionId: '../outside',
      }),
      missingResponse.res,
    );
    expect(missingResponse.status).toBe(400);
    const gone = makeResponse();
    await missing.route.handler(
      makeRequest('POST', { action: 'app_get_workbench_state', surface: 'side-chat', sessionId: 'removed' }),
      gone.res,
    );
    expect(gone.status).toBe(404);
    expect(missing.calls).toHaveLength(0);
  });
});

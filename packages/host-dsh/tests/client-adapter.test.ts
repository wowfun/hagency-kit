import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDshClient } from '../client-src/adapter.js';
import { selectDshSessionWorkspace } from '../client-src/session-workspace.js';

function workbenchSnapshot(): Record<string, unknown> {
  return {
    scopeMode: 'workbench',
    daemonInstanceId: 'daemon-test',
    stateRevision: 1,
    entrypoint: 'aux_pane',
    defaultWorkspaceCwd: '/workspace',
    conversationWorkspaceCwd: '/workspace',
    workspaces: [],
    workspaceGroups: [],
    pinnedSessions: [],
    pinnedFiles: [],
    archivedSessionCount: 0,
    agents: [],
  };
}

function installFetchMock() {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal('document', { baseURI: 'http://127.0.0.1:3080/' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: 'Workbench state loaded.' }],
          structuredContent: workbenchSnapshot(),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }),
  );
  return requests;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DSH Extra Files client surface', () => {
  it('opens Extra Files with the current DSH session and requests the files entrypoint', async () => {
    const requests = installFetchMock();
    const client = createDshClient({ surface: 'files', sessionId: 'session-1' });
    const results: Array<Record<string, unknown>> = [];
    (client as any).ontoolresult = (result: { structuredContent?: Record<string, unknown> }) => {
      if (result.structuredContent) results.push(result.structuredContent);
    };
    await client.connect();
    expect(requests).toEqual([
      {
        url: 'http://127.0.0.1:3080/extra-harness/rpc',
        body: {
          action: 'app_get_workbench_state',
          args: {},
          surface: 'side-chat',
          sessionId: 'session-1',
        },
      },
    ]);
    expect(results[0]?.initialView).toBe('files');
    expect(client.getHostContext()).toEqual({ cwd: '/workspace' });
    expect(client.getHostCapabilities()).toEqual({ openLinks: {} });
    client.dispose();
  });

  it('refuses to use a fallback workspace when a files tab lacks a DSH session', async () => {
    const requests = installFetchMock();
    const client = createDshClient({ surface: 'files' });
    await expect(client.connect()).rejects.toThrow(/requires the current DSH session/i);
    expect(requests).toHaveLength(0);
    client.dispose();
  });

  it('does not turn a page mount into a files entrypoint or a conversation surface', async () => {
    const requests = installFetchMock();
    const client = createDshClient({ surface: 'page' });
    const results: Array<Record<string, unknown>> = [];
    (client as any).ontoolresult = (result: { structuredContent?: Record<string, unknown> }) => {
      if (result.structuredContent) results.push(result.structuredContent);
    };
    await client.connect();
    expect(requests[0]?.body.surface).toBe('page');
    expect(requests[0]?.body).not.toHaveProperty('sessionId');
    expect(results[0]).not.toHaveProperty('initialView');
    client.dispose();
  });

  it('switches DSH sessions in place via setView with resetSelection and forwards AbortSignal on callActionTool', async () => {
    const requests = installFetchMock();
    const client = createDshClient({ surface: 'side-chat', sessionId: 'session-1' });
    const results: Array<Record<string, unknown>> = [];
    client.ontoolresult = (result: { structuredContent?: Record<string, unknown> }) => {
      if (result.structuredContent) results.push(result.structuredContent);
    };
    await client.connect();
    await client.setView({ surface: 'side-chat', sessionId: 'session-2' });
    expect(requests).toHaveLength(2);
    expect(requests[1]?.body).toMatchObject({
      action: 'app_get_workbench_state',
      surface: 'side-chat',
      sessionId: 'session-2',
    });
    expect(results[1]?.resetSelection).toBe(true);

    const aborted = new AbortController();
    aborted.abort(new DOMException('Search superseded', 'AbortError'));
    await expect(
      client.callActionTool('app_search_workspace_text', { query: 'needle' }, 5_000, aborted.signal),
    ).rejects.toThrow();
    expect(requests).toHaveLength(2);
    client.dispose();
  });
});

describe('DSH session workspace selection', () => {
  it('uses only the current DSH session workspace projection', () => {
    expect(
      selectDshSessionWorkspace(
        {
          projectionsBySession: {
            'session-1': { values: { workingDirectory: '/project' } },
          },
          byId: { 'session-1': { cwd: '/header' } },
        },
        'session-1',
      ),
    ).toBe('/project');
    expect(
      selectDshSessionWorkspace(
        {
          byId: {
            'session-1': {
              projectionValues: { workingDirectory: '/projection' },
              cwd: '/header',
            },
          },
        },
        'session-1',
      ),
    ).toBe('/projection');
    expect(
      selectDshSessionWorkspace({ byId: { 'session-1': { cwd: '/header' } } }, 'session-1'),
    ).toBe('/header');
    expect(selectDshSessionWorkspace({ byId: { 'session-1': {} } }, 'session-1')).toBeUndefined();
    expect(selectDshSessionWorkspace({ byId: {} }, 'missing')).toBeUndefined();
    expect(
      selectDshSessionWorkspace(
        {
          projectionsBySession: {
            'session-1': { values: { workingDirectory: '   ' } },
          },
          byId: { 'session-1': { cwd: '/header' } },
        },
        'session-1',
      ),
    ).toBe('/header');
  });
});

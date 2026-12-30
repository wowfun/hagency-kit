import { describe, expect, it } from 'vitest';
import {
  DSH_APPROVAL_MODE,
  buildDshMainConversationSnapshot,
  dshOwnerId,
  dshSessionIdFromOwner,
  normalizeDshSessionId,
  resolveDshModelIdentity,
  resolveDshModelPermissionTier,
  resolveDshPermissionCap,
  resolveDshViewIdentity,
  type DshContext,
  type DshEventLike,
  type DshSessionLike,
} from '../src/dsh-runtime.js';
import { createDshModelTools } from '../src/model-tools.js';

function makeSession(
  id: string,
  options: {
    readonly parentSession?: string;
    readonly origin?: string;
    readonly cwd?: string;
    readonly events?: readonly DshEventLike[];
  } = {},
): DshSessionLike {
  return {
    id,
    seq: options.events?.length ?? 0,
    header: {
      ...(options.parentSession ? { parentSession: options.parentSession } : {}),
      ...(options.origin ? { origin: options.origin } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
    },
    async readEvents(fromSeq = 0, toSeqExclusive?: number) {
      return (options.events ?? []).slice(fromSeq, toSeqExclusive);
    },
  };
}

function fakeContext(services: Record<string, unknown>): DshContext {
  return { get: (name: string) => services[name] };
}

function userEvent(text: string, sourceKind = 'user'): DshEventLike {
  return {
    type: 'user/message',
    data: {
      source: { kind: sourceKind },
      content: [{ type: 'text', text }],
    },
  };
}

function assistantEvent(text: string, trailing: readonly unknown[] = []): DshEventLike {
  return {
    type: 'assistant/message',
    data: {
      message: {
        content: [
          { type: 'text', text },
          ...trailing,
        ],
      },
    },
  };
}

describe('DSH identity and permission projection', () => {
  it('namespaces DSH owners and rejects unsafe ids', () => {
    const owner = dshOwnerId('session-a');
    expect(owner).toBe('dsh-session-a');
    expect(dshSessionIdFromOwner(owner)).toBe('session-a');
    expect(dshSessionIdFromOwner('codex-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')).toBeUndefined();
    expect(normalizeDshSessionId('')).toBeUndefined();
    expect(normalizeDshSessionId('../escape')).toBeUndefined();
    expect(normalizeDshSessionId('session-1')).toBe('session-1');
  });

  it('uses the DSH session chain for worker identity and keeps side conversations separate', () => {
    const root = makeSession('session-root', { cwd: '/workspace' });
    const child = makeSession('session-child', {
      cwd: '/workspace',
      parentSession: 'session-root',
      origin: 'subagent',
    });
    const side = makeSession('session-side', { cwd: '/workspace', origin: 'side', parentSession: 'session-root' });
    const sessions = new Map<string, DshSessionLike>([
      [root.id!, root],
      [child.id!, child],
      [side.id!, side],
    ]);
    const ctx = fakeContext({
      sessions: { get: (id: string) => sessions.get(id) },
      workingDirectory: { get: () => '/workspace' },
    });

    expect(resolveDshModelIdentity(ctx, root)).toEqual({
      ownerId: 'dsh-session-root',
      fromMeta: false,
      workspaceCwd: '/workspace',
    });
    expect(resolveDshModelIdentity(ctx, child)).toEqual({
      ownerId: 'dsh-session-root',
      workerId: 'dsh-session-child',
      fromMeta: false,
      workspaceCwd: '/workspace',
    });
    expect(resolveDshModelIdentity(ctx, side)).toEqual({
      ownerId: 'dsh-session-side',
      fromMeta: false,
      workspaceCwd: '/workspace',
    });
    expect(resolveDshViewIdentity(ctx, side)).toMatchObject({
      identity: { ownerId: 'dsh-session-side' },
      hasConversationSurface: true,
    });
  });

  it('caps model permissions by the DSH sandbox and fails closed without a policy', () => {
    const session = makeSession('session-root', { cwd: '/workspace' });
    const capFor = (sandbox: string | undefined) =>
      resolveDshPermissionCap(
        fakeContext({
          permissionPresets: {
            current: () => 'p',
            resolve: () => (sandbox === undefined ? undefined : { sandbox }),
          },
        }),
        session,
      );
    expect(capFor('read-only')).toBe('read-only');
    expect(capFor('workspace-write')).toBe('workspace-write');
    expect(capFor('danger-full-access')).toBe('full-access');
    expect(capFor(undefined)).toBe('read-only');
    expect(resolveDshPermissionCap(fakeContext({}), session)).toBe('read-only');
    expect(resolveDshModelPermissionTier(fakeContext({ permissionPresets: { current: () => 'p', resolve: () => ({ sandbox: 'read-only' }) } }), session)).toBe('read-only');
  });

  it('requires an absolute workspace before delegation', () => {
    const session = makeSession('session-root');
    const ctx = fakeContext({});
    expect(() => resolveDshModelIdentity(ctx, session)).toThrow(/workspace/i);
  });
});

describe('DSH main-chat context projection', () => {
  it('includes only human user text and assistant text, with stable preview boundaries', async () => {
    const events: DshEventLike[] = [
      userEvent('first question'),
      assistantEvent('first answer', [
        { type: 'reasoning', text: 'hidden reasoning' },
        { type: 'tool-call', name: 'bash' },
      ]),
      userEvent('injected skill context', 'skill'),
      userEvent('second question'),
    ];
    const session = makeSession('session-root', { events });
    const ctx = fakeContext({
      sessions: { get: (id: string) => (id === 'session-root' ? session : undefined) },
    });
    const snapshot = await buildDshMainConversationSnapshot(ctx, {
      ownerId: 'dsh-session-root',
    });
    expect(snapshot?.messageCount).toBe(3);
    expect(snapshot?.throughByteOffset).toBe(4);
    expect(snapshot?.text).toContain('[User]:\nfirst question');
    expect(snapshot?.text).toContain('[Assistant]:\nfirst answer');
    expect(snapshot?.text).not.toContain('hidden reasoning');
    expect(snapshot?.text).not.toContain('injected skill context');
    expect(snapshot?.preview).toMatchObject({
      source: 'main_chat',
      ownerConversationId: 'dsh-session-root',
      throughByteOffset: 4,
      messageCount: 3,
    });

    const earlier = await buildDshMainConversationSnapshot(ctx, {
      ownerId: 'dsh-session-root',
      maxByteOffset: 2,
    });
    expect(earlier?.messageCount).toBe(2);
    expect(earlier?.throughByteOffset).toBe(2);
    expect(earlier?.text).not.toContain('second question');
    expect(await buildDshMainConversationSnapshot(ctx, {
      ownerId: 'dsh-session-root',
      maxByteOffset: 99,
    })).toBeUndefined();
  });

  it('pages backward from the requested boundary and bounds sparse event scans', async () => {
    const ranges: number[][] = [];
    const events = Array<DshEventLike>(5000).fill(userEvent('ignored', 'skill'));
    const session = {
      id: 'root', seq: events.length,
      snapshotEvents(start: number, end: number) {
        ranges.push([start, end]);
        return events.slice(start, end);
      },
    };
    const ctx = fakeContext({ sessions: { get: () => session } });
    events[8] = userEvent('too old');
    expect(await buildDshMainConversationSnapshot(ctx, { ownerId: 'dsh-root' })).toBeUndefined();
    expect(ranges.at(-1)?.[0]).toBe(5000 - 2048);
    ranges.length = 0;
    events.fill(userEvent('older'), 4700, 4775);
    events[4899] = userEvent('latest');
    events[4900] = userEvent('later');
    const result = await buildDshMainConversationSnapshot(ctx, { ownerId: 'dsh-root', maxByteOffset: 4900 });
    expect(ranges).toEqual([[4772, 4900], [4644, 4772]]);
    expect(result?.messageCount).toBe(24);
    expect(result?.text.endsWith('latest')).toBe(true);
    expect(result?.text).not.toContain('later');
  });

  it('returns no snapshot when there are no user or assistant text messages', async () => {
    const session = makeSession('session-root', {
      events: [userEvent('injected', 'skill')],
    });
    const ctx = fakeContext({
      sessions: { get: () => session },
    });
    expect(await buildDshMainConversationSnapshot(ctx, { ownerId: 'dsh-session-root' })).toBeUndefined();
  });
});

describe('DSH native model tools', () => {
  function setup(sandbox = 'workspace-write') {
    const session = makeSession('session-root', { cwd: '/workspace' });
    const ctx = fakeContext({
      sessions: { get: () => session },
      workingDirectory: { get: () => '/workspace' },
      permissionPresets: {
        current: () => 'p',
        resolve: () => ({ sandbox }),
      },
    });
    const calls: Array<{ tool: string; args: Record<string, unknown>; identity: unknown }> = [];
    const tools = createDshModelTools(ctx, async () => ({
      close: () => {},
      async callTool(tool, args, identity) {
        calls.push({ tool, args, identity });
        return { content: [{ type: 'text', text: `${tool} ok` }] };
      },
      async callUiTool() {
        return { content: [] };
      },
      async interruptOwner() {
        return { interruptedCount: 0 };
      },
    }));
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    return { ctx, session, tools, byName, calls };
  }

  it('registers the model-safe tool set without user-only or privilege arguments', () => {
    const { tools, byName } = setup();
    expect([...byName.keys()]).toEqual([
      'extra_run',
      'extra_send',
      'extra_steer',
      'extra_wait',
      'extra_inspect',
      'extra_cancel',
    ]);
    expect(tools.every((tool) => (tool.parameters as any).additionalProperties === false)).toBe(true);
    const runProperties = (byName.get('extra_run')!.parameters as any).properties;
    expect(runProperties.prompt).toBeTruthy();
    expect(runProperties.cwd).toBeUndefined();
    expect(runProperties.promptFile).toBeUndefined();
    expect(runProperties.permissionTier).toBeUndefined();
    expect(runProperties.onApprovalRequest).toBeUndefined();
    expect((byName.get('extra_inspect')!.parameters as any).properties.cwd).toBeUndefined();
  });

  it('injects workspace, stricter permissions, approval mode, and a non-blocking default', async () => {
    const { byName, calls, session } = setup('workspace-write');
    await byName.get('extra_run')!.execute(
      { prompt: 'implement the task' },
      { agent: { session } },
    );
    expect(calls[0]).toMatchObject({
      tool: 'run',
      args: {
        prompt: 'implement the task',
        cwd: '/workspace',
        permissionTier: 'workspace-write',
        onApprovalRequest: DSH_APPROVAL_MODE,
        waitMs: 0,
      },
      identity: { ownerId: 'dsh-session-root', workspaceCwd: '/workspace' },
    });
    expect(calls[0]!.args).not.toHaveProperty('promptFile');
    expect(calls[0]!.args).not.toHaveProperty('additionalDirectories');
  });

  it('rejects model attempts to choose a workspace, permission, or approval mode', async () => {
    const { byName, session } = setup();
    await expect(
      byName.get('extra_run')!.execute(
        { prompt: 'x', cwd: '/outside', permissionTier: 'full-access' },
        { agent: { session } },
      ),
    ).rejects.toThrow(/Unsupported argument/);
    await expect(
      byName.get('extra_inspect')!.execute(
        { action: 'agents', cwd: '/outside' },
        { agent: { session } },
      ),
    ).rejects.toThrow(/Unsupported argument/);
  });

  it('maps tool failures and defaults wait budgets', async () => {
    const { byName, calls, session } = setup();
    await byName.get('extra_wait')!.execute(
      { sessionId: 's1' },
      { agent: { session } },
    );
    expect(calls[0]).toMatchObject({
      tool: 'wait',
      args: { sessionId: 's1', waitMs: 30_000 },
    });

    const failing = createDshModelTools(
      setup().ctx,
      async () => ({
        close: () => {},
        async callTool() {
          return { content: [{ type: 'text', text: 'provider failed' }], isError: true };
        },
        async callUiTool() {
          return { content: [] };
        },
        async interruptOwner() {
          return { interruptedCount: 0 };
        },
      }),
    );
    const failingRun = failing.find((tool) => tool.name === 'extra_run')!;
    await expect(
      failingRun.execute({ prompt: 'x' }, { agent: { session } }),
    ).rejects.toThrow('provider failed');
  });

  it('memoizes buildDshMainConversationSnapshot by (ownerId, upper) and fails fast when required host services are missing', async () => {
    let readCount = 0;
    const events: DshEventLike[] = [userEvent('question 1'), assistantEvent('answer 1')];
    const session: DshSessionLike = {
      id: 'memo-sess',
      seq: events.length,
      async readEvents(from = 0, to?: number) {
        readCount += 1;
        return events.slice(from, to);
      },
    };
    const ctx = fakeContext({
      sessions: { get: (id: string) => (id === 'memo-sess' ? session : undefined) },
    });
    const first = await buildDshMainConversationSnapshot(ctx, { ownerId: 'dsh-memo-sess' });
    const second = await buildDshMainConversationSnapshot(ctx, { ownerId: 'dsh-memo-sess' });
    expect(first?.digest).toBeDefined();
    expect(second).toBe(first);
    expect(readCount).toBe(1);

    const { apply } = await import('../src/index.js');
    expect(() => apply({})).toThrow(/requires DSH host context services/i);
  });
});

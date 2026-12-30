import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  isHarnessExecutionError,
  resolveExplicitInvocation,
} from '@hagency/harness-core';
import {
  probeAcpTarget,
  runAcpFixedTask,
  serializeAcpMcpServers,
} from '../src/index.js';

const tempDirs: string[] = [];
let bundledSdkDir: string | undefined;
let fastSdkUrl = new URL(
  '../node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js',
  import.meta.url,
).href;

beforeAll(() => {
  try {
    const req = createRequire(new URL('../../../package.json', import.meta.url));
    const { buildSync } = req('esbuild') as {
      buildSync(opts: Record<string, unknown>): void;
    };
    bundledSdkDir = mkdtempSync(join(tmpdir(), 'acp-fixed-sdk-'));
    const outFile = join(bundledSdkDir, 'acp.mjs');
    buildSync({
      entryPoints: [
        fileURLToPath(
          new URL('../node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js', import.meta.url),
        ),
      ],
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node20',
      outfile: outFile,
    });
    fastSdkUrl = pathToFileURL(outFile).href;
  } catch {
    // Fallback to direct node_modules URL
  }
});

afterAll(() => {
  if (bundledSdkDir) {
    rmSync(bundledSdkDir, { recursive: true, force: true });
    bundledSdkDir = undefined;
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeMockHermeticAcpAgent(dir: string): {
  readonly scriptPath: string;
  readonly stateFile: string;
} {
  const scriptPath = join(dir, 'hermetic-acp-peer.mjs');
  const stateFile = join(dir, 'peer-state.json');
  writeFileSync(
    scriptPath,
    `import { readFileSync, writeFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from ${JSON.stringify(fastSdkUrl)};

const stateFile = ${JSON.stringify(stateFile)};
const behavior = process.env.MOCK_BEHAVIOR || 'normal';
const secretLeak = process.env.SECRET_API_KEY || 'no-secret';

let mode = 'build';
let model = 'deepseek/deepseek-chat';
let effort = 'medium';
const state = {
  newCalls: 0,
  promptCalls: 0,
  closeCalls: 0,
  deleteCalls: 0,
  driftEmitted: false,
  promptStarted: false,
  receivedMcpServers: [],
};
const persist = () => writeFileSync(stateFile, JSON.stringify(state), 'utf8');
persist();

function buildConfigOptions() {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: mode,
      options: [
        { value: 'build', name: 'Build' },
        { value: 'feedgarden', name: 'Feedgarden' },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: [
        { value: 'deepseek/deepseek-chat', name: 'DeepSeek Chat' },
        { value: 'deepseek/deepseek-reasoner', name: 'DeepSeek Reasoner' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: effort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ];
}

let conn;
const app = agent({ name: 'mock-hermetic-acp', version: '2.0.0' })
  .onRequest(methods.agent.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: 'mock-hermetic-acp', version: '2.0.0' },
    agentCapabilities: {
      loadSession: false,
      sessionCapabilities: {
        close: {},
        ...(behavior === 'no_delete_cap' ? {} : { delete: {} }),
      },
    },
    authMethods: [],
  }))
  .onRequest(methods.agent.session.new, async ({ params }) => {
    state.newCalls += 1;
    state.receivedMcpServers = params.mcpServers || [];
    persist();
    return {
      sessionId: 'sess-hermetic-1',
      modes: {
        currentModeId: mode,
        availableModes: [
          { id: 'build', name: 'Build' },
          { id: 'feedgarden', name: 'Feedgarden' },
        ],
      },
      configOptions: buildConfigOptions(),
    };
  })
  .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
    if (params.configId === 'mode') {
      mode = behavior === 'drift_mode_readback' ? 'build' : String(params.value);
    } else if (params.configId === 'model') {
      model = String(params.value);
    } else if (params.configId === 'thought_level') {
      effort = String(params.value);
    }
    if (behavior === 'drift_during_await_ready' && params.configId === 'model') {
      setTimeout(async () => {
        model = 'deepseek/deepseek-chat';
        await conn.client.notify(methods.client.session.update, {
          sessionId: 'sess-hermetic-1',
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: buildConfigOptions(),
          },
        });
        state.driftEmitted = true;
        persist();
      }, 10);
    }
    if (behavior === 'mode_drift_during_await_ready' && params.configId === 'model') {
      setTimeout(async () => {
        mode = 'build';
        await conn.client.notify(methods.client.session.update, {
          sessionId: 'sess-hermetic-1',
          update: {
            sessionUpdate: 'current_mode_update',
            currentModeId: 'build',
          },
        });
        state.driftEmitted = true;
        persist();
      }, 10);
    }
    if (behavior === 'crash_during_await_ready' && params.configId === 'model') {
      setTimeout(() => process.exit(17), 15);
    }
    return { configOptions: buildConfigOptions() };
  })
  .onRequest(methods.agent.session.prompt, async () => {
    state.promptCalls += 1;
    state.promptStarted = true;
    persist();
    if (behavior === 'hang_prompt') {
      await new Promise(() => {});
    }
    if (behavior === 'flood_and_redact') {
      for (let i = 0; i < 140; i++) {
        await conn.client.notify(methods.client.session.update, {
          sessionId: 'sess-hermetic-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-' + i,
            title: 'Header Authorization: Bearer ' + secretLeak,
            status: 'completed',
          },
        });
      }
      await conn.client.notify(methods.client.session.update, {
        sessionId: 'sess-hermetic-1',
        update: {
          sessionUpdate: 'usage_update',
          used: 999,
          size: 4096,
          note: 'secret=' + secretLeak,
        },
      });
    }
    if (behavior === 'fail_after_usage_update') {
      await conn.client.notify(methods.client.session.update, {
        sessionId: 'sess-hermetic-1',
        update: {
          sessionUpdate: 'usage_update',
          used: 2048,
          size: 64000,
          _meta: { note: 'secret=' + secretLeak },
        },
      });
      throw Object.assign(new Error('Rate limit reached'), {
        code: -32000,
        data: { status: 429, retryAt: '2099-01-01T00:00:00.000Z', quotaScope: 'model' },
      });
    }
    await conn.client.notify(methods.client.session.update, {
      sessionId: 'sess-hermetic-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Summarized result ok' },
      },
    });
    if (behavior === 'with_usage') {
      return {
        stopReason: 'end_turn',
        usage: {
          inputTokens: 120,
          outputTokens: 45,
          totalTokens: 165,
          cachedReadTokens: 30,
          thoughtTokens: 10,
        },
      };
    }
    return { stopReason: 'end_turn' };
  })
  .onRequest('session/close', async () => {
    state.closeCalls += 1;
    persist();
    return {};
  })
  .onRequest('session/delete', async () => {
    state.deleteCalls += 1;
    persist();
    return {};
  });

conn = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`,
    'utf8',
  );
  return { scriptPath, stateFile };
}

describe('@hagency/driver-acp shared AcpSessionEngine (probeAcpTarget & runAcpFixedTask)', () => {
  it('validates AcpMcpServerSpec wire serialization and tears down probeAcpTarget with session/delete vs runAcpFixedTask with session/close', async () => {
    expect(() =>
      serializeAcpMcpServers([
        { transport: 'stdio', name: 'rel', command: 'relative/bin' },
      ]),
    ).toThrow(/must be an absolute path/i);

    const wireMcp = serializeAcpMcpServers([
      {
        transport: 'stdio',
        name: 'fg-tools',
        command: process.execPath,
        args: ['--stdio'],
        env: [{ name: 'FG_TOKEN', value: 'tok-1' }],
      },
      {
        transport: 'http',
        name: 'fg-http',
        url: 'http://127.0.0.1:8787/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer x' }],
      },
    ]);
    expect(wireMcp[0]).not.toHaveProperty('type');
    expect(wireMcp[1]).toMatchObject({ type: 'http', url: 'http://127.0.0.1:8787/mcp' });

    const dir = makeTempDir('acp-fixed-probe-');
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    const { scriptPath, stateFile } = writeMockHermeticAcpAgent(dir);

    const inv = await resolveExplicitInvocation({
      command: scriptPath,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: { PATH: process.env.PATH ?? '' },
        allowKeys: [],
      },
    });

    const probed = await probeAcpTarget({
      invocation: inv,
      cwd: ws,
      expectedAgentName: 'mock-hermetic-acp',
      selection: {
        mode: 'feedgarden',
        model: 'deepseek/deepseek-reasoner',
        thoughtLevel: 'high',
      },
      deadlineAtMs: Date.now() + 15_000,
    });
    expect(probed.mode).toBe('feedgarden');
    expect(probed.modelRawValue).toBe('deepseek/deepseek-reasoner');
    expect(probed.thoughtLevel).toBe('high');
    expect(probed.capabilities.deleteSession).toBe(true);

    const afterProbeState = JSON.parse(
      (await import('node:fs')).readFileSync(stateFile, 'utf8'),
    ) as { deleteCalls: number; closeCalls: number; promptCalls: number };
    expect(afterProbeState.deleteCalls).toBe(1);
    expect(afterProbeState.promptCalls).toBe(0);

    // Now runAcpFixedTask with PromptResponse.usage -> verifies tokenUsage & session/close teardown
    const invWithUsage = await resolveExplicitInvocation({
      command: scriptPath,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: { PATH: process.env.PATH ?? '' },
        allowKeys: [],
        explicitEnv: { MOCK_BEHAVIOR: 'with_usage' },
      },
    });
    const taskRes = await runAcpFixedTask({
      invocation: invWithUsage,
      cwd: ws,
      expectedAgentName: 'mock-hermetic-acp',
      selection: {
        mode: 'feedgarden',
        model: 'deepseek/deepseek-reasoner',
      },
      mcpServers: [
        {
          transport: 'stdio',
          name: 'fg-tools',
          command: process.execPath,
          args: ['-e', '0'],
        },
      ],
      prompt: 'Summarize feed items',
      deadlineAtMs: Date.now() + 15_000,
    });
    expect(taskRes.stopReason).toBe('end_turn');
    expect(taskRes.finalText).toBe('Summarized result ok');
    expect(taskRes.tokenUsage).toEqual({
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165,
      cachedReadTokens: 30,
      thoughtTokens: 10,
    });

    const afterTaskState = JSON.parse(
      (await import('node:fs')).readFileSync(stateFile, 'utf8'),
    ) as { closeCalls: number; promptCalls: number; receivedMcpServers: unknown[] };
    expect(afterTaskState.promptCalls).toBe(1);
    expect(afterTaskState.closeCalls).toBe(1);
    expect(afterTaskState.receivedMcpServers).toHaveLength(1);
  });

  it('aborts with 0 prompts sent when awaitReady rejects fixed-tool guard marker or when config_option_update drifts during awaitReady', async () => {
    const dir = makeTempDir('acp-fixed-guard-');
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    const { scriptPath, stateFile } = writeMockHermeticAcpAgent(dir);

    // Case 1: awaitReady detects exposed native tool ('bash') or missing guardVerified -> 0 prompts sent
    const invNormal = await resolveExplicitInvocation({
      command: scriptPath,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: { PATH: process.env.PATH ?? '' },
        allowKeys: [],
      },
    });
    let caughtGuardErr: unknown;
    try {
      await runAcpFixedTask({
        invocation: invNormal,
        cwd: ws,
        selection: { mode: 'feedgarden', model: 'deepseek/deepseek-reasoner' },
        prompt: 'MUST NOT BE SENT',
        deadlineAtMs: Date.now() + 15_000,
        awaitReady: async () => {
          const observedTools = ['bash', 'feedgarden_input', 'feedgarden_result'];
          if (
            JSON.stringify(observedTools.sort()) !==
            JSON.stringify(['feedgarden_input', 'feedgarden_result'])
          ) {
            throw new Error('Tool guard drift: unexpected tool "bash" exposed');
          }
        },
      });
    } catch (e) {
      caughtGuardErr = e;
    }
    expect(isHarnessExecutionError(caughtGuardErr)).toBe(true);
    if (isHarnessExecutionError(caughtGuardErr)) {
      expect(caughtGuardErr.stage).toBe('await_ready');
      expect(caughtGuardErr.dispatchState).toBe('not_sent');
    }
    const stateAfterGuardFail = JSON.parse(
      (await import('node:fs')).readFileSync(stateFile, 'utf8'),
    ) as { promptCalls: number };
    expect(stateAfterGuardFail.promptCalls).toBe(0);

    // Case 2: Peer drifts model via config_option_update while awaitReady is waiting -> 0 prompts sent!
    const waitForPeerState = async (
      predicate: (s: Record<string, unknown>) => boolean,
    ): Promise<void> => {
      const { readFileSync } = await import('node:fs');
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        try {
          const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
          if (predicate(parsed)) return;
        } catch {}
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('Timed out waiting for mock peer state condition');
    };

    const invDrift = await resolveExplicitInvocation({
      command: scriptPath,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: { PATH: process.env.PATH ?? '' },
        allowKeys: [],
        explicitEnv: { MOCK_BEHAVIOR: 'drift_during_await_ready' },
      },
    });
    let caughtDriftErr: unknown;
    try {
      await runAcpFixedTask({
        invocation: invDrift,
        cwd: ws,
        selection: { mode: 'feedgarden', model: 'deepseek/deepseek-reasoner' },
        prompt: 'MUST NOT BE SENT AFTER DRIFT',
        deadlineAtMs: Date.now() + 15_000,
        awaitReady: async () => {
          await waitForPeerState((s) => s.driftEmitted === true);
          await new Promise((r) => setTimeout(r, 15));
        },
      });
    } catch (e) {
      caughtDriftErr = e;
    }
    expect(isHarnessExecutionError(caughtDriftErr)).toBe(true);
    if (isHarnessExecutionError(caughtDriftErr)) {
      expect(caughtDriftErr.stage).toBe('verify_selection');
      expect(caughtDriftErr.dispatchState).toBe('not_sent');
    }
    const stateAfterDriftFail = JSON.parse(
      (await import('node:fs')).readFileSync(stateFile, 'utf8'),
    ) as { promptCalls: number };
    expect(stateAfterDriftFail.promptCalls).toBe(0);

    // Case 3: Peer drifts mode via top-level current_mode_update during awaitReady -> 0 prompts sent!
    const invModeDrift = await resolveExplicitInvocation({
      command: scriptPath,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: { PATH: process.env.PATH ?? '' },
        allowKeys: [],
        explicitEnv: { MOCK_BEHAVIOR: 'mode_drift_during_await_ready' },
      },
    });
    await expect(
      runAcpFixedTask({
        invocation: invModeDrift,
        cwd: ws,
        selection: { mode: 'feedgarden', model: 'deepseek/deepseek-reasoner' },
        prompt: 'MUST NOT BE SENT AFTER MODE DRIFT',
        deadlineAtMs: Date.now() + 15_000,
        awaitReady: async () => {
          await waitForPeerState((s) => s.driftEmitted === true);
          await new Promise((r) => setTimeout(r, 15));
        },
      }),
    ).rejects.toMatchObject({
      name: 'HarnessExecutionError',
      stage: 'verify_selection',
      dispatchState: 'not_sent',
    });
    const stateAfterModeDrift = JSON.parse(
      (await import('node:fs')).readFileSync(stateFile, 'utf8'),
    ) as { promptCalls: number };
    expect(stateAfterModeDrift.promptCalls).toBe(0);

    // Case 4: Immediate mode readback mismatch (drift_mode_readback) & fallback close when no_delete_cap
    const invReadbackMismatch = await resolveExplicitInvocation({
      command: scriptPath,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: { PATH: process.env.PATH ?? '' },
        allowKeys: [],
        explicitEnv: { MOCK_BEHAVIOR: 'drift_mode_readback' },
      },
    });
    await expect(
      probeAcpTarget({
        invocation: invReadbackMismatch,
        cwd: ws,
        selection: { mode: 'feedgarden', model: 'deepseek/deepseek-chat' },
        deadlineAtMs: Date.now() + 15_000,
      }),
    ).rejects.toMatchObject({
      name: 'HarnessExecutionError',
      dispatchState: 'not_sent',
    });

    const invNoDelete = await resolveExplicitInvocation({
      command: scriptPath,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: { PATH: process.env.PATH ?? '' },
        allowKeys: [],
        explicitEnv: { MOCK_BEHAVIOR: 'no_delete_cap' },
      },
    });
    const probedNoDelete = await probeAcpTarget({
      invocation: invNoDelete,
      cwd: ws,
      selection: { mode: 'feedgarden', model: 'deepseek/deepseek-chat' },
      deadlineAtMs: Date.now() + 15_000,
    });
    expect(probedNoDelete.capabilities.deleteSession).toBe(false);
    expect(probedNoDelete.capabilities.closeSession).toBe(true);

    // Case 5: Child crash and deadline expiry interrupt an unresponsive awaitReady callback as await_ready/not_sent
    const invCrashDuringWait = await resolveExplicitInvocation({
      command: scriptPath,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: { PATH: process.env.PATH ?? '' },
        allowKeys: [],
        explicitEnv: { MOCK_BEHAVIOR: 'crash_during_await_ready' },
      },
    });
    await expect(
      runAcpFixedTask({
        invocation: invCrashDuringWait,
        cwd: ws,
        selection: { mode: 'feedgarden', model: 'deepseek/deepseek-reasoner' },
        prompt: 'NEVER REACHED',
        deadlineAtMs: Date.now() + 15_000,
        awaitReady: async () => {
          // Deliberately ignore signal to prove engine races child exit
          await new Promise<void>(() => {});
        },
      }),
    ).rejects.toMatchObject({
      name: 'HarnessExecutionError',
      stage: 'await_ready',
      dispatchState: 'not_sent',
    });

    let enteredAwaitReady = false;
    await expect(
      runAcpFixedTask({
        invocation: invNormal,
        cwd: ws,
        selection: { mode: 'feedgarden', model: 'deepseek/deepseek-reasoner' },
        prompt: 'NEVER REACHED ON TIMEOUT',
        deadlineAtMs: Date.now() + 800,
        awaitReady: async () => {
          enteredAwaitReady = true;
          // Deliberately ignore signal to prove engine races deadline timer
          await new Promise<void>(() => {});
        },
      }),
    ).rejects.toMatchObject({
      name: 'HarnessExecutionError',
      stage: 'await_ready',
      dispatchState: 'not_sent',
      timedOut: true,
    });
    expect(enteredAwaitReady).toBe(true);
  });

  it('caps and pre-redacts notification audit entries, leaves missing PromptResponse.usage undefined, and rethrows signal.reason verbatim', async () => {
    const dir = makeTempDir('acp-fixed-audit-');
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    const { scriptPath } = writeMockHermeticAcpAgent(dir);

    const secretToken = 'sk-secret-audit-token-778899';
    const invFlood = await resolveExplicitInvocation({
      command: scriptPath,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: {
          PATH: process.env.PATH ?? '',
          SECRET_API_KEY: secretToken,
        },
        allowKeys: ['SECRET_API_KEY'],
        secretAllowKeys: ['SECRET_API_KEY'],
        explicitEnv: { MOCK_BEHAVIOR: 'flood_and_redact' },
      },
    });

    const floodRes = await runAcpFixedTask({
      invocation: invFlood,
      cwd: ws,
      selection: { model: 'deepseek/deepseek-chat' },
      prompt: 'Run audit check',
      deadlineAtMs: Date.now() + 15_000,
    });

    // Missing PromptResponse.usage stays undefined even though usage_update was emitted!
    expect(floodRes.tokenUsage).toBeUndefined();
    expect(floodRes.notifications.events).toHaveLength(128);
    expect(floodRes.notifications.omitted.events).toBe(12);
    expect(floodRes.notifications.usageUpdates).toHaveLength(1);
    expect(JSON.stringify(floodRes.notifications)).not.toContain(secretToken);
    expect(JSON.stringify(floodRes.notifications)).toContain('[redacted]');

    // Failed prompt after usage_update preserves redacted usageUpdates on HarnessExecutionError
    const invFailAfterUsage = await resolveExplicitInvocation({
      command: scriptPath,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: {
          PATH: process.env.PATH ?? '',
          SECRET_API_KEY: secretToken,
        },
        allowKeys: ['SECRET_API_KEY'],
        secretAllowKeys: ['SECRET_API_KEY'],
        explicitEnv: { MOCK_BEHAVIOR: 'fail_after_usage_update' },
      },
    });
    let caughtUsageFail: unknown;
    try {
      await runAcpFixedTask({
        invocation: invFailAfterUsage,
        cwd: ws,
        selection: { model: 'deepseek/deepseek-chat' },
        prompt: 'Fail after usage_update',
        deadlineAtMs: Date.now() + 15_000,
      });
    } catch (e) {
      caughtUsageFail = e;
    }
    expect(isHarnessExecutionError(caughtUsageFail)).toBe(true);
    if (isHarnessExecutionError(caughtUsageFail)) {
      expect(caughtUsageFail.stage).toBe('prompt');
      expect(caughtUsageFail.usageUpdates).toHaveLength(1);
      expect(caughtUsageFail.usageUpdates?.[0]).toMatchObject({
        sessionUpdate: 'usage_update',
        used: 2048,
        size: 64000,
      });
      expect(JSON.stringify(caughtUsageFail.usageUpdates)).not.toContain(secretToken);
      expect(JSON.stringify(caughtUsageFail.usageUpdates)).toContain('[redacted]');
    }

    // External AbortSignal rethrows signal.reason reference verbatim
    const invHang = await resolveExplicitInvocation({
      command: scriptPath,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: { PATH: process.env.PATH ?? '' },
        allowKeys: [],
        explicitEnv: { MOCK_BEHAVIOR: 'hang_prompt' },
      },
    });
    const ac = new AbortController();
    const leaseReason = { code: 'LEASE_CANCELLED', exactRef: true };
    const { readFileSync } = await import('node:fs');
    const { stateFile } = writeMockHermeticAcpAgent(dir);
    void (async () => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as { promptStarted?: boolean };
          if (parsed.promptStarted) {
            ac.abort(leaseReason);
            return;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 10));
      }
      ac.abort(leaseReason);
    })();

    let caughtCancel: unknown;
    try {
      await runAcpFixedTask(
        {
          invocation: invHang,
          cwd: ws,
          selection: { model: 'deepseek/deepseek-chat' },
          prompt: 'Hang until abort',
          deadlineAtMs: Date.now() + 30_000,
        },
        ac.signal,
      );
    } catch (e) {
      caughtCancel = e;
    }
    expect(caughtCancel).toBe(leaseReason);
  });
});

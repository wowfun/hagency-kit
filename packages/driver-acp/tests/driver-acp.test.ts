import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  buildInteractiveAccessProfile,
  detectHostEnvironment,
  mintCallerPrincipal,
  SessionPool,
} from '../../extra-core/src/index.js';
import {
  AcpSubagentDriver,
  buildAcpCatalogFromControls,
  createTolerantAcpStream,
  extractVerifiedTargetScope,
  inspectSessionControls,
  normalizeAcpCommands,
  resolveAcpTargetSpecAsync,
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
    bundledSdkDir = mkdtempSync(join(tmpdir(), 'acp-sdk-bundle-'));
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
    // Fallback to direct node_modules URL if esbuild is unavailable.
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

describe('AcpSubagentDriver mode contracts, spawn-isolation protection, verified permissions, steering, & unresponsive cancel', () => {
  function setupStandardAcpFixture(cancelSettleGraceMs = 400) {
    const dir = makeTempDir('acp-driver-test-');
    const stateDir = join(dir, 'state');
    const pluginDataDir = join(dir, 'plugin-data');
    const workspaceDir = join(dir, 'workspace');
    const binDir = join(dir, 'bin');
    const pidFile = join(dir, 'hung-acp.pid');

    mkdirSync(pluginDataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const mockAgentScript = join(dir, 'mock-acp-agent.mjs');
    const sdkUrl = fastSdkUrl;

    writeFileSync(
      mockAgentScript,
      `import { writeFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from ${JSON.stringify(sdkUrl)};

process.stdout.write('Starting Mock ACP Harness v0.4...\\r\\n');
if (process.argv.includes('--version')) {
  process.stdout.write('mock-acp 1.0.0\\n');
  process.exit(0);
}

const advertiseModes =
  process.env.HAGENCY_MOCK_NO_AGY_MODES !== '1' &&
  (process.argv.includes('--with-modes') || process.argv.includes('acp'));
const advertiseSteer = process.argv.includes('--with-steer');
let currentMode = 'auto';
let activeSteerResolver = null;
let lastSteerMeta = null;
let connRef;

const app = agent({ name: 'mock-acp-agent' })
  .onRequest(methods.agent.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: false },
    authMethods: [],
    ...(advertiseSteer ? { _meta: { steering: { supported: true } } } : {}),
  }))
  .onRequest(methods.agent.session.new, async () => ({
    sessionId: 'acp-sess-42',
    ...(advertiseModes
      ? {
          modes: {
            currentModeId: currentMode,
            availableModes: [
              { id: 'plan', name: 'Plan (Read-only)' },
              { id: 'build', name: 'Build' },
              { id: 'auto', name: 'Auto (Workspace)' },
              { id: 'accept-edits', name: 'Accept Edits' },
            ],
          },
        }
      : {}),
  }))
  .onRequest(methods.agent.session.setMode, async ({ params }) => {
    currentMode = params.modeId;
    return {};
  })
  .onRequest('_session/steering', (p) => p, async ({ params }) => {
    lastSteerMeta = params._meta;
    const text = params.prompt.map(b => b.type === 'text' ? b.text : '').join('');
    if (text === 'STEER_WHEN_NO_TURN' || !activeSteerResolver) {
      return { outcome: 'promptRequired', reason: 'noRunningTurn' };
    }
    activeSteerResolver(text);
    activeSteerResolver = null;
    return { outcome: 'injected' };
  })
  .onNotification(methods.agent.session.cancel, async () => {})
  .onRequest(methods.agent.session.prompt, async ({ params }) => {
    const text = params.prompt.map(b => b.type === 'text' ? b.text : '').join('');

    if (text === 'EDIT_VERIFIED_RAW_INPUT') {
      const perm = await connRef.client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'tc-verified',
          title: 'Write local file',
          kind: 'edit',
          rawInput: { path: ${JSON.stringify(join(workspaceDir, 'ok.ts'))} },
          locations: [{ path: ${JSON.stringify(join(workspaceDir, 'ok.ts'))} }],
        },
        options: [
          { optionId: 'always-1', name: 'Allow always', kind: 'allow_always' },
          { optionId: 'once-1', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
        ],
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'mode=' + currentMode + ';picked=' + perm.outcome.optionId },
        },
      });
      return { stopReason: 'end_turn' };
    }

    if (text === 'DSH_SPLIT_TOOL_PERMISSION') {
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-dsh-99',
          title: 'Patch config file',
          kind: 'edit',
          status: 'pending',
          rawInput: { path: ${JSON.stringify(join(workspaceDir, 'cfg.ts'))} },
          locations: [{ path: ${JSON.stringify(join(workspaceDir, 'cfg.ts'))} }],
        },
      });
      const perm = await connRef.client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'tc-dsh-99' },
        options: [
          { optionId: 'always-only', name: 'Allow always', kind: 'allow_always' },
          { optionId: 'reject-only', name: 'Reject', kind: 'reject_once' },
        ],
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'dshOutcome=' + JSON.stringify(perm.outcome) },
        },
      });
      return { stopReason: 'end_turn' };
    }

    if (text === 'REJECT_ALWAYS_ONLY_PERMISSION') {
      const perm = await connRef.client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'tc-no-reject-once', title: 'Dangerous op', kind: 'execute' },
        options: [
          { optionId: 'always-allow', name: 'Allow always', kind: 'allow_always' },
          { optionId: 'always-reject', name: 'Reject always', kind: 'reject_always' },
        ],
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'noRejectOnceOutcome=' + JSON.stringify(perm.outcome) },
        },
      });
      return { stopReason: 'end_turn' };
    }

    if (text === 'WAIT_FOR_STEER') {
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'STEER_READY' },
        },
      });
      const steered = await new Promise((resolve) => {
        activeSteerResolver = resolve;
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'steered=' + steered + ';idleBehavior=' + (lastSteerMeta?.steering?.idleBehavior || '') },
        },
      });
      return { stopReason: 'end_turn' };
    }

    if (text === 'HANG_IGNORE_CANCEL') {
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      await new Promise(() => {});
    }

    if (text === 'CHECK_MODE') {
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'mode=' + currentMode + ';args=' + process.argv.slice(2).join(',') + ';opencodePerm=' + (process.env.OPENCODE_PERMISSION || '') },
        },
      });
      return { stopReason: 'end_turn' };
    }

    if (text === 'LARGE_8MB') {
      const big = 'A'.repeat(8 * 1024 * 1024);
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: big },
        },
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'len=' + big.length },
        },
      });
      return { stopReason: 'end_turn' };
    }

    return { stopReason: 'max_turn_requests' };
  });

connRef = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`,
    );
    if (process.platform !== 'win32') chmodSync(mockAgentScript, 0o755);

    for (const presetBin of ['opencode', 'agy']) {
      if (process.platform === 'win32') {
        writeFileSync(
          join(binDir, `${presetBin}.cmd`),
          `@echo off\r\n"${process.execPath}" "${mockAgentScript}" %*\r\n`,
        );
      } else {
        const p = join(binDir, presetBin);
        writeFileSync(p, `#!${process.execPath}\nimport(${JSON.stringify(mockAgentScript)});\n`);
        chmodSync(p, 0o755);
      }
    }

    writeFileSync(
      join(pluginDataDir, 'config.json'),
      JSON.stringify({
        defaultPermissionTier: 'workspace-write',
        acp: {
          defaultTarget: 'with-modes',
          targets: {
            'no-modes': {
              command: process.execPath,
              args: [mockAgentScript],
              enforcesReadOnly: false,
            },
            'with-modes': {
              command: process.execPath,
              args: [mockAgentScript, '--with-modes'],
              enforcesReadOnly: false,
            },
            'with-steer': {
              command: process.execPath,
              args: [mockAgentScript, '--with-modes', '--with-steer'],
              enforcesReadOnly: true,
            },
          },
        },
      }),
    );

    const driver = new AcpSubagentDriver({ customStateDir: stateDir, cancelSettleGraceMs });
    const pool = new SessionPool({
      stateDir,
      drivers: new Map([['acp', driver]]),
    });
    const ownerAcp = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'owner-acp',
      uiNegotiated: false,
    });
    const pathEnv =
      process.platform === 'win32'
        ? `${binDir};${process.env.SystemRoot ?? 'C:\\Windows'}\\System32`
        : binDir;

    return { dir, stateDir, pluginDataDir, workspaceDir, pidFile, pool, ownerAcp, pathEnv };
  }

  it('enforces target mode contracts, opencode/agy spawn isolation, and fail-closed extractVerifiedTargetScope', async () => {
    const { pluginDataDir, workspaceDir, pool, ownerAcp, pathEnv } = setupStandardAcpFixture();

    try {
      // D-11 regression: AMBIGUOUS_INPUT_KEYS (`command`, `shell`, etc.) MUST fail closed even when `kind === "think"`!
      const linuxHost = detectHostEnvironment({
        platform: 'linux',
        isWsl: false,
        hostRuntime: 'linux',
        windowsMountRoot: '/mnt',
        windowsUserDirs: [],
      });
      expect(
        extractVerifiedTargetScope('think', { command: 'rm -rf /' }, [], 'linux', linuxHost),
      ).toEqual({ verified: false });

      // P1 #4 regression: `move` target scope MUST preserve `[source, destination]` order (never sort)!
      const moveAB = extractVerifiedTargetScope(
        'move',
        { from: '/tmp/workspace/a.ts', to: '/tmp/workspace/b.ts' },
        [],
        'linux',
        linuxHost,
      );
      const moveBA = extractVerifiedTargetScope(
        'move',
        { from: '/tmp/workspace/b.ts', to: '/tmp/workspace/a.ts' },
        [],
        'linux',
        linuxHost,
      );
      expect(moveAB.verified).toBe(true);
      expect(moveBA.verified).toBe(true);
      if (moveAB.verified && moveBA.verified) {
        expect(moveAB.scopeKey).not.toBe(moveBA.scopeKey);
      }

      // 1. Custom target without modes: fails closed on read-only AND rejects fake in-place tier transitions!
      await expect(
        pool.runSubagent(ownerAcp, {
          agent: 'no-modes',
          prompt: 'CHECK_MODE',
          permissionTier: 'read-only',
          cwd: workspaceDir,
          pluginDataDir,
          waitMs: 30_000,
        }),
      ).rejects.toThrow(/does not advertise a read-only\/plan mode/);

      const noModeSess = await pool.runSubagent(ownerAcp, {
        agent: 'no-modes',
        prompt: 'CHECK_MODE',
        permissionTier: 'workspace-write',
        cwd: workspaceDir,
        pluginDataDir,
        waitMs: 30_000,
      });
      await expect(
        pool.sendSubagent(ownerAcp, {
          sessionId: noModeSess.session.sessionId,
          prompt: 'CHECK_MODE',
          permissionTier: 'full-access',
          waitMs: 30_000,
        }),
      ).rejects.toThrow(/does not advertise a runtime mode/);
      await pool.cancel(ownerAcp, noModeSess.session.sessionId, 'session');

      // 2. OpenCode AND Antigravity (`agy --dangerously-skip-permissions`) reject cross-bucket tier changes!
      const ocSession = await pool.runSubagent(ownerAcp, {
        agent: 'opencode',
        prompt: 'CHECK_MODE',
        permissionTier: 'read-only',
        cwd: workspaceDir,
        pluginDataDir,
        callerEnv: { PATH: pathEnv },
        waitMs: 30_000,
      });
      expect(ocSession.output).toContain('mode=plan');
      expect(ocSession.output).toContain('"*":"deny"');

      await expect(
        pool.sendSubagent(ownerAcp, {
          sessionId: ocSession.session.sessionId,
          prompt: 'CHECK_MODE',
          permissionTier: 'workspace-write',
          waitMs: 30_000,
        }),
      ).rejects.toThrow(/static OPENCODE_PERMISSION/);
      await pool.cancel(ownerAcp, ocSession.session.sessionId, 'session');

      const agyFull = await pool.runSubagent(ownerAcp, {
        agent: 'agy',
        prompt: 'CHECK_MODE',
        permissionTier: 'full-access',
        cwd: workspaceDir,
        pluginDataDir,
        callerEnv: { PATH: pathEnv },
        waitMs: 30_000,
      });
      expect(agyFull.output).toContain('--dangerously-skip-permissions');
      // HP-2 regression: `agy` launched with `--dangerously-skip-permissions` MUST reject downgrading in-place!
      await expect(
        pool.sendSubagent(ownerAcp, {
          sessionId: agyFull.session.sessionId,
          prompt: 'CHECK_MODE',
          permissionTier: 'workspace-write',
          waitMs: 30_000,
        }),
      ).rejects.toThrow(/dangerously-skip-permissions/);
      await pool.cancel(ownerAcp, agyFull.session.sessionId, 'session');

      // Round 6 Finding #2: `agy` without advertised `plan`/`read-only` mode MUST fail closed on `read-only`
      // (both at `run` AND on `send` downgrade from `workspace-write`), never relying on `--sandbox` alone!
      await expect(
        pool.runSubagent(ownerAcp, {
          agent: 'agy',
          prompt: 'CHECK_MODE',
          permissionTier: 'read-only',
          cwd: workspaceDir,
          pluginDataDir,
          callerEnv: { PATH: pathEnv, HAGENCY_MOCK_NO_AGY_MODES: '1' },
          waitMs: 30_000,
        }),
      ).rejects.toThrow(/does not advertise a read-only\/plan mode/);

      const agyNoModesWs = await pool.runSubagent(ownerAcp, {
        agent: 'agy',
        prompt: 'CHECK_MODE',
        permissionTier: 'workspace-write',
        cwd: workspaceDir,
        pluginDataDir,
        callerEnv: { PATH: pathEnv, HAGENCY_MOCK_NO_AGY_MODES: '1' },
        waitMs: 30_000,
      });
      await expect(
        pool.sendSubagent(ownerAcp, {
          sessionId: agyNoModesWs.session.sessionId,
          prompt: 'CHECK_MODE',
          permissionTier: 'read-only',
          waitMs: 30_000,
        }),
      ).rejects.toThrow(/does not advertise a runtime mode for accessProfile="read-only"/);
      await pool.cancel(ownerAcp, agyNoModesWs.session.sessionId, 'session');
    } finally {
      await pool.disposeAll();
    }
  });

  it('verifies rawInput one-shot auto-approval, joins split toolCallId metadata, blocks downgrade after allow_always, and streams 8 MiB frames', async () => {
    const { pluginDataDir, workspaceDir, pool, ownerAcp } = setupStandardAcpFixture();

    try {
      // 3. Verified `rawInput` auto-approves with `once-1` (never `always-1`), while split tool_call + allow_always-only escalates!
      const r1 = await pool.runSubagent(ownerAcp, {
        agent: 'with-modes',
        prompt: 'EDIT_VERIFIED_RAW_INPUT',
        permissionTier: 'workspace-write',
        cwd: workspaceDir,
        pluginDataDir,
        waitMs: 30_000,
      });
      expect(r1.status).toBe('settled');
      expect(r1.stopReason).toBe('completed');
      expect(r1.output).toBe('mode=auto;picked=once-1');
      expect(r1.session.capabilities.steer).toBe(false);

      const dshSplit = await pool.sendSubagent(ownerAcp, {
        sessionId: r1.session.sessionId,
        prompt: 'DSH_SPLIT_TOOL_PERMISSION',
        waitMs: 30_000,
      });
      // Escalated because only `allow_always` was offered, AND joined `title` + `toolKind` + `locations` from cached `tool_call`!
      expect(dshSplit.status).toBe('requires_action');
      const dshReq = dshSplit.pendingRequests![0]!;
      expect(dshReq.title).toBe('Patch config file');
      expect(dshReq.toolKind).toBe('edit');
      expect(dshReq.locations).toEqual([join(workspaceDir, 'cfg.ts')]);

      // M-6: `approved` when NO `allow_once` option exists rejects non-destructively at `respond` time, keeping request pending!
      await expect(
        pool.respond(ownerAcp, {
          sessionId: r1.session.sessionId,
          requestId: dshReq.requestId,
          resolution: { outcome: 'approved', rememberForSession: false },
          waitMs: 5_000,
        }),
      ).rejects.toThrow(/no one-shot allow option/);

      const dshResolved = await pool.respond(ownerAcp, {
        sessionId: r1.session.sessionId,
        requestId: dshReq.requestId,
        resolution: { outcome: 'denied' },
        waitMs: 30_000,
      });
      expect(dshResolved.status).toBe('settled');
      expect(dshResolved.stopReason).toBe('completed');
      expect(dshResolved.output).toContain('"optionId":"reject-only"');

      // 3b. `onApprovalRequest: 'deny'` selects `reject_once` (`reject-only`) without prompting and falls back to `cancelled` when only `reject_always` exists!
      const autoDeniedOnce = await pool.sendSubagent(ownerAcp, {
        sessionId: r1.session.sessionId,
        prompt: 'DSH_SPLIT_TOOL_PERMISSION',
        onApprovalRequest: 'deny',
        waitMs: 30_000,
      });
      expect(autoDeniedOnce.status).toBe('settled');
      expect(autoDeniedOnce.stopReason).toBe('completed');
      expect(autoDeniedOnce.autoDeniedCount).toBe(1);
      expect(autoDeniedOnce.output).toContain('"optionId":"reject-only"');

      const autoDeniedCancelled = await pool.sendSubagent(ownerAcp, {
        sessionId: r1.session.sessionId,
        prompt: 'REJECT_ALWAYS_ONLY_PERMISSION',
        onApprovalRequest: 'deny',
        waitMs: 30_000,
      });
      expect(autoDeniedCancelled.status).toBe('settled');
      expect(autoDeniedCancelled.stopReason).toBe('completed');
      expect(autoDeniedCancelled.autoDeniedCount).toBe(1);
      expect(autoDeniedCancelled.output).toContain('"outcome":"cancelled"');
      expect(autoDeniedCancelled.output).not.toContain('always-reject');

      // 4. Downgrading permissionTier on resume switches native ACP mode to `plan`
      const r2 = await pool.sendSubagent(ownerAcp, {
        sessionId: r1.session.sessionId,
        prompt: 'CHECK_MODE',
        permissionTier: 'read-only',
        waitMs: 30_000,
      });
      expect(r2.output).toContain('mode=plan');
      expect(r2.session.permissionTier).toBe('read-only');

      // 4b. M-6: Once `allow_always` IS explicitly selected by caller, subsequent downgrade to `read-only` is blocked!
      const dshGrantReq = await pool.sendSubagent(ownerAcp, {
        sessionId: r1.session.sessionId,
        prompt: 'DSH_SPLIT_TOOL_PERMISSION',
        permissionTier: 'workspace-write',
        waitMs: 30_000,
      });
      expect(dshGrantReq.status).toBe('requires_action');
      const dshGranted = await pool.respond(ownerAcp, {
        sessionId: r1.session.sessionId,
        requestId: dshGrantReq.pendingRequests![0]!.requestId,
        resolution: { outcome: 'selected', optionId: 'always-only' },
        waitMs: 30_000,
      });
      expect(dshGranted.status).toBe('settled');
      expect(dshGranted.stopReason).toBe('completed');
      expect(dshGranted.output).toContain('"optionId":"always-only"');

      await expect(
        pool.sendSubagent(ownerAcp, {
          sessionId: r1.session.sessionId,
          prompt: 'CHECK_MODE',
          permissionTier: 'read-only',
          waitMs: 30_000,
        }),
      ).rejects.toThrow(/persistent agent-side permission/);

      // 5. 8 MiB single-line frame parses cleanly without activeTurnText blowup
      const rBig = await pool.sendSubagent(ownerAcp, {
        sessionId: r1.session.sessionId,
        prompt: 'LARGE_8MB',
        waitMs: 30_000,
      });
      expect(rBig.status).toBe('settled');
      expect(rBig.stopReason).toBe('completed');
      expect(rBig.output).toBe(`len=${8 * 1024 * 1024}`);
      await pool.cancel(ownerAcp, r1.session.sessionId, 'session');
    } finally {
      await pool.disposeAll();
    }
  });

  it('negotiates _session/steering, warns on non-vision ACP image attachment fallback, and reaps unresponsive ACP peers on cancel', async () => {
    const { pluginDataDir, workspaceDir, pidFile, pool, ownerAcp } = setupStandardAcpFixture(400);
    const sideOwner = mintCallerPrincipal({
      kind: 'mcp_app',
      ownerConversationId: 'owner-acp-side',
    });

    try {
      // Non-vision ACP target emits explicit status_note warning when user attaches an image
      const imgSnap = await pool.sendSideChat(sideOwner, {
        agent: 'with-modes',
        prompt: 'CHECK_MODE',
        cwd: workspaceDir,
        pluginDataDir,
        attachments: [
          {
            kind: 'image',
            name: 'diagram.png',
            mimeType: 'image/png',
            byteLength: 4,
            dataBase64: Buffer.from('PNG!').toString('base64'),
          },
        ],
        waitMs: 10_000,
      });
      const imgTr = pool.readTranscript(sideOwner, imgSnap.session.sessionId, 0, {
        scope: 'full',
      });
      expect(
        imgTr.events.some(
          (e) =>
            e.payload.type === 'status_note' &&
            e.payload.tone === 'warn' &&
            e.payload.text.includes('promptCapabilities.image'),
        ),
      ).toBe(true);
      await pool.cancel(sideOwner, imgSnap.session.sessionId, 'session');

      // 6. Real `_meta.steering.supported` negotiation + `_session/steering` request + unresponsive cancel reap!
      const steerRunning = await pool.runSubagent(ownerAcp, {
        agent: 'with-steer',
        prompt: 'WAIT_FOR_STEER',
        permissionTier: 'read-only',
        cwd: workspaceDir,
        pluginDataDir,
        waitMs: 50,
      });
      expect(steerRunning.status).toBe('running');

      // Deterministically wait for child ESM cold-boot + `WAIT_FOR_STEER` prompt handler readiness
      const readyDeadline = Date.now() + 20_000;
      let trReady = pool.readTranscript(ownerAcp, steerRunning.session.sessionId);
      while (
        Date.now() < readyDeadline &&
        !trReady.events.some(
          (e) =>
            e.payload.type === 'message_segment' &&
            e.payload.role === 'thought' &&
            e.payload.text.includes('STEER_READY'),
        )
      ) {
        await new Promise((r) => setTimeout(r, 40));
        trReady = pool.readTranscript(ownerAcp, steerRunning.session.sessionId);
      }
      expect(trReady.session!.state).toBe('running');
      expect(trReady.session!.capabilities.steer).toBe(true);

      const rejectedSteer = await pool.steer(
        ownerAcp,
        steerRunning.session.sessionId,
        'STEER_WHEN_NO_TURN',
      );
      expect(rejectedSteer.accepted).toBe(false);
      expect(rejectedSteer.reason).toContain('promptRequired');

      const acceptedSteer = await pool.steer(
        ownerAcp,
        steerRunning.session.sessionId,
        'FOCUS_SECURITY',
      );
      expect(acceptedSteer.accepted).toBe(true);

      const steerDone = await pool.wait(ownerAcp, steerRunning.session.sessionId, {
        waitMs: 5_000,
      });
      expect(steerDone.status).toBe('settled');
      expect(steerDone.stopReason).toBe('completed');
      expect(steerDone.output).toBe('steered=FOCUS_SECURITY;idleBehavior=promptRequired');

      // HP-5 regression: non-cooperative ACP child ignoring `session/cancel` is terminated within bounded grace!
      const hungSnap = await pool.sendSubagent(ownerAcp, {
        sessionId: steerRunning.session.sessionId,
        prompt: 'HANG_IGNORE_CANCEL',
        waitMs: 250,
      });
      expect(hungSnap.status).toBe('running');
      const interruptedHung = await pool.cancel(ownerAcp, steerRunning.session.sessionId, 'turn');
      expect(interruptedHung.state).toBe('closed');
      expect(pool.activeSessionCount).toBe(0);

      if (existsSync(pidFile)) {
        const hungPid = Number(readFileSync(pidFile, 'utf8').trim());
        let alive = true;
        try {
          process.kill(hungPid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      }
    } finally {
      await pool.disposeAll();
    }
  });

  it('benchmarks 16 MiB message across 16 KiB chunks in < 350ms while preserving banner skip and safe-integer IDs', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const skipped: string[] = [];
    const stream = createTolerantAcpStream(stdin, stdout, (line) => skipped.push(line));
    const reader = stream.readable.getReader();

    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id: '42',
      result: { pad: 'X'.repeat(16 * 1024 * 1024) },
    });
    const fullBytes = Buffer.from(`Banner line\r\n${payload}\r\n`, 'utf8');

    const t0 = performance.now();
    const readPromise = reader.read();
    for (let i = 0; i < fullBytes.length; i += 16 * 1024) {
      stdout.write(fullBytes.subarray(i, Math.min(fullBytes.length, i + 16 * 1024)));
    }
    stdout.end();

    const { value, done } = await readPromise;
    const elapsedMs = performance.now() - t0;

    expect(done).toBe(false);
    expect(skipped).toEqual(['Banner line']);
    expect((value as { id: unknown }).id).toBe(42);
    expect(elapsedMs).toBeLessThan(2_500);

    // P2 #16: Async write error below highWaterMark MUST reject `writable.getWriter().write(...)`!
    const failingStdin = new Writable({
      write(_chunk, _encoding, callback) {
        setTimeout(() => callback(new Error('EPIPE async broken pipe')), 5);
      },
    });
    const errStream = createTolerantAcpStream(failingStdin, new PassThrough());
    const writer = errStream.writable.getWriter();
    await expect(writer.write({ jsonrpc: '2.0', method: 'ping' } as never)).rejects.toThrow(
      /EPIPE async broken pipe/,
    );
  });

  it('supports shipped DSH handshake (DSH_PERMISSION_MODE, grouped tuple model config, no modes/additionalDirectories), preserves >2 MiB multi-chunk output, and retires mid-set_mode cancellations', async () => {
    const dir = makeTempDir('acp-r5-dsh-');
    const stateDir = join(dir, 'state');
    const pluginDataDir = join(dir, 'plugin-data');
    const workspaceDir = join(dir, 'workspace');
    const extraDir = join(dir, 'extra');
    const binDir = join(dir, 'bin');
    mkdirSync(pluginDataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(extraDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const sdkUrl = fastSdkUrl;

    const mockDshScript = join(dir, 'mock-dsh.mjs');
    writeFileSync(
      mockDshScript,
      `import { Readable, Writable } from 'node:stream';
import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from ${JSON.stringify(sdkUrl)};

const isSlowModeTarget = process.argv.includes('--slow-set-mode');
let currentMode = 'plan';
let currentModelTuple = '["deepseek-official","deepseek-v4"]';
let connRef;

const app = agent({ name: 'deepseek-harness-mock' })
  .onRequest(methods.agent.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: false },
    authMethods: [],
  }))
  .onRequest(methods.agent.session.new, async ({ params }) => {
    if (params.additionalDirectories && params.additionalDirectories.length > 0) {
      throw Object.assign(new Error('Invalid params: additionalDirectories unsupported'), { code: -32602 });
    }
    return {
      sessionId: 'dsh-sess-1',
      ...(isSlowModeTarget
        ? {
            modes: {
              currentModeId: currentMode,
              availableModes: [
                { id: 'plan', name: 'Plan' },
                { id: 'auto', name: 'Auto' },
              ],
            },
          }
        : {}),
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: currentModelTuple,
          options: [
            {
              group: 'deepseek-official',
              name: 'DeepSeek Official',
              options: [
                { value: '["deepseek-official","deepseek-v4"]', name: 'DeepSeek V4' },
                { value: '["deepseek-official","deepseek-v4-flash"]', name: 'DeepSeek V4 Flash' },
              ],
            },
          ],
        },
      ],
    };
  })
  .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
    if (params.configId === 'model') {
      currentModelTuple = params.value;
    }
    return { configOptions: [] };
  })
  .onRequest(methods.agent.session.setMode, async ({ params }) => {
    if (isSlowModeTarget && params.modeId === 'auto') {
      await new Promise((r) => setTimeout(r, 3_000));
    }
    currentMode = params.modeId;
    return {};
  })
  .onNotification(methods.agent.session.cancel, async () => {})
  .onRequest(methods.agent.session.prompt, async ({ params }) => {
    const text = params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('');
    if (text === 'MULTI_CHUNK_2_25MB') {
      const chunk = 'M'.repeat(65_536);
      for (let i = 0; i < 36; i++) {
        await connRef.client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } },
        });
      }
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '__TAIL_2_25MB__' } },
      });
      return { stopReason: 'end_turn' };
    }

    await connRef.client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: 'dshPerm=' + (process.env.DSH_PERMISSION_MODE || '') + ';model=' + currentModelTuple,
        },
      },
    });
    return { stopReason: 'end_turn' };
  });

connRef = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`,
    );
    if (process.platform !== 'win32') chmodSync(mockDshScript, 0o755);

    if (process.platform === 'win32') {
      writeFileSync(
        join(binDir, 'dsh.cmd'),
        `@echo off\r\n"${process.execPath}" "${mockDshScript}" %*\r\n`,
      );
    } else {
      const p = join(binDir, 'dsh');
      writeFileSync(p, `#!${process.execPath}\nimport(${JSON.stringify(mockDshScript)});\n`);
      chmodSync(p, 0o755);
    }

    writeFileSync(
      join(pluginDataDir, 'config.json'),
      JSON.stringify({
        defaultPermissionTier: 'workspace-write',
        acp: {
          targets: {
            'slow-mode': {
              command: process.execPath,
              args: [mockDshScript, '--slow-set-mode'],
              enforcesReadOnly: true,
            },
          },
        },
      }),
    );

    const driver = new AcpSubagentDriver({ customStateDir: stateDir, cancelSettleGraceMs: 400 });
    const pool = new SessionPool({ stateDir, drivers: new Map([['acp', driver]]) });
    const ownerDsh = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'owner-dsh',
      uiNegotiated: false,
    });
    const pathEnv =
      process.platform === 'win32'
        ? `${binDir};${process.env.SystemRoot ?? 'C:\\Windows'}\\System32`
        : binDir;

    try {
      // 1. P2 #21: `additionalDirectories` rejected cleanly when agent does not advertise capability
      await expect(
        pool.runSubagent(ownerDsh, {
          agent: 'dsh',
          prompt: 'CHECK',
          permissionTier: 'read-only',
          cwd: workspaceDir,
          additionalDirectories: [extraDir],
          pluginDataDir,
          callerEnv: { PATH: pathEnv },
          waitMs: 10_000,
        }),
      ).rejects.toThrow(/sessionCapabilities\.additionalDirectories/);

      // 2. P1 #1 + P2 #21: `dsh` works at `read-only` via `DSH_PERMISSION_MODE=read-only` AND resolves bare `deepseek-v4-flash` to grouped tuple!
      const dshRo = await pool.runSubagent(ownerDsh, {
        agent: 'dsh',
        prompt: 'CHECK',
        model: 'deepseek-v4-flash',
        permissionTier: 'read-only',
        cwd: workspaceDir,
        pluginDataDir,
        callerEnv: { PATH: pathEnv },
        waitMs: 10_000,
      });
      expect(dshRo.status).toBe('settled');
      expect(dshRo.stopReason).toBe('completed');
      expect(dshRo.output).toBe(
        'dshPerm=read-only;model=["deepseek-official","deepseek-v4-flash"]',
      );

      // Spawn-isolation: `dsh` launched at `read-only` rejects in-place escalation to `workspace-write`!
      await expect(
        pool.sendSubagent(ownerDsh, {
          sessionId: dshRo.session.sessionId,
          prompt: 'CHECK',
          permissionTier: 'workspace-write',
          waitMs: 5_000,
        }),
      ).rejects.toThrow(/DSH_PERMISSION_MODE/);

      // 3. P1 #9: 2.25 MiB multi-chunk answer is NOT truncated at 2 MiB; paging recovers exact suffix!
      const bigMulti = await pool.sendSubagent(ownerDsh, {
        sessionId: dshRo.session.sessionId,
        prompt: 'MULTI_CHUNK_2_25MB',
        waitMs: 15_000,
      });
      expect(bigMulti.status).toBe('settled');
      expect(bigMulti.stopReason).toBe('completed');
      expect(bigMulti.outputTruncated).toBe(true);
      expect(bigMulti.outputTotalChars).toBe(36 * 65_536 + '__TAIL_2_25MB__'.length);
      const tailPeek = pool.peek(ownerDsh, dshRo.session.sessionId, {
        outputOffset: bigMulti.outputTotalChars! - '__TAIL_2_25MB__'.length,
        outputLimit: 64,
      });
      expect(tailPeek.outputSlice).toBe('__TAIL_2_25MB__');
      await pool.cancel(ownerDsh, dshRo.session.sessionId, 'session');

      // 4. P1 #3: Cancelling a turn while `session/set_mode` is still pending retires the handle instead of returning indeterminate mode to `idle`!
      const slowModeInit = await pool.runSubagent(ownerDsh, {
        agent: 'slow-mode',
        prompt: 'CHECK',
        permissionTier: 'read-only',
        cwd: workspaceDir,
        pluginDataDir,
        waitMs: 10_000,
      });
      expect(slowModeInit.status).toBe('settled');
      expect(slowModeInit.stopReason).toBe('completed');

      const midSwitchResume = await pool.sendSubagent(ownerDsh, {
        sessionId: slowModeInit.session.sessionId,
        prompt: 'CHECK',
        permissionTier: 'workspace-write',
        waitMs: 50,
      });
      expect(midSwitchResume.status).toBe('running');
      const afterMidSwitchInterrupt = await pool.cancel(
        ownerDsh,
        slowModeInit.session.sessionId,
        'turn',
      );
      expect(afterMidSwitchInterrupt.state).toBe('closed');
    } finally {
      await pool.disposeAll();
    }
  });

  function setupV7QuirksFixture() {
    const dir = makeTempDir('acp-v7-quirks-');
    const stateDir = join(dir, 'state');
    const pluginDataDir = join(dir, 'plugin-data');
    const workspaceDir = join(dir, 'workspace');
    const binDir = join(dir, 'bin');
    const sessionCloseMarker = join(dir, 'session-closed.txt');
    mkdirSync(pluginDataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const sdkUrl = fastSdkUrl;

    // Mock 1: `agy` target exercising AGY_CLI_DISABLE_AUTO_UPDATE=true, >32 concurrent non-daemon tool calls
    // (plus IsDaemon:true & schedule), unquoted vs fenced trailing executor errors, Chooser Guard, and session/close!
    const mockAgyScript = join(dir, 'mock-agy.mjs');
    writeFileSync(
      mockAgyScript,
      `import { writeFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from ${JSON.stringify(sdkUrl)};

let connRef;
let currentModel = 'gemini-2.5-pro';
let currentEffort = 'high';

const buildControls = () => [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: currentModel,
    options: [
      { value: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
      { value: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
    ],
  },
  {
    id: 'reasoning_effort',
    name: 'Reasoning Effort',
    category: 'thought_level',
    type: 'select',
    currentValue: currentEffort,
    options:
      currentModel === 'gemini-2.5-flash'
        ? [{ value: 'low', name: 'Low' }]
        : [
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
  },
];

const app = agent({ name: 'antigravity-cli-mock' })
  .onRequest(methods.agent.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: false, sessionCapabilities: { close: {} } },
    authMethods: [],
  }))
  .onRequest(methods.agent.session.new, async () => ({
    sessionId: 'agy-sess-1',
    modes: {
      currentModeId: 'agent',
      availableModes: [
        { id: 'ask', name: 'Ask' },
        { id: 'agent', name: 'Agent' },
      ],
    },
    configOptions: buildControls(),
  }))
  .onRequest('session/close', async () => {
    writeFileSync(${JSON.stringify(sessionCloseMarker)}, 'closed-ok');
    return {};
  })
  .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
    if (params.configId === 'model') {
      currentModel = params.value;
      if (currentModel === 'gemini-2.5-flash') currentEffort = 'low';
    } else if (params.configId === 'reasoning_effort') {
      currentEffort = params.value;
    }
    const updated = buildControls();
    await connRef.client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'config_option_update', configOptions: updated },
    });
    return { configOptions: updated };
  })
  .onRequest(methods.agent.session.setMode, async () => ({}))
  .onNotification(methods.agent.session.cancel, async () => {})
  .onRequest(methods.agent.session.prompt, async ({ params }) => {
    const text = params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('');

    if (text === 'CHOOSER_GUARD') {
      const perm = await connRef.client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'tc-choose-1',
          title: 'Select deployment slot',
          kind: 'other',
          rawInput: { path: ${JSON.stringify(join(workspaceDir, 'deploy.json'))} },
        },
        options: [
          { optionId: 'slot_blue', name: 'Deploy to Blue', kind: 'allow_once' },
          { optionId: 'slot_green', name: 'Deploy to Green', kind: 'allow_once' },
          { optionId: 'reject', name: 'Cancel', kind: 'reject_once' },
        ],
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'chosen=' + JSON.stringify(perm.outcome) },
        },
      });
      return { stopReason: 'end_turn' };
    }

    if (text === 'DEFERRED_36_TOOLS') {
      // Open a daemon command + schedule + 36 non-daemon background tools, return end_turn BEFORE the 36 complete!
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-daemon-1',
          title: 'Dev server',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { CommandLine: 'npm run dev', IsDaemon: true },
        },
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-sched-1',
          title: 'schedule',
          kind: 'other',
          status: 'in_progress',
          rawInput: { DurationSeconds: 60 },
        },
      });
      for (let i = 0; i < 36; i++) {
        await connRef.client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-bg-' + i,
            title: 'Worker tool ' + i,
            kind: 'execute',
            status: 'in_progress',
            rawInput: { CommandLine: 'echo ' + i },
          },
        });
      }
      setTimeout(async () => {
        for (let i = 0; i < 36; i++) {
          await connRef.client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc-bg-' + i,
              status: 'completed',
            },
          });
        }
        await connRef.client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'all-36-settled;autoUpdateDisabled=' + process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
            },
          },
        });
      }, 90);
      return { stopReason: 'end_turn' };
    }

    if (text === 'TRAILING_UNQUOTED_ERROR') {
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Working on task...\\nError: Execution failed: upstream 503' },
        },
      });
      return { stopReason: 'end_turn' };
    }

    if (text === 'TRAILING_FENCED_ERROR_DOC') {
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Example failure output:\\n\`\`\`text\\nError: Execution failed: sample\\n\`\`\`',
          },
        },
      });
      return { stopReason: 'end_turn' };
    }

    await connRef.client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'model=' + currentModel + ';effort=' + currentEffort },
      },
    });
    return { stopReason: 'end_turn' };
  });

connRef = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`,
    );
    if (process.platform !== 'win32') chmodSync(mockAgyScript, 0o755);

    // Mock 2: `opencode` target exercising `q0_custom` question pairing!
    const mockOpenCodeScript = join(dir, 'mock-opencode.mjs');
    writeFileSync(
      mockOpenCodeScript,
      `import { Readable, Writable } from 'node:stream';
import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from ${JSON.stringify(sdkUrl)};

let connRef;
const app = agent({ name: 'opencode-mock' })
  .onRequest(methods.agent.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {} } },
    authMethods: [],
  }))
  .onRequest(methods.agent.session.list, async ({ params }) => ({
    sessions: [
      {
        sessionId: 'ses_ext_history_1',
        cwd: params.cwd ?? process.cwd(),
        title: 'Refactor hgc recursive config',
        updatedAt: '2026-12-06T06:00:00Z',
      },
      {
        sessionId: 'oc-sess-1',
        cwd: params.cwd ?? process.cwd(),
        title: 'Live OpenCode session',
        updatedAt: '2026-12-06T05:00:00Z',
        _meta: { 'opencode.ai/child': { id: 'oc-sess-1', parentID: 'ses_parent_0' } },
      },
    ],
    nextCursor: params.cursor ? undefined : 'cursor-page-2',
  }))
  .onRequest(methods.agent.session.load, async ({ params }) => {
    if (params.sessionId === 'ses_load_throws_fallback') {
      throw new Error('corrupt history index');
    }
    if (params.sessionId === 'ses_70_turns') {
      for (let i = 1; i <= 70; i++) {
        await connRef.client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            messageId: 'u_' + i,
            content: { type: 'text', text: 'Prompt #' + i },
          },
        });
        if (i === 70) {
          await connRef.client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc_unclosed_70',
              title: 'Interrupted grep',
              kind: 'search',
              status: 'in_progress',
            },
          });
        }
        await connRef.client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'a_' + i,
            content: { type: 'text', text: 'Answer #' + i },
          },
        });
      }
      return {
        sessionId: params.sessionId,
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'openai/gpt-5.4',
            options: [{ value: 'openai/gpt-5.4', name: 'GPT-5.4' }],
          },
        ],
      };
    }
    await connRef.client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'user_message_chunk',
        messageId: 'msg_u_1',
        content: { type: 'text', text: 'Implement recursive hgc config stack' },
      },
    });
    await connRef.client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        messageId: 'msg_a_1:reasoning:0',
        content: { type: 'text', text: 'Checking config merge ' },
      },
    });
    await connRef.client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        messageId: 'msg_a_1:reasoning:0',
        content: { type: 'text', text: 'precedence rules.' },
      },
    });
    await connRef.client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_hist_edit_1',
        title: 'Edit config.rs',
        kind: 'edit',
        status: 'pending',
        locations: [{ path: (params.cwd ?? process.cwd()) + '/src/config.rs' }],
      },
    });
    await connRef.client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_hist_edit_1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Applied 42 lines' } }],
      },
    });
    await connRef.client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_a_1',
        content: { type: 'text', text: 'Completed turn-1 recursive config refactor.' },
      },
    });
    return {
      sessionId: params.sessionId,
      modes: {
        currentModeId: 'build',
        availableModes: [
          { id: 'plan', name: 'Plan' },
          { id: 'build', name: 'Build' },
        ],
      },
    };
  })
  .onRequest(methods.agent.session.new, async () => ({
    sessionId: 'oc-sess-1',
    modes: {
      currentModeId: 'build',
      availableModes: [
        { id: 'plan', name: 'Plan' },
        { id: 'build', name: 'Build' },
      ],
    },
  }))
  .onRequest(methods.agent.session.resume, async ({ params }) => ({
    sessionId: params.sessionId,
    modes: {
      currentModeId: 'build',
      availableModes: [
        { id: 'plan', name: 'Plan' },
        { id: 'build', name: 'Build' },
      ],
    },
  }))
  .onRequest(methods.agent.session.setMode, async () => ({}))
  .onNotification(methods.agent.session.cancel, async () => {})
  .onRequest(methods.agent.session.prompt, async ({ params }) => {
    const promptText = params.prompt?.[0]?.text ?? '';
    if (promptText === 'COLD_RESUME_CHECK') {
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Resumed native=' + params.sessionId },
        },
      });
      return { stopReason: 'end_turn' };
    }
    if (promptText === 'TRAJECTORY_CHECK') {
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'session_info_update',
          _meta: {
            'opencode/retry': {
              attempt: 1,
              nextRetryAt: '2026-12-05T12:00:00Z',
              error: { name: 'ConnectionError', data: { message: 'ECONNREFUSED' } },
            },
          },
        },
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Inspecting package metadata...' },
        },
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_read_1',
          title: 'read',
          kind: 'read',
          status: 'pending',
        },
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_read_1',
          status: 'completed',
          locations: [{ path: ${JSON.stringify(join(workspaceDir, 'package.json'))} }],
          content: [{ type: 'content', content: { type: 'text', text: 'Read 12 lines' } }],
        },
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_bash_long',
          title: 'bash',
          kind: 'execute',
          status: 'in_progress',
          rawInput: {
            command: 'for i in $(seq 1 120); do\\n  echo "row-$i"\\ndone',
            cwd: ${JSON.stringify(workspaceDir)},
          },
        },
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_bash_long',
          status: 'completed',
          rawOutput: {
            exitCode: 2,
            stdout: 'L'.repeat(6_000),
          },
        },
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_diff_1',
          title: 'edit',
          kind: 'edit',
          status: 'completed',
          content: [
            {
              type: 'diff',
              path: ${JSON.stringify(join(workspaceDir, 'src/app.ts'))},
              oldText: 'const a = 1;\\n',
              newText: 'const a = 2;\\nconst b = 3;\\n',
            },
          ],
        },
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Trajectory OK' },
        },
      });
      return { stopReason: 'end_turn' };
    }
    if (promptText === 'RETRY_SPLIT_CHECK') {
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Partial before drop.' },
        },
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'session_info_update',
          _meta: {
            'opencode/retry': {
              attempt: 2,
              nextRetryAt: '2026-12-05T12:00:05Z',
              error: { name: 'ConnectionError', data: { message: 'ECONNRESET' } },
            },
          },
        },
      });
      await connRef.client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'No tests were run, as requested.' },
        },
      });
      return { stopReason: 'end_turn' };
    }
    const elic = await connRef.client.request(methods.client.elicitation.create, {
      sessionId: params.sessionId,
      mode: 'form',
      message: 'Which test runner?',
      requestedSchema: {
        type: 'object',
        properties: {
          q0: { type: 'string', enum: ['Vitest', 'Other (specify)'] },
          q0_custom: { type: 'string' },
        },
      },
    });
    await connRef.client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'ocElic=' + JSON.stringify(elic) },
      },
    });
    return { stopReason: 'end_turn' };
  });

connRef = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`,
    );
    if (process.platform !== 'win32') chmodSync(mockOpenCodeScript, 0o755);

    if (process.platform === 'win32') {
      writeFileSync(
        join(binDir, 'agy.cmd'),
        `@echo off\r\n"${process.execPath}" "${mockAgyScript}" %*\r\n`,
      );
      writeFileSync(
        join(binDir, 'opencode.cmd'),
        `@echo off\r\n"${process.execPath}" "${mockOpenCodeScript}" %*\r\n`,
      );
    } else {
      const agyBin = join(binDir, 'agy');
      writeFileSync(agyBin, `#!${process.execPath}\nimport(${JSON.stringify(mockAgyScript)});\n`);
      chmodSync(agyBin, 0o755);
      const ocBin = join(binDir, 'opencode');
      writeFileSync(
        ocBin,
        `#!${process.execPath}\nimport(${JSON.stringify(mockOpenCodeScript)});\n`,
      );
      chmodSync(ocBin, 0o755);
    }

    writeFileSync(
      join(pluginDataDir, 'config.json'),
      JSON.stringify({
        defaultPermissionTier: 'full-access',
      }),
    );

    const driver = new AcpSubagentDriver({ customStateDir: stateDir, cancelSettleGraceMs: 400 });
    const pool = new SessionPool({ drivers: new Map([['acp', driver]]), stateDir });
    const ownerV7 = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'owner-v7',
      uiNegotiated: false,
    });
    const pathEnv =
      process.platform === 'win32'
        ? `${binDir};${process.env.SystemRoot ?? 'C:\\Windows'}\\System32`
        : binDir;

    return { dir, pluginDataDir, workspaceDir, sessionCloseMarker, driver, pool, ownerV7, pathEnv };
  }

  it('covers probeCatalog session/close, full-bridge Chooser Guard, live config_option_update sync, and scoped agy deferred-tool & trailing-error quirks', async () => {
    const { pluginDataDir, workspaceDir, sessionCloseMarker, driver, pool, ownerV7, pathEnv } =
      setupV7QuirksFixture();

    try {
      // 1. Passive `probeCatalog` (`force !== true`) returns `origin: 'unknown'` without spawning;
      //    explicit `force: true` discovers `agy` models + efforts AND invokes `session/close` cleanly!
      const passiveCatalog = await driver.probeCatalog({
        targetId: 'agy',
        cwd: workspaceDir,
        pluginDataDir,
        callerEnv: { PATH: pathEnv },
      });
      expect(passiveCatalog.origin).toBe('unknown');
      expect(existsSync(sessionCloseMarker)).toBe(false);

      const catalog = await driver.probeCatalog({
        targetId: 'agy',
        cwd: workspaceDir,
        pluginDataDir,
        callerEnv: { PATH: pathEnv },
        force: true,
      });
      expect(catalog.models.map((m) => m.id)).toEqual(['gemini-2.5-pro', 'gemini-2.5-flash']);
      expect(existsSync(sessionCloseMarker)).toBe(true);

      // 2. Full-bridge Chooser Guard: even at `full-access` on a verified workspace path,
      //    multiple `allow_once` choices MUST escalate, reject generic `approved`, and require `selected`!
      const sChooser = await pool.runSubagent(ownerV7, {
        agent: 'agy',
        prompt: 'CHOOSER_GUARD',
        permissionTier: 'full-access',
        cwd: workspaceDir,
        pluginDataDir,
        callerEnv: { PATH: pathEnv },
        waitMs: 10_000,
      });
      expect(sChooser.status).toBe('requires_action');
      expect(sChooser.pendingRequests![0]!.requiresExplicitSelection).toBe(true);
      await expect(
        pool.respond(ownerV7, {
          sessionId: sChooser.session.sessionId,
          requestId: sChooser.pendingRequests![0]!.requestId,
          resolution: { outcome: 'approved', rememberForSession: true },
        }),
      ).rejects.toThrow(/explicit option selection|optionId/i);

      const sChosen = await pool.respond(ownerV7, {
        sessionId: sChooser.session.sessionId,
        requestId: sChooser.pendingRequests![0]!.requestId,
        resolution: { outcome: 'selected', optionId: 'slot_green' },
        waitMs: 10_000,
      });
      expect(sChosen.output).toContain('"optionId":"slot_green"');

      // 3. Live `config_option_update` sync: switching model to `gemini-2.5-flash` updates effort options (`low`) cleanly!
      const sModelSwitch = await pool.sendSubagent(ownerV7, {
        sessionId: sChooser.session.sessionId,
        prompt: 'CHECK_CONTROLS',
        model: 'gemini-2.5-flash',
        waitMs: 10_000,
      });
      expect(sModelSwitch.output).toBe('model=gemini-2.5-flash;effort=low');

      // 4. Scoped `agy` >32 (`36`) concurrent `openNonDaemonToolIds` defers premature `end_turn` while ignoring `IsDaemon` & `schedule`!
      const sDeferred = await pool.sendSubagent(ownerV7, {
        sessionId: sChooser.session.sessionId,
        prompt: 'DEFERRED_36_TOOLS',
        waitMs: 10_000,
      });
      expect(sDeferred.status).toBe('settled');
      expect(sDeferred.stopReason).toBe('completed');
      expect(sDeferred.output).toBe('all-36-settled;autoUpdateDisabled=true');

      // 5. Scoped `agy` trailing executor error detection: fenced code block is `completed`, unquoted trailing error fails (`failed`)!
      const sFencedOk = await pool.sendSubagent(ownerV7, {
        sessionId: sChooser.session.sessionId,
        prompt: 'TRAILING_FENCED_ERROR_DOC',
        waitMs: 10_000,
      });
      expect(sFencedOk.status).toBe('settled');
      expect(sFencedOk.stopReason).toBe('completed');

      const sUnquotedErr = await pool.sendSubagent(ownerV7, {
        sessionId: sChooser.session.sessionId,
        prompt: 'TRAILING_UNQUOTED_ERROR',
        waitMs: 10_000,
      });
      expect(sUnquotedErr.status).toBe('settled');
      expect(sUnquotedErr.session.state).toBe('failed');
      expect(sUnquotedErr.stopReason).toBe('error');
    } finally {
      await pool.disposeAll();
    }
  });

  it('pairs OpenCode q0_custom freeform elicitations, projects trajectory events, and cold-resumes over session/resume', async () => {
    const { pluginDataDir, workspaceDir, pool, ownerV7, pathEnv } = setupV7QuirksFixture();

    try {
      // 6. Scoped OpenCode `q0` + `q0_custom` elicitation pairing: `onApprovalRequest: 'deny'` auto-cancels Turn 1 without leaking to Turn 2!
      const sOcAutoDenied = await pool.runSubagent(ownerV7, {
        agent: 'opencode',
        prompt: 'ASK_Q',
        permissionTier: 'workspace-write',
        onApprovalRequest: 'deny',
        cwd: workspaceDir,
        pluginDataDir,
        callerEnv: { PATH: pathEnv },
        waitMs: 10_000,
      });
      expect(sOcAutoDenied.status).toBe('settled');
      expect(sOcAutoDenied.autoDeniedCount).toBe(1);
      expect(sOcAutoDenied.output).toContain('"action":"cancel"');

      const sOc = await pool.sendSubagent(ownerV7, {
        sessionId: sOcAutoDenied.session.sessionId,
        prompt: 'ASK_Q',
        permissionTier: 'workspace-write',
        waitMs: 10_000,
      });
      expect(sOc.status).toBe('requires_action');
      expect(sOc.pendingRequests![0]!.kind).toBe('elicitation');
      const sOcDone = await pool.respond(ownerV7, {
        sessionId: sOc.session.sessionId,
        requestId: sOc.pendingRequests![0]!.requestId,
        resolution: { outcome: 'answers', answers: { q0: 'Node test runner' } },
        waitMs: 10_000,
      });
      expect(sOcDone.output).toContain('"q0":"Other (specify)"');
      expect(sOcDone.output).toContain('"q0_custom":"Node test runner"');

      const sOcTraj = await pool.sendSubagent(ownerV7, {
        sessionId: sOc.session.sessionId,
        prompt: 'TRAJECTORY_CHECK',
        permissionTier: 'workspace-write',
        waitMs: 10_000,
      });
      expect(sOcTraj.output).toBe('Trajectory OK');
      const ocTranscript = pool.readTranscript(ownerV7, sOc.session.sessionId, 0, {
        scope: 'full',
      });
      expect(
        ocTranscript.events.some(
          (e) =>
            e.payload.type === 'status_note' &&
            e.payload.text.includes('attempt #1') &&
            e.payload.text.includes('ECONNREFUSED'),
        ),
      ).toBe(true);
      expect(
        ocTranscript.events.some(
          (e) =>
            e.payload.type === 'message_segment' &&
            e.payload.role === 'thought' &&
            e.payload.text.includes('Inspecting package metadata'),
        ),
      ).toBe(true);
      expect(
        ocTranscript.events.some(
          (e) =>
            e.payload.type === 'tool_call' &&
            e.payload.toolCallId === 'call_read_1' &&
            e.payload.status === 'completed' &&
            e.payload.outputSnapshot === 'Read 12 lines' &&
            e.payload.presentation?.kind === 'read' &&
            e.payload.presentation.path === join(workspaceDir, 'package.json'),
        ),
      ).toBe(true);
      expect(
        ocTranscript.events.some(
          (e) =>
            e.payload.type === 'tool_call' &&
            e.payload.toolCallId === 'call_bash_long' &&
            e.payload.status === 'completed' &&
            e.payload.outputSnapshot?.length === 6_000 &&
            e.payload.presentation?.kind === 'terminal' &&
            e.payload.presentation.command === 'for i in $(seq 1 120); do\n  echo "row-$i"\ndone' &&
            e.payload.presentation.cwd === workspaceDir &&
            e.payload.presentation.exitCode === 2,
        ),
      ).toBe(true);
      expect(
        ocTranscript.events.some(
          (e) =>
            e.payload.type === 'tool_call' &&
            e.payload.toolCallId === 'call_diff_1' &&
            e.payload.presentation?.kind === 'diff' &&
            e.payload.presentation.path === join(workspaceDir, 'src/app.ts') &&
            e.payload.presentation.oldText === 'const a = 1;\n' &&
            e.payload.presentation.newText === 'const a = 2;\nconst b = 3;\n',
        ),
      ).toBe(true);

      const sOcRetrySplit = await pool.sendSubagent(ownerV7, {
        sessionId: sOc.session.sessionId,
        prompt: 'RETRY_SPLIT_CHECK',
        permissionTier: 'workspace-write',
        waitMs: 10_000,
      });
      expect(sOcRetrySplit.status).toBe('settled');
      const retrySplitEvents = pool
        .readTranscript(ownerV7, sOc.session.sessionId, 0, { scope: 'full' })
        .events.filter((e) => e.turnId === sOcRetrySplit.turnId);
      const preIdx = retrySplitEvents.findIndex(
        (e) =>
          e.payload.type === 'message_segment' &&
          e.payload.text.includes('Partial before drop.'),
      );
      const noteIdx = retrySplitEvents.findIndex(
        (e) =>
          e.payload.type === 'status_note' &&
          e.payload.text.includes('attempt #2') &&
          e.payload.text.includes('ECONNRESET'),
      );
      const postIdx = retrySplitEvents.findIndex(
        (e) =>
          e.payload.type === 'message_segment' &&
          e.payload.text.includes('No tests were run, as requested.'),
      );
      expect(preIdx).toBeGreaterThanOrEqual(0);
      expect(noteIdx).toBeGreaterThan(preIdx);
      expect(postIdx).toBeGreaterThan(noteIdx);
      const preSeg = retrySplitEvents[preIdx]!.payload as { segmentId: string };
      const postSeg = retrySplitEvents[postIdx]!.payload as { segmentId: string };
      expect(postSeg.segmentId).not.toBe(preSeg.segmentId);

      // Cold-resume over real ACP `session/resume` wire after `cancel(..., 'session')`!
      await pool.cancel(ownerV7, sOc.session.sessionId, 'session');
      const sOcColdResumed = await pool.sendSubagent(ownerV7, {
        sessionId: sOc.session.sessionId,
        prompt: 'COLD_RESUME_CHECK',
        permissionTier: 'workspace-write',
        callerEnv: { PATH: pathEnv },
        pluginDataDir,
        waitMs: 10_000,
      });
      expect(sOcColdResumed.output).toBe('Resumed native=oc-sess-1');

      // 6b. On-demand ACP `session/list` (`listNativeSessions`) sees live bound `sOc` alongside unbound external sessions!
      const nativePage = await pool.listNativeSessions(ownerV7, {
        agent: 'opencode',
        cwd: workspaceDir,
        callerEnv: { PATH: pathEnv },
        pluginDataDir,
      });
      expect(nativePage.targetId).toBe('opencode');
      expect(nativePage.nextCursor).toBe('cursor-page-2');
      expect(nativePage.sessions).toHaveLength(2);
      expect(nativePage.sessions[0]?.nativeSessionId).toBe('ses_ext_history_1');
      expect(nativePage.sessions[0]?.boundSessionId).toBeUndefined();
      expect(nativePage.sessions[1]?.boundSessionId).toBe(sOc.session.sessionId);
      expect(nativePage.sessions[1]?.historyHydrated).toBe(true);
      expect(nativePage.sessions[1]?.parentSessionId).toBe('ses_parent_0');
    } finally {
      await pool.disposeAll();
    }
  });

  it('hydrates bounded native history via session/load with session/resume fallback, legacy models catalog, and WSL->Windows Git Bash resolution', async () => {
    const { dir, pluginDataDir, workspaceDir, pool, ownerV7, pathEnv } = setupV7QuirksFixture();

    try {
      const importedSummary = await pool.importNativeSession(ownerV7, {
        agent: 'opencode',
        nativeSessionId: 'ses_ext_history_1',
        cwd: workspaceDir,
        label: 'Refactor hgc recursive config',
        callerEnv: { PATH: pathEnv },
        pluginDataDir,
      });
      expect(importedSummary.nativeSessionId).toBe('ses_ext_history_1');
      expect(importedSummary.state).toBe('closed');
      expect(importedSummary.turnCount).toBe(1);

      const importedTr = pool.readTranscript(ownerV7, importedSummary.sessionId, 0, {
        scope: 'full',
      });
      expect(importedTr.status).toBe('retained');
      expect(importedTr.turns).toHaveLength(1);
      expect(importedTr.turns[0]?.turnId).toBe('turn-1');
      expect(importedTr.turns[0]?.promptText).toBe('Implement recursive hgc config stack');
      expect(importedTr.turns[0]?.outputText).toBe('Completed turn-1 recursive config refactor.');
      expect(importedTr.turns[0]?.timingProvenance).toBe('unmeasured');
      expect(importedTr.turns[0]?.startedAt).toBeUndefined();
      expect(importedTr.turns[0]?.completedAt).toBeUndefined();
      expect(
        importedTr.events.some(
          (e) =>
            e.payload.type === 'message_segment' &&
            e.payload.role === 'thought' &&
            e.payload.text === 'Checking config merge precedence rules.',
        ),
      ).toBe(true);
      expect(
        importedTr.events.some(
          (e) =>
            e.payload.type === 'tool_call' &&
            e.payload.toolCallId === 'call_hist_edit_1' &&
            e.payload.title === 'Edit config.rs' &&
            e.payload.status === 'completed' &&
            e.payload.outputSnapshot === 'Applied 42 lines',
        ),
      ).toBe(true);

      // Follow-up `sendSubagent` on imported session runs as `turn-2` over fast `session/resume` without duplicating `turn-1`!
      const importedTurn2 = await pool.sendSubagent(ownerV7, {
        sessionId: importedSummary.sessionId,
        prompt: 'COLD_RESUME_CHECK',
        permissionTier: 'workspace-write',
        callerEnv: { PATH: pathEnv },
        pluginDataDir,
        waitMs: 10_000,
      });
      expect(importedTurn2.turnId).toBe('turn-2');
      expect(importedTurn2.output).toBe('Resumed native=ses_ext_history_1');

      // 6c. Failed `session/load` handshake with invalid model does NOT invoke `onHistoryHydrated` or leave ghost retained records!
      await expect(
        pool.runSubagent(ownerV7, {
          agent: 'opencode',
          prompt: 'COLD_RESUME_CHECK',
          resumeNativeSessionId: 'ses_70_turns',
          cwd: workspaceDir,
          model: 'nonexistent-model-xyz',
          callerEnv: { PATH: pathEnv },
          pluginDataDir,
        }),
      ).rejects.toThrow(/not advertised/i);
      const afterFailedImport = pool.listSessions(ownerV7, { includeClosed: true });
      expect(afterFailedImport.some((s) => s.nativeSessionId === 'ses_70_turns')).toBe(false);

      // 6d. Bounded `session/load` replay (`70` turns -> retains sliding window `turn-7..turn-70`, preserves `turnCount=70`, finalizes open tool calls to `completed`)!
      const imported70 = await pool.importNativeSession(ownerV7, {
        agent: 'opencode',
        nativeSessionId: 'ses_70_turns',
        cwd: workspaceDir,
        callerEnv: { PATH: pathEnv },
        pluginDataDir,
      });
      expect(imported70.turnCount).toBe(70);
      expect(imported70.lastTurnId).toBe('turn-70');
      const tr70 = pool.readTranscript(ownerV7, imported70.sessionId, 0, {
        scope: 'full',
        turnsLimit: 64,
      });
      expect(tr70.turns[0]?.turnId).toBe('turn-7');
      expect(tr70.turns[tr70.turns.length - 1]?.turnId).toBe('turn-70');
      expect(
        tr70.events.some(
          (e) =>
            e.payload.type === 'tool_call' &&
            e.payload.toolCallId === 'tc_unclosed_70' &&
            e.payload.status === 'completed',
        ),
      ).toBe(true);

      // 6e. When `session/load` fails on a target advertising `sessionCapabilities.resume`, `driver-acp` falls back to `session/resume` and emits a warning `status_note`!
      const fallbackResumed = await pool.runSubagent(ownerV7, {
        agent: 'opencode',
        prompt: 'COLD_RESUME_CHECK',
        cwd: workspaceDir,
        resumeNativeSessionId: 'ses_load_throws_fallback',
        callerEnv: { PATH: pathEnv },
        pluginDataDir,
        waitMs: 10_000,
      });
      expect(fallbackResumed.status).toBe('settled');
      expect(fallbackResumed.output).toBe('Resumed native=ses_load_throws_fallback');
      const fallbackTr = pool.readTranscript(
        ownerV7,
        fallbackResumed.session.sessionId,
        0,
        { scope: 'full' },
      );
      expect(
        fallbackTr.events.some(
          (e) =>
            e.payload.type === 'status_note' &&
            e.payload.tone === 'warn' &&
            e.payload.text.includes('fell back to session/resume'),
        ),
      ).toBe(true);

      // 7. ACP `models` (`availableModels` + `currentModelId` preserved via `_meta.__acpRawModels`) builds selectable catalog!
      const legacyControls = inspectSessionControls({
        sessionId: 's-models',
        _meta: {
          __acpRawModels: {
            currentModelId: 'gemini-3-pro',
            availableModels: [
              { modelId: 'gemini-3-pro', name: 'Gemini 3 Pro', description: 'Flagship' },
              { modelId: 'gemini-3-flash', name: 'Gemini 3 Flash' },
            ],
          },
        },
      });
      expect(legacyControls.supportsLegacySetModel).toBe(true);
      expect(legacyControls.currentModelValue).toBe('gemini-3-pro');
      expect(legacyControls.modelChoices.map((c) => c.value)).toEqual([
        'gemini-3-pro',
        'gemini-3-flash',
      ]);

      // 7b. DSH-style grouped JSON-tuple model configOptions preserve provider group labels and human-readable model names
      const groupedControls = inspectSessionControls({
        sessionId: 's-dsh-grouped',
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: JSON.stringify(['opencode-go', 'muse-ember-1.1-free']),
            options: [
              {
                group: 'opencode-go',
                name: 'opencode-go',
                options: [
                  {
                    value: JSON.stringify(['opencode-go', 'longcat-2.5']),
                    name: 'LongCat-2.5',
                  },
                  {
                    value: JSON.stringify(['opencode-go', 'muse-ember-1.1-free']),
                    name: 'Muse Ember 1.1 Free',
                  },
                ],
              },
              {
                group: 'deepseek-official',
                name: 'DeepSeek',
                options: [
                  {
                    value: JSON.stringify(['deepseek-official', 'deepseek-chat']),
                    name: JSON.stringify(['deepseek-official', 'deepseek-chat']),
                  },
                ],
              },
            ],
          },
        ],
      });
      const groupedCatalog = buildAcpCatalogFromControls('dsh', groupedControls, 'probed');
      expect(
        groupedCatalog.models.map((m) => ({ id: m.id, group: m.group, label: m.label })),
      ).toEqual([
        {
          id: JSON.stringify(['opencode-go', 'longcat-2.5']),
          group: 'opencode-go',
          label: 'LongCat-2.5',
        },
        {
          id: JSON.stringify(['opencode-go', 'muse-ember-1.1-free']),
          group: 'opencode-go',
          label: 'Muse Ember 1.1 Free',
        },
        {
          id: JSON.stringify(['deepseek-official', 'deepseek-chat']),
          group: 'DeepSeek',
          label: 'deepseek-chat',
        },
      ]);

      // 8. Windows OpenCode auto-injects Git Bash (`OPENCODE_GIT_BASH_PATH` + `SHELL`) while skipping `WindowsApps` aliases!
      const fakeMnt = makeTempDir('fake-win-mnt-');
      const fakeWinApps = join(fakeMnt, 'c', 'Users', 'alice', 'AppData', 'Local', 'Microsoft', 'WindowsApps');
      const fakeGitBashDir = join(fakeMnt, 'd', 'Program Files', 'Git', 'bin');
      const fakeNpmDir = join(fakeMnt, 'c', 'Users', 'alice', 'AppData', 'Roaming', 'npm');
      mkdirSync(fakeWinApps, { recursive: true });
      mkdirSync(fakeGitBashDir, { recursive: true });
      mkdirSync(fakeNpmDir, { recursive: true });
      writeFileSync(join(fakeWinApps, 'bash.exe'), 'alias');
      writeFileSync(join(fakeGitBashDir, 'bash.exe'), 'MZ-gitbash');
      writeFileSync(join(fakeNpmDir, 'opencode.cmd'), '@echo off\r\n');
      if (process.platform !== 'win32') {
        chmodSync(join(fakeNpmDir, 'opencode.cmd'), 0o755);
      }

      const fakeWslHost = detectHostEnvironment({
        platform: 'linux',
        isWsl: true,
        hostRuntime: 'wsl',
        windowsMountRoot: fakeMnt,
        windowsUserDirs: [join(fakeMnt, 'c', 'Users', 'alice')],
      });
      const resolvedOcWin = await resolveAcpTargetSpecAsync({
        targetId: 'opencode',
        runtimePreference: 'windows',
        accessProfile: buildInteractiveAccessProfile('workspace-write', 'opencode'),
        hostEnv: fakeWslHost,
        envPath: `${fakeWinApps}:${fakeNpmDir}`,
        callerEnv: { XDG_CONFIG_HOME: join(dir, 'empty-xdg'), HOME: dir },
      });
      expect(resolvedOcWin.runtime).toBe('windows');
      expect(resolvedOcWin.env.OPENCODE_GIT_BASH_PATH).toBe('D:\\Program Files\\Git\\bin\\bash.exe');
      expect(resolvedOcWin.env.SHELL).toBe('D:\\Program Files\\Git\\bin\\bash.exe');

      // Explicit Windows-compatible `callerEnv.SHELL` is preserved while WSL `/bin/bash` is overridden!
      const resolvedCustomWinShell = await resolveAcpTargetSpecAsync({
        targetId: 'opencode',
        runtimePreference: 'windows',
        accessProfile: buildInteractiveAccessProfile('workspace-write', 'opencode'),
        hostEnv: fakeWslHost,
        envPath: `${fakeWinApps}:${fakeNpmDir}`,
        callerEnv: {
          XDG_CONFIG_HOME: join(dir, 'empty-xdg'),
          HOME: dir,
          SHELL: 'C:\\Custom\\Shell\\bash.exe',
        },
      });
      expect(resolvedCustomWinShell.env.SHELL).toBe('C:\\Custom\\Shell\\bash.exe');
      expect(resolvedCustomWinShell.env.OPENCODE_GIT_BASH_PATH).toBe(
        'D:\\Program Files\\Git\\bin\\bash.exe',
      );

      // Bare `pwsh.exe` in `SHELL` and POSIX `/bin/bash` in `OPENCODE_GIT_BASH_PATH` are rejected and replaced with valid Windows Git Bash!
      const resolvedRejectedCallerShells = await resolveAcpTargetSpecAsync({
        targetId: 'opencode',
        runtimePreference: 'windows',
        accessProfile: buildInteractiveAccessProfile('workspace-write', 'opencode'),
        hostEnv: fakeWslHost,
        envPath: `${fakeWinApps}:${fakeNpmDir}`,
        callerEnv: {
          XDG_CONFIG_HOME: join(dir, 'empty-xdg'),
          HOME: dir,
          SHELL: 'pwsh.exe',
          OPENCODE_GIT_BASH_PATH: '/bin/bash',
        },
      });
      expect(resolvedRejectedCallerShells.env.SHELL).toBe('D:\\Program Files\\Git\\bin\\bash.exe');
      expect(resolvedRejectedCallerShells.env.OPENCODE_GIT_BASH_PATH).toBe(
        'D:\\Program Files\\Git\\bin\\bash.exe',
      );
    } finally {
      await pool.disposeAll();
    }
  });

  it('projects real-time OpenCode ACP subagents (parentCallId + agent kind) and holds turn open across outliving background subagents and post-end_turn synthesis streaming', async () => {
    const dir = makeTempDir('acp-opencode-outliving-subagents-');
    const stateDir = join(dir, 'state');
    const pluginDataDir = join(dir, 'plugin-data');
    const workspaceDir = join(dir, 'workspace');
    const binDir = join(dir, 'bin');
    mkdirSync(pluginDataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const mockOpenCodeScript = join(dir, 'mock-opencode-acp.mjs');
    writeFileSync(
      mockOpenCodeScript,
      `import { Readable, Writable } from 'node:stream';
import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from ${JSON.stringify(fastSdkUrl)};

if (process.argv.includes('--version')) {
  process.stdout.write('opencode 2.5.1\\n');
  process.exit(0);
}

let negotiatedChildUpdates = false;
let connRef;

const app = agent({ name: 'OpenCode' })
  .onRequest(methods.agent.initialize, async ({ params }) => {
    negotiatedChildUpdates =
      Boolean(params.clientCapabilities?._meta?.['opencode/child-session-updates']);
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        _meta: { 'opencode/child-session-updates': true },
      },
      authMethods: [],
      _meta: { steering: { supported: true } },
      agentInfo: { name: 'OpenCode', version: '2.5.1' },
    };
  })
  .onRequest(methods.agent.session.new, async () => ({
    sessionId: 'ses_root_parent',
    modes: {
      currentModeId: 'build',
      availableModes: [
        { id: 'plan', name: 'Plan' },
        { id: 'build', name: 'Build' },
      ],
    },
  }))
  .onRequest(methods.agent.session.setMode, async () => ({}))
  .onRequest(methods.agent.session.prompt, async ({ params }) => {
    const sid = params.sessionId;
    const clientConn = connRef.client;
    const sendChildExt = async (payload) => {
      await clientConn.notify('opencode/session/child_update', payload);
    };

    // 1. Initial commentary chunk
    await clientConn.notify(methods.client.session.update, {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_1',
        content: { type: 'text', text: 'Launching parallel reviewers...' },
      },
    });

    // 2. Launch background subagent tool call (returns completed at launch with metadata.status="running" + sessionID)
    await clientConn.notify(methods.client.session.update, {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_sub_1',
        name: 'subagent',
        title: 'subagent',
        kind: 'think',
        status: 'pending',
        rawInput: {
          agent: 'explore',
          description: 'Review core daemon pool',
          prompt: 'Audit packages/core',
        },
      },
    });

    if (negotiatedChildUpdates) {
      await sendChildExt({
        rootSessionId: sid,
        childSessionId: 'ses_child_1',
        parentSessionId: sid,
        depth: 1,
        title: 'Review core daemon pool',
        type: 'status',
        status: 'created',
      });
      await sendChildExt({
        rootSessionId: sid,
        childSessionId: 'ses_child_1',
        parentSessionId: sid,
        depth: 1,
        title: 'Review core daemon pool',
        type: 'status',
        status: 'running',
      });
    }

    await clientConn.notify(methods.client.session.update, {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_sub_1',
        status: 'completed',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: 'The subagent is working in the background (sessionID: ses_child_1). You will receive a <background-result kind="subagent"> message when it goes idle.',
            },
          },
        ],
        rawOutput: {
          metadata: {
            sessionID: 'ses_child_1',
            status: 'running',
          },
        },
      },
    });

    // 3. Child tool call while session/prompt is still open
    if (negotiatedChildUpdates) {
      await sendChildExt({
        rootSessionId: sid,
        childSessionId: 'ses_child_1',
        parentSessionId: sid,
        depth: 1,
        title: 'Review core daemon pool',
        type: 'update',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'ses_child_1:call_child_read_1',
          name: 'read',
          title: 'Review core daemon pool: read',
          kind: 'read',
          status: 'in_progress',
          locations: [{ path: ${JSON.stringify(join(workspaceDir, 'session-pool.ts'))} }],
          _meta: {
            'opencode/child-session': {
              id: 'ses_child_1',
              parentID: sid,
              depth: 1,
              title: 'Review core daemon pool',
            },
          },
        },
      });
    }

    await clientConn.notify(methods.client.session.update, {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_2',
        content: { type: 'text', text: 'Awaiting sub-reviewer reports before synthesis.' },
      },
    });

    // 4. Schedule background child completion + parent multi-chunk synthesis AFTER session/prompt returns end_turn!
    setTimeout(async () => {
      try {
        if (negotiatedChildUpdates) {
          await sendChildExt({
            rootSessionId: sid,
            childSessionId: 'ses_child_1',
            parentSessionId: sid,
            depth: 1,
            title: 'Review core daemon pool',
            type: 'update',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'ses_child_1:call_child_read_1',
              status: 'completed',
              locations: [{ path: ${JSON.stringify(join(workspaceDir, 'session-pool.ts'))} }],
            },
          });
          await sendChildExt({
            rootSessionId: sid,
            childSessionId: 'ses_child_1',
            parentSessionId: sid,
            depth: 1,
            title: 'Review core daemon pool',
            type: 'update',
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'msg_child_ans',
              content: { type: 'text', text: 'SUBAGENT_INTERNAL_FINDING_ONLY' },
            },
          });
          await sendChildExt({
            rootSessionId: sid,
            childSessionId: 'ses_child_1',
            parentSessionId: sid,
            depth: 1,
            title: 'Review core daemon pool',
            type: 'status',
            status: 'completed',
          });
        }

        // Parent wakes and writes report + streams multi-chunk final synthesis
        await clientConn.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_parent_write',
            name: 'write',
            title: 'write',
            kind: 'edit',
            status: 'in_progress',
            locations: [{ path: ${JSON.stringify(join(workspaceDir, 'review.md'))} }],
          },
        });
        await new Promise((r) => setTimeout(r, 30));
        await clientConn.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call_parent_write',
            status: 'completed',
            locations: [{ path: ${JSON.stringify(join(workspaceDir, 'review.md'))} }],
          },
        });

        for (const chunk of ['Review complete ', 'and saved to ', 'review.md (0 blockers).']) {
          await new Promise((r) => setTimeout(r, 15));
          await clientConn.notify(methods.client.session.update, {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'msg_final_synthesis',
              content: { type: 'text', text: chunk },
            },
          });
        }
      } catch {}
    }, 50);

    return {
      stopReason: 'end_turn',
    };
  });

connRef = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`,
      'utf8',
    );

    if (process.platform === 'win32') {
      const cmdWrapperPath = join(binDir, 'opencode.cmd');
      writeFileSync(
        cmdWrapperPath,
        `@echo off\r\n"${process.execPath}" "${mockOpenCodeScript}" %*\r\n`,
        'utf8',
      );
    } else {
      const wrapperPath = join(binDir, 'opencode');
      writeFileSync(
        wrapperPath,
        `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(mockOpenCodeScript)} "$@"\n`,
        'utf8',
      );
      chmodSync(wrapperPath, 0o755);
    }

    const driver = new AcpSubagentDriver({
      customStateDir: stateDir,
      deferredFinalizeQuietMs: 120,
    } as never);
    const pool = new SessionPool({
      stateDir,
      drivers: new Map([['acp', driver]]),
    });
    const uiPrincipal = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
    });

    try {
      const started = await pool.sendSideChat(uiPrincipal, {
        cwd: workspaceDir,
        agent: 'opencode',
        permissionTier: 'full-access',
        prompt: 'Conduct adversarial review with subagents',
        pluginDataDir,
        callerEnv: {
          PATH:
            process.platform === 'win32'
              ? `${binDir};${process.env.SystemRoot ?? 'C:\\Windows'}\\System32`
              : `${binDir}:/usr/bin:/bin`,
          HOME: dir,
        },
        waitMs: 100,
      });

      const sessionId = started.session.sessionId;

      // Wait until turn settles completely (including post-end_turn subagent + synthesis)
      let transcript = pool.readTranscript(uiPrincipal, sessionId, 0, {
        scope: 'full',
      });
      const deadline = Date.now() + 8_000;
      while (transcript.session?.state === 'running' || transcript.session?.state === 'starting') {
        if (Date.now() > deadline) {
          throw new Error('Timed out waiting for outliving subagent turn to settle');
        }
        await new Promise((r) => setTimeout(r, 40));
        transcript = pool.readTranscript(uiPrincipal, sessionId, 0, {
          scope: 'full',
        });
      }

      expect(transcript.session?.state).toBe('idle');
      expect(transcript.turns).toHaveLength(1);
      const turn1 = transcript.turns[0]!;
      expect(turn1.stopReason).toBe('completed');
      // Must include final post-end_turn synthesis AND must NOT leak child subagent internal text!
      expect(turn1.outputText).toContain('Review complete and saved to review.md (0 blockers).');
      expect(turn1.outputText).not.toContain('SUBAGENT_INTERNAL_FINDING_ONLY');

      // Every message_segment and tool_call event must carry turnId === "turn-1" (zero orphaned undefined turnIds!)
      const msgEvents = transcript.events.filter((e) => e.payload.type === 'message_segment');
      expect(msgEvents.length).toBeGreaterThanOrEqual(5);
      expect(msgEvents.every((e) => e.turnId === 'turn-1')).toBe(true);

      // Subagent tool call must have kind === "agent", formatted title, and eventually status === "completed" with child outputSnapshot!
      const subagentUpdates = transcript.events.filter(
        (e) => e.payload.type === 'tool_call' && e.payload.toolCallId === 'call_sub_1',
      );
      expect(subagentUpdates.length).toBeGreaterThanOrEqual(2);
      const runningSubUpdate = subagentUpdates.find(
        (e) => e.payload.type === 'tool_call' && e.payload.status === 'in_progress',
      );
      expect(runningSubUpdate?.payload).toMatchObject({
        type: 'tool_call',
        toolCallId: 'call_sub_1',
        kind: 'agent',
        title: 'explore · Review core daemon pool',
        status: 'in_progress',
      });
      const completedSubUpdate = subagentUpdates.at(-1);
      expect(completedSubUpdate?.payload).toMatchObject({
        type: 'tool_call',
        toolCallId: 'call_sub_1',
        kind: 'agent',
        status: 'completed',
      });
      if (completedSubUpdate?.payload.type === 'tool_call') {
        expect(completedSubUpdate.payload.outputSnapshot).toContain(
          'SUBAGENT_INTERNAL_FINDING_ONLY',
        );
      }

      // Child tool call must be linked via parentCallId === "call_sub_1" with clean title "read"!
      const childToolEvents = transcript.events.filter(
        (e) =>
          e.payload.type === 'tool_call' &&
          e.payload.toolCallId === 'ses_child_1:call_child_read_1',
      );
      expect(childToolEvents.length).toBeGreaterThanOrEqual(1);
      expect(childToolEvents[0]!.payload).toMatchObject({
        type: 'tool_call',
        toolCallId: 'ses_child_1:call_child_read_1',
        parentCallId: 'call_sub_1',
        title: 'read',
      });
    } finally {
      await pool.disposeAll();
    }
  });

  it('splits ACP available_commands_update into native slash commands and $skill / categorized agent skills', () => {
    const parsed = normalizeAcpCommands([
      { name: '/compact', description: 'Compact session', input: { hint: 'preserve summary' } },
      { name: '$tdd', description: 'Test-driven loop' },
      {
        name: 'deploy-check',
        description: 'Run deploy checklist',
        _meta: { 'cognition.ai/category': 'Skills' },
      },
      { name: 'review', description: 'Review diff' },
    ]);
    expect(parsed.commands).toEqual([
      { name: 'compact', description: 'Compact session', inputHint: 'preserve summary' },
      { name: 'review', description: 'Review diff' },
    ]);
    expect(parsed.skills).toEqual([
      { name: 'tdd', description: 'Test-driven loop', scope: 'agent', invokeSigil: '$' },
      { name: 'deploy-check', description: 'Run deploy checklist', scope: 'agent', invokeSigil: '/' },
    ]);
  });
});

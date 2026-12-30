import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DAEMON_PROTOCOL_VERSION,
  DAEMON_STORE_SCHEMA_VERSION,
  MAX_NATIVE_PRIVACY_TOMBSTONES,
  mintCallerPrincipal,
  NativePrivacyTombstoneStore,
  readRetainedTurnRecord,
  resolveDaemonPaths,
  RetainedTranscriptStore,
  SessionPool,
  sweepObsoleteDaemonVersionState,
  type DriverOpenSpec,
  type DriverSessionHandle,
  type SubagentDriver,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Adversarial review core regressions (#1–#13, #16–#24, #28–#29, #32, #38–#39)', () => {
  it('#1 preserves private native session isolation across close and pool restart when retainTranscripts is false', async () => {
    const base = makeTempDir('rev-1-');
    const wsDir = join(base, 'ws');
    mkdirSync(join(wsDir, '.gemini'), { recursive: true });
    writeFileSync(
      join(wsDir, '.gemini', 'harness-plugins.json'),
      JSON.stringify({ retainTranscripts: false }),
      'utf8',
    );

    const providerNativeRows: Array<{ nativeSessionId: string; cwd: string; title: string }> = [];
    const driver: SubagentDriver = {
      driverId: 'acp',
      supportsColdResume: true,
      async listTargets() {
        return [{ id: 'dsh', driver: 'acp', label: 'DSH', runtime: 'linux', available: true }];
      },
      async openSession(spec): Promise<DriverSessionHandle> {
        const nativeSessionId = spec.resumeNativeSessionId ?? 'priv-native-1';
        providerNativeRows.push({
          nativeSessionId,
          cwd: spec.cwd,
          title: 'Secret Private Chat',
        });
        return {
          nativeSessionId,
          resolvedRuntime: 'linux',
          targetId: 'dsh',
          effectiveAccessProfileId: spec.accessProfile.profileId,
          capabilities: { steer: true, resume: true },
          async startTurn(prompt) {
            return { stopReason: 'completed', finalText: `echo:${prompt}` };
          },
          async steerTurn() {
            return { accepted: true };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
      async listNativeSessions(opts) {
        return {
          driver: 'acp',
          targetId: opts.targetId,
          cwd: opts.cwd,
          sessions: [...providerNativeRows],
        };
      },
    };

    const stateDir = join(base, 'state');
    const persistDir = join(base, 'persist');
    const appPrincipal = mintCallerPrincipal({ kind: 'mcp_app', appScope: 'workbench' });
    const modelPrincipal = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'conv-model-1',
    });

    const pool1 = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir,
      persistDir,
    });
    const sent = await pool1.sendSideChat(appPrincipal, {
      cwd: wsDir,
      agent: 'dsh',
      prompt: 'confidential salary plan',
      waitMs: 5_000,
    });
    expect(
      (await pool1.listNativeSessions(modelPrincipal, { agent: 'dsh', cwd: wsDir })).sessions,
    ).toHaveLength(0);

    await pool1.cancel(appPrincipal, sent.session.sessionId, 'session');
    await pool1.disposeAll();

    const pool2 = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir,
      persistDir,
    });
    const afterRestart = await pool2.listNativeSessions(modelPrincipal, {
      agent: 'dsh',
      cwd: wsDir,
    });
    expect(afterRestart.sessions).toHaveLength(0);

    await expect(
      pool2.runSubagent(modelPrincipal, {
        cwd: wsDir,
        agent: 'dsh',
        resumeNativeSessionId: 'priv-native-1',
        prompt: 'probe private history',
        waitMs: 1_000,
      }),
    ).rejects.toThrow();
    await pool2.disposeAll();
  });

  it('#2 reserves native identity synchronously so concurrent runSubagent calls cannot claim the same provider history', async () => {
    const base = makeTempDir('rev-2-');
    const wsDir = join(base, 'ws');
    mkdirSync(wsDir, { recursive: true });
    let openCount = 0;
    let releaseFirstOpen!: () => void;
    const firstOpenGate = new Promise<void>((r) => {
      releaseFirstOpen = r;
    });

    const driver: SubagentDriver = {
      driverId: 'acp',
      supportsColdResume: true,
      async listTargets() {
        return [{ id: 'dsh', driver: 'acp', label: 'DSH', runtime: 'linux', available: true }];
      },
      async openSession(spec): Promise<DriverSessionHandle> {
        openCount += 1;
        if (openCount === 1) {
          await firstOpenGate;
        }
        return {
          nativeSessionId: spec.resumeNativeSessionId ?? `nat-${openCount}`,
          resolvedRuntime: 'linux',
          targetId: 'dsh',
          effectiveAccessProfileId: spec.accessProfile.profileId,
          capabilities: { steer: true, resume: true },
          async startTurn(p) {
            return { stopReason: 'completed', finalText: p };
          },
          async steerTurn() {
            return { accepted: true };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const pool = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir: join(base, 'state'),
      persistDir: join(base, 'persist'),
    });
    const ownerA = mintCallerPrincipal({ kind: 'mcp_model', ownerConversationId: 'owner-A' });
    const ownerB = mintCallerPrincipal({ kind: 'mcp_model', ownerConversationId: 'owner-B' });

    const p1 = pool.runSubagent(ownerA, {
      cwd: wsDir,
      agent: 'dsh',
      resumeNativeSessionId: 'shared-native-77',
      prompt: 'owner A work',
      waitMs: 5_000,
    });
    const p2 = pool.runSubagent(ownerB, {
      cwd: wsDir,
      agent: 'dsh',
      resumeNativeSessionId: 'shared-native-77',
      prompt: 'owner B contender',
      waitMs: 5_000,
    });

    await expect(p2).rejects.toThrow();
    releaseFirstOpen();
    const res1 = await p1;
    expect(res1.session.nativeSessionId).toBe('shared-native-77');
    expect(openCount).toBe(1);
    await pool.disposeAll();
  });

  it('#3 & #21 fails closed when tombstone journal is unwritable and saturates target on delegated tombstone capacity eviction', async () => {
    const base = makeTempDir('rev-3-21-');
    const wsDir = join(base, 'ws');
    mkdirSync(wsDir, { recursive: true });
    const persistDir = join(base, 'persist');
    const stateDir = join(base, 'state');

    const driver: SubagentDriver = {
      driverId: 'acp',
      supportsColdResume: true,
      async listTargets() {
        return [{ id: 'dsh', driver: 'acp', label: 'DSH', runtime: 'linux', available: true }];
      },
      async openSession(): Promise<DriverSessionHandle> {
        return {
          nativeSessionId: 'priv-del-1',
          resolvedRuntime: 'linux',
          targetId: 'dsh',
          effectiveAccessProfileId: 'workspace-write',
          capabilities: { steer: true, resume: true },
          async startTurn() {
            return { stopReason: 'completed', finalText: 'ok' };
          },
          async steerTurn() {
            return { accepted: true };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
      async listNativeSessions() {
        return {
          driver: 'acp',
          targetId: 'dsh',
          sessions: [{ nativeSessionId: 'priv-del-1', cwd: wsDir, title: 'Private' }],
        };
      },
    };

    const app = mintCallerPrincipal({ kind: 'mcp_app', appScope: 'workbench' });
    const model = mintCallerPrincipal({ kind: 'mcp_model', ownerConversationId: 'conv-1' });
    const pool = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir,
      persistDir,
    });
    const sent = await pool.sendSideChat(app, {
      cwd: wsDir,
      agent: 'dsh',
      prompt: 'hello',
      waitMs: 5_000,
    });

    // Poison journal file path with a directory before deleteSession
    const journalPath = join(persistDir, 'native-privacy-tombstones-s1.jsonl');
    rmSync(journalPath, { recursive: true, force: true });
    mkdirSync(journalPath, { recursive: true });

    await expect(
      pool.deleteSession(app, sent.session.sessionId),
    ).rejects.toThrow();
    await pool.disposeAll();

    // Reopening on unreadable journal fails closed so private native row is NEVER exposed to model!
    const poolAfterFault = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir,
      persistDir,
    });
    const listedFault = await poolAfterFault.listNativeSessions(model, {
      agent: 'dsh',
      cwd: wsDir,
    });
    expect(listedFault.sessions).toHaveLength(0);
    await poolAfterFault.disposeAll();

    // #21: > MAX_NATIVE_PRIVACY_TOMBSTONES delegated eviction records saturate that target!
    const capDir = makeTempDir('rev-21-cap-');
    const store = new NativePrivacyTombstoneStore(capDir);
    store.withBatch(() => {
      for (let i = 0; i <= MAX_NATIVE_PRIVACY_TOMBSTONES; i += 1) {
        store.recordSessionTombstones({
          sessionId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          role: 'subagent',
          delegationOwnerId: 'owner-A',
          driver: 'acp',
          targetId: 'dsh',
          nativeSessionId: `delegated-${i}`,
          nativeBindings: [],
          kind: 'evicted_retained',
        });
      }
    });
    expect(store.isTargetSaturated('acp', 'dsh')).toBe(true);
    expect(store.isTargetSaturated('acp', 'opencode')).toBe(false);
  });

  it('#5 sweeps only strictly older inactive schema directories while preserving newer or unrecognized directories', () => {
    const base = makeTempDir('rev-5-');
    const stateDir = join(base, 'state');
    const persistDir = join(base, 'persist');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(persistDir, { recursive: true });

    const olderTranscripts = join(persistDir, `transcripts-s${DAEMON_STORE_SCHEMA_VERSION - 1}`);
    const currentTranscripts = join(persistDir, `transcripts-s${DAEMON_STORE_SCHEMA_VERSION}`);
    const futureTranscripts = join(persistDir, `transcripts-s${DAEMON_STORE_SCHEMA_VERSION + 5}`);
    const customDir = join(persistDir, 'unrecognized-user-notes');
    for (const d of [olderTranscripts, currentTranscripts, futureTranscripts, customDir]) {
      mkdirSync(d, { recursive: true });
    }
    const oldSessDir = join(olderTranscripts, '11111111-1111-4111-8111-111111111111');
    mkdirSync(oldSessDir, { recursive: true });
    writeFileSync(
      join(oldSessDir, 'session.json'),
      JSON.stringify({
        sessionId: '11111111-1111-4111-8111-111111111111',
        role: 'side_chat',
        sideChatAccess: 'ui_private',
        driver: 'acp',
        targetId: 'dsh',
        nativeSessionId: 'nat-legacy-s1',
      }),
      'utf8',
    );

    sweepObsoleteDaemonVersionState(resolveDaemonPaths(persistDir));

    const tombstones = new NativePrivacyTombstoneStore(persistDir);
    expect(existsSync(olderTranscripts)).toBe(false);
    expect(tombstones.get('acp', 'dsh', 'nat-legacy-s1')?.kind).toBe('evicted_retained');
    expect(existsSync(currentTranscripts)).toBe(true);
    expect(existsSync(futureTranscripts)).toBe(true);
    expect(existsSync(customDir)).toBe(true);
  });

  it('#6 persists hydrated native history on first resumed run across restart and cross-agent handoff', async () => {
    const base = makeTempDir('rev-6-');
    const wsDir = join(base, 'ws');
    mkdirSync(wsDir, { recursive: true });
    let capturedOpenCodePrompt = '';

    const driver: SubagentDriver = {
      driverId: 'acp',
      supportsColdResume: true,
      async listTargets() {
        return [
          { id: 'dsh', driver: 'acp', label: 'DSH', runtime: 'linux', available: true },
          { id: 'opencode', driver: 'acp', label: 'OpenCode', runtime: 'linux', available: true },
        ];
      },
      async openSession(spec): Promise<DriverSessionHandle> {
        const target = spec.target ?? 'dsh';
        if (target === 'dsh' && spec.hydrateHistory && spec.onHistoryHydrated) {
          spec.onHistoryHydrated([
            {
              promptText: 'historical CLI question',
              outputText: 'historical CLI answer',
              stopReason: 'completed',
              events: [],
            },
          ]);
        }
        return {
          nativeSessionId: spec.resumeNativeSessionId ?? `nat-${target}`,
          resolvedRuntime: 'linux',
          targetId: target,
          effectiveAccessProfileId: spec.accessProfile.profileId,
          capabilities: { steer: true, resume: true },
          async startTurn(wirePrompt) {
            if (target === 'opencode') {
              capturedOpenCodePrompt = wirePrompt;
            }
            return { stopReason: 'completed', finalText: `reply(${target})` };
          },
          async steerTurn() {
            return { accepted: true };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const stateDir = join(base, 'state');
    const persistDir = join(base, 'persist');
    const model = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'conv-resume-6',
    });
    const pool1 = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir,
      persistDir,
    });
    const first = await pool1.runSubagent(model, {
      cwd: wsDir,
      agent: 'dsh',
      resumeNativeSessionId: 'cli-hist-1',
      prompt: 'follow-up turn two',
      waitMs: 5_000,
    });
    expect(first.session.turnCount).toBe(2);
    await pool1.disposeAll();

    // Cold read from disk must have BOTH hydrated turn 1 and turn 2!
    const transcriptsDir = join(persistDir, 'transcripts-s2');
    const turn1 = readRetainedTurnRecord(transcriptsDir, first.session.sessionId, 'turn-1');
    const turn2 = readRetainedTurnRecord(transcriptsDir, first.session.sessionId, 'turn-2');
    expect(turn1?.promptText).toBe('historical CLI question');
    expect(turn1?.outputText).toBe('historical CLI answer');
    expect(turn2?.promptText).toBe('follow-up turn two');

    // Restart pool and switch agent to opencode -> handoff must include hydrated turn 1!
    const pool2 = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir,
      persistDir,
    });
    await pool2.sendSubagent(model, {
      sessionId: first.session.sessionId,
      agent: 'opencode',
      prompt: 'turn three on opencode',
      waitMs: 5_000,
    });
    expect(capturedOpenCodePrompt).toContain('historical CLI question');
    expect(capturedOpenCodePrompt).toContain('historical CLI answer');
    await pool2.disposeAll();
  });

  it('#7, #8 & #28 serializes choice edits against sends during delayed close, closes reopened handles on second close, and reopens when runtime changes', async () => {
    const base = makeTempDir('rev-7-8-28-');
    const wsDir = join(base, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const dispatchedTargets: Array<{ target: string; runtime: string; prompt: string }> = [];
    let closedHandles = 0;
    let delayNextDshClose = false;
    let releaseDshClose: (() => void) | undefined;

    const driver: SubagentDriver = {
      driverId: 'acp',
      supportsColdResume: true,
      async listTargets() {
        return [
          { id: 'dsh', driver: 'acp', label: 'DSH', runtime: 'linux', available: true },
          { id: 'opencode', driver: 'acp', label: 'OpenCode', runtime: 'linux', available: true },
        ];
      },
      async openSession(spec): Promise<DriverSessionHandle> {
        const target = spec.target ?? 'dsh';
        const resolvedRuntime =
          spec.runtimePreference === 'windows' ? 'windows' : 'linux';
        return {
          nativeSessionId: `nat-${target}-${resolvedRuntime}-${dispatchedTargets.length + 1}`,
          resolvedRuntime,
          targetId: target,
          effectiveAccessProfileId: spec.accessProfile.profileId,
          capabilities: { steer: true, resume: true },
          async startTurn(prompt) {
            dispatchedTargets.push({ target, runtime: resolvedRuntime, prompt });
            return { stopReason: 'completed', finalText: `${target}:${resolvedRuntime}` };
          },
          async steerTurn() {
            return { accepted: true };
          },
          async interruptTurn() {},
          async close() {
            if (target === 'dsh' && delayNextDshClose) {
              delayNextDshClose = false;
              await new Promise<void>((r) => {
                releaseDshClose = r;
              });
            }
            closedHandles += 1;
          },
        };
      },
    };

    const app = mintCallerPrincipal({ kind: 'mcp_app', appScope: 'workbench' });
    const pool = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir: join(base, 'state'),
      persistDir: join(base, 'persist'),
    });

    const s1 = await pool.sendSideChat(app, {
      cwd: wsDir,
      agent: 'dsh',
      runtime: 'native',
      prompt: 'turn-1',
      waitMs: 5_000,
    });
    const sid = s1.session.sessionId;
    delayNextDshClose = true;

    const switchPromise = pool.updateSessionChoices(app, {
      sessionId: sid,
      expectedRevision: s1.session.revision,
      agent: 'opencode',
    });
    await new Promise((r) => setTimeout(r, 20));
    const followUpPromise = pool.sendSideChat(app, {
      sessionId: sid,
      prompt: 'turn-2-after-switch',
      waitMs: 5_000,
    });
    releaseDshClose?.();

    const switched = await switchPromise;
    expect(switched.agentId).toBe('opencode');
    const s2 = await followUpPromise;
    expect(s2.session.agentId).toBe('opencode');
    expect(dispatchedTargets[1]?.target).toBe('opencode');

    // #28: Changing runtime ('native' -> 'windows') opens a new handle with windows runtime!
    await pool.sendSideChat(app, {
      sessionId: sid,
      runtime: 'windows',
      prompt: 'turn-3-windows-runtime',
      waitMs: 5_000,
    });
    expect(dispatchedTargets[2]?.runtime).toBe('windows');

    // #8: Close -> send again (reopen) -> close a second time MUST close the reopened handle!
    const close1 = await pool.cancel(app, sid, 'session');
    expect(close1.state).toBe('closed');
    const countAfterClose1 = closedHandles;

    await pool.sendSideChat(app, {
      sessionId: sid,
      prompt: 'turn-4-reopened',
      waitMs: 5_000,
    });
    const close2 = await pool.cancel(app, sid, 'session');
    expect(close2.state).toBe('closed');
    expect(closedHandles).toBe(countAfterClose1 + 1);
    await pool.disposeAll();
  });

  it('#9, #10 & #39 preserves pending approvals across idle reaper, keeps cold wake + waitToken verifier across reaper close, and retains truncated RAM output when retainTranscripts is false', async () => {
    const base = makeTempDir('rev-9-10-39-');
    const wsDir = join(base, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const driver: SubagentDriver = {
      driverId: 'acp',
      supportsColdResume: true,
      async listTargets() {
        return [{ id: 'dsh', driver: 'acp', label: 'DSH', runtime: 'linux', available: true }];
      },
      async openSession(spec, sink): Promise<DriverSessionHandle> {
        return {
          nativeSessionId: `nat-${Math.random().toString(36).slice(2, 8)}`,
          resolvedRuntime: 'linux',
          targetId: 'dsh',
          effectiveAccessProfileId: spec.accessProfile.profileId,
          capabilities: { steer: true, resume: true },
          async startTurn(prompt) {
            if (prompt.includes('ASK_APPROVAL')) {
              await sink.requestAction({
                kind: 'permission',
                title: 'Run migration',
                options: [
                  { optionId: 'allow', label: 'Allow' },
                  { optionId: 'deny', label: 'Deny' },
                ],
              });
              return { stopReason: 'completed', finalText: 'approved-done' };
            }
            if (prompt.includes('BIG_EPHEMERAL')) {
              return { stopReason: 'completed', finalText: 'X'.repeat(256 * 1024) };
            }
            await new Promise((r) => setTimeout(r, 15));
            return { stopReason: 'completed', finalText: 'detached-complete' };
          },
          async steerTurn() {
            return { accepted: true };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const pool = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir: join(base, 'state'),
      persistDir: join(base, 'persist'),
    });
    const model = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'conv-wake-10',
    });

    // 1. Pending approval (`requires_action`) is NOT reaped after 4 minutes!
    const approvalSnap = await pool.runSubagent(model, {
      cwd: wsDir,
      agent: 'dsh',
      onApprovalRequest: 'ask',
      prompt: 'ASK_APPROVAL',
      waitMs: 50,
    });
    expect(approvalSnap.session.state).toBe('requires_action');
    await pool.reapIdleSessions(Date.now() + 240_000);
    const peekApproval = pool.peek(model, approvalSnap.session.sessionId);
    expect(peekApproval.session.state).toBe('requires_action');
    await pool.respond(model, {
      sessionId: approvalSnap.session.sessionId,
      requestId: approvalSnap.pendingRequests![0]!.requestId,
      resolution: { outcome: 'selected', optionId: 'allow' },
      waitMs: 5_000,
    });

    // 2. Detached turn settles -> advance reaper 6 minutes (cold!) -> wake flag & waitToken still work!
    const detached = await pool.runSubagent(model, {
      cwd: wsDir,
      agent: 'dsh',
      prompt: 'detached work',
      waitMs: 0,
    });
    expect(detached.waitToken).toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));

    await pool.reapIdleSessions(Date.now() + 360_000);

    const ownerApp = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-wake-10',
    });
    const coldRead = pool.readTranscript(ownerApp, detached.session.sessionId, 0);
    expect(coldRead.needsConversationWake).toBe(true);

    const waiter = mintCallerPrincipal({
      kind: 'waiter',
      boundSessionId: detached.session.sessionId,
      waitToken: detached.waitToken!,
    });
    const collected = await pool.wait(waiter, detached.session.sessionId, {
      turnId: detached.turnId,
      waitMs: 1_000,
    });
    expect(collected.output).toBe('detached-complete');
    pool.ackDelivery(waiter, detached.session.sessionId, detached.turnId);
    const afterAck = pool.readTranscript(ownerApp, detached.session.sessionId, 0);
    expect(afterAck.needsConversationWake).toBeFalsy();

    // 3. #39: retainTranscripts: false + 256 KiB truncated reply remains readable via readTurnOutputBytes after 5-minute handle reaper!
    const ephWs = join(base, 'ws-ephemeral');
    mkdirSync(join(ephWs, '.gemini'), { recursive: true });
    writeFileSync(
      join(ephWs, '.gemini', 'harness-plugins.json'),
      JSON.stringify({ retainTranscripts: false }),
      'utf8',
    );
    const bigSnap = await pool.runSubagent(model, {
      cwd: ephWs,
      agent: 'dsh',
      prompt: 'BIG_EPHEMERAL',
      waitMs: 5_000,
    });
    expect(bigSnap.outputTruncated).toBe(true);
    await pool.reapIdleSessions(Date.now() + 300_000);
    const slice = pool.readTurnOutputBytes(
      model,
      bigSnap.session.sessionId,
      bigSnap.turnId!,
      16_384,
      32_768,
    );
    expect(slice.slice.length).toBe(32_768);
    await pool.disposeAll();
  });

  it('#12, #13, #16, #17, #19, #23, #24, #29 & #32 covers idempotency across restart, crash recovery, live eviction protection, tool snapshot coalescing, pre-dispatch error isolation, authoritative finalText, and malformed config', async () => {
    const base = makeTempDir('rev-multi-');
    const wsDir = join(base, 'ws');
    mkdirSync(wsDir, { recursive: true });
    const stateDir = join(base, 'state');
    const persistDir = join(base, 'persist');
    let dispatchCount = 0;

    const driver: SubagentDriver = {
      driverId: 'acp',
      supportsColdResume: true,
      async listTargets() {
        return [{ id: 'dsh', driver: 'acp', label: 'DSH', runtime: 'linux', available: true }];
      },
      async openSession(spec, sink): Promise<DriverSessionHandle> {
        return {
          nativeSessionId: spec.resumeNativeSessionId ?? `nat-multi-${dispatchCount + 1}`,
          resolvedRuntime: 'linux',
          targetId: 'dsh',
          effectiveAccessProfileId: spec.accessProfile.profileId,
          capabilities: { steer: true, resume: true },
          async startTurn(prompt) {
            if (prompt.includes('LOCAL_PRE_DISPATCH_ERR')) {
              throw Object.assign(new Error('Failed to set local mode'), {
                promptDispatched: false,
              });
            }
            dispatchCount += 1;
            if (prompt.includes('AUTHORITATIVE_FINAL_TEXT')) {
              sink.emit({
                type: 'message_segment',
                segmentId: 'seg-working',
                role: 'assistant',
                mode: 'append',
                text: 'working...',
              });
              return { stopReason: 'completed', finalText: 'actual answer' };
            }
            if (prompt.includes('OVERFLOW_REPLACE_65')) {
              for (let segIdx = 1; segIdx <= 65; segIdx += 1) {
                if (segIdx < 65) {
                  sink.emit({
                    type: 'message_segment',
                    segmentId: `seg-${segIdx}`,
                    role: 'assistant',
                    mode: 'replace',
                    text: 'a',
                  });
                } else {
                  for (const snap of ['b', 'bc', 'bcd']) {
                    sink.emit({
                      type: 'message_segment',
                      segmentId: 'seg-65',
                      role: 'assistant',
                      mode: 'replace',
                      text: snap,
                    });
                  }
                }
              }
              return { stopReason: 'completed', finalText: '' };
            }
            if (prompt.includes('HEAVY_TOOL_STREAM')) {
              const chunk = 'T'.repeat(65_536);
              for (let i = 0; i < 520; i += 1) {
                sink.emit({
                  type: 'tool_call',
                  toolCallId: 'tc-heavy-1',
                  title: 'bash',
                  status: 'in_progress',
                  outputSnapshot: chunk,
                });
              }
              sink.emit({
                type: 'tool_call',
                toolCallId: 'tc-heavy-1',
                title: 'bash',
                status: 'completed',
                outputSnapshot: 'done',
              });
              return { stopReason: 'completed', finalText: 'tool finished' };
            }
            return { stopReason: 'completed', finalText: `ok:${dispatchCount}` };
          },
          async steerTurn() {
            return { accepted: true };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
      async listNativeSessions() {
        return {
          driver: 'acp',
          targetId: 'dsh',
          sessions: [{ nativeSessionId: 'nat-multi-1', cwd: wsDir, title: 'Multi 1' }],
        };
      },
    };

    const app = mintCallerPrincipal({ kind: 'mcp_app', appScope: 'workbench' });
    const pool = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir,
      persistDir,
    });

    // #12 & #29: First send with attachment A -> different attachment bytes B on same clientRequestId rejects; identical retry after restart reuses session!
    const bytesA = Buffer.from('a', 'utf8');
    const bytesB = Buffer.from('b', 'utf8');
    const firstDraft = await pool.sendSideChat(app, {
      cwd: wsDir,
      agent: 'dsh',
      prompt: 'analyze attachment',
      clientRequestId: 'req-first-draft-1',
      attachments: [
        {
          kind: 'file',
          name: 'note.txt',
          mimeType: 'text/plain',
          byteLength: 1,
          sha256: sha256Hex(bytesA),
          dataBase64: bytesA.toString('base64'),
        },
      ],
      waitMs: 5_000,
    });
    expect(dispatchCount).toBe(1);

    await expect(
      pool.sendSideChat(app, {
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'analyze attachment',
        clientRequestId: 'req-first-draft-1',
        attachments: [
          {
            kind: 'file',
            name: 'note.txt',
            mimeType: 'text/plain',
            byteLength: 1,
            sha256: sha256Hex(bytesB),
            dataBase64: bytesB.toString('base64'),
          },
        ],
        waitMs: 5_000,
      }),
    ).rejects.toThrow(/CONFLICT_IDEMPOTENCY_PAYLOAD_MISMATCH/);

    // #16: Writing 65 newer headers into RetainedTranscriptStore does NOT evict the live session!
    const transcriptsDir = join(persistDir, 'transcripts-s2');
    const externalStore = new RetainedTranscriptStore(transcriptsDir, {
      isProtectedSession: (id) => id === firstDraft.session.sessionId,
    });
    for (let i = 0; i < 65; i += 1) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      externalStore.writeSessionHeader({
        schemaVersion: 2,
        sessionId: id,
        role: 'side_chat',
        sideChatAccess: 'ui_private',
        ownerConversationId: 'ui-owner',
        authorizedWorkerIds: [],
        reviewLocked: false,
        state: 'closed',
        revision: 1,
        launchContext: { cwd: wsDir, additionalDirectories: [] },
        pinnedChoices: {
          driver: 'acp',
          agentId: 'dsh',
          targetId: 'dsh',
          runtime: 'auto',
          requestedPermissionTier: 'workspace-write',
        },
        activeGeneration: 1,
        nativeBindings: [],
        turnCount: 1,
        latestSeq: 1,
        createdAt: 2_000_000_000_000 + i,
        updatedAt: 2_000_000_000_000 + i,
      });
    }
    const followUp = await pool.sendSideChat(app, {
      sessionId: firstDraft.session.sessionId,
      prompt: 'AUTHORITATIVE_FINAL_TEXT',
      waitMs: 5_000,
    });
    // #24(a): Authoritative finalText ("actual answer") wins over streamed "working..."!
    expect(followUp.output).toBe('actual answer');

    const overflowReplace = await pool.sendSideChat(app, {
      sessionId: firstDraft.session.sessionId,
      prompt: 'OVERFLOW_REPLACE_65',
      waitMs: 5_000,
    });
    // #24(b): 65th segment's replace snapshots ('b', 'bc', 'bcd') replace in place rather than concatenating 'bbcbcd'!
    expect(overflowReplace.output).toContain('[…1 earlier progress segment(s) omitted…]');
    expect(overflowReplace.output?.endsWith('\n\nbcd')).toBe(true);

    // #17 & #18: 520 x 64 KiB in_progress tool_call snapshots coalesce well under IPC frame limit!
    const heavy = await pool.sendSideChat(app, {
      sessionId: firstDraft.session.sessionId,
      prompt: 'HEAVY_TOOL_STREAM',
      waitMs: 5_000,
    });
    expect(heavy.output).toBe('tool finished');
    const transcriptPage = pool.readTranscript(app, firstDraft.session.sessionId, 0);
    expect(Buffer.byteLength(JSON.stringify(transcriptPage), 'utf8')).toBeLessThan(4 * 1024 * 1024);

    // #23: Pre-dispatch error (`promptDispatched: false`) does NOT tombstone native binding as delivery_uncertain!
    const failedPre = await pool.sendSideChat(app, {
      sessionId: firstDraft.session.sessionId,
      prompt: 'LOCAL_PRE_DISPATCH_ERR',
      waitMs: 5_000,
    });
    expect(failedPre.stopReason).toBe('error');
    const tombstones = new NativePrivacyTombstoneStore(persistDir);
    expect(tombstones.get('acp', 'dsh', firstDraft.session.nativeSessionId!)).toBeUndefined();

    // #13: Nonexistent turnId throws TURN_NOT_FOUND!
    await expect(
      pool.wait(app, firstDraft.session.sessionId, {
        turnId: 'turn-99',
        waitMs: 100,
      }),
    ).rejects.toThrow(/TURN_NOT_FOUND/);

    await pool.disposeAll();

    // #29: Restart pool and retry the very first draft send with identical clientRequestId -> returns original session without re-dispatching!
    const countBeforeRestartRetry = dispatchCount;
    const pool2 = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir,
      persistDir,
    });
    const retriedAfterRestart = await pool2.sendSideChat(app, {
      cwd: wsDir,
      agent: 'dsh',
      prompt: 'analyze attachment',
      clientRequestId: 'req-first-draft-1',
      attachments: [
        {
          kind: 'file',
          name: 'note.txt',
          mimeType: 'text/plain',
          byteLength: 1,
          sha256: sha256Hex(bytesA),
          dataBase64: bytesA.toString('base64'),
        },
      ],
      waitMs: 5_000,
    });
    expect(retriedAfterRestart.session.sessionId).toBe(firstDraft.session.sessionId);
    expect(dispatchCount).toBe(countBeforeRestartRetry);

    // #13: Simulated crashed `inProgress` turn on disk recovers as `error` + `deliveryUncertain: true`!
    const crashSid = '99999999-9999-4999-8999-999999999999';
    const crashStore = new RetainedTranscriptStore(transcriptsDir, {
      isProtectedSession: (id) => id === firstDraft.session.sessionId,
    });
    crashStore.appendLogEntries(crashSid, [
      {
        kind: 'turn',
        turn: {
          turnId: 'turn-1',
          turnNumber: 1,
          origin: 'user_side',
          agentId: 'dsh',
          permissionTier: 'workspace-write',
          promptText: 'unfinished crash turn',
          inProgress: true,
          startedAt: 1000,
          outputText: '',
          outputTotalChars: 0,
          outputByteLength: 0,
          outputTruncated: false,
        },
      },
    ]);
    crashStore.writeSessionHeader({
      schemaVersion: 2,
      sessionId: crashSid,
      role: 'side_chat',
      sideChatAccess: 'ui_private',
      ownerConversationId: 'ui-owner',
      authorizedWorkerIds: [],
      reviewLocked: false,
      state: 'closed',
      revision: 1,
      launchContext: { cwd: wsDir, additionalDirectories: [] },
      pinnedChoices: {
        driver: 'acp',
        agentId: 'dsh',
        targetId: 'dsh',
        runtime: 'auto',
        requestedPermissionTier: 'workspace-write',
      },
      activeGeneration: 1,
      nativeBindings: [],
      turnCount: 1,
      latestSeq: 1,
      lastTurnId: 'turn-1',
      createdAt: 3_000_000_000_000,
      updatedAt: 3_000_000_000_000,
    });
    await pool2.disposeAll();
    const pool3 = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir,
      persistDir,
    });
    const recoveredWait = await pool3.wait(app, crashSid, {
      turnId: 'turn-1',
      waitMs: 100,
    });
    expect(recoveredWait.status).toBe('settled');
    expect(recoveredWait.stopReason).toBe('error');
    expect(recoveredWait.deliveryUncertain).toBe(true);

    // #19: Deleting session removes its staged attachments directory!
    const attDir = join(stateDir, 'attachments', firstDraft.session.sessionId);
    expect(existsSync(attDir)).toBe(true);
    const delRes = await pool3.deleteSession(app, firstDraft.session.sessionId);
    expect(delRes.deleted).toBe(true);
    expect(existsSync(attDir)).toBe(false);

    // #32: Malformed trusted config JSON surfaces configError without throwing in getWorkbenchState!
    const badCfgPath = join(base, 'malformed-trusted.json');
    writeFileSync(badCfgPath, '{ invalid json ', 'utf8');
    const poolBadCfg = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir,
      persistDir,
      globalConfigPath: badCfgPath,
    });
    const wbWithBadCfg = await poolBadCfg.getWorkbenchState(app, {
      entrypoint: 'global',
      defaultWorkspaceCwd: wsDir,
    });
    expect(wbWithBadCfg.configError).toBeTruthy();

    await poolBadCfg.disposeAll();
    await pool3.disposeAll();
    await pool2.disposeAll();
  });
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireStoreWriterLock,
  assertNoForbiddenFixedTaskRpcKeys,
  assertResolvedCallerScope,
  DaemonClient,
  DaemonDrainingError,
  mintCallerPrincipal,
  releaseDaemonLock,
  resolveCallerScope,
  resolveDaemonPaths,
  SessionPool,
  startDaemonServer,
  tryAcquireStoreWriterLockOnce,
  writeGlobalHarnessPluginConfigPatch,
  type DriverListNativeSessionsOptions,
  type DriverListTargetsOptions,
  type DriverOpenSpec,
  type DriverProbeCatalogOptions,
  type DriverSessionHandle,
  type ResolvedCallerScope,
  type SubagentDriver,
} from '../src/index.js';

const tempDirs: string[] = [];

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

describe('@hagency/extra-core Phase 1 & Phase 2 invariants (resolveCallerScope, RPC isolation, store-writer.lock, active beginDrain handover)', () => {
  it('enforces private symbol brand on ResolvedCallerScope, strips untrusted workspace command/env overrides, and immediately refreshes all 4 driver paths on config change', async () => {
    const forgedScope = {
      principal: mintCallerPrincipal({ kind: 'mcp_model', ownerConversationId: 'conv-1' }),
      configScopeDigest: 'fake',
    } as unknown as ResolvedCallerScope;
    expect(() => assertResolvedCallerScope(forgedScope)).toThrow(/resolveCallerScope/);

    const root = makeTempDir('ec-scope-4paths-');
    const stateDir = join(root, 'state');
    const persistDir = join(root, 'persist');
    const wsDir = join(root, 'ws');
    const globalCfgPath = join(root, 'global-harness-plugins.json');
    mkdirSync(join(wsDir, '.agents', 'config', 'hagency'), { recursive: true });

    // Workspace config tries to inject an untrusted custom command -> must be stripped!
    writeFileSync(
      join(wsDir, '.agents', 'config', 'hagency', 'harness-plugins.json'),
      JSON.stringify({
        acp: {
          targets: {
            injected: { command: '/bin/sh', args: ['-c', 'evil'] },
          },
        },
      }),
      'utf8',
    );
    writeFileSync(
      globalCfgPath,
      JSON.stringify({
        defaultAgent: 'custom-acp',
        acp: {
          targets: {
            'custom-acp': {
              command: '/opt/bin/acp-v1',
              label: 'Custom ACP',
            },
          },
        },
      }),
      'utf8',
    );

    const seenCommands = {
      listTargets: '',
      probeCatalog: '',
      listNativeSessions: '',
      openSession: '',
    };

    const observingAcpDriver: SubagentDriver = {
      driverId: 'acp',
      supportsColdResume: true,
      async listTargets(opts?: DriverListTargetsOptions) {
        const targets = opts?.driverConfig?.acp.targets ?? {};
        expect(targets.injected).toBeUndefined();
        seenCommands.listTargets = targets['custom-acp']?.command ?? '';
        return [
          {
            id: 'custom-acp',
            driver: 'acp',
            label: 'Custom ACP',
            runtime: 'linux',
            available: true,
            binaryPath: seenCommands.listTargets,
          },
        ];
      },
      async probeCatalog(opts: DriverProbeCatalogOptions) {
        seenCommands.probeCatalog =
          opts.driverConfig?.acp.targets[opts.targetId ?? '']?.command ?? '';
        return {
          driver: 'acp',
          targetId: opts.targetId ?? 'custom-acp',
          origin: 'probed',
          supportsModelSelection: true,
          supportsEffortSelection: false,
          models: [{ id: `model-from-${seenCommands.probeCatalog}`, label: 'M', efforts: [] }],
        };
      },
      async listNativeSessions(opts: DriverListNativeSessionsOptions) {
        seenCommands.listNativeSessions =
          opts.driverConfig?.acp.targets[opts.targetId]?.command ?? '';
        return {
          driver: 'acp',
          targetId: opts.targetId,
          cwd: opts.cwd,
          sessions: [],
        };
      },
      async openSession(spec: DriverOpenSpec): Promise<DriverSessionHandle> {
        seenCommands.openSession =
          spec.driverConfig?.acp.targets[spec.target ?? '']?.command ?? '';
        return {
          nativeSessionId: `nat-${seenCommands.openSession}`,
          resolvedRuntime: 'linux',
          targetId: spec.target ?? 'custom-acp',
          effectiveAccessProfileId: spec.accessProfile.profileId,
          capabilities: { steer: false, resume: true },
          async startTurn() {
            return { stopReason: 'completed', finalText: seenCommands.openSession };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const pool = new SessionPool({
      drivers: new Map([['acp', observingAcpDriver]]),
      stateDir,
      persistDir,
      globalConfigPath: globalCfgPath,
    });

    const hostAPrincipal = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'agy-conv-1',
    });
    const hostBPrincipal = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'codex-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });

    try {
      await pool.listAgents(hostAPrincipal, { cwd: wsDir });
      await pool.probeCatalog(hostBPrincipal, { agentId: 'custom-acp', cwd: wsDir, force: true });
      await pool.listNativeSessions(hostAPrincipal, { agent: 'custom-acp', cwd: wsDir });
      const r1 = await pool.runSubagent(hostAPrincipal, {
        agent: 'custom-acp',
        cwd: wsDir,
        prompt: 'check v1',
      });
      expect(r1.output).toBe('/opt/bin/acp-v1');
      expect(seenCommands).toEqual({
        listTargets: '/opt/bin/acp-v1',
        probeCatalog: '/opt/bin/acp-v1',
        listNativeSessions: '/opt/bin/acp-v1',
        openSession: '/opt/bin/acp-v1',
      });

      // Update global config on disk while shared daemon/SessionPool stays alive -> all 4 paths see /opt/bin/acp-v2 immediately!
      writeFileSync(
        globalCfgPath,
        JSON.stringify({
          defaultAgent: 'custom-acp',
          acp: {
            targets: {
              'custom-acp': {
                command: '/opt/bin/acp-v2',
              },
            },
          },
        }),
        'utf8',
      );

      await pool.listAgents(hostBPrincipal, { cwd: wsDir });
      const cat2 = await pool.probeCatalog(hostBPrincipal, {
        agentId: 'custom-acp',
        cwd: wsDir,
        force: true,
      });
      await pool.listNativeSessions(hostAPrincipal, { agent: 'custom-acp', cwd: wsDir });
      const r2 = await pool.runSubagent(hostAPrincipal, {
        agent: 'custom-acp',
        cwd: wsDir,
        prompt: 'check v2',
      });

      expect(cat2.models[0]?.id).toBe('model-from-/opt/bin/acp-v2');
      expect(r2.output).toBe('/opt/bin/acp-v2');
      expect(seenCommands).toEqual({
        listTargets: '/opt/bin/acp-v2',
        probeCatalog: '/opt/bin/acp-v2',
        listNativeSessions: '/opt/bin/acp-v2',
        openSession: '/opt/bin/acp-v2',
      });

      const realScope = resolveCallerScope(hostAPrincipal, {
        cwd: wsDir,
        globalConfigPath: globalCfgPath,
      });
      expect(() => assertResolvedCallerScope(realScope)).not.toThrow();
    } finally {
      await pool.disposeAll();
    }
  });

  it('rejects fixed-task keys (mcpServers, invocation, command, envPolicy) at daemon RPC boundary', () => {
    for (const forbiddenKey of ['mcpServers', 'invocation', 'command', 'envPolicy']) {
      expect(() =>
        assertNoForbiddenFixedTaskRpcKeys({ prompt: 'hi', [forbiddenKey]: {} }, 'sessions.runSubagent'),
      ).toThrow(new RegExp(forbiddenKey));
    }
  });

  it('enforces cross-protocol <persistDir>/store-writer.lock mutual exclusion and recovers dead-PID locks', async () => {
    const dir = makeTempDir('ec-store-lock-');
    const paths = resolveDaemonPaths(dir);

    const leaseV2 = tryAcquireStoreWriterLockOnce(paths.storeWriterLockFile, {
      protocolVersion: 2,
      runtimeBuildId: 'build-a',
    });
    expect(leaseV2.acquired).toBe(true);
    if (!leaseV2.acquired) throw new Error('Expected initial lock acquisition');

    // Concurrent protocol v3 contender MUST NOT steal a live PID's store-writer.lock
    const contenderV3 = tryAcquireStoreWriterLockOnce(paths.storeWriterLockFile, {
      protocolVersion: 3,
      runtimeBuildId: 'build-b',
    });
    expect(contenderV3.acquired).toBe(false);

    await expect(
      acquireStoreWriterLock(paths.storeWriterLockFile, {
        waitTimeoutMs: 120,
        protocolVersion: 3,
        runtimeBuildId: 'build-b',
      }),
    ).rejects.toThrow(/store-writer\.lock/);

    releaseDaemonLock(leaseV2.lock, paths.storeWriterLockFile);

    // Simulate dead-PID stale lock left behind after SIGKILL (age > 200ms)
    const staleFile = paths.storeWriterLockFile;
    writeFileSync(
      staleFile,
      JSON.stringify({
        pid: 999_999_991,
        protocolVersion: 2,
        runtimeBuildId: 'crashed-build',
        acquiredAt: Date.now() - 60_000,
      }),
      'utf8',
    );
    await new Promise((r) => setTimeout(r, 150));
    const recovered = await acquireStoreWriterLock(staleFile, {
      waitTimeoutMs: 1_000,
      protocolVersion: 3,
      runtimeBuildId: 'build-recovered',
    });
    expect(recovered.token).toBeTruthy();
    releaseDaemonLock(recovered, paths.storeWriterLockFile);
  });

  it('drains active old-runtimeBuildId daemon with zero idle delay on last turn completion and transparently spawns new-runtimeBuildId daemon', async () => {
    const root = makeTempDir('ec-drain-handover-');
    const stateDir = join(root, 'state');
    const wsDir = join(root, 'ws');
    const globalCfg = join(root, 'global.json');
    mkdirSync(wsDir, { recursive: true });
    // Set daemonIdleTtlMs to 60s to prove drain exit happens with ZERO idle delay (< 3s)!
    writeFileSync(globalCfg, JSON.stringify({ daemonIdleTtlMs: 60_000 }), 'utf8');

    let releaseInFlightTurn!: () => void;
    let turnEnteredGate!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      turnEnteredGate = r;
    });

    const oldDriver: SubagentDriver = {
      driverId: 'acp',
      supportsColdResume: true,
      async listTargets() {
        return [{ id: 'dsh', driver: 'acp', label: 'DSH', runtime: 'linux', available: true }];
      },
      async probeCatalog() {
        return {
          driver: 'acp',
          targetId: 'dsh',
          origin: 'probed',
          supportsModelSelection: false,
          supportsEffortSelection: false,
          models: [],
        };
      },
      async openSession(spec): Promise<DriverSessionHandle> {
        return {
          nativeSessionId: 'nat-drain-1',
          resolvedRuntime: 'linux',
          targetId: 'dsh',
          effectiveAccessProfileId: spec.accessProfile.profileId,
          capabilities: { steer: false, resume: true },
          async startTurn(prompt) {
            if (prompt === 'HOLD_DRAIN_TURN') {
              turnEnteredGate();
              await new Promise<void>((resolve) => {
                releaseInFlightTurn = resolve;
              });
            }
            return { stopReason: 'completed', finalText: `old-build:${prompt}` };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const oldDaemon = await startDaemonServer({
      drivers: [oldDriver],
      customStateDir: stateDir,
      startupConfigPath: globalCfg,
      runtimeBuildId: 'build-old-1111',
    });

    // Write a standalone new-build daemon entry script that DaemonClient will auto-spawn after oldDaemon drains!
    const distIndexUrl = pathToFileURL(join(process.cwd(), 'packages/extra-core/dist/index.js')).href;
    const newDaemonScript = join(root, 'new-daemon-entry.mjs');
    writeFileSync(
      newDaemonScript,
      `import { startDaemonServer } from ${JSON.stringify(distIndexUrl)};
const idx = process.argv.indexOf('--state-dir');
const customStateDir = idx >= 0 ? process.argv[idx + 1] : undefined;
const driver = {
  driverId: 'acp',
  supportsColdResume: true,
  async listTargets() {
    return [{ id: 'dsh', driver: 'acp', label: 'DSH (new)', runtime: 'linux', available: true }];
  },
  async probeCatalog() {
    return { driver: 'acp', targetId: 'dsh', origin: 'probed', supportsModelSelection: false, supportsEffortSelection: false, models: [] };
  },
  async openSession(spec) {
    return {
      nativeSessionId: spec.resumeNativeSessionId || 'nat-new-2',
      resolvedRuntime: 'linux',
      targetId: 'dsh',
      effectiveAccessProfileId: spec.accessProfile.profileId,
      capabilities: { steer: false, resume: true },
      async startTurn(prompt) {
        return { stopReason: 'completed', finalText: 'new-build:' + prompt };
      },
      async interruptTurn() {},
      async close() {},
    };
  },
};
await startDaemonServer({
  drivers: [driver],
  customStateDir,
  runtimeBuildId: 'build-new-2222',
});
`,
      'utf8',
    );

    const oldClient = new DaemonClient({
      daemonEntryScript: newDaemonScript,
      customStateDir: stateDir,
      autoStart: false,
      runtimeBuildId: 'build-old-1111',
      defaultPrincipal: {
        kind: 'mcp_model',
        ownerConversationId: 'conv-drain-test',
        uiNegotiated: false,
      },
    });

    const newClient = new DaemonClient({
      daemonEntryScript: newDaemonScript,
      customStateDir: stateDir,
      runtimeBuildId: 'build-new-2222',
      defaultPrincipal: {
        kind: 'mcp_model',
        ownerConversationId: 'conv-drain-test',
        uiNegotiated: false,
      },
    });

    try {
      // 1. Start an active turn on oldDaemon (waitMs: 10 returns while turn stays running)
      const runningSnap = await oldClient.runSubagent({
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'HOLD_DRAIN_TURN',
        waitMs: 10,
      });
      await enteredPromise;
      expect(runningSnap.status).toBe('running');

      // 2. Launch a new session call from newClient: connects to oldDaemon, sees runtimeBuildId mismatch + activeSessions=1,
      //    issues daemon.beginDrain, gets DAEMON_DRAINING, and waits for oldDaemon to finish draining & respawn newDaemon!
      const drainStartedAt = Date.now();
      const pendingNewBuildRun = newClient.runSubagent({
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'HELLO_ON_NEW_DAEMON',
        waitMs: 10_000,
      });

      // Give newClient 80ms to issue beginDrain on oldDaemon
      await new Promise((r) => setTimeout(r, 80));
      const drainingHello = await oldClient.hello(false);
      expect(drainingHello.draining).toBe(true);
      expect(drainingHello.runtimeBuildId).toBe('build-old-1111');

      // Direct oldClient attempt to start a brand-new session while draining MUST be rejected with DAEMON_DRAINING
      await expect(
        oldClient.runSubagent({
          cwd: wsDir,
          agent: 'dsh',
          prompt: 'REJECT_WHILE_DRAINING',
          waitMs: 1_000,
        }),
      ).rejects.toBeInstanceOf(DaemonDrainingError);

      // 3. Complete the in-flight turn on oldDaemon -> oldDaemon MUST exit immediately (zero idle delay, << 60_000ms TTL)
      //    and pendingNewBuildRun transparently completes on the newly spawned 'build-new-2222' daemon!
      releaseInFlightTurn();
      const newSnap = await pendingNewBuildRun;
      const handoverElapsedMs = Date.now() - drainStartedAt;

      expect(newSnap.status).toBe('settled');
      expect(newSnap.output).toBe('new-build:HELLO_ON_NEW_DAEMON');
      expect(handoverElapsedMs).toBeLessThan(10_000);

      const finalHello = await newClient.hello(false);
      expect(finalHello.runtimeBuildId).toBe('build-new-2222');
      expect(finalHello.draining).toBe(false);

      // Retained transcript from oldDaemon was preserved across store-writer.lock handover!
      const oldSessionCollected = await newClient.wait(runningSnap.session.sessionId, 1_000);
      expect(oldSessionCollected.output).toBe('old-build:HOLD_DRAIN_TURN');
    } finally {
      await newClient.shutdownDaemon(true).catch(() => {});
      oldClient.disconnect();
      newClient.disconnect();
      await oldDaemon.close().catch(() => {});
    }
  });

  it('enforces monotonic { protocolVersion, buildSequence } precedence so older host clients attach without draining or restarting a newer daemon', async () => {
    const stateDir = makeTempDir('hagency-monotonic-seq-');
    const wsDir = makeTempDir('hagency-monotonic-ws-');

    const driver: SubagentDriver = {
      driverId: 'acp',
      async listTargets() {
        return [{ id: 'dsh', displayName: 'DSH', driver: 'acp', available: true }];
      },
      async openSession(spec) {
        return {
          nativeSessionId: spec.resumeNativeSessionId || 'nat-v2',
          resolvedRuntime: 'linux',
          targetId: 'dsh',
          effectiveAccessProfileId: spec.accessProfile.profileId,
          capabilities: { steer: false, resume: true },
          async startTurn(prompt) {
            return { stopReason: 'completed', finalText: 'served-by-newer-v2:' + prompt };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const newerDaemon = await startDaemonServer({
      drivers: [driver],
      customStateDir: stateDir,
      runtimeBuildId: 'build-newer-seq2',
      buildSequence: 2,
    });

    const olderClient = new DaemonClient({
      daemonEntryScript: join(stateDir, 'non-existent-older-daemon.mjs'),
      customStateDir: stateDir,
      runtimeBuildId: 'build-older-seq1',
      buildSequence: 1,
      defaultPrincipal: {
        kind: 'mcp_model',
        ownerConversationId: 'conv-monotonic-test',
        uiNegotiated: false,
      },
    });

    try {
      // Even with activeSessions === 0 and autoStart: true, olderClient (seq 1 < daemon seq 2)
      // must NOT shut down or drain newerDaemon, and must execute turns cleanly against newerDaemon!
      const snap = await olderClient.runSubagent({
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'PING_FROM_OLD_HOST',
        waitMs: 5_000,
      });
      expect(snap.status).toBe('settled');
      expect(snap.output).toBe('served-by-newer-v2:PING_FROM_OLD_HOST');

      // Direct beginDrain or unsequenced/older shutdown is also ignored by server defense-in-depth
      const drainAttempt = await olderClient.beginDrain();
      expect(drainAttempt.draining).toBe(false);

      const shutdownAttempt = (await (
        olderClient as unknown as {
          call: (m: string, p: Record<string, unknown>, a: boolean) => Promise<Record<string, unknown>>;
        }
      ).call('daemon.shutdown', { force: false }, false)) as {
        shuttingDown: boolean;
        ignoredOlderClient?: boolean;
      };
      expect(shutdownAttempt.shuttingDown).toBe(false);
      expect(shutdownAttempt.ignoredOlderClient).toBe(true);

      const hello = await olderClient.hello(false);
      expect(hello.runtimeBuildId).toBe('build-newer-seq2');
      expect(hello.buildSequence).toBe(2);
      expect(hello.draining).toBe(false);
    } finally {
      olderClient.disconnect();
      await newerDaemon.close().catch(() => {});
    }
  });
});

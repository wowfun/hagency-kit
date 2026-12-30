import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  mintCallerPrincipal,
  SessionPool,
  type DriverOpenSpec,
  type DriverSessionHandle,
  type DriverSessionSink,
  type PermissionTier,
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

describe('Delegation Locks, Dynamic Ceiling Clamping, Turn Fencing, & Client Request Idempotency', () => {
  it('permanently locks intent="review" to read-only across sendSubagent, UI follow-ups, conversation defaults, and cold reopen', async () => {
    const root = makeTempDir('delegation-locks-');
    const stateDir = join(root, 'state');
    const wsDir = join(root, 'ws');
    const globalCfg = join(root, 'global.json');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(
      globalCfg,
      JSON.stringify({
        defaultPermissionTier: 'full-access',
      }),
    );

    const observedTiers: Array<{ readonly turnPrompt: string; readonly tier: PermissionTier }> = [];

    const acpDriver: SubagentDriver = {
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
          supportsModelSelection: true,
          supportsEffortSelection: true,
          models: [],
        };
      },
      async openSession(spec: DriverOpenSpec, _sink: DriverSessionSink): Promise<DriverSessionHandle> {
        let currentProfileId = spec.accessProfile.profileId;
        return {
          nativeSessionId: spec.resumeNativeSessionId ?? 'dsh-review-native-1',
          resolvedRuntime: 'linux',
          targetId: spec.target ?? 'dsh',
          get effectiveAccessProfileId() {
            return currentProfileId;
          },
          capabilities: { steer: true, resume: true },
          async applySessionDefaults(patch) {
            if (patch.accessProfile) currentProfileId = patch.accessProfile.profileId;
          },
          async startTurn(prompt, profile) {
            observedTiers.push({
              turnPrompt: prompt,
              tier: profile.profileId as never,
            });
            return { stopReason: 'completed', finalText: `tier=${profile.profileId}` };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const modelOwner = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'conv-review-lock',
      uiNegotiated: true,
    });
    const appOwner = mintCallerPrincipal({
      kind: 'mcp_app',
      verifiedOwnerConversationId: 'conv-review-lock',
    });

    const pool1 = new SessionPool({
      drivers: new Map([['acp', acpDriver]]),
      stateDir,
      globalConfigPath: globalCfg,
    });

    let sessionId = '';
    try {
      // 1. Start subagent with intent="review" EVEN when caller passes permissionTier="full-access"
      const r1 = await pool1.runSubagent(modelOwner, {
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'review turn 1',
        intent: 'review',
        permissionTier: 'full-access',
        keepOpen: true,
      });
      sessionId = r1.session.sessionId;
      expect(r1.session.reviewLocked).toBe(true);
      expect(r1.session.permissionTier).toBe('read-only');

      // 2. Widen subagent overrides to full-access -> must NOT unlock existing review session
      await pool1.setGlobalPreferences(appOwner, {
        subagent: {
          defaultPermissionTier: 'full-access',
          defaultAgent: 'dsh',
          acp: {
            targetDefaults: {
              dsh: { defaultModel: 'custom-future-model' },
            },
          },
        },
      });

      // 3. Main agent calls sendSubagent requesting permissionTier="full-access" -> stays read-only!
      const r2 = await pool1.sendSubagent(modelOwner, {
        sessionId,
        prompt: 'review turn 2',
        permissionTier: 'full-access',
      });
      expect(r2.session.permissionTier).toBe('read-only');
      expect(r2.session.model).toBeUndefined();

      // 4. Owning UI panel sends idle follow-up -> stays read-only and cannot alter locked choices!
      const r3 = await pool1.sendSubagent(appOwner, {
        sessionId,
        prompt: 'ui follow-up turn 3',
        permissionTier: 'full-access',
        model: 'should-be-ignored-on-ui-followup',
        waitMs: 5_000,
      });
      expect(r3.session.permissionTier).toBe('read-only');
      expect(r3.session.model).toBeUndefined();

      await pool1.cancel(modelOwner, sessionId, 'session');
    } finally {
      await pool1.disposeAll();
    }

    // 5. Simulate daemon restart and cold reopen -> reviewLocked remains true in persisted session.json!
    const pool2 = new SessionPool({
      drivers: new Map([['acp', acpDriver]]),
      stateDir,
      globalConfigPath: globalCfg,
    });
    try {
      const r4 = await pool2.sendSubagent(modelOwner, {
        sessionId,
        prompt: 'post-restart turn 4',
        permissionTier: 'full-access',
      });
      expect(r4.session.reviewLocked).toBe(true);
      expect(r4.session.permissionTier).toBe('read-only');
    } finally {
      await pool2.disposeAll();
    }

    expect(observedTiers).toEqual([
      { turnPrompt: 'review turn 1', tier: 'read-only' },
      { turnPrompt: 'review turn 2', tier: 'read-only' },
      { turnPrompt: 'ui follow-up turn 3', tier: 'read-only' },
      { turnPrompt: 'post-restart turn 4', tier: 'read-only' },
    ]);
  });

  it('retires spawn-isolated Side Chat handles on tier switch, fences expectedTurnId on steer/cancel, and deduplicates clientRequestId', async () => {
    const root = makeTempDir('fence-idemp-');
    const stateDir = join(root, 'state');
    const wsDir = join(root, 'ws');
    const globalCfg = join(root, 'global.json');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(
      globalCfg,
      JSON.stringify({
        defaultPermissionTier: 'full-access',
      }),
    );

    let openCount = 0;
    let turnStartCount = 0;
    let releaseRunningTurn: (() => void) | undefined;

    const spawnIsolatedDriver: SubagentDriver = {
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
      async openSession(spec: DriverOpenSpec): Promise<DriverSessionHandle> {
        openCount += 1;
        const spawnProfileId = spec.accessProfile.profileId;
        return {
          nativeSessionId: `dsh-gen-${openCount}`,
          resolvedRuntime: 'linux',
          targetId: 'dsh',
          effectiveAccessProfileId: spawnProfileId,
          capabilities: { steer: true, resume: true },
          validateAccessProfileChange(nextProfile) {
            if (nextProfile.profileId !== spawnProfileId) {
              throw new Error('Spawn-isolated handle cannot change tier in place');
            }
          },
          async startTurn(prompt, profile, signal) {
            turnStartCount += 1;
            if (prompt === 'HOLD_FOR_FENCE') {
              await new Promise<void>((resolve, reject) => {
                releaseRunningTurn = resolve;
                signal.addEventListener('abort', () => reject(new Error('cancelled')), {
                  once: true,
                });
              });
            }
            return { stopReason: 'completed', finalText: `gen=${openCount};tier=${profile.profileId}` };
          },
          async steerTurn() {
            return { accepted: true };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const owner = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'conv-fence-1',
      uiNegotiated: false,
    });
    const pool = new SessionPool({
      drivers: new Map([['acp', spawnIsolatedDriver]]),
      stateDir,
      globalConfigPath: globalCfg,
    });

    try {
      // 1. ClientRequestId idempotency: retrying identical clientRequestId does NOT start a second turn!
      const [first, duplicate] = await Promise.all([
        pool.runSubagent(owner, {
          cwd: wsDir,
          agent: 'dsh',
          prompt: 'initial task',
          clientRequestId: 'req-uuid-001',
          keepOpen: true,
        }),
        pool.runSubagent(owner, {
          cwd: wsDir,
          agent: 'dsh',
          prompt: 'initial task',
          clientRequestId: 'req-uuid-001',
          keepOpen: true,
        }),
      ]);
      expect(first.session.sessionId).toBe(duplicate.session.sessionId);
      expect(turnStartCount).toBe(1);
      expect(first.output).toBe('gen=1;tier=full-access');

      // 2. Spawn-isolated handle: subagent rejects in-place tier downgrade, while Side Chat retires handle cleanly!
      await expect(
        pool.sendSubagent(owner, {
          sessionId: first.session.sessionId,
          prompt: 'attempt in-place downgrade',
          permissionTier: 'read-only',
        }),
      ).rejects.toThrow(/Spawn-isolated handle cannot change tier in place/);

      const appOwner = mintCallerPrincipal({
        kind: 'mcp_app',
        verifiedOwnerConversationId: 'conv-fence-1',
      });
      const side1 = await pool.sendSideChat(appOwner, {
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'side turn 1',
        waitMs: 5_000,
      });
      const side2 = await pool.sendSideChat(appOwner, {
        sessionId: side1.session.sessionId,
        prompt: 'side turn 2 narrowed',
        permissionTier: 'read-only',
        waitMs: 5_000,
      });
      expect(side2.session.permissionTier).toBe('read-only');
      expect(side2.output).toContain('tier=read-only');

      const turn2 = await pool.sendSubagent(owner, {
        sessionId: first.session.sessionId,
        prompt: 'normal turn 2',
      });
      expect(turn2.turnId).toBe('turn-2');

      // 3. expectedTurnId turn fencing on steer and cancel(scope="turn")
      const runningTurn3 = await pool.sendSubagent(owner, {
        sessionId: first.session.sessionId,
        prompt: 'HOLD_FOR_FENCE',
        waitMs: 25,
      });
      expect(runningTurn3.status).toBe('running');
      expect(runningTurn3.turnId).toBe('turn-3');

      // Delayed steer targeting stale turn-2 is rejected safely without injecting into turn-3!
      const staleSteer = await pool.steer(
        owner,
        first.session.sessionId,
        'stale steer for turn 2',
        { expectedTurnId: 'turn-2' },
      );
      expect(staleSteer.accepted).toBe(false);
      expect(staleSteer.reason).toContain('Turn fence mismatch');

      // Delayed cancel(scope='turn') targeting stale turn-2 does NOT interrupt active turn-3!
      const afterStaleCancel = await pool.cancel(owner, first.session.sessionId, 'turn', {
        expectedTurnId: 'turn-2',
      });
      expect(afterStaleCancel.state).toBe('running');
      expect(afterStaleCancel.activeTurnId).toBe('turn-3');

      // Matching expectedTurnId='turn-3' steers and interrupts cleanly
      const validSteer = await pool.steer(owner, first.session.sessionId, 'steer turn 3', {
        expectedTurnId: 'turn-3',
      });
      expect(validSteer.accepted).toBe(true);

      releaseRunningTurn?.();
      const settled3 = await pool.wait(owner, first.session.sessionId, { turnId: 'turn-3' });
      expect(settled3.status).toBe('settled');
    } finally {
      await pool.disposeAll();
    }
  });
});

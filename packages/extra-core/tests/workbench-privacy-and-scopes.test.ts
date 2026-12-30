import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuthorizationError,
  createHostDirectory,
  listHostDirectory,
  loadHarnessPluginConfig,
  MAX_NATIVE_PRIVACY_TOMBSTONES,
  mintCallerPrincipal,
  NativePrivacyTombstoneStore,
  resolveAgentAndEffectiveChoices,
  SessionPool,
  writeGlobalHarnessPluginConfigPatch,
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

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createConfigurableAcpDriver(options?: {
  readonly nativeSessions?: ReadonlyArray<{
    readonly nativeSessionId: string;
    readonly cwd: string;
    readonly title?: string;
  }>;
  readonly holdPrompt?: string;
  readonly onReleaseRef?: { release?: () => void; closedCount: number };
}): SubagentDriver {
  let seq = 0;
  return {
    driverId: 'acp',
    supportsColdResume: true,
    async listTargets() {
      return [
        { id: 'dsh', driver: 'acp', label: 'DeepSeek Harness', runtime: 'linux', available: true },
        { id: 'opencode', driver: 'acp', label: 'OpenCode', runtime: 'linux', available: true },
      ];
    },
    async probeCatalog(opts) {
      return {
        driver: 'acp',
        targetId: opts.targetId ?? 'dsh',
        origin: 'probed',
        supportsModelSelection: true,
        supportsEffortSelection: true,
        defaultModel: 'deepseek-v4',
        models: [
          {
            id: 'deepseek-v4',
            label: 'DeepSeek V4',
            efforts: [{ id: 'medium', label: 'Medium' }],
            defaultEffort: 'medium',
          },
        ],
      };
    },
    async openSession(spec: DriverOpenSpec): Promise<DriverSessionHandle> {
      seq += 1;
      const nativeId = spec.resumeNativeSessionId ?? `native-dsh-${seq}`;
      if (spec.hydrateHistory && spec.onHistoryHydrated) {
        spec.onHistoryHydrated([
          {
            promptText: 'imported prompt',
            outputText: 'imported answer',
            stopReason: 'completed',
            events: [],
          },
        ]);
      }
      return {
        nativeSessionId: nativeId,
        resolvedRuntime: 'linux',
        targetId: spec.target ?? 'dsh',
        effectiveAccessProfileId: spec.accessProfile.profileId,
        capabilities: { steer: true, resume: true },
        async startTurn(wirePrompt, _profile, signal) {
          if (options?.holdPrompt && wirePrompt.includes(options.holdPrompt)) {
            await new Promise<void>((resolve, reject) => {
              if (options.onReleaseRef) {
                options.onReleaseRef.release = resolve;
              }
              signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            });
          }
          return {
            stopReason: 'completed',
            finalText: `ans(${nativeId}):${wirePrompt}`,
          };
        },
        async steerTurn() {
          return { accepted: true };
        },
        async interruptTurn() {},
        async close() {
          if (options?.onReleaseRef) {
            options.onReleaseRef.closedCount += 1;
          }
        },
      };
    },
    async listNativeSessions(opts) {
      return {
        driver: 'acp',
        targetId: opts.targetId,
        cwd: opts.cwd,
        sessions: [...(options?.nativeSessions ?? [])],
      };
    },
  };
}

describe('Phase 1-3 Core Invariants: Privacy Tombstones, Concurrency, Dual-Scope Config & Directories', () => {
  it('reconciles delete crashes, distinguishes deleted_by_user vs evicted_retained privacy tombstones, and fails closed on 16,384 saturation', async () => {
    const base = makeTempDir('tombstone-suite-');
    const persistParent = join(base, 'persist');
    const extraPersistDir = join(persistParent, 'extra-harness');
    const wsDir = join(base, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const driver = createConfigurableAcpDriver({
      nativeSessions: [
        { nativeSessionId: 'native-dsh-1', cwd: wsDir, title: 'Deleted UI Chat' },
        { nativeSessionId: 'ses-unbound-public', cwd: wsDir, title: 'Unbound Public' },
      ],
    });

    const workbenchApp = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-1',
    });
    const modelPrincipal = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'conv-1',
      uiNegotiated: true,
    });

    const pool1 = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir: join(base, 'runtime'),
      persistDir: extraPersistDir,
    });

    let deletedSessionId = '';
    try {
      // Zero-turn unbound side_chat MUST NOT write session.json to disk!
      const zeroTurn = await pool1.createSideChatSession(workbenchApp, {
        cwd: wsDir,
        agent: 'dsh',
      });
      expect(
        existsSync(join(extraPersistDir, 'transcripts-s2', zeroTurn.sessionId, 'session.json')),
      ).toBe(false);

      // Turn 1 binds `native-dsh-1` and flushes session.json; user deletion writes `deleted_by_user` tombstone!
      const sent = await pool1.sendSideChat(workbenchApp, {
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'Turn 1 private secret',
        waitMs: 5_000,
      });
      deletedSessionId = sent.session.sessionId;
      expect(
        existsSync(join(extraPersistDir, 'transcripts-s2', deletedSessionId, 'session.json')),
      ).toBe(true);

      await pool1.deleteSession(workbenchApp, deletedSessionId);
      expect(
        existsSync(join(extraPersistDir, 'transcripts-s2', deletedSessionId, 'session.json')),
      ).toBe(false);

      // `native-dsh-1` (`deleted_by_user`):
      // - Permanently hidden & blocked for `mcp_model`
      // - Hidden by default in `mcp_app`, visible & re-importable ONLY when `includeDeleted: true`!
      const modelAfterDelete = await pool1.listNativeSessions(modelPrincipal, {
        agent: 'dsh',
        cwd: wsDir,
      });
      expect(modelAfterDelete.sessions.map((s) => s.nativeSessionId)).toEqual([
        'ses-unbound-public',
      ]);

      const appDefaultList = await pool1.listNativeSessions(workbenchApp, {
        agent: 'dsh',
        cwd: wsDir,
      });
      expect(appDefaultList.sessions.map((s) => s.nativeSessionId)).toEqual(['ses-unbound-public']);

      const appWithDeleted = await pool1.listNativeSessions(workbenchApp, {
        agent: 'dsh',
        cwd: wsDir,
        includeDeleted: true,
      });
      expect(
        appWithDeleted.sessions.find((s) => s.nativeSessionId === 'native-dsh-1')?.deletedByUser,
      ).toBe(true);

      await expect(
        pool1.importNativeSession(workbenchApp, {
          agent: 'dsh',
          nativeSessionId: 'native-dsh-1',
          cwd: wsDir,
          includeDeleted: false,
        }),
      ).rejects.toThrow(/Include deleted native records/);

      const reimported = await pool1.importNativeSession(workbenchApp, {
        agent: 'dsh',
        nativeSessionId: 'native-dsh-1',
        cwd: wsDir,
        includeDeleted: true,
      });
      expect(reimported.nativeSessionId).toBe('native-dsh-1');
    } finally {
      await pool1.disposeAll();
    }

    // 2. Simulate a crash right after writing a `deleted_by_user` tombstone but BEFORE rmSync(sessionDir) completed:
    const orphanId = '22222222-2222-4222-8222-222222222222';
    const orphanDir = join(extraPersistDir, 'transcripts-s2', orphanId);
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(
      join(orphanDir, 'session.json'),
      JSON.stringify({
        schemaVersion: 1,
        sessionId: orphanId,
        createdAt: 1000,
        updatedAt: 1000,
        ownerConversationId: 'conv-1',
        role: 'side_chat',
        sideChatAccess: 'ui_private',
        launchContext: { cwd: wsDir, additionalDirectories: [] },
        authorizedWorkerIds: [],
        reviewLocked: false,
        viewToken: 'vt',
        waitToken: 'wt',
        pinnedChoices: {
          agentId: 'dsh',
          driver: 'acp',
          targetId: 'dsh',
          runtime: 'auto',
          requestedPermissionTier: 'workspace-write',
        },
        activeGeneration: 1,
        nativeBindings: [],
        nativeSessionId: 'ses-crash-orphan',
        state: 'closed',
        turnCount: 1,
        latestSeq: 2,
      }),
      'utf8',
    );
    const directTombstones = new NativePrivacyTombstoneStore(extraPersistDir);
    directTombstones.recordSessionTombstones({
      sessionId: orphanId,
      role: 'side_chat',
      sideChatAccess: 'ui_private',
      driver: 'acp',
      targetId: 'dsh',
      nativeSessionId: 'ses-crash-orphan',
      kind: 'deleted_by_user',
    });
    expect(existsSync(join(orphanDir, 'session.json'))).toBe(true);

    // Booting SessionPool reconciles the crash by deleting the half-deleted orphan directory!
    const pool2 = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir: join(base, 'runtime-2'),
      persistDir: extraPersistDir,
    });
    try {
      expect(existsSync(orphanDir)).toBe(false);
    } finally {
      await pool2.disposeAll();
    }

    // 3. Tombstone saturation (> 16,384 side_chat tombstones): never evicts side_chat, marks target saturated,
    // and fails closed (`Unknown => Hide`) for `mcp_model`!
    const satPersistDir = join(base, 'sat-persist');
    const satStore = new NativePrivacyTombstoneStore(satPersistDir);
    const bulkBindings = Array.from({ length: MAX_NATIVE_PRIVACY_TOMBSTONES + 5 }, (_, idx) => ({
      generation: idx + 1,
      provenance: 'native' as const,
      agentId: 'dsh',
      driver: 'acp' as const,
      targetId: 'dsh',
      nativeSessionId: `ses-bulk-${idx}`,
      turnRange: { firstTurn: 1 },
    }));
    satStore.recordSessionTombstones({
      sessionId: '33333333-3333-4333-8333-333333333333',
      role: 'side_chat',
      sideChatAccess: 'ui_private',
      driver: 'acp',
      targetId: 'dsh',
      nativeBindings: bulkBindings,
      kind: 'evicted_retained',
    });
    expect(satStore.isTargetSaturated('acp', 'dsh')).toBe(true);

    const satPool = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir: join(base, 'sat-runtime'),
      persistDir: satPersistDir,
    });
    try {
      // `mcp_model` sees 0 unbound native sessions on saturated target ('ses-unbound-public' is hidden fail-closed!)
      const satModelList = await satPool.listNativeSessions(modelPrincipal, {
        agent: 'dsh',
        cwd: wsDir,
      });
      expect(satModelList.sessions).toHaveLength(0);
      await expect(
        satPool.runSubagent(modelPrincipal, {
          cwd: wsDir,
          agent: 'dsh',
          resumeNativeSessionId: 'ses-unbound-public',
          prompt: 'blocked by saturation',
        }),
      ).rejects.toMatchObject({ code: 'AUTH_POLICY_VIOLATION' });

      // `mcp_app` workbench still sees unbound & `evicted_retained` ui_private sessions normally
      const satAppList = await satPool.listNativeSessions(workbenchApp, {
        agent: 'dsh',
        cwd: wsDir,
      });
      expect(satAppList.sessions.map((s) => s.nativeSessionId)).toContain('ses-unbound-public');
    } finally {
      await satPool.disposeAll();
    }
  });

  it('enforces starting reservation on concurrent double-send, CONFLICT_IDEMPOTENCY_PAYLOAD_MISMATCH, CONFLICT_STALE_REVISION, peer_session STALE_CONTEXT_SEED, and running delete subprocess termination', async () => {
    const base = makeTempDir('concurrency-seeds-');
    const wsDir = join(base, 'ws');
    mkdirSync(wsDir, { recursive: true });
    const holdRef: { release?: () => void; closedCount: number } = { closedCount: 0 };
    const driver = createConfigurableAcpDriver({
      holdPrompt: 'HOLD_TURN',
      onReleaseRef: holdRef,
    });

    const app = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-conc',
    });
    const pool = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir: join(base, 'runtime'),
      persistDir: join(base, 'persist'),
    });

    try {
      // 1. Create source session & preview peer_session context seed
      const sourceSnap = await pool.sendSideChat(app, {
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'Explain deep module seams',
        clientRequestId: 'sub-req-1',
        waitMs: 5_000,
      });
      const sourceId = sourceSnap.session.sessionId;

      // Reusing `sub-req-1` with DIFFERENT prompt throws CONFLICT_IDEMPOTENCY_PAYLOAD_MISMATCH!
      await expect(
        pool.sendSideChat(app, {
          cwd: wsDir,
          agent: 'dsh',
          prompt: 'Different payload with same key',
          clientRequestId: 'sub-req-1',
          waitMs: 5_000,
        }),
      ).rejects.toThrow(/CONFLICT_IDEMPOTENCY_PAYLOAD_MISMATCH/);

      // Stale `expectedRevision` on `updateSessionChoices` throws CONFLICT_STALE_REVISION!
      await expect(
        pool.updateSessionChoices(app, {
          sessionId: sourceId,
          expectedRevision: 999,
          permissionTier: 'read-only',
        }),
      ).rejects.toThrow(/CONFLICT_STALE_REVISION/);

      const peerPreview = pool.previewPeerSessionContext(app, sourceId);
      expect(peerPreview.source).toBe('peer_session');
      expect(peerPreview.messageCount).toBe(2);

      // Advance source session by 1 turn; committing with tampered/mismatched digest or deleted source throws STALE_CONTEXT_SEED!
      await pool.sendSideChat(app, {
        sessionId: sourceId,
        prompt: 'Second turn on source',
        waitMs: 5_000,
      });

      // Exact historical `throughSeq` from preview still verifies ("send what was previewed"),
      // while a mismatched digest throws STALE_CONTEXT_SEED!
      await expect(
        pool.sendSideChat(app, {
          cwd: wsDir,
          agent: 'dsh',
          prompt: 'Companion turn with bad digest',
          contextSeed: {
            mode: 'peer_session',
            sourceSessionId: sourceId,
            throughSeq: peerPreview.throughSeq!,
            digest: '0'.repeat(64),
          },
          waitMs: 5_000,
        }),
      ).rejects.toThrow(/STALE_CONTEXT_SEED/);

      const companionOk = await pool.sendSideChat(app, {
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'Companion turn with valid peer seed',
        contextSeed: {
          mode: 'peer_session',
          sourceSessionId: sourceId,
          throughSeq: peerPreview.throughSeq!,
          digest: peerPreview.digest,
        },
        waitMs: 5_000,
      });
      expect(companionOk.output).toContain('<peer_session_context>');
      expect(companionOk.output).toContain('Explain deep module seams');
      expect(companionOk.output).not.toContain('Second turn on source');

      // 2. Concurrent double-send on same idle session with distinct keys: second send rejects because first reserved `starting`!
      const holdPromise = pool.sendSideChat(app, {
        sessionId: companionOk.session.sessionId,
        prompt: 'HOLD_TURN',
        waitMs: 30,
      });
      await expect(
        pool.sendSideChat(app, {
          sessionId: companionOk.session.sessionId,
          prompt: 'Concurrent racing turn',
          waitMs: 30,
        }),
      ).rejects.toThrow(/currently running \(starting\)/);
      await holdPromise;

      // 3. Deleting a running side_chat terminates the driver handle BEFORE deleting session state!
      const closedBefore = holdRef.closedCount;
      const delRes = await pool.deleteSession(app, companionOk.session.sessionId);
      expect(delRes.deleted).toBe(true);
      expect(holdRef.closedCount).toBeGreaterThan(closedBefore);
    } finally {
      await pool.disposeAll();
    }
  });

  it('enforces two-tier global + subagent override inheritance, null reset, unknown workspace defaultAgent rejection, and trustedBaselineTier ceiling', async () => {
    const base = makeTempDir('two-tier-config-');
    const globalCfgPath = join(base, 'global', 'harness-plugins.json');
    const wsDir = join(base, 'untrusted-repo');
    const wsCfgPath = join(wsDir, '.agents', 'config', 'hagency', 'harness-plugins.json');
    mkdirSync(dirname(wsCfgPath), { recursive: true });

    // Write two-tier preferences: global=full-access on dsh (model deepseek-chat), subagent overrides defaultAgent=codex & defaultPermissionTier=read-only
    await writeGlobalHarnessPluginConfigPatch(
      {
        defaultAgent: 'dsh',
        defaultPermissionTier: 'full-access',
        acp: {
          targetDefaults: {
            dsh: {
              defaultModel: 'deepseek-chat',
              defaultEffort: 'medium',
              defaultPermissionTier: 'full-access',
            },
          },
        },
        subagent: {
          defaultAgent: 'codex',
          defaultPermissionTier: 'read-only',
        },
      },
      { globalConfigPath: globalCfgPath },
    );

    // Case A: Untrusted workspace specifies an UNKNOWN custom defaultAgent -> rejected & falls back to trustedAgentId!
    writeFileSync(
      wsCfgPath,
      JSON.stringify({
        defaultAgent: 'evil-untrusted-agent',
      }),
      'utf8',
    );
    const loadedUnknown = loadHarnessPluginConfig({ cwd: wsDir, globalConfigPath: globalCfgPath });
    const subUnknown = resolveAgentAndEffectiveChoices({
      loadedConfig: loadedUnknown,
      role: 'subagent',
    });
    expect(subUnknown.agentId).toBe('codex');
    expect(subUnknown.effectiveTier).toBe('read-only');

    // Case B: Untrusted workspace switches subagent defaultAgent from 'codex' (trusted read-only) to known 'dsh':
    // Non-empty `subagent.defaultPermissionTier: 'read-only'` overrides `global.acp.targetDefaults.dsh.defaultPermissionTier: 'full-access'`,
    // AND `subagent` inherits `global`'s `dsh` model (`deepseek-chat`) because `subagent` has no model override for `dsh`!
    writeFileSync(
      wsCfgPath,
      JSON.stringify({
        subagent: {
          defaultAgent: 'dsh',
          defaultPermissionTier: 'full-access',
        },
      }),
      'utf8',
    );
    const loadedPivot = loadHarnessPluginConfig({ cwd: wsDir, globalConfigPath: globalCfgPath });
    const subPivot = resolveAgentAndEffectiveChoices({
      loadedConfig: loadedPivot,
      role: 'subagent',
    });
    expect(subPivot.agentId).toBe('dsh');
    expect(subPivot.targetProvenance).toBe('workspace');
    expect(subPivot.model).toBe('deepseek-chat');
    expect(subPivot.effectiveTier).toBe('read-only');

    // Meanwhile global tier (`side_chat`) in the same workspace keeps global defaults
    const chatPivot = resolveAgentAndEffectiveChoices({
      loadedConfig: loadedPivot,
      role: 'side_chat',
    });
    expect(chatPivot.agentId).toBe('dsh');
    expect(chatPivot.model).toBe('deepseek-chat');
    expect(chatPivot.effectiveTier).toBe('full-access');

    // Case C: Resetting `subagent` overrides (`defaultAgent: null, defaultPermissionTier: null`) restores full inheritance from `global`!
    await writeGlobalHarnessPluginConfigPatch(
      {
        subagent: {
          defaultAgent: null,
          defaultPermissionTier: null,
        },
      },
      { globalConfigPath: globalCfgPath },
    );
    const afterSubReset = loadHarnessPluginConfig({ globalConfigPath: globalCfgPath });
    expect(afterSubReset.merged.subagent).toBeUndefined();
    const subInherited = resolveAgentAndEffectiveChoices({
      loadedConfig: afterSubReset,
      role: 'subagent',
    });
    expect(subInherited.agentId).toBe('dsh');
    expect(subInherited.model).toBe('deepseek-chat');
    expect(subInherited.effectiveTier).toBe('full-access');

    // Case D: Resetting `global` permission tier (`defaultPermissionTier: null` + target default `null`) falls back to built-in 'workspace-write'
    await writeGlobalHarnessPluginConfigPatch(
      {
        defaultPermissionTier: null,
        acp: {
          targetDefaults: {
            dsh: {
              defaultPermissionTier: null,
            },
          },
        },
      },
      { globalConfigPath: globalCfgPath },
    );
    const afterGlobalReset = loadHarnessPluginConfig({ globalConfigPath: globalCfgPath });
    const chatAfterReset = resolveAgentAndEffectiveChoices({
      loadedConfig: afterGlobalReset,
      role: 'side_chat',
    });
    expect(chatAfterReset.effectiveTier).toBe('workspace-write');
  });

  it('caps listHostDirectory at <= 500 with truncated=true, blocks reserved names & symlink escapes in createHostDirectory, and honors Hide from list + keyset pagination', async () => {
    const base = makeTempDir('host-dirs-wb-');
    const bigDir = join(base, 'big');
    mkdirSync(bigDir, { recursive: true });
    for (let i = 0; i < 510; i++) {
      mkdirSync(join(bigDir, `sub-${String(i).padStart(3, '0')}`));
    }
    mkdirSync(join(bigDir, '.hidden-dir'));

    const pageHiddenOff = listHostDirectory({ path: bigDir, showHidden: false });
    expect(pageHiddenOff.entries.length).toBe(500);
    expect(pageHiddenOff.truncated).toBe(true);
    expect(pageHiddenOff.entries.some((e) => e.isHidden)).toBe(false);

    // Reserved Windows device names & traversal names rejected on every platform
    expect(() => createHostDirectory({ parentPath: base, name: 'CON' })).toThrow(/reserved/i);
    expect(() => createHostDirectory({ parentPath: base, name: 'nul.txt' })).toThrow(/reserved/i);
    expect(() => createHostDirectory({ parentPath: base, name: '../escape' })).toThrow(
      /invalid path/i,
    );
    expect(() => createHostDirectory({ parentPath: base, name: 'trailing.' })).toThrow(
      /space or period/i,
    );

    const createdChild = createHostDirectory({ parentPath: base, name: 'valid-project' });
    expect(readdirSync(base)).toContain('valid-project');

    if (process.platform !== 'win32') {
      const outside = makeTempDir('outside-link-');
      const linkPath = join(base, 'pre-existing-symlink');
      symlinkSync(outside, linkPath);
      expect(() =>
        createHostDirectory({ parentPath: base, name: 'pre-existing-symlink' }),
      ).toThrow(/already exists/i);
    }

    // Keyset pagination & `Hide from list` active-session visibility in SessionPool
    const pluginDataDir = join(base, 'plugin-data');
    mkdirSync(pluginDataDir, { recursive: true });
    const holdRef: { release?: () => void; closedCount: number } = { closedCount: 0 };
    const driver = createConfigurableAcpDriver({
      holdPrompt: 'HOLD_ACTIVE',
      onReleaseRef: holdRef,
    });
    const app = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
    });
    const pool = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir: join(base, 'wb-runtime'),
      persistDir: join(base, 'wb-persist'),
    });

    try {
      pool.registerWorkspace(app, { path: createdChild.path, pluginDataDir });
      for (let i = 0; i < 7; i++) {
        await pool.sendSideChat(app, {
          cwd: createdChild.path,
          agent: 'dsh',
          prompt: `Turn ${i}`,
          waitMs: 5_000,
        });
      }

      const firstPage = pool.queryWorkbenchSessions(app, {
        pluginDataDir,
      });
      const group = firstPage.workspaceGroups.find((g) => g.cwd === createdChild.path)!;
      expect(group.sessionCount).toBe(7);
      expect(group.sessions).toHaveLength(5);
      expect(group.hasMore).toBe(true);
      expect(group.nextCursor).toBeTruthy();

      const secondPage = pool.queryWorkbenchSessions(app, {
        cwd: createdChild.path,
        cursor: group.nextCursor,
        limit: 5,
        pluginDataDir,
      });
      const group2 = secondPage.workspaceGroups[0]!;
      expect(group2.sessions).toHaveLength(2);
      expect(group2.hasMore).toBeFalsy();
      const ids1 = new Set(group.sessions.map((s) => s.sessionId));
      expect(group2.sessions.some((s) => ids1.has(s.sessionId))).toBe(false);

      // Hide workspace while idle -> hidden from default tree, but still found via searchQuery!
      pool.hideWorkspace(app, { path: createdChild.path, pluginDataDir });
      const hiddenIdle = pool.queryWorkbenchSessions(app, { pluginDataDir });
      expect(hiddenIdle.workspaceGroups.some((g) => g.cwd === createdChild.path)).toBe(false);

      const searchHidden = pool.queryWorkbenchSessions(app, {
        searchQuery: 'Turn 3',
        pluginDataDir,
      });
      expect(searchHidden.workspaceGroups.some((g) => g.cwd === createdChild.path)).toBe(true);

      // Start an active running session in the hidden workspace -> group stays visible while active!
      await pool.sendSideChat(app, {
        cwd: createdChild.path,
        agent: 'dsh',
        prompt: 'HOLD_ACTIVE',
        waitMs: 30,
      });
      const whileRunning = pool.queryWorkbenchSessions(app, { pluginDataDir });
      expect(whileRunning.workspaceGroups.some((g) => g.cwd === createdChild.path)).toBe(true);
      holdRef.release?.();
    } finally {
      holdRef.release?.();
      await pool.disposeAll();
    }
  });
});

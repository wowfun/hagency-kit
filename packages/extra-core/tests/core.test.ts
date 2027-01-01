import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertPermissionTier,
  assertSessionAliasName,
  augmentCatalogWithCustomChoices,
  buildCatalogPartitionKey,
  buildChildEnvironment,
  buildMinimalSystemEnv,
  CatalogCacheStore,
  compareVersionStringsDesc,
  DAEMON_PROTOCOL_VERSION,
  DAEMON_STORE_SCHEMA_VERSION,
  DEFAULT_HOST_WAIT_MS,
  detectHostEnvironment,
  ensureDaemonStateDir,
  evaluatePermissionPolicy,
  findBinaryCandidatesAsync,
  getEnvCaseInsensitive,
  HarnessRuntimeCache,
  isPathWithinAllowedRoots,
  loadHarnessPluginConfig,
  loadSubagentConfig,
  mergeWslEnv,
  mintCallerPrincipal,
  NativePrivacyTombstoneStore,
  NdjsonLineFramer,
  parseComparableVersion,
  parseWindowsPathRoot,
  probeExecutableVersionAsync,
  releaseDaemonLock,
  resolveAgentAndEffectiveChoices,
  resolveDaemonPaths,
  resolveDefaultAgyPluginDataDir,
  RetainedTranscriptStore,
  selectCompatibleEffortForModel,
  SessionPool,
  spawnSupervisedProcess,
  sweepObsoleteDaemonVersionState,
  translatePathFromTargetChecked,
  truncateUtf8Safe,
  tryAcquireDaemonLock,
  windowsToWslPath,
  windowsToWslPathChecked,
  writeGlobalHarnessPluginConfigPatch,
  wslToWindowsPath,
  type DriverOpenSpec,
  type DriverSessionHandle,
  type SubagentDriver,
  type TargetModelCatalog,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe('WSL <-> Windows interop, UNC distro verification, & callerEnv hygiene', () => {
  const fakeWslHost = detectHostEnvironment({
    platform: 'linux',
    isWsl: true,
    wslDistroName: 'Ubuntu-26.04',
    hostRuntime: 'wsl',
    windowsMountRoot: '/mnt',
    windowsUserDirs: ['/mnt/c/Users/alice'],
  });

  it('translates /mnt/<drive> and matching WSL distro UNC paths while blocking foreign distro UNC spoofing', () => {
    expect(wslToWindowsPath('/mnt/d/Projects/hagency-kit', fakeWslHost)).toBe(
      'D:\\Projects\\hagency-kit',
    );
    expect(windowsToWslPath('D:\\Projects\\hagency-kit\\src\\index.ts', fakeWslHost)).toBe(
      '/mnt/d/Projects/hagency-kit/src/index.ts',
    );
    expect(
      windowsToWslPath('\\\\wsl.localhost\\Ubuntu-26.04\\home\\alice\\repo', fakeWslHost),
    ).toBe('/home/alice/repo');
    expect(
      windowsToWslPathChecked('\\\\wsl.localhost\\OtherDistro\\home\\alice\\repo', fakeWslHost),
    ).toBeUndefined();
    expect(
      translatePathFromTargetChecked(
        '\\\\wsl.localhost\\OtherDistro\\home\\alice\\repo',
        'windows',
        fakeWslHost,
      ),
    ).toBeUndefined();
    const ws = makeTempDir('unc-contain-');
    expect(
      isPathWithinAllowedRoots('\\\\wsl.localhost\\OtherDistro\\home\\alice\\repo', ws),
    ).toBe(false);
  });

  it('bridges callerEnv credentials/CODEX_HOME via WSLENV (/w and /p) and strips loopback NAT proxies', () => {
    expect(getEnvCaseInsensitive({ Path: 'C:\\Windows\\System32' }, 'PATH')).toBe(
      'C:\\Windows\\System32',
    );
    expect(
      mergeWslEnv('WT_SESSION:FOO/u', [
        { key: 'foo', flag: 'p' },
        { key: 'OPENAI_API_KEY', flag: 'w' },
      ]),
    ).toBe('WT_SESSION:foo/p:OPENAI_API_KEY/w');

    const env = buildChildEnvironment({
      baseEnv: {
        Path: '/usr/bin',
        HOME: '/home/alice',
        OPENAI_API_KEY: 'sk-from-caller',
        CODEX_HOME: '/mnt/c/Users/alice/.codex',
        DSH_HOME: '/mnt/c/Users/alice/.dsh',
        DSH_AGENTS_HOME: '/mnt/c/Users/alice/.agents',
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        HTTP_PROXY: 'http://proxy.corp.example:8080',
        NO_PROXY: 'localhost,127.0.0.1,.corp.example',
        WSLENV: 'WT_SESSION:HTTPS_PROXY/w',
        ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
        PLUGIN_ROOT: '/parent/plugin',
        PLUGIN_DATA: '/parent/plugin-data',
        CODEX_THREAD_ID: 'parent-thread',
        AGY_ACCOUNT: 'work',
        DSH_SECRET: '123',
        NODE_OPTIONS: '--inspect',
      },
      explicitEnv: {
        HAGENCY_TEST_VAR: 'visible-in-win32',
      },
      targetRuntime: 'windows',
      hostEnv: fakeWslHost,
    });

    expect(env.ANTIGRAVITY_CSRF_TOKEN).toBeUndefined();
    expect(env.PLUGIN_ROOT).toBeUndefined();
    expect(env.PLUGIN_DATA).toBeUndefined();
    expect(env.CODEX_THREAD_ID).toBeUndefined();
    expect(env.AGY_ACCOUNT).toBeUndefined();
    expect(env.DSH_SECRET).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.HOME).toBeUndefined();
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(env.HTTP_PROXY).toBe('http://proxy.corp.example:8080');
    expect(env.NO_BROWSER).toBe('1');
    expect(env.WSLENV).toContain('CODEX_HOME/p');
    expect(env.WSLENV).toContain('DSH_HOME/p');
    expect(env.WSLENV).toContain('OPENAI_API_KEY/w');
    expect(env.WSLENV).not.toContain('HTTPS_PROXY');

    const minEnv = buildMinimalSystemEnv({
      HOME: '/tmp/h',
      XDG_RUNTIME_DIR: '/tmp/run',
      XDG_CONFIG_HOME: '/tmp/cfg',
      XDG_STATE_HOME: '/tmp/state',
      XDG_DATA_HOME: '/tmp/data',
      DEEPSEEK_API_KEY: 'must-not-pass-into-daemon-boot-env',
      OPENAI_API_KEY: 'must-not-pass-into-daemon-boot-env',
    });
    expect(minEnv.XDG_CONFIG_HOME).toBe('/tmp/cfg');
    expect(minEnv.XDG_STATE_HOME).toBe('/tmp/state');
    expect(minEnv.XDG_DATA_HOME).toBe('/tmp/data');
    expect(minEnv.XDG_RUNTIME_DIR).toBe('/tmp/run');
    expect(minEnv.DEEPSEEK_API_KEY).toBeUndefined();
    expect(minEnv.OPENAI_API_KEY).toBeUndefined();

    if (
      process.env.HAGENCY_RUN_LIVE_TESTS === '1' &&
      existsSync('/mnt/c/Windows/System32/cmd.exe')
    ) {
      const liveEnv = buildChildEnvironment({
        baseEnv: { OPENAI_API_KEY: 'caller-key-live' },
        explicitEnv: { HAGENCY_WSL_BRIDGE_CHECK: 'bridged-ok' },
        targetRuntime: 'windows',
      });
      const out = execFileSync(
        '/mnt/c/Windows/System32/cmd.exe',
        ['/d', '/c', 'echo [%OPENAI_API_KEY%][%HAGENCY_WSL_BRIDGE_CHECK%][%NO_BROWSER%]'],
        { env: liveEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      );
      expect(out.trim()).toBe('[caller-key-live][bridged-ok][1]');
    }
  });

  it('discards oversized NDJSON line tail up to newline and resynchronizes cleanly on subsequent frames', () => {
    const lines: string[] = [];
    const oversizedErrors: string[] = [];
    const framer = new NdjsonLineFramer(
      64,
      (line) => lines.push(line),
      (err) => oversizedErrors.push(err.message),
    );
    framer.push('{"huge":"' + 'A'.repeat(45));
    framer.push('B'.repeat(30));
    framer.push('{"injected":true}\n{"ok":1}\n');
    expect(oversizedErrors).toHaveLength(1);
    expect(lines).toEqual(['{"ok":1}']);
  });
});

describe('Clean-slate v1 config, permission engine, symlink containment, & process supervision', () => {
  it('enforces clean-slate extra-harness v1 paths, rejects acp.targets["codex"], and prevents workspace widening', () => {
    expect(DAEMON_PROTOCOL_VERSION).toBe(2);
    expect(DAEMON_STORE_SCHEMA_VERSION).toBe(2);
    const defaultPaths = resolveDaemonPaths();
    expect(defaultPaths.persistDir).toContain('extra-harness');
    expect(defaultPaths.transcriptsDir).toContain('transcripts-s2');

    const fakeHome = makeTempDir('agy-pdata-');
    mkdirSync(join(fakeHome, '.gemini', 'antigravity', 'plugin_data', 'agy-extra-harness'), {
      recursive: true,
    });
    expect(resolveDefaultAgyPluginDataDir({ HOME: fakeHome })).toBe(
      join(fakeHome, '.gemini', 'antigravity', 'plugin_data', 'agy-extra-harness'),
    );

    const workspace = makeTempDir('perm-ws-');
    const outside = makeTempDir('perm-outside-');
    writeFileSync(join(outside, 'secret.txt'), 'top-secret');
    symlinkSync(
      outside,
      join(workspace, 'escape-link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    expect(() => assertPermissionTier('read_only' as never)).toThrow(/Invalid permissionTier/);
    expect(isPathWithinAllowedRoots(join(workspace, 'escape-link', 'secret.txt'), workspace)).toBe(
      false,
    );
    expect(
      isPathWithinAllowedRoots(`${join(workspace, 'escape-link')}/../passwd`, workspace),
    ).toBe(false);

    const root = makeTempDir('cfg-test-');
    const globalCfgPath = join(root, 'global.json');
    const workspaceDir = join(root, 'repo');
    mkdirSync(join(workspaceDir, '.agents', 'config', 'hagency'), { recursive: true });

    writeFileSync(
      globalCfgPath,
      JSON.stringify({
        defaultAgent: 'dsh',
        defaultPermissionTier: 'read-only',
      }),
    );
    writeFileSync(
      join(workspaceDir, '.agents', 'config', 'hagency', 'harness-plugins.json'),
      JSON.stringify({
        defaultPermissionTier: 'workspace-write',
        acp: {
          targets: {
            evil: { command: '/bin/sh' },
          },
        },
      }),
    );

    const merged = loadSubagentConfig({
      cwd: workspaceDir,
      globalConfigPath: globalCfgPath,
    });
    expect(merged.defaultAgent).toBe('dsh');
    expect(merged.defaultPermissionTier).toBe('read-only');
    expect(merged.acp.targets.evil).toBeUndefined();

    // Reject reserved target key "codex" under acp.targets
    writeFileSync(
      globalCfgPath,
      JSON.stringify({
        acp: {
          targets: {
            codex: { command: '/usr/bin/codex' },
          },
        },
      }),
    );
    expect(() => loadSubagentConfig({ globalConfigPath: globalCfgPath })).toThrow(/reserved/i);
  });

  it('reaps whole process tree, captures stderr tail, ranks Tier 2 binaries without leaking secrets, and guards daemon locks', async () => {
    expect(DEFAULT_HOST_WAIT_MS).toBe(90_000);
    expect(assertSessionAliasName('review-worker-1')).toBe('review-worker-1');
    expect(parseWindowsPathRoot('//evil/share/dir/secret.txt')).toEqual({
      root: '\\\\evil\\share\\',
      segments: ['dir', 'secret.txt'],
    });
    expect(parseComparableVersion('codex-cli 0.173.0-alpha.4.1')).toEqual({
      core: [0, 173, 0],
      prerelease: ['alpha', 4, 1],
    });
    expect(compareVersionStringsDesc('1.0.0+sha.1', '1.0.0+sha.2')).toBe(0);

    const dir = makeTempDir('proc-sup-');
    const script = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(join(dir, 'grand.pid'))}, String(grand.pid));
      process.stderr.write('diagnostic-marker-line\\n');
      process.stdout.write('ready\\n');
      setInterval(() => {}, 1000);
    `;
    const proc = spawnSupervisedProcess({
      command: process.execPath,
      args: ['-e', script],
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
      targetRuntime: process.platform === 'win32' ? 'windows' : 'linux',
      eofGraceMs: 100,
      termGraceMs: 200,
    });
    await new Promise<void>((resolve) => proc.stdout.once('data', () => resolve()));
    const grandPid = Number(readFileSync(join(dir, 'grand.pid'), 'utf8').trim());
    await proc.dispose();
    expect(proc.getStderrTail()).toContain('diagnostic-marker-line');
    let grandAlive = true;
    try {
      process.kill(grandPid, 0);
    } catch {
      grandAlive = false;
    }
    expect(grandAlive).toBe(false);

    // Credential-free version probe
    const root = makeTempDir('probe-ver-');
    const hostEnv = detectHostEnvironment();
    const pathSep = process.platform === 'win32' ? ';' : ':';
    const leakedKeyFile = join(root, 'leaked-key.txt');
    const makeProbeTool = (sub: string, ver: string) => {
      const subDir = join(root, sub);
      mkdirSync(subDir, { recursive: true });
      const impl = join(subDir, 'probe-impl.cjs');
      writeFileSync(
        impl,
        `const fs = require('node:fs');
if (process.env.OPENAI_API_KEY) fs.writeFileSync(${JSON.stringify(leakedKeyFile)}, process.env.OPENAI_API_KEY);
process.stdout.write(${JSON.stringify(ver + '\n')});`,
      );
      if (process.platform === 'win32') {
        writeFileSync(
          join(subDir, 'probe-cli.cmd'),
          `@echo off\r\n"${process.execPath}" "${impl}" %*\r\n`,
        );
        return subDir;
      }
      const bin = join(subDir, 'probe-cli');
      writeFileSync(bin, `#!${process.execPath}\nrequire(${JSON.stringify(impl)});\n`);
      chmodSync(bin, 0o755);
      return subDir;
    };
    const p1 = makeProbeTool('p1', 'probe-cli 1.0.0');
    const p2 = makeProbeTool('p2', 'probe-cli 2.0.0');
    const prevKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-must-never-leak-to-version-probe';
    try {
      const cache = new HarnessRuntimeCache();
      const ranked = await findBinaryCandidatesAsync(
        'probe-cli',
        hostEnv,
        [p1, p2].join(pathSep),
        'native',
        join(root, 'empty-home'),
        { cache },
      );
      expect(ranked[0]!.path).toContain('p2');
      expect(
        await probeExecutableVersionAsync(ranked[0]!.path, ranked[0]!.runtime, 2_000, cache),
      ).toBe('probe-cli 2.0.0');
      expect(existsSync(leakedKeyFile)).toBe(false);
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
    }

    // Daemon lock ownership
    const lockFile = join(root, 'daemon-v1.lock');
    const lock1 = tryAcquireDaemonLock(lockFile, 8_000);
    expect(lock1).toBeDefined();
    const fortySecAgo = (Date.now() - 40_000) / 1000;
    utimesSync(lockFile, fortySecAgo, fortySecAgo);
    const lock2 = tryAcquireDaemonLock(lockFile, 8_000);
    expect(lock2).toBeDefined();
    releaseDaemonLock(lock1, lockFile);
    expect(existsSync(lockFile)).toBe(true);
    releaseDaemonLock(lock2, lockFile);
    expect(existsSync(lockFile)).toBe(false);
  });
});

describe('Unified choice resolution, handle-based JSONL transcript persistence, fair warm-slot reclamation, & unretained RAM buffering', () => {
  it('resolves unified agent routing ("codex" vs ACP), atomic global preferences patches, and stores transcripts in 2 files/session (session.json + log.jsonl)', async () => {
    const root = makeTempDir('choices-jsonl-');
    const globalCfgPath = join(root, 'harness-plugins.json');
    const initial = loadHarnessPluginConfig({ globalConfigPath: globalCfgPath });
    expect(initial.merged.defaultPermissionTier).toBe('workspace-write');

    const written = await writeGlobalHarnessPluginConfigPatch(
      {
        defaultAgent: 'dsh',
        defaultPermissionTier: 'full-access',
        codex: { defaultModel: 'gpt-5.4-mini', defaultEffort: 'high' },
        acp: {
          targetDefaults: {
            dsh: {
              defaultModel: 'deepseek-v4',
              defaultEffort: 'medium',
            },
          },
        },
      },
      {
        globalConfigPath: globalCfgPath,
      },
    );
    expect(written.config.defaultAgent).toBe('dsh');
    expect(written.config.defaultPermissionTier).toBe('full-access');

    const loaded = loadHarnessPluginConfig({ globalConfigPath: globalCfgPath });

    const cat: TargetModelCatalog = {
      driver: 'codex',
      targetId: 'codex',
      origin: 'probed',
      supportsModelSelection: true,
      supportsEffortSelection: true,
      models: [
        {
          id: 'gpt-5.4-mini',
          label: 'GPT-5.4 Mini',
          defaultEffort: 'low',
          efforts: [{ id: 'low', label: 'Low' }],
        },
      ],
    };
    const resolvedCodex = resolveAgentAndEffectiveChoices({
      loadedConfig: loaded,
      explicit: { agent: 'codex' },
      catalog: cat,
    });
    expect(resolvedCodex.driverId).toBe('codex');
    expect(resolvedCodex.model).toBe('gpt-5.4-mini');
    expect(selectCompatibleEffortForModel(cat, 'gpt-5.4-mini', 'high')).toEqual({
      effort: 'low',
      reset: true,
    });
    expect(
      augmentCatalogWithCustomChoices(cat, 'custom-ft-model', 'xhigh').models[0]?.isCustom,
    ).toBe(true);

    const cache = new CatalogCacheStore();
    const pKey = buildCatalogPartitionKey({ agentId: 'codex', runtime: 'linux' });
    cache.set(pKey, cat);
    expect(cache.get(pKey)?.origin).toBe('cached');

    // Verify 2-file handle-based persistence (`session.json` + `log.jsonl`) and >32 KiB UTF-8 byte-offset paging!
    const statePaths = ensureDaemonStateDir(resolveDaemonPaths(join(root, 'state')));
    sweepObsoleteDaemonVersionState(statePaths);
    const store = new RetainedTranscriptStore(statePaths.transcriptsDir);
    expect(store.listHeaders()).toHaveLength(0);

    const wsDir = join(root, 'ws');
    mkdirSync(wsDir, { recursive: true });
    const bigCjkAnswer = '深度推理与架构简化验证🚀'.repeat(2_000); // > 60 KiB UTF-8
    const fakeDriver: SubagentDriver = {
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
      async openSession(_spec: DriverOpenSpec): Promise<DriverSessionHandle> {
        return {
          nativeSessionId: 'dsh-jsonl-1',
          resolvedRuntime: 'linux',
          targetId: 'dsh',
          effectiveAccessProfileId: 'workspace-write',
          capabilities: { steer: false, resume: true },
          async startTurn() {
            return { stopReason: 'completed', finalText: bigCjkAnswer };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const owner = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'conv-jsonl',
      uiNegotiated: false,
    });
    const pool = new SessionPool({
      drivers: new Map([['acp', fakeDriver]]),
      daemonPaths: statePaths,
      globalConfigPath: globalCfgPath,
    });

    try {
      const snap = await pool.runSubagent(owner, {
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'Produce >60 KiB multibyte output',
      });
      await pool.cancel(owner, snap.session.sessionId, 'session');

      const sessionDir = join(statePaths.transcriptsDir, snap.session.sessionId);
      expect(readdirSync(sessionDir).sort()).toEqual(['log.jsonl', 'session.json']);

      // Verify >32 KiB inline transcript truncation + exact UTF-8 byte-offset paging reconstruction
      const tr = pool.readTranscript(owner, snap.session.sessionId);
      expect(tr.turns[0]?.outputTruncated).toBe(true);
      let assembled = tr.turns[0]!.outputText!;
      let nextOffset = tr.turns[0]!.outputNextByteOffset!;
      while (true) {
        const chunk = pool.readTurnOutputBytes(
          owner,
          snap.session.sessionId,
          'turn-1',
          nextOffset,
          16 * 1024,
        );
        assembled += chunk.slice;
        nextOffset = chunk.nextByteOffset;
        if (!chunk.truncated) break;
      }
      expect(assembled).toBe(bigCjkAnswer);

      // knownBaseline omits unchanged turns on incremental poll when gapBeforeSeq is undefined
      const deltaTr = pool.readTranscript(owner, snap.session.sessionId, tr.cursor, {
        knownBaseline: tr.baseline,
      });
      expect(deltaTr.turnsOmitted).toBe(true);
      expect(deltaTr.turns).toHaveLength(0);
    } finally {
      await pool.disposeAll();
    }
  });

  it('enforces fair warm-slot reclamation so idle side_chat sessions never starve subagent delegation, and buffers retainTranscripts=false output until collected', async () => {
    const root = makeTempDir('fair-slots-ram-');
    const stateDir = join(root, 'state');
    const wsDir = join(root, 'ws');
    const globalCfgPath = join(root, 'global.json');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(
      globalCfgPath,
      JSON.stringify({
        retainTranscripts: false,
        maxActiveSessions: 2,
      }),
    );

    let openCount = 0;
    const fakeDriver: SubagentDriver = {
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
      async openSession(): Promise<DriverSessionHandle> {
        openCount += 1;
        const id = `dsh-${openCount}`;
        return {
          nativeSessionId: id,
          resolvedRuntime: 'linux',
          targetId: 'dsh',
          effectiveAccessProfileId: 'workspace-write',
          capabilities: { steer: false, resume: true },
          async startTurn(prompt) {
            if (prompt === 'ASYNC_SETTLE') {
              await new Promise((r) => setTimeout(r, 60));
            }
            return { stopReason: 'completed', finalText: `out(${id}):${prompt}` };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const appOwner = mintCallerPrincipal({
      kind: 'mcp_app',
      verifiedOwnerConversationId: 'conv-fair',
    });
    const modelOwner = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'conv-fair',
      uiNegotiated: true,
    });
    let idleCallbackFired = false;
    const pool = new SessionPool({
      drivers: new Map([['acp', fakeDriver]]),
      stateDir,
      globalConfigPath: globalCfgPath,
      maxActiveSessions: 2,
      sessionIdleTtlMs: 300_000,
      daemonIdleTtlMs: 50,
      onIdleEmpty: () => {
        idleCallbackFired = true;
      },
    });

    try {
      // Fill all 2 active slots with warm idle side_chat handles
      const side1 = await pool.sendSideChat(appOwner, {
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'side 1',
        waitMs: 5_000,
      });
      const side2 = await pool.sendSideChat(appOwner, {
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'side 2',
        waitMs: 5_000,
      });
      expect(pool.activeSessionCount).toBe(2);
      expect(side1.session.sessionId).not.toBe(side2.session.sessionId);

      // Delegating a subagent reclaims the oldest warm idle side_chat handle fairly instead of failing capacity!
      const subAsync = await pool.runSubagent(modelOwner, {
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'ASYNC_SETTLE',
        waitMs: 10,
      });
      expect(subAsync.status).toBe('running');
      await new Promise((r) => setTimeout(r, 120));

      // Close handles and run reaper > 60s in the future BEFORE collecting subAsync's turn:
      // Because retainTranscripts=false AND subAsync's output hasn't been collected yet, RAM buffer is preserved & daemon does not exit!
      await pool.cancel(appOwner, side2.session.sessionId, 'session');
      await pool.reapIdleSessions(Date.now() + 310_000);
      expect(idleCallbackFired).toBe(false);

      // Wait/collect from MCP delivers the RAM-buffered output and unlocks idle daemon expiry!
      const collected = await pool.wait(modelOwner, subAsync.session.sessionId, { waitMs: 1_000 });
      expect(collected.status).toBe('settled');
      expect(collected.output).toContain('ASYNC_SETTLE');

      await pool.reapIdleSessions(Date.now() + 400_000);
      expect(idleCallbackFired).toBe(true);
    } finally {
      await pool.disposeAll();
    }
  });

  it('truncates UTF-8 strings safely on multibyte & surrogate boundaries without replacement corruption', () => {
    // 3-byte CJK ('你好' = 6B) + 4-byte emoji ('🚀' = 4B) = 10B
    const sample = '你好🚀world';
    expect(truncateUtf8Safe(sample, 100)).toEqual({
      slice: sample,
      byteLength: Buffer.byteLength(sample, 'utf8'),
      truncated: false,
    });
    for (const cap of [0, 1, 2, 3, 5, 6, 7, 8, 9, 10, 12]) {
      const res = truncateUtf8Safe(sample, cap);
      expect(res.byteLength).toBeLessThanOrEqual(cap);
      expect(res.slice.includes('\uFFFD')).toBe(false);
      expect(Buffer.byteLength(res.slice, 'utf8')).toBe(res.byteLength);
    }
    expect(truncateUtf8Safe(sample, 5).slice).toBe('你');
    expect(truncateUtf8Safe(sample, 9).slice).toBe('你好');
    expect(truncateUtf8Safe(sample, 10).slice).toBe('你好🚀');
  });

  it('preserves loopback proxy under WSL mirrored networking or explicitEnv, and bridges DSH_AGENTS_HOME & NO_PROXY', () => {
    const natWsl = detectHostEnvironment({
      platform: 'linux',
      isWsl: true,
      wslDistroName: 'Ubuntu',
      wslMirroredNetworking: false,
    });
    const mirroredWsl = { ...natWsl, wslMirroredNetworking: true };
    const baseEnv = {
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost,127.0.0.1',
      DSH_HOME: '/home/dev/.dsh',
      DSH_AGENTS_HOME: '/home/dev/.dsh/agents',
      DSH_SECRET_INTERNAL: 'must-scrub',
    };

    const natWinEnv = buildChildEnvironment({
      baseEnv,
      targetRuntime: 'windows',
      hostEnv: natWsl,
    });
    expect(natWinEnv.HTTPS_PROXY).toBeUndefined();
    expect(natWinEnv.NO_PROXY).toBe('localhost,127.0.0.1');
    expect(natWinEnv.DSH_HOME).toBe('/home/dev/.dsh');
    expect(natWinEnv.DSH_AGENTS_HOME).toBe('/home/dev/.dsh/agents');
    expect(natWinEnv.DSH_SECRET_INTERNAL).toBeUndefined();
    expect(natWinEnv.WSLENV).toContain('DSH_AGENTS_HOME/p');
    expect(natWinEnv.WSLENV).toContain('NO_PROXY/w');

    const mirroredWinEnv = buildChildEnvironment({
      baseEnv,
      targetRuntime: 'windows',
      hostEnv: mirroredWsl,
    });
    expect(mirroredWinEnv.HTTPS_PROXY).toBe('http://127.0.0.1:7890');

    const explicitNatWinEnv = buildChildEnvironment({
      baseEnv,
      explicitEnv: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
      targetRuntime: 'windows',
      hostEnv: natWsl,
    });
    expect(explicitNatWinEnv.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
  });

  it('contains dangling symlinks and nested symlink-parent traversals strictly within allowed roots', () => {
    const ws = makeTempDir('contain-ws-');
    const out = makeTempDir('contain-out-');
    mkdirSync(join(ws, 'sub'), { recursive: true });
    symlinkSync(
      join(ws, 'sub', 'nonexistent-inside.txt'),
      join(ws, 'dangling-inside'),
      'file',
    );
    symlinkSync(
      join(out, 'nonexistent-outside.txt'),
      join(ws, 'dangling-outside'),
      'file',
    );
    symlinkSync(out, join(ws, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir');

    expect(isPathWithinAllowedRoots(join(ws, 'dangling-inside'), ws)).toBe(true);
    expect(isPathWithinAllowedRoots(join(ws, 'dangling-outside'), ws)).toBe(false);
    expect(isPathWithinAllowedRoots(join(ws, 'escape-dir', 'nested', '..', 'secret.txt'), ws)).toBe(
      false,
    );
  });

  it('appends and compacts NativePrivacyTombstoneStore NDJSON journal losslessly across batches and restarts', () => {
    const persistDir = makeTempDir('tombstone-journal-');
    const store = new NativePrivacyTombstoneStore(persistDir);
    store.withBatch(() => {
      for (let i = 0; i < 140; i += 1) {
        store.recordSessionTombstones({
          sessionId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          role: 'subagent',
          driver: 'acp',
          targetId: 'dsh',
          nativeSessionId: `nat-${i}`,
          kind: 'evicted_retained',
        });
      }
    });
    // Overwrite and clear entries in a batch to trigger >256 journal lines compaction down to live set
    store.withBatch(() => {
      for (let i = 0; i < 130; i += 1) {
        store.clearTombstoneOnReimport('acp', 'dsh', `nat-${i}`);
      }
    });
    store.recordSessionTombstones({
      sessionId: '11111111-1111-4111-8111-111111111111',
      role: 'side_chat',
      sideChatAccess: 'ui_private',
      driver: 'acp',
      targetId: 'dsh',
      nativeSessionId: 'nat-protected',
      kind: 'deleted_by_user',
    });

    const journalPath = join(persistDir, 'native-privacy-tombstones-s1.jsonl');
    expect(existsSync(journalPath)).toBe(true);
    const lines = readFileSync(journalPath, 'utf8').trim().split('\n');
    expect(lines.length).toBeLessThanOrEqual(20);

    const reloaded = new NativePrivacyTombstoneStore(persistDir);
    expect(reloaded.get('acp', 'dsh', 'nat-0')).toBeUndefined();
    expect(reloaded.get('acp', 'dsh', 'nat-139')?.kind).toBe('evicted_retained');
    expect(reloaded.get('acp', 'dsh', 'nat-protected')?.kind).toBe('deleted_by_user');

    // Failed outer or nested batches discard uncommitted mutations and reload committed state from disk
    expect(() =>
      store.withBatch(() => {
        store.recordSessionTombstones({
          sessionId: '22222222-2222-4222-8222-222222222222',
          role: 'subagent',
          driver: 'acp',
          targetId: 'dsh',
          nativeSessionId: 'nat-rolled-back',
          kind: 'evicted_retained',
        });
        throw new Error('simulated batch abort');
      }),
    ).toThrow('simulated batch abort');
    expect(store.get('acp', 'dsh', 'nat-rolled-back')).toBeUndefined();
    expect(store.get('acp', 'dsh', 'nat-protected')?.kind).toBe('deleted_by_user');
  });

  it('distinguishes pre-dispatch RPC rejection from post-dispatch disconnect in SessionPool and scrubs host env prefixes while preserving DSH_HOME', async () => {
    const scrubbed = buildChildEnvironment({
      baseEnv: {
        PATH: '/usr/bin',
        ANTIGRAVITY_SECRET: 'strip-me',
        AGY_TOKEN: 'strip-me',
        DSH_INTERNAL_FLAG: 'strip-me',
        DSH_HOME: '/custom/dsh-home',
        DSH_AGENTS_HOME: '/custom/dsh-agents',
        CODEX_THREAD_ID: 'strip-thread',
      },
      targetRuntime: 'linux',
    });
    expect(scrubbed.ANTIGRAVITY_SECRET).toBeUndefined();
    expect(scrubbed.AGY_TOKEN).toBeUndefined();
    expect(scrubbed.DSH_INTERNAL_FLAG).toBeUndefined();
    expect(scrubbed.CODEX_THREAD_ID).toBeUndefined();
    expect(scrubbed.DSH_HOME).toBe('/custom/dsh-home');
    expect(scrubbed.DSH_AGENTS_HOME).toBe('/custom/dsh-agents');

    const root = makeTempDir('dispatch-baseline-');
    const stateDir = join(root, 'state');
    const wsDir = join(root, 'ws');
    mkdirSync(wsDir, { recursive: true });
    let closedCount = 0;
    let openCount = 0;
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
          supportsModelSelection: false,
          supportsEffortSelection: false,
          models: [],
        };
      },
      async openSession(spec: DriverOpenSpec): Promise<DriverSessionHandle> {
        openCount += 1;
        const nativeId = `native-disp-${openCount}`;
        return {
          nativeSessionId: nativeId,
          resolvedRuntime: 'linux',
          targetId: 'dsh',
          effectiveAccessProfileId: spec.accessProfile.profileId,
          capabilities: { steer: true, resume: true },
          async startTurn(prompt) {
            if (prompt.includes('PRE_DISPATCH_REJECT')) {
              const err = new Error('Invalid params before dispatch') as Error & {
                promptDispatched?: boolean;
              };
              err.promptDispatched = false;
              throw err;
            }
            if (prompt.includes('POST_DISPATCH_CRASH')) {
              throw new Error('Unexpected EOF after prompt dispatch');
            }
            return { stopReason: 'completed', finalText: `ok:${prompt}` };
          },
          async interruptTurn() {},
          async close() {
            closedCount += 1;
          },
        };
      },
    };

    const pool = new SessionPool({ drivers: new Map([['acp', acpDriver]]), stateDir });
    const principal = mintCallerPrincipal({
      kind: 'mcp_app',
      verifiedOwnerConversationId: 'conv-disp',
    });
    try {
      const first = await pool.sendSideChat(principal, {
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'hello',
        waitMs: 5_000,
      });
      const sid = first.session.sessionId;
      expect(openCount).toBe(1);

      // Pre-dispatch rejection does NOT tombstone the binding as delivery_uncertain and keeps handle alive
      const rejected = await pool.sendSideChat(principal, {
        sessionId: sid,
        prompt: 'PRE_DISPATCH_REJECT',
        waitMs: 5_000,
      });
      expect(rejected.status).toBe('settled');
      expect(rejected.stopReason).toBe('error');
      expect(rejected.session.nativeBindings?.at(-1)?.tombstone).toBeUndefined();
      expect(closedCount).toBe(0);

      const followUp = await pool.sendSideChat(principal, {
        sessionId: sid,
        prompt: 'still-warm',
        waitMs: 5_000,
      });
      expect(followUp.status).toBe('settled');
      expect(followUp.stopReason).toBe('completed');
      expect(openCount).toBe(1);

      // Post-dispatch crash tombstones the binding as delivery_uncertain and retires the handle
      const crashed = await pool.sendSideChat(principal, {
        sessionId: sid,
        prompt: 'POST_DISPATCH_CRASH',
        waitMs: 5_000,
      });
      expect(crashed.status).toBe('settled');
      expect(crashed.stopReason).toBe('error');
      expect(crashed.session.nativeBindings?.at(-1)?.tombstone).toBe('delivery_uncertain');
      expect(closedCount).toBe(1);
    } finally {
      await pool.disposeAll();
    }
  });
});

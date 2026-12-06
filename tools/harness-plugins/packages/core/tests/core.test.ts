import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertSessionAliasName,
  augmentCatalogWithCustomChoices,
  buildCatalogPartitionKey,
  buildChildEnvironment,
  CatalogCacheStore,
  clampPermissionTier,
  compactEventsWithGapMarkers,
  compareVersionStringsDesc,
  ConfigRevisionConflictError,
  ConversationDefaultsStore,
  DaemonClient,
  DAEMON_PROTOCOL_VERSION,
  DAEMON_STORE_SCHEMA_VERSION,
  DEFAULT_HOST_WAIT_MS,
  DEFAULT_SUBAGENT_CONFIG,
  detectHostEnvironment,
  ensureDaemonStateDir,
  evaluatePermissionPolicy,
  findBinaryCandidatesAsync,
  getCachedExecutableVersion,
  getEnvCaseInsensitive,
  isPathWithinAllowedRoots,
  LegacyConfigHoldError,
  loadHarnessPluginConfig,
  loadSubagentConfig,
  mergeWslEnv,
  NdjsonLineFramer,
  parseComparableVersion,
  parseRoutingStubInfo,
  parseSessionIdFromStubOrUri,
  parseWindowsPathRoot,
  readGlobalConfigWithRevision,
  releaseDaemonLock,
  resolveDaemonPaths,
  resolveEffectiveSessionChoices,
  resolveWindowsUserDirsAsync,
  RETAINED_TTL_MS,
  RetainedTranscriptStore,
  selectCompatibleEffortForModel,
  SessionPool,
  spawnSupervisedProcess,
  startDaemonServer,
  sweepObsoleteDaemonVersionState,
  translatePathFromTargetChecked,
  truncateUtf8Safe,
  tryAcquireDaemonLock,
  tryAcquireMutexLock,
  windowsToWslPath,
  windowsToWslPathChecked,
  writeGlobalHarnessPluginConfigPatch,
  writeSessionRoutingStub,
  wslToWindowsPath,
  type DriverOpenSpec,
  type DriverSessionHandle,
  type DriverSessionSink,
  type SessionEvent,
  type SubagentDriver,
  type TargetModelCatalog,
} from '../src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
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
    // Foreign WSL distro UNC MUST fail closed in checked translation AND in path containment!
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
    expect(
      windowsToWslPath('\\\\wsl.localhost\\OtherDistro\\home\\alice\\repo', fakeWslHost),
    ).toBe('\\\\wsl.localhost\\OtherDistro\\home\\alice\\repo');
    const ws = makeTempDir('unc-contain-');
    expect(
      isPathWithinAllowedRoots('\\\\wsl.localhost\\OtherDistro\\home\\alice\\repo', ws),
    ).toBe(false);
  });

  it('bridges callerEnv credentials/CODEX_HOME via WSLENV (/w and /p) and looks up Windows Path case-insensitively', () => {
    expect(getEnvCaseInsensitive({ Path: 'C:\\Windows\\System32' }, 'PATH')).toBe(
      'C:\\Windows\\System32',
    );

    expect(
      mergeWslEnv('WT_SESSION:FOO/u', [
        { key: 'foo', flag: 'p' },
        { key: 'OPENAI_API_KEY', flag: 'w' },
      ]),
    ).toBe('WT_SESSION:foo/p:OPENAI_API_KEY/w');

    // Verify `baseEnv` (`callerEnv`) credentials & CODEX_HOME are exported into WSLENV,
    // while inherited WSL loopback proxies (`127.0.0.1`) are stripped (`P2 #16`) and corporate proxies + NO_PROXY pass through!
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
    expect(env.AGY_ACCOUNT).toBeUndefined();
    expect(env.DSH_SECRET).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.HOME).toBeUndefined();
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(env.HTTP_PROXY).toBe('http://proxy.corp.example:8080');
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,.corp.example');
    expect(env.DSH_HOME).toBe('/mnt/c/Users/alice/.dsh');
    expect(env.DSH_AGENTS_HOME).toBe('/mnt/c/Users/alice/.agents');
    expect(env.NO_BROWSER).toBe('1');
    expect(env.WSLENV).toContain('CODEX_HOME/p');
    expect(env.WSLENV).toContain('DSH_HOME/p');
    expect(env.WSLENV).toContain('DSH_AGENTS_HOME/p');
    expect(env.WSLENV).toContain('OPENAI_API_KEY/w');
    expect(env.WSLENV).not.toContain('HTTPS_PROXY');
    expect(env.WSLENV).toContain('HTTP_PROXY/w');
    expect(env.WSLENV).toContain('NO_PROXY/w');
    expect(env.WSLENV).toContain('HAGENCY_TEST_VAR/w');
    expect(env.WSLENV).toContain('NO_BROWSER/w');

    // Mirrored WSL2 networking (`/sys/class/net/loopback0`) preserves shared loopback proxies & prefers uppercase keys:
    const mirroredEnv = buildChildEnvironment({
      baseEnv: {
        https_proxy: 'http://127.0.0.1:7897',
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        NO_PROXY: 'localhost,127.0.0.1',
      },
      targetRuntime: 'windows',
      hostEnv: { ...fakeWslHost, wslMirroredNetworking: true },
    });
    expect(mirroredEnv.HTTPS_PROXY).toBe('http://127.0.0.1:7897');
    expect(mirroredEnv.WSLENV).toContain('HTTPS_PROXY/w');

    // In NAT mode (`wslMirroredNetworking: false`), `<local>` in `NO_PROXY` does NOT bypass loopback stripping, and bare `::1` is detected as loopback:
    const autoProxyEnv = buildChildEnvironment({
      baseEnv: {
        HTTP_PROXY: 'http://127.0.0.1:7897',
        ALL_PROXY: '::1',
        no_proxy: 'localhost,127.*,<local>',
      },
      targetRuntime: 'windows',
      hostEnv: fakeWslHost,
    });
    expect(autoProxyEnv.HTTP_PROXY).toBeUndefined();
    expect(autoProxyEnv.ALL_PROXY).toBeUndefined();
    expect(autoProxyEnv.WSLENV ?? '').not.toContain('HTTP_PROXY');

    // Explicit env still passes caller-intended proxy values through:
    const explicitProxyEnv = buildChildEnvironment({
      baseEnv: {},
      explicitEnv: { HTTP_PROXY: 'http://127.0.0.1:7897' },
      targetRuntime: 'windows',
      hostEnv: fakeWslHost,
    });
    expect(explicitProxyEnv.HTTP_PROXY).toBe('http://127.0.0.1:7897');
    expect(explicitProxyEnv.WSLENV).toContain('HTTP_PROXY/w');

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

    // Oversized line split across 3 chunks: tail `{"injected":true}` before `\n` MUST be discarded!
    framer.push('{"huge":"' + 'A'.repeat(45));
    framer.push('B'.repeat(30));
    framer.push('{"injected":true}\n{"ok":1}\n');

    expect(oversizedErrors).toHaveLength(1);
    expect(lines).toEqual(['{"ok":1}']);
  });
});

describe('Permission engine, strict tier validation, symlink containment, & fail-closed config', () => {
  it('rejects invalid permissionTier strings (e.g. "read_only") instead of bypassing maxPermissionTier', () => {
    const workspace = makeTempDir('perm-ws-');
    const outside = makeTempDir('perm-outside-');
    writeFileSync(join(outside, 'secret.txt'), 'top-secret');
    symlinkSync(
      outside,
      join(workspace, 'escape-link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    // P0 regression: typo `"read_only"` MUST throw in both clampPermissionTier and evaluatePermissionPolicy!
    expect(() =>
      clampPermissionTier('read_only' as never, 'workspace-write', 'read-only'),
    ).toThrow(/Invalid permissionTier/);
    expect(() =>
      evaluatePermissionPolicy({
        tier: 'read_only' as never,
        operation: 'write',
        cwd: workspace,
        paths: [join(workspace, 'a.ts')],
      }),
    ).toThrow(/Invalid permissionTier/);

    expect(isPathWithinAllowedRoots(join(workspace, '..cache', 'index.json'), workspace)).toBe(
      true,
    );
    expect(isPathWithinAllowedRoots(join(workspace, 'escape-link', 'secret.txt'), workspace)).toBe(
      false,
    );
    // HP-4 regression: `escape-link/..` traverses INTO parent of `outside` on the OS kernel —
    // lexical `normalize` BEFORE symlink resolution would wrongly collapse `escape-link/..` to `workspace`!
    expect(
      isPathWithinAllowedRoots(`${join(workspace, 'escape-link')}/../${ outside.split(/[/\\]/).pop() }/secret.txt`, workspace),
    ).toBe(false);
    expect(
      isPathWithinAllowedRoots(`${join(workspace, 'escape-link')}/../passwd`, workspace),
    ).toBe(false);

    if (process.platform !== 'win32') {
      symlinkSync(join(outside, 'nonexistent-target.txt'), join(workspace, 'dangling-escape'));
      expect(isPathWithinAllowedRoots(join(workspace, 'dangling-escape'), workspace)).toBe(false);
      symlinkSync(join(outside, 'nonexistent-subdir'), join(workspace, 'dangling-dir-escape'));
      expect(
        isPathWithinAllowedRoots(
          `${join(workspace, 'dangling-dir-escape')}/../secret.txt`,
          workspace,
        ),
      ).toBe(false);
    }

    expect(
      evaluatePermissionPolicy({
        tier: 'workspace-write',
        operation: 'write',
        cwd: workspace,
        paths: [],
      }),
    ).toBe('escalate');
    expect(
      evaluatePermissionPolicy({
        tier: 'auto-review',
        operation: 'execute',
        cwd: workspace,
        paths: [workspace],
      }),
    ).toBe('escalate');

    expect(clampPermissionTier('full-access', 'workspace-write', 'workspace-write')).toBe(
      'workspace-write',
    );
  });

  it('fails closed on invalid field values and unknown keys in trusted config, and prevents workspace widening', () => {
    const root = makeTempDir('cfg-test-');
    const globalCfgPath = join(root, 'global.json');
    const workspaceDir = join(root, 'repo');
    mkdirSync(join(workspaceDir, '.agents', 'config', 'hagency'), { recursive: true });

    writeFileSync(
      globalCfgPath,
      JSON.stringify({
        defaultPermissionTier: 'read-only',
        maxPermissionTier: 'workspace-write',
      }),
    );

    writeFileSync(
      join(workspaceDir, '.agents', 'config', 'hagency', 'harness-plugins.json'),
      JSON.stringify({
        defaultPermissionTier: 'workspace-write',
        maxPermissionTier: 'full-access',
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
    expect(merged.defaultPermissionTier).toBe('read-only');
    expect(merged.maxPermissionTier).toBe('workspace-write');
    expect(merged.acp.targets.evil).toBeUndefined();

    // P0 regression: typo value `"read_only"` in trusted config MUST throw (never widen to workspace-write)!
    writeFileSync(globalCfgPath, JSON.stringify({ maxPermissionTier: 'read_only' }));
    expect(() =>
      loadSubagentConfig({ cwd: workspaceDir, globalConfigPath: globalCfgPath }),
    ).toThrow(/Invalid.*maxPermissionTier/);

    // M-9 & U-4: Unknown forward-compatible keys warn on stderr without crashing, and `codex.commands.posix` maps cleanly!
    const warnings: string[] = [];
    const origStderrWrite = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      warnings.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      writeFileSync(
        globalCfgPath,
        JSON.stringify({
          maxPermissionTier: 'read-only',
          futureFieldV9: true,
          codex: { commands: { posix: '/usr/local/bin/codex' } },
        }),
      );
      const forwardCfg = loadSubagentConfig({
        cwd: workspaceDir,
        globalConfigPath: globalCfgPath,
      });
      expect(forwardCfg.maxPermissionTier).toBe('read-only');
      expect(forwardCfg.codex.commands.posix).toBe('/usr/local/bin/codex');
      expect(
        warnings.some((w) => w.includes('Ignoring unknown configuration key "futureFieldV9"')),
      ).toBe(true);
    } finally {
      process.stderr.write = origStderrWrite;
    }

    writeFileSync(globalCfgPath, '{ broken json');
    expect(() =>
      loadSubagentConfig({ cwd: workspaceDir, globalConfigPath: globalCfgPath }),
    ).toThrow(/Malformed JSON in trusted configuration file/);
  });
});

describe('Process supervisor, SessionPool single-deadline wait, reaper resilience, & strict owner isolation', () => {
  it('reaps whole process tree and captures stderr tail', async () => {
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

    await new Promise<void>((resolve) => {
      proc.stdout.once('data', () => resolve());
    });

    const { readFileSync } = await import('node:fs');
    const grandPid = Number(readFileSync(join(dir, 'grand.pid'), 'utf8').trim());
    expect(grandPid).toBeGreaterThan(0);

    await proc.dispose();
    expect(proc.getStderrTail()).toContain('diagnostic-marker-line');

    let grandAlive = true;
    try {
      process.kill(grandPid, 0);
    } catch {
      grandAlive = false;
    }
    expect(grandAlive).toBe(false);

    // Regression: writing to `proc.stdin` after child exits immediately MUST NOT emit an unhandled `EPIPE` error!
    const fastExit = spawnSupervisedProcess({
      command: process.execPath,
      args: ['-e', 'process.exit(1)'],
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
      targetRuntime: process.platform === 'win32' ? 'windows' : 'linux',
    });
    await fastExit.exited;
    expect(() => fastExit.stdin.write('{"jsonrpc":"2.0"}\n')).not.toThrow();
    await fastExit.dispose();

    // P1 #7 regression: wrapper exits immediately on stdin EOF while leaving a detached grandchild running.
    // Linux MUST retain the `pids-v5` ledger until `-pgid` is gone, and BOTH Linux & native Win32 MUST reap the grandchild on `dispose()`!
    const wrapperStateDir = makeTempDir('proc-wrapper-eof-');
    const wrapperLedgerDir = resolveDaemonPaths(wrapperStateDir).ledgerDir;
    const wrapperGrandPidFile = join(dir, 'wrapper-grand.pid');
    const wrapperScript = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
      });
      grand.unref();
      fs.writeFileSync(${JSON.stringify(wrapperGrandPidFile)}, String(grand.pid));
      process.stdout.write('wrapper-ready\\n');
      process.stdin.resume();
      process.stdin.on('end', () => process.exit(0));
    `;
    const wrapperProc = spawnSupervisedProcess({
      command: process.execPath,
      args: ['-e', wrapperScript],
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
      targetRuntime: process.platform === 'win32' ? 'windows' : 'linux',
      ledgerDir: wrapperLedgerDir,
      eofGraceMs: 100,
      termGraceMs: 200,
    });
    await new Promise<void>((r) => wrapperProc.stdout.once('data', () => r()));
    const wrapperGrandPid = Number(readFileSync(wrapperGrandPidFile, 'utf8').trim());
    expect(wrapperGrandPid).toBeGreaterThan(0);

    // Close stdin so the wrapper exits BEFORE `dispose()` runs!
    wrapperProc.stdin.end();
    await wrapperProc.exited;
    if (process.platform === 'linux') {
      const ledgerPath = join(wrapperLedgerDir, `${wrapperProc.pid}.json`);
      expect(existsSync(ledgerPath)).toBe(true);
    }

    await wrapperProc.dispose();
    let wrapperGrandAlive = true;
    try {
      process.kill(wrapperGrandPid, 0);
    } catch {
      wrapperGrandAlive = false;
    }
    expect(wrapperGrandAlive).toBe(false);
    if (process.platform === 'linux') {
      const ledgerPath = join(wrapperLedgerDir, `${wrapperProc.pid}.json`);
      expect(existsSync(ledgerPath)).toBe(false);
    }

    // Opt-in live interop regression: WSL -> Windows `cmd.exe /d /c call` handles spaced `.cmd` paths in temp dir (never inside checkout!)
    if (
      process.env.HAGENCY_RUN_LIVE_TESTS === '1' &&
      process.platform === 'linux' &&
      existsSync('/mnt/c/Windows/System32/cmd.exe') &&
      existsSync('/mnt/c/Windows/Temp')
    ) {
      const wslSpacedBase = mkdtempSync('/mnt/c/Windows/Temp/hagency-win-cmd-spaced-');
      try {
        const cmdFile = join(wslSpacedBase, 'spaced tool.cmd');
        writeFileSync(cmdFile, '@echo off\r\necho [%~1][%~2]\r\n');
        const cmdProc = spawnSupervisedProcess({
          command: cmdFile,
          args: ['acp', '--flag'],
          cwd: wslSpacedBase,
          env: { PATH: process.env.PATH ?? '' },
          targetRuntime: 'windows',
        });
        let out = '';
        cmdProc.stdout.on('data', (c) => {
          out += String(c);
        });
        const exitRes = await cmdProc.exited;
        expect(exitRes.exitCode).toBe(0);
        expect(out.trim()).toBe('[acp][--flag]');
      } finally {
        rmSync(wslSpacedBase, { recursive: true, force: true });
      }
    }
  });

  it('enforces single-deadline run(), strict anonymous owner isolation, reaper crash safety, concurrent approvals, and O(1) ring byte caps', async () => {
    const stateDir = makeTempDir('daemon-ipc-');
    const wsDir = makeTempDir('daemon-ws-');

    let releaseDelayedOpen!: () => void;
    let delayedHandleClosed = false;
    let delayedTurnStarted = false;

    const scriptedDriver: SubagentDriver = {
      driverId: 'mock',
      async listTargets() {
        return [];
      },
      async probeCatalog(opts) {
        return {
          driver: 'mock',
          targetId: opts.targetId ?? 'mock',
          origin: 'unknown',
          supportsModelSelection: true,
          supportsEffortSelection: true,
          models: [],
        };
      },
      async openSession(
        spec: DriverOpenSpec,
        sink: DriverSessionSink,
        signal?: AbortSignal,
      ): Promise<DriverSessionHandle> {
        if (spec.target === 'delayed-open') {
          // Simulate a driver that ignores startup AbortSignal and resolves late AFTER closeSession()
          await new Promise<void>((resolveP) => {
            releaseDelayedOpen = resolveP;
          });
          return {
            nativeSessionId: 'delayed-1',
            resolvedRuntime: 'wsl',
            targetId: 'delayed-open',
            effectivePermissionTier: spec.permissionTier,
            capabilities: { steer: true, resume: true },
            async startTurn() {
              delayedTurnStarted = true;
              return { stopReason: 'completed', finalText: 'should-never-run' };
            },
            async interruptTurn() {},
            async close() {
              delayedHandleClosed = true;
            },
          };
        }

        if (spec.target === 'slow-both') {
          await new Promise((r) => setTimeout(r, 120));
          return {
            nativeSessionId: 'slow-both-1',
            resolvedRuntime: 'wsl',
            targetId: 'slow-both',
            effectivePermissionTier: spec.permissionTier,
            capabilities: { steer: false, resume: true },
            async startTurn() {
              await new Promise((r) => setTimeout(r, 250));
              return { stopReason: 'completed', finalText: 'done-slow-both' };
            },
            async interruptTurn() {},
            async close() {},
          };
        }

        if (spec.target === 'always-fail-turn') {
          return {
            nativeSessionId: 'fail-handle',
            resolvedRuntime: 'wsl',
            targetId: 'always-fail-turn',
            effectivePermissionTier: spec.permissionTier,
            capabilities: { steer: false, resume: true },
            async startTurn() {
              return { stopReason: 'error', finalText: '', diagnostic: 'boom' };
            },
            async interruptTurn() {},
            async close() {},
          };
        }

        let turnNum = 0;
        return {
          nativeSessionId: 'native-mock-1',
          resolvedRuntime: 'wsl',
          targetId: 'mock-1',
          effectivePermissionTier: spec.permissionTier,
          capabilities: { steer: true, resume: true },
          async startTurn(prompt: string) {
            turnNum += 1;

            if (prompt === 'CONCURRENT_APPROVALS') {
              const [r1, r2] = await Promise.all([
                sink.requestAction({
                  kind: 'permission',
                  title: 'Req A',
                  operation: 'write',
                  scopeKey: 'file:A',
                  options: [{ optionId: 'allow-a', label: 'Allow A', kind: 'allow_once' }],
                }),
                sink.requestAction({
                  kind: 'permission',
                  title: 'Req B',
                  operation: 'write',
                  scopeKey: 'file:B',
                  options: [{ optionId: 'allow-b', label: 'Allow B', kind: 'allow_once' }],
                }),
              ]);
              return {
                stopReason: 'completed',
                finalText: `A=${r1.outcome};B=${r2.outcome}`,
              };
            }

            if (prompt === 'CHECK_SCOPED_REMEMBER') {
              const a = sink.evaluateAccess({ operation: 'write', scopeKey: 'file:A' });
              const b = sink.evaluateAccess({ operation: 'write', scopeKey: 'file:B' });
              return { stopReason: 'completed', finalText: `A=${a};B=${b}` };
            }

            if (prompt === 'CHECK_INLINE_WRITE_TIER') {
              // H-1 regression: evaluateAccess MUST see the CURRENT turn's requested permissionTier during startTurn!
              const decision = sink.evaluateAccess({
                operation: 'write',
                paths: [join(spec.cwd, 'inside.ts')],
              });
              return { stopReason: 'completed', finalText: `write=${decision}` };
            }

            if (prompt === 'COALESCE_TOOL_STREAM') {
              sink.emit({
                type: 'plan_updated',
                entries: [{ content: 'Keep plan alive', status: 'in_progress' }],
              });
              for (let i = 0; i < 500; i++) {
                sink.emit({
                  type: 'tool_call',
                  toolCallId: 'cmd-1',
                  title: 'pnpm test',
                  status: 'in_progress',
                  outputDelta: 'x',
                });
              }
              return { stopReason: 'completed', finalText: 'coalesced-ok' };
            }

            if (prompt === 'STREAM_TWO_CHUNKS') {
              sink.emit({ type: 'text_delta', text: 'chunkA' });
              await new Promise((r) => setTimeout(r, 60));
              sink.emit({ type: 'text_delta', text: 'chunkB' });
              await new Promise((r) => setTimeout(r, 80));
              return { stopReason: 'completed', finalText: 'chunkAchunkB' };
            }

            if (prompt === 'HUGE_SINGLE_DELTA') {
              const big = 'Z'.repeat(4 * 1024 * 1024);
              sink.emit({ type: 'text_delta', text: big });
              return { stopReason: 'completed', finalText: `len=${big.length}` };
            }

            return { stopReason: 'completed', finalText: `turn-${turnNum}:${prompt}` };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => {
      unhandled.push(e);
    };
    process.on('unhandledRejection', onUnhandled);

    const daemon = await startDaemonServer({
      drivers: [scriptedDriver],
      customStateDir: stateDir,
      reaperIntervalMs: 40,
    });

    try {
      await expect(
        startDaemonServer({ drivers: [scriptedDriver], customStateDir: stateDir }),
      ).rejects.toThrow(/already listening/);

      const clientA = new DaemonClient({
        daemonEntryScript: '/unused.js',
        customStateDir: stateDir,
        callerOwnerId: 'conv-A',
        autoStart: false,
      });
      const clientB = new DaemonClient({
        daemonEntryScript: '/unused.js',
        customStateDir: stateDir,
        callerOwnerId: 'conv-B',
        autoStart: false,
      });
      // Anonymous caller WITHOUT callerOwnerId MUST NOT bypass owner isolation!
      const clientAnonymous = new DaemonClient({
        daemonEntryScript: '/unused.js',
        customStateDir: stateDir,
        autoStart: false,
      });

      // 1. Single-deadline run(): 120ms startup + 250ms turn with waitMs=180 MUST return in <310ms (never 2*180=360ms+)
      const tStart = Date.now();
      const slowSnap = await clientA.run({
        driver: 'mock',
        target: 'slow-both',
        prompt: 'work',
        cwd: wsDir,
        waitMs: 180,
      });
      const runElapsed = Date.now() - tStart;
      expect(slowSnap.status).toBe('running');
      expect(runElapsed).toBeLessThan(320);
      await clientA.closeSession(slowSnap.session.sessionId);

      // 2. Delayed startup + close before openSession finishes -> late handle disposed, never runs turn
      const startingSnap = await clientA.run({
        driver: 'mock',
        target: 'delayed-open',
        prompt: 'hello',
        cwd: wsDir,
        waitMs: 0,
      });
      expect(startingSnap.status).toBe('running');
      const closedSummary = await clientA.closeSession(startingSnap.session.sessionId);
      expect(closedSummary.state).toBe('closed');
      releaseDelayedOpen?.();
      await new Promise((r) => setTimeout(r, 30));
      expect(delayedHandleClosed).toBe(true);
      expect(delayedTurnStarted).toBe(false);

      // 3. Concurrent approvals + strict anonymous & cross-conversation owner isolation + single-copy pendingRequests
      const concSnap = await clientA.run({
        driver: 'mock',
        prompt: 'CONCURRENT_APPROVALS',
        cwd: wsDir,
        permissionTier: 'workspace-write',
        waitMs: 5_000,
      });
      expect(concSnap.status).toBe('requires_action');
      expect(concSnap.pendingRequests?.length).toBe(2);

      // Neither Conversation B NOR an anonymous caller without callerOwnerId can see or touch conv-A's session!
      expect(await clientB.listSessions()).toHaveLength(0);
      expect(await clientAnonymous.listSessions()).toHaveLength(0);
      await expect(clientB.peek(concSnap.session.sessionId)).rejects.toThrow(
        /different host conversation/,
      );
      await expect(clientAnonymous.peek(concSnap.session.sessionId)).rejects.toThrow(
        /different host conversation/,
      );

      const [reqA, reqB] = concSnap.pendingRequests!;
      const afterFirst = await clientA.respond({
        sessionId: concSnap.session.sessionId,
        requestId: reqA!.requestId,
        resolution: { outcome: 'approved', rememberForSession: true },
        waitMs: 50,
      });
      expect(afterFirst.status).toBe('requires_action');
      expect(afterFirst.pendingRequests?.length).toBe(1);

      const afterSecond = await clientA.respond({
        sessionId: concSnap.session.sessionId,
        requestId: reqB!.requestId,
        resolution: { outcome: 'denied' },
        waitMs: 5_000,
      });
      expect(afterSecond.status).toBe('settled');
      expect(afterSecond.stopReason).toBe('completed');
      expect(afterSecond.output).toBe('A=approved;B=denied');

      const checkScope = await clientA.resume({
        sessionId: concSnap.session.sessionId,
        prompt: 'CHECK_SCOPED_REMEMBER',
        waitMs: 5_000,
      });
      expect(checkScope.output).toBe('A=allow;B=escalate');

      const checkDowngrade = await clientA.resume({
        sessionId: concSnap.session.sessionId,
        prompt: 'CHECK_SCOPED_REMEMBER',
        permissionTier: 'read-only',
        waitMs: 5_000,
      });
      expect(checkDowngrade.output).toBe('A=escalate;B=escalate');

      // 3b. H-1 & M-7: Per-turn downgrade applies BEFORE startTurn executes, and 500 streaming tool_call deltas coalesce!
      const fullWriteSnap = await clientA.resume({
        sessionId: concSnap.session.sessionId,
        prompt: 'CHECK_INLINE_WRITE_TIER',
        permissionTier: 'workspace-write',
        waitMs: 5_000,
      });
      expect(fullWriteSnap.output).toBe('write=allow');

      const roWriteSnap = await clientA.resume({
        sessionId: concSnap.session.sessionId,
        prompt: 'CHECK_INLINE_WRITE_TIER',
        permissionTier: 'read-only',
        waitMs: 5_000,
      });
      expect(roWriteSnap.output).toBe('write=escalate');

      const preCoalesceSeq = roWriteSnap.cursor;
      const coalescedSnap = await clientA.resume({
        sessionId: concSnap.session.sessionId,
        prompt: 'COALESCE_TOOL_STREAM',
        waitMs: 5_000,
      });
      expect(coalescedSnap.output).toBe('coalesced-ok');
      const modelSafePeek = await clientA.peek(concSnap.session.sessionId, preCoalesceSeq);
      expect('events' in modelSafePeek).toBe(false);
      const uiCoalesced = await clientA.readTranscript(concSnap.session.sessionId, preCoalesceSeq);
      expect(uiCoalesced.events.some((e) => e.payload.type === 'plan_updated')).toBe(true);
      const cmdToolEvents = uiCoalesced.events.filter(
        (e) => e.payload.type === 'tool_call' && e.payload.toolCallId === 'cmd-1',
      );
      expect(cmdToolEvents).toHaveLength(1);
      expect(
        (cmdToolEvents[0]!.payload as { type: 'tool_call'; outputDelta?: string }).outputDelta
          ?.length,
      ).toBe(500);

      // 4. Immutable readTranscript cursor + single 4 MiB delta capped in event ring (< 1 MiB) while full output returned
      const runningResumed = await clientA.resume({
        sessionId: concSnap.session.sessionId,
        prompt: 'STREAM_TWO_CHUNKS',
        waitMs: 20,
      });
      expect(runningResumed.status).toBe('running');
      expect(runningResumed.output).toBeUndefined();

      const tr1 = await clientA.readTranscript(concSnap.session.sessionId, 0);
      await new Promise((r) => setTimeout(r, 70));
      const tr2 = await clientA.readTranscript(concSnap.session.sessionId, tr1.cursor);
      const deltaTexts = tr2.events
        .filter((e) => e.payload.type === 'text_delta')
        .map((e) => (e.payload as { type: 'text_delta'; text: string }).text)
        .join('');
      expect(deltaTexts).toContain('chunkB');
      await clientA.wait(concSnap.session.sessionId, 5_000);

      const hugeTurn = await clientA.resume({
        sessionId: concSnap.session.sessionId,
        prompt: 'HUGE_SINGLE_DELTA',
        waitMs: 5_000,
      });
      expect(hugeTurn.output).toBe(`len=${4 * 1024 * 1024}`);
      const trHuge = await clientA.readTranscript(concSnap.session.sessionId, 0);
      const totalPeekJsonBytes = Buffer.byteLength(JSON.stringify(trHuge.events), 'utf8');
      expect(totalPeekJsonBytes).toBeLessThan(2 * 1024 * 1024);

      // 5. Twenty failed turns release handles immediately + unforced daemon.shutdown refused while 1 active session exists
      for (let i = 0; i < 20; i++) {
        const failedSnap = await clientA.run({
          driver: 'mock',
          target: 'always-fail-turn',
          prompt: 'fail',
          cwd: wsDir,
          waitMs: 2_000,
        });
        expect(failedSnap.status).toBe('settled');
        expect(failedSnap.stopReason).toBe('error');
        expect(failedSnap.session.state).toBe('failed');
      }
      expect(daemon.pool.activeSessionCount).toBe(1);
      expect(unhandled).toHaveLength(0);

      // 6. Malformed JSON-RPC envelopes (`null`, `123`, `[]`, `{}`) return -32600 WITHOUT crashing daemon!
      await new Promise<void>((resolveP, rejectP) => {
        const sock = connect(daemon.paths.socketPath);
        let buf = '';
        sock.on('data', (c) => {
          buf += String(c);
          const lines = buf.trim().split('\n').filter(Boolean);
          if (lines.length >= 4) {
            sock.destroy();
            try {
              for (const l of lines) {
                expect(JSON.parse(l).error.code).toBe(-32600);
              }
              resolveP();
            } catch (e) {
              rejectP(e);
            }
          }
        });
        sock.on('error', rejectP);
        sock.write('null\n123\n[]\n{}\n');
      });
      expect(unhandled).toHaveLength(0);

      // 7. Non-destructive `respond` validation: invalid decision/optionId rejects WITHOUT consuming pending request!
      const retrySnap = await clientA.run({
        driver: 'mock',
        prompt: 'CONCURRENT_APPROVALS',
        cwd: wsDir,
        permissionTier: 'workspace-write',
        waitMs: 5_000,
      });
      const retryReqA = retrySnap.pendingRequests![0]!;
      await expect(
        clientA.respond({
          sessionId: retrySnap.session.sessionId,
          requestId: retryReqA.requestId,
          resolution: { outcome: 'answers', answers: { x: 'wrong-kind' } },
        }),
      ).rejects.toThrow(/permission prompt/);
      await expect(
        clientA.respond({
          sessionId: retrySnap.session.sessionId,
          requestId: retryReqA.requestId,
          resolution: { outcome: 'selected', optionId: 'non-existent-option' },
        }),
      ).rejects.toThrow(/Invalid optionId/);
      // Request MUST still be pending and completable after invalid attempts!
      const afterValidRetry = await clientA.respond({
        sessionId: retrySnap.session.sessionId,
        requestId: retryReqA.requestId,
        resolution: { outcome: 'selected', optionId: 'allow-a' },
        waitMs: 50,
      });
      expect(afterValidRetry.status).toBe('requires_action');
      expect(afterValidRetry.pendingRequests?.length).toBe(1);
      const closedRetrySummary = await clientA.closeSession(retrySnap.session.sessionId);
      // Summary retains known targetId, nativeSessionId, and resolvedRuntime after close!
      expect(closedRetrySummary.targetId).toBe('mock-1');
      expect(closedRetrySummary.nativeSessionId).toBe('native-mock-1');
      expect(closedRetrySummary.resolvedRuntime).toBe('wsl');

      // 8. Oversized IPC frame (> 32 MiB) closes socket cleanly with -32600
      await expect(
        new Promise<void>((resolveP, rejectP) => {
          const sock = connect(daemon.paths.socketPath);
          let reply = '';
          sock.on('data', (c) => {
            reply += String(c);
          });
          sock.on('close', () => {
            if (reply.includes('-32600')) rejectP(new Error(reply));
            else resolveP();
          });
          sock.write(
            '{"jsonrpc":"2.0","id":1,"method":"daemon.hello","pad":"' +
              'x'.repeat(33 * 1024 * 1024) +
              '"}\n',
          );
        }),
      ).rejects.toThrow(/-32600/);

      clientA.disconnect();
      clientB.disconnect();
      clientAnonymous.disconnect();
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await daemon.close();
    }
  });

  it('holds capacity slot through close() teardown, blocks late turn completion after close, pages >256K outputs, and frees evicted ring slots immediately', async () => {
    const wsDir = makeTempDir('pool-lifecycle-');
    let releaseClose!: () => void;
    let resolveLateTurn!: (val: { stopReason: 'completed'; finalText: string }) => void;

    const lifecycleDriver: SubagentDriver = {
      driverId: 'lc',
      async listTargets() {
        return [];
      },
      async probeCatalog(opts) {
        return {
          driver: 'lc',
          targetId: opts.targetId ?? 'lc',
          origin: 'unknown',
          supportsModelSelection: true,
          supportsEffortSelection: true,
          models: [],
        };
      },
      async openSession(spec, sink) {
        return {
          nativeSessionId: 'lc-native-9',
          resolvedRuntime: 'windows',
          targetId: 'lc-win',
          effectivePermissionTier: spec.permissionTier,
          capabilities: { steer: false, resume: true },
          async startTurn(prompt) {
            if (prompt === 'PAGED_OUTPUT') {
              // Emit 180 distinct tool_calls of 8 KiB (~2.9 MiB UTF-16 > 2 MiB) to trigger ring eviction (< 256 slots so compaction doesn't run!)
              const chunk8k = 'Q'.repeat(8 * 1024);
              for (let i = 0; i < 180; i++) {
                sink.emit({
                  type: 'tool_call',
                  toolCallId: `tc-${i}`,
                  title: 'stream',
                  status: 'in_progress',
                  outputDelta: chunk8k,
                });
              }
              return {
                stopReason: 'completed',
                finalText: 'A'.repeat(200_000) + 'B'.repeat(120_000),
              };
            }
            return await new Promise((r) => {
              resolveLateTurn = r;
            });
          },
          async interruptTurn() {},
          async close() {
            await new Promise<void>((r) => {
              releaseClose = r;
            });
          },
        };
      },
    };

    const { SessionPool: Pool } = await import('../src/index.js');
    const pool = new Pool({
      drivers: new Map([['lc', lifecycleDriver]]),
      maxActiveSessions: 1,
    });

    try {
      // 1. Paged output & immediate ring slot eviction (< 256 items)
      const paged = await pool.run({
        driver: 'lc',
        prompt: 'PAGED_OUTPUT',
        cwd: wsDir,
        callerOwnerId: 'owner-1',
        waitMs: 5_000,
      });
      expect(paged.status).toBe('settled');
      expect(paged.stopReason).toBe('completed');
      expect(paged.outputTruncated).toBe(true);
      expect(paged.outputTotalChars).toBe(320_000);
      expect(paged.outputReturnedChars).toBe(16_384);

      const page2 = pool.peek(
        paged.session.sessionId,
        0,
        10,
        'owner-1',
        'lc',
        paged.outputReturnedChars!,
        320_000,
      );
      expect(page2.outputSlice?.length).toBe(262_144);
      expect(page2.outputHasMore).toBe(true);

      const page3 = pool.peek(
        paged.session.sessionId,
        0,
        10,
        'owner-1',
        'lc',
        paged.outputReturnedChars! + page2.outputSlice!.length,
        100_000,
      );
      expect(page3.outputSlice?.length).toBe(320_000 - 16_384 - 262_144);
      expect(page3.outputSlice?.endsWith('B')).toBe(true);
      expect(page3.outputHasMore).toBe(false);

      // Verify internal ring evicted slots are `undefined` immediately (not holding 3.2 MiB of references!)
      const internalSession = (pool as unknown as { sessions: Map<string, { ring: Array<unknown>; ringHead: number }> }).sessions.get(
        paged.session.sessionId,
      )!;
      expect(internalSession.ringHead).toBeGreaterThan(30);
      expect(internalSession.ringHead).toBeLessThan(256);
      for (let i = 0; i < internalSession.ringHead; i++) {
        expect(internalSession.ring[i]).toBeUndefined();
      }
      const closePaged = pool.close(paged.session.sessionId, 'owner-1', 'lc');
      releaseClose();
      await closePaged;

      // 2. Capacity held during slow close() + late turn result blocked after close()
      const running = await pool.run({
        driver: 'lc',
        prompt: 'LATE_TURN',
        cwd: wsDir,
        callerOwnerId: 'owner-1',
        waitMs: 30,
      });
      expect(running.status).toBe('running');
      expect(running.session.resolvedRuntime).toBe('windows');

      const closingPromise = pool.close(running.session.sessionId, 'owner-1', 'lc');
      await new Promise((r) => setTimeout(r, 20));
      // Slot MUST still be held (`1`) while `handle.close()` has not finished!
      expect(pool.activeSessionCount).toBe(1);
      await expect(
        pool.run({
          driver: 'lc',
          prompt: 'OVER_CAPACITY',
          cwd: wsDir,
          callerOwnerId: 'owner-1',
          waitMs: 10,
        }),
      ).rejects.toThrow(/capacity reached/);

      // Late turn finishes while session is closing -> MUST NOT restore output on closed session!
      resolveLateTurn({ stopReason: 'completed', finalText: 'GHOST_OUTPUT_AFTER_CLOSE' });
      releaseClose();
      const closedSummary = await closingPromise;
      expect(closedSummary.state).toBe('closed');
      expect(closedSummary.resolvedRuntime).toBe('windows');
      expect(closedSummary.nativeSessionId).toBe('lc-native-9');
      expect(pool.activeSessionCount).toBe(0);

      const afterCloseSnap = await pool.wait(running.session.sessionId, 0, 0, 'owner-1', 'lc');
      expect(afterCloseSnap.status).toBe('settled');
      expect(afterCloseSnap.session.state).toBe('closed');
      expect(afterCloseSnap.output).toBeUndefined();
    } finally {
      const disposePromise = pool.disposeAll();
      releaseClose?.();
      await disposePromise;
    }
  });

  it('guards reaper vs concurrent resume, shutdown admission, slim action_required ring, surrogate paging, caller XDG isolation, tightened maxPermissionTier, idle exit, and dead-PID locks', async () => {
    const wsDir = makeTempDir('r5-core-ws-');

    // P2 #20: Consistent Windows user profile resolution across distinct `HostEnvironment` instances sharing `windowsMountRoot`
    if (process.platform !== 'win32') {
      const fakeMnt = makeTempDir('fake-mnt-r5-');
      mkdirSync(join(fakeMnt, 'c', 'Users', 'bob'), { recursive: true });
      mkdirSync(join(fakeMnt, 'c', 'Users', 'Public'), { recursive: true });
      mkdirSync(join(fakeMnt, 'c', 'Windows', 'System32'), { recursive: true });
      const fakeCmdExe = join(fakeMnt, 'c', 'Windows', 'System32', 'cmd.exe');
      writeFileSync(fakeCmdExe, "#!/bin/sh\nprintf '%s\\r\\n' 'C:\\Users\\bob'\n");
      chmodSync(fakeCmdExe, 0o755);
      const host1 = detectHostEnvironment({
        platform: 'linux',
        isWsl: true,
        hostRuntime: 'wsl',
        windowsMountRoot: fakeMnt,
      });
      const host2 = detectHostEnvironment({
        platform: 'linux',
        isWsl: true,
        hostRuntime: 'wsl',
        windowsMountRoot: fakeMnt,
      });
      const dirs1 = await resolveWindowsUserDirsAsync(host1);
      const dirs2 = await resolveWindowsUserDirsAsync(host2);
      expect(dirs1).toEqual([join(fakeMnt, 'c', 'Users', 'bob')]);
      expect(dirs2).toEqual(dirs1);
    }

    // P2 #27: Dead-PID launcher lock is reclaimed immediately without waiting for lease expiry!
    const lockDir = makeTempDir('dead-lock-');
    const lockFile = join(lockDir, 'daemon-v7.lock');
    writeFileSync(lockFile, JSON.stringify({ pid: 99_999_999, createdAt: Date.now() - 500 }));
    const pastSec = (Date.now() - 500) / 1000;
    utimesSync(lockFile, pastSec, pastSec);
    const acquiredLock = tryAcquireDaemonLock(lockFile);
    expect(acquiredLock).toBeDefined();
    releaseDaemonLock(acquiredLock, lockFile);

    let releaseSlowClose1!: () => void;
    let releaseDisposeClose!: () => void;
    const sinksByTarget = new Map<string, DriverSessionSink>();

    const r5Driver: SubagentDriver = {
      driverId: 'r5',
      async listTargets() {
        return [];
      },
      async probeCatalog(opts) {
        return {
          driver: 'r5',
          targetId: opts.targetId ?? 'r5',
          origin: 'unknown',
          supportsModelSelection: true,
          supportsEffortSelection: true,
          models: [],
        };
      },
      async openSession(spec, sink) {
        const key = spec.target ?? 'default';
        sinksByTarget.set(key, sink);
        const initialTier = spec.permissionTier;
        let effectiveTier = spec.permissionTier;
        let turns = 0;

        return {
          nativeSessionId: `nat-${key}`,
          resolvedRuntime: 'wsl',
          targetId: key,
          get effectivePermissionTier() {
            return effectiveTier;
          },
          capabilities: { steer: false, resume: true },
          validateTierChange(nextTier) {
            if (key === 'static-full' && nextTier !== initialTier) {
              throw new Error(
                `Target "static-full" cannot downgrade from ${initialTier} to ${nextTier} in-place.`,
              );
            }
          },
          async startTurn(prompt, requestedTier) {
            turns += 1;
            const reqTier = requestedTier ?? effectiveTier;
            effectiveTier = reqTier;
            if (prompt === 'RESUMED_DURING_REAP') {
              await new Promise((r) => setTimeout(r, 35));
              return { stopReason: 'completed', finalText: `turn-${turns}:ok` };
            }
            if (prompt === 'BIG_ELICITATION') {
              const res = await sink.requestAction({
                kind: 'elicitation',
                title: 'Huge schema prompt',
                details: { hugeSchema: 'S'.repeat(2_200_000) },
              });
              return { stopReason: 'completed', finalText: `elicited:${res.outcome}` };
            }
            if (prompt === 'EMOJI_STREAM') {
              sink.emit({ type: 'text_delta', text: '😀a🚀b' });
              return { stopReason: 'completed', finalText: '😀a🚀b' };
            }
            return { stopReason: 'completed', finalText: `tier=${reqTier}` };
          },
          async interruptTurn() {},
          async close() {
            if (key === 'slow-reap-1') {
              await new Promise<void>((r) => {
                releaseSlowClose1 = r;
              });
            } else if (key === 'gated-dispose') {
              await new Promise<void>((r) => {
                releaseDisposeClose = r;
              });
            }
          },
        };
      },
    };

    const pool = new SessionPool({
      drivers: new Map([['r5', r5Driver]]),
      sessionIdleTtlMs: 5,
    });

    try {
      // 1. P1 #5: Reaper yields during slow close of session 1 while session 2 is concurrently resumed -> session 2 MUST NOT be closed!
      const s1 = await pool.run({
        driver: 'r5',
        target: 'slow-reap-1',
        prompt: 'INIT',
        cwd: wsDir,
        callerOwnerId: 'owner-r5',
        waitMs: 5_000,
      });
      const s2 = await pool.run({
        driver: 'r5',
        target: 'fast-reap-2',
        prompt: 'INIT',
        cwd: wsDir,
        callerOwnerId: 'owner-r5',
        waitMs: 5_000,
      });
      await new Promise((r) => setTimeout(r, 15));

      const reapPromise = pool.reapIdleSessions();
      await new Promise((r) => setTimeout(r, 10));
      const resumeS2Promise = pool.resume({
        sessionId: s2.session.sessionId,
        prompt: 'RESUMED_DURING_REAP',
        callerOwnerId: 'owner-r5',
        waitMs: 5_000,
      });
      releaseSlowClose1?.();

      const [, resumedS2] = await Promise.all([reapPromise, resumeS2Promise]);
      expect(resumedS2.status).toBe('settled');
      expect(resumedS2.stopReason).toBe('completed');
      expect(resumedS2.output).toBe('turn-2:ok');
      const s1AfterReap = await pool.wait(s1.session.sessionId, 0, 0, 'owner-r5', 'r5');
      expect(s1AfterReap.status).toBe('settled');
      expect(s1AfterReap.session.state).toBe('closed');

      // 2. P2 #15 + Round 6 Finding #10: Unexpected child exit while session is `idle` awaits `handle.close()` and then releases pool slot!
      expect(pool.activeSessionCount).toBe(1);
      sinksByTarget.get('fast-reap-2')?.onClosed?.('Simulated idle crash');
      await new Promise((r) => setTimeout(r, 10));
      expect(pool.activeSessionCount).toBe(0);
      const s2AfterCrash = await pool.wait(s2.session.sessionId, 0, 0, 'owner-r5', 'r5');
      expect(s2AfterCrash.status).toBe('settled');
      expect(s2AfterCrash.session.state).toBe('failed');
      expect(s2AfterCrash.diagnostic).toContain('Simulated idle crash');
    } finally {
      releaseSlowClose1?.();
      await pool.disposeAll();
    }

    const pool2 = new SessionPool({
      drivers: new Map([['r5', r5Driver]]),
      sessionIdleTtlMs: 60_000,
    });

    try {
      // 3. P1 #8 + Round 6 Finding #15: 2.2 MB elicitation sends `< 8 KiB` bounded preview on IPC,
      // supports `peek(requestId, detailsOffset, detailsLimit)` paging while pending, and leaves `< 2 KiB` after `respond`!
      const elicSnap = await pool2.run({
        driver: 'r5',
        target: 'elic',
        prompt: 'BIG_ELICITATION',
        cwd: wsDir,
        callerOwnerId: 'owner-r5',
        waitMs: 5_000,
      });
      expect(elicSnap.status).toBe('requires_action');
      expect(elicSnap.pendingRequests![0]!.details).toBeUndefined();
      expect(elicSnap.pendingRequests![0]!.detailsTruncated).toBe(true);
      expect(elicSnap.pendingRequests![0]!.detailsTotalChars).toBeGreaterThan(2_200_000);
      expect(Buffer.byteLength(JSON.stringify(elicSnap), 'utf8')).toBeLessThan(8_192);

      const pagedDetails = pool2.peek(
        elicSnap.session.sessionId,
        0,
        0,
        'owner-r5',
        'r5',
        undefined,
        undefined,
        elicSnap.pendingRequests![0]!.requestId,
        10_000,
        1_024,
      );
      expect(pagedDetails.detailsSlice).toHaveLength(1_024);
      expect(pagedDetails.detailsHasMore).toBe(true);

      const elicDone = await pool2.respond({
        sessionId: elicSnap.session.sessionId,
        requestId: elicSnap.pendingRequests![0]!.requestId,
        resolution: { outcome: 'answers', answers: { ok: true } },
        callerOwnerId: 'owner-r5',
        waitMs: 5_000,
      });
      expect(elicDone.status).toBe('settled');
      expect(elicDone.stopReason).toBe('completed');
      expect(elicDone.pendingRequests).toBeUndefined();
      const trElic = pool2.readTranscript({
        sessionId: elicSnap.session.sessionId,
        afterSeq: 0,
        callerOwnerId: 'owner-r5',
        expectedDriver: 'r5',
      });
      expect(Buffer.byteLength(JSON.stringify(trElic.events), 'utf8')).toBeLessThan(2_048);

      // 4. P2 #11: Surrogate-pair paging at `outputLimit=1` advances cleanly and UI `readTranscript` retains events!
      const emojiSnap = await pool2.run({
        driver: 'r5',
        target: 'emoji',
        prompt: 'EMOJI_STREAM',
        cwd: wsDir,
        callerOwnerId: 'owner-r5',
        waitMs: 5_000,
      });
      const pages: string[] = [];
      let offset = 0;
      for (let guard = 0; guard < 10; guard++) {
        const page = pool2.peek(emojiSnap.session.sessionId, 0, 0, 'owner-r5', 'r5', offset, 1);
        expect('events' in page).toBe(false);
        expect(page.outputSlice!.length).toBeGreaterThan(0);
        pages.push(page.outputSlice!);
        offset += page.outputSlice!.length;
        if (!page.outputHasMore) break;
      }
      expect(pages).toEqual(['😀', 'a', '🚀', 'b']);
      expect(pages.join('')).toBe('😀a🚀b');
      const eventsStillAvailable = pool2.readTranscript({
        sessionId: emojiSnap.session.sessionId,
        afterSeq: 0,
        callerOwnerId: 'owner-r5',
        expectedDriver: 'r5',
      });
      expect(eventsStillAvailable.events.length).toBeGreaterThan(0);

      // 5. P1 #10 & P2 #23: Per-caller `XDG_CONFIG_HOME` / `HOME` isolation AND tightened `maxPermissionTier` on `resume`!
      const xdgRo = makeTempDir('xdg-ro-');
      mkdirSync(join(xdgRo, 'hagency'), { recursive: true });
      writeFileSync(
        join(xdgRo, 'hagency', 'harness-plugins.json'),
        JSON.stringify({ maxPermissionTier: 'read-only' }),
      );

      const homeFallbackRo = makeTempDir('home-fallback-ro-');
      mkdirSync(join(homeFallbackRo, '.config', 'hagency'), { recursive: true });
      writeFileSync(
        join(homeFallbackRo, '.config', 'hagency', 'harness-plugins.json'),
        JSON.stringify({ maxPermissionTier: 'read-only' }),
      );

      const xdgDynamic = makeTempDir('xdg-dyn-');
      mkdirSync(join(xdgDynamic, 'hagency'), { recursive: true });
      writeFileSync(
        join(xdgDynamic, 'hagency', 'harness-plugins.json'),
        JSON.stringify({ maxPermissionTier: 'full-access' }),
      );

      const sCallerRo = await pool2.run({
        driver: 'r5',
        target: 'caller-ro',
        prompt: 'CHECK',
        permissionTier: 'full-access',
        cwd: wsDir,
        callerOwnerId: 'owner-r5',
        callerEnv: { XDG_CONFIG_HOME: xdgRo },
        waitMs: 5_000,
      });
      expect(sCallerRo.output).toBe('tier=read-only');

      // Caller WITHOUT `XDG_CONFIG_HOME` resolves its own `HOME/.config` rather than inheriting daemon `process.env.XDG_CONFIG_HOME`!
      const sCallerHome = await pool2.run({
        driver: 'r5',
        target: 'caller-home',
        prompt: 'CHECK',
        permissionTier: 'full-access',
        cwd: wsDir,
        callerOwnerId: 'owner-r5',
        callerEnv: { HOME: homeFallbackRo },
        waitMs: 5_000,
      });
      expect(sCallerHome.output).toBe('tier=read-only');

      const sDynFull = await pool2.run({
        driver: 'r5',
        target: 'static-full',
        prompt: 'CHECK',
        permissionTier: 'full-access',
        cwd: wsDir,
        callerOwnerId: 'owner-r5',
        callerEnv: { XDG_CONFIG_HOME: xdgDynamic },
        waitMs: 5_000,
      });
      expect(sDynFull.output).toBe('tier=full-access');

      // Tighten global `maxPermissionTier` to `read-only` -> `resume` re-clamps AND retires handle that refuses downgrade!
      writeFileSync(
        join(xdgDynamic, 'hagency', 'harness-plugins.json'),
        JSON.stringify({ maxPermissionTier: 'read-only' }),
      );
      await expect(
        pool2.resume({
          sessionId: sDynFull.session.sessionId,
          prompt: 'CHECK',
          callerOwnerId: 'owner-r5',
          callerEnv: { XDG_CONFIG_HOME: xdgDynamic },
          waitMs: 5_000,
        }),
      ).rejects.toThrow(/cannot downgrade/);
      const retiredSnap = await pool2.wait(sDynFull.session.sessionId, 0, 0, 'owner-r5', 'r5');
      expect(retiredSnap.status).toBe('settled');
      expect(retiredSnap.session.state).toBe('closed');

      // 6. P1 #6: `disposeAll()` blocks concurrent `run()` admissions immediately and shares teardown promise!
      await pool2.run({
        driver: 'r5',
        target: 'gated-dispose',
        prompt: 'CHECK',
        cwd: wsDir,
        callerOwnerId: 'owner-r5',
        waitMs: 5_000,
      });
      const d1 = pool2.disposeAll();
      const d2 = pool2.disposeAll();
      await expect(
        pool2.run({
          driver: 'r5',
          target: 'late-admit',
          prompt: 'CHECK',
          cwd: wsDir,
          callerOwnerId: 'owner-r5',
          waitMs: 100,
        }),
      ).rejects.toThrow(/shutting down/);
      releaseDisposeClose();
      await Promise.all([d1, d2]);
    } finally {
      releaseDisposeClose?.();
      await pool2.disposeAll();
    }
  });

  it('prefers highest --version within 3s budget when Tier 2 discovers multiple same-named executables and falls back to first match on timeout/tie', async () => {
    // 1. SemVer + prerelease precedence rules
    expect(parseComparableVersion('codex-cli 0.173.0-alpha.4.1')).toEqual({
      core: [0, 173, 0],
      prerelease: ['alpha', 4, 1],
    });
    expect(parseComparableVersion('opencode v2.4.3')).toEqual({
      core: [2, 4, 3],
      prerelease: [],
    });
    const samples = [
      'codex-cli 0.116.0',
      'codex-cli 0.173.0-alpha.4.1',
      'codex-cli 0.173.0',
      'codex-cli 0.173.0-rc.1',
      'codex-cli 0.173.0-alpha.12',
    ];
    expect([...samples].sort(compareVersionStringsDesc)).toEqual([
      'codex-cli 0.173.0',
      'codex-cli 0.173.0-rc.1',
      'codex-cli 0.173.0-alpha.12',
      'codex-cli 0.173.0-alpha.4.1',
      'codex-cli 0.116.0',
    ]);
    expect(compareVersionStringsDesc('1.0.0+sha.1', '1.0.0+sha.2')).toBe(0);

    const root = makeTempDir('tier2-ver-');
    const pathSep = process.platform === 'win32' ? ';' : ':';
    const isolatedHome = join(root, 'empty-home');
    mkdirSync(isolatedHome, { recursive: true });

    const makeMockTool = (subDir: string, binBase: string, cjsBody: string): { dir: string; bin: string } => {
      const d = join(root, subDir);
      mkdirSync(d, { recursive: true });
      const impl = join(d, `${binBase}-impl.cjs`);
      writeFileSync(impl, cjsBody);
      if (process.platform === 'win32') {
        const cmd = join(d, `${binBase}.cmd`);
        writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${impl}" %*\r\n`);
        return { dir: d, bin: cmd };
      }
      const sh = join(d, binBase);
      writeFileSync(sh, `#!${process.execPath}\nrequire(${JSON.stringify(impl)});\n`);
      chmodSync(sh, 0o755);
      return { dir: d, bin: sh };
    };

    const hostEnv = detectHostEnvironment();

    // 2. Single match: ZERO `--version` subprocess spawns!
    const singleCountFile = join(root, 'single-count.txt');
    writeFileSync(singleCountFile, '0');
    const single = makeMockTool(
      'single-dir',
      'my-uniq-tool',
      `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(singleCountFile)}, '1'); process.stdout.write('1.0.0\\n');`,
    );
    const singleHits = await findBinaryCandidatesAsync(
      'my-uniq-tool',
      hostEnv,
      single.dir,
      'native',
      isolatedHome,
    );
    expect(singleHits).toHaveLength(1);
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(singleCountFile, 'utf8')).toBe('0');

    // 3. Multiple matches within budget + crashing shim immunity (`exit 1` emitting `Node.js v99.99.99` MUST NOT win!)
    const crashShim = makeMockTool(
      'p0-crash',
      'multi-cli',
      `process.stderr.write('Error: broken\\nNode.js v99.99.99\\n'); process.exit(1);`,
    );
    const oldVer = makeMockTool(
      'p1-old',
      'multi-cli',
      `process.stdout.write('multi-cli 0.116.0\\n');`,
    );
    const stableNewest = makeMockTool(
      'p2-stable',
      'multi-cli',
      `process.stdout.write('multi-cli 0.173.0\\n');`,
    );
    const alphaSameCore = makeMockTool(
      'p3-alpha',
      'multi-cli',
      `process.stdout.write('multi-cli 0.173.0-alpha.4.1\\n');`,
    );

    const ranked = await findBinaryCandidatesAsync(
      'multi-cli',
      hostEnv,
      [crashShim.dir, oldVer.dir, stableNewest.dir, alphaSameCore.dir].join(pathSep),
      'native',
      isolatedHome,
    );
    expect(ranked.map((r) => r.path)).toEqual([
      stableNewest.bin,
      alphaSameCore.bin,
      oldVer.bin,
      crashShim.bin,
    ]);

    // 4. Timeout > budget fallback (`versionRankBudgetMs: 180`):
    //    Subcase A: first is fast (1.0.0), second is slow (>180ms, 9.9.9) -> selects FIRST match & kills slow child!
    const slowPidFile = join(root, 'slow-ver.pid');
    const fastFirst = makeMockTool(
      't-fast1',
      'slow-cli-a',
      `process.stdout.write('slow-cli 1.0.0\\n');`,
    );
    const slowSecond = makeMockTool(
      't-slow2',
      'slow-cli-a',
      `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(slowPidFile)}, String(process.pid)); setTimeout(() => process.stdout.write('slow-cli 9.9.9\\n'), 5000);`,
    );
    const t0 = Date.now();
    const fallbackA = await findBinaryCandidatesAsync(
      'slow-cli-a',
      hostEnv,
      [fastFirst.dir, slowSecond.dir].join(pathSep),
      'native',
      isolatedHome,
      { versionRankBudgetMs: 180 },
    );
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(fallbackA[0]!.path).toBe(fastFirst.bin);
    if (existsSync(slowPidFile)) {
      await new Promise((r) => setTimeout(r, 80));
      const pid = Number(readFileSync(slowPidFile, 'utf8').trim());
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }

    //    Subcase B: first is slow (>180ms, 2.0.0), second is fast but OLDER (0.5.0) -> timeout falls back to FIRST match!
    const slowFirst = makeMockTool(
      't-slow1',
      'slow-cli-b',
      `setTimeout(() => process.stdout.write('slow-cli 2.0.0\\n'), 5000);`,
    );
    const olderFastSecond = makeMockTool(
      't-fast2',
      'slow-cli-b',
      `process.stdout.write('slow-cli 0.5.0\\n');`,
    );
    const fallbackB = await findBinaryCandidatesAsync(
      'slow-cli-b',
      hostEnv,
      [slowFirst.dir, olderFastSecond.dir].join(pathSep),
      'native',
      isolatedHome,
      { versionRankBudgetMs: 180 },
    );
    expect(fallbackB[0]!.path).toBe(slowFirst.bin);

    // 5. Equal-version tie preserves leftmost PATH match
    const tie1 = makeMockTool('tie-1', 'tie-cli', `process.stdout.write('tie-cli 1.5.0\\n');`);
    const tie2 = makeMockTool('tie-2', 'tie-cli', `process.stdout.write('tie-cli 1.5.0\\n');`);
    const tied = await findBinaryCandidatesAsync(
      'tie-cli',
      hostEnv,
      [tie1.dir, tie2.dir].join(pathSep),
      'native',
      isolatedHome,
    );
    expect(tied.map((r) => r.path)).toEqual([tie1.bin, tie2.bin]);
  });

  it('covers Round 6 Windows UNC roots, live symlink re-canonicalization, credential-free probes, lifecycle invariants, and lock ownership', async () => {
    expect(DEFAULT_HOST_WAIT_MS).toBe(90_000);

    // 1. Finding #1: Unified Windows root parser recognizes forward-slash UNC and rejects invalid forms
    expect(parseWindowsPathRoot('//evil/share/dir/secret.txt')).toEqual({
      root: '\\\\evil\\share\\',
      segments: ['dir', 'secret.txt'],
    });
    expect(parseWindowsPathRoot('//?/UNC/evil/share/a.txt')).toEqual({
      root: '\\\\evil\\share\\',
      segments: ['a.txt'],
    });
    expect(() => parseWindowsPathRoot('///triple/slash')).toThrow(/malformed/i);
    expect(() => parseWindowsPathRoot('\\\\serveronly')).toThrow(/malformed/i);
    expect(() => parseWindowsPathRoot('\\root-relative')).toThrow(/malformed/i);
    expect(() => parseWindowsPathRoot('/posix/absolute')).toThrow(/malformed/i);
    expect(() => parseWindowsPathRoot('C:drive-relative')).toThrow(/drive-relative/i);
    expect(parseWindowsPathRoot('sub/relative/file.txt')).toBeUndefined();

    // 2. Finding #5: `--version` probes receive minimal credential-free env (never inheriting OPENAI_API_KEY)
    const root = makeTempDir('r6-core-');
    const hostEnv = detectHostEnvironment();
    const pathSep = process.platform === 'win32' ? ';' : ':';
    const leakedKeyFile = join(root, 'leaked-key.txt');
    const makeProbeTool = (sub: string, ver: string) => {
      const dir = join(root, sub);
      mkdirSync(dir, { recursive: true });
      const impl = join(dir, 'probe-impl.cjs');
      writeFileSync(
        impl,
        `const fs = require('node:fs');
if (process.env.OPENAI_API_KEY) {
  fs.writeFileSync(${JSON.stringify(leakedKeyFile)}, process.env.OPENAI_API_KEY);
}
process.stdout.write(${JSON.stringify(ver + '\n')});`,
      );
      if (process.platform === 'win32') {
        const cmd = join(dir, 'probe-cli.cmd');
        writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${impl}" %*\r\n`);
        return dir;
      }
      const bin = join(dir, 'probe-cli');
      writeFileSync(bin, `#!${process.execPath}\nrequire(${JSON.stringify(impl)});\n`);
      chmodSync(bin, 0o755);
      return dir;
    };
    const p1 = makeProbeTool('p1', 'probe-cli 1.0.0');
    const p2 = makeProbeTool('p2', 'probe-cli 2.0.0');
    const prevKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-must-never-leak-to-version-probe';
    try {
      const ranked = await findBinaryCandidatesAsync(
        'probe-cli',
        hostEnv,
        [p1, p2].join(pathSep),
        'native',
        join(root, 'empty-home'),
      );
      expect(ranked[0]!.path).toContain('p2');
      expect(getCachedExecutableVersion(ranked[0]!.path)).toBe('probe-cli 2.0.0');
      expect(existsSync(leakedKeyFile)).toBe(false);
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
    }

    // 3. Finding #11: Live lock at 7s (within 8s connectTimeout) is NOT stolen, and evicted lock cannot delete successor's lock!
    const lockFile = join(root, 'daemon-v7.lock');
    const lock1 = tryAcquireDaemonLock(lockFile, 8_000);
    expect(lock1).toBeDefined();
    const sevenSecAgo = (Date.now() - 7_000) / 1000;
    utimesSync(lockFile, sevenSecAgo, sevenSecAgo);
    expect(tryAcquireDaemonLock(lockFile, 8_000)).toBeUndefined();

    // Simulate lease expiry (> 32s) + successor acquisition: `releaseDaemonLock(lock1)` MUST NOT unlink `lock2`!
    const fortySecAgo = (Date.now() - 40_000) / 1000;
    utimesSync(lockFile, fortySecAgo, fortySecAgo);
    const lock2 = tryAcquireDaemonLock(lockFile, 8_000);
    expect(lock2).toBeDefined();
    releaseDaemonLock(lock1, lockFile);
    expect(existsSync(lockFile)).toBe(true);
    releaseDaemonLock(lock2, lockFile);
    expect(existsSync(lockFile)).toBe(false);

    // 4. Findings #3, #7, #8, #9, #10, #16: SessionPool symlink recheck, activeTurnWorkerId, failed-close guard, out-of-turn elicitation, and onClosed handle.close()
    const wsDir = join(root, 'ws');
    const outsideReal = join(root, 'outside-real');
    const outsideEvil = join(root, 'outside-evil');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(join(outsideReal, 'sub'), { recursive: true });
    mkdirSync(outsideEvil, { recursive: true });

    let releaseErrorClose!: () => void;
    let releaseCrashClose!: () => void;
    let crashClosedCalled = false;
    const sinks = new Map<string, DriverSessionSink>();

    const r6Driver: SubagentDriver = {
      driverId: 'r6',
      async listTargets() {
        return [];
      },
      async probeCatalog(opts) {
        return {
          driver: 'r6',
          targetId: opts.targetId ?? 'r6',
          origin: 'unknown',
          supportsModelSelection: true,
          supportsEffortSelection: true,
          models: [],
        };
      },
      async openSession(spec: DriverOpenSpec, sink: DriverSessionSink): Promise<DriverSessionHandle> {
        const key = spec.target ?? 'main';
        sinks.set(key, sink);
        return {
          nativeSessionId: `native-${key}`,
          resolvedRuntime: 'linux',
          targetId: key,
          effectivePermissionTier: spec.permissionTier,
          capabilities: { steer: false, resume: true },
          async startTurn(prompt, _tier, signal) {
            if (prompt === 'CHECK_PATH_GRANT') {
              const targetFile = join(outsideReal, 'sub', 'note.txt');
              const scopeKey = `write::${targetFile}`;
              if (
                sink.evaluateAccess({
                  operation: 'write',
                  paths: [targetFile],
                  scopeKey,
                }) === 'allow'
              ) {
                return { stopReason: 'completed', finalText: 'auto-allowed' };
              }
              const res = await sink.requestAction({
                kind: 'permission',
                title: 'Write outside sub',
                operation: 'write',
                scopeKey,
                paths: [targetFile],
              });
              return {
                stopReason: 'completed',
                finalText: `prompted:${res.outcome}`,
              };
            }
            if (prompt === 'SLOW_TURN') {
              await new Promise<void>((resolve, reject) => {
                signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
              });
              return { stopReason: 'completed', finalText: 'done' };
            }
            if (prompt === 'ERROR_TURN') {
              return { stopReason: 'error', finalText: '', diagnostic: 'fatal-turn-err' };
            }
            return { stopReason: 'completed', finalText: `ok:${prompt}` };
          },
          async interruptTurn() {},
          async close() {
            if (key === 'err-slow-close') {
              await new Promise<void>((r) => {
                releaseErrorClose = r;
              });
            } else if (key === 'crash-close') {
              await new Promise<void>((r) => {
                releaseCrashClose = r;
              });
              crashClosedCalled = true;
            }
          },
        };
      },
    };

    const pool = new SessionPool({ drivers: new Map([['r6', r6Driver]]) });
    try {
      // Finding #3: Remembered path grant is invalidated immediately when `outsideReal/sub` becomes a symlink to `outsideEvil`!
      const p1Snap = await pool.run({
        driver: 'r6',
        target: 'main',
        prompt: 'CHECK_PATH_GRANT',
        cwd: wsDir,
        permissionTier: 'workspace-write',
        callerOwnerId: 'owner-r6',
        workerConversationId: 'worker-1',
        callerEnv: { OPENAI_API_KEY: 'sk-transient-secret', XDG_CONFIG_HOME: root },
        waitMs: 5_000,
      });
      expect(p1Snap.status).toBe('requires_action');
      const p1Done = await pool.respond({
        sessionId: p1Snap.session.sessionId,
        requestId: p1Snap.pendingRequests![0]!.requestId,
        resolution: { outcome: 'approved', rememberForSession: true },
        callerOwnerId: 'owner-r6',
        waitMs: 5_000,
      });
      expect(p1Done.output).toBe('prompted:approved');

      // Finding #16: ManagedSession must NOT retain `OPENAI_API_KEY` after `openSession`!
      const rawSessionMap = (pool as unknown as { sessions: Map<string, Record<string, unknown>> }).sessions;
      const internalSess = rawSessionMap.get(p1Snap.session.sessionId)!;
      expect(JSON.stringify(internalSess.configEnv)).not.toContain('sk-transient-secret');

      // While `outsideReal/sub` is still the same real directory, Turn 2 auto-allows:
      const p2Snap = await pool.resume({
        sessionId: p1Snap.session.sessionId,
        prompt: 'CHECK_PATH_GRANT',
        callerOwnerId: 'owner-r6',
        waitMs: 5_000,
      });
      expect(p2Snap.output).toBe('auto-allowed');

      // Swap `outsideReal/sub` into a symlink pointing to `outsideEvil` -> MUST escalate again!
      rmSync(join(outsideReal, 'sub'), { recursive: true, force: true });
      symlinkSync(
        outsideEvil,
        join(outsideReal, 'sub'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const p3Snap = await pool.resume({
        sessionId: p1Snap.session.sessionId,
        prompt: 'CHECK_PATH_GRANT',
        callerOwnerId: 'owner-r6',
        waitMs: 5_000,
      });
      expect(p3Snap.status).toBe('requires_action');
      await pool.respond({
        sessionId: p1Snap.session.sessionId,
        requestId: p3Snap.pendingRequests![0]!.requestId,
        resolution: { outcome: 'denied' },
        callerOwnerId: 'owner-r6',
        waitMs: 5_000,
      });

      // Finding #9: Out-of-turn `elicitation` emitted while `idle` -> `respond` returns immediately to `idle`!
      const mainSink = sinks.get('main')!;
      const outOfTurnPromise = mainSink.requestAction({
        kind: 'elicitation',
        title: 'Background MCP auth check',
      });
      const respondedStart = Date.now();
      const afterOutOfTurn = await pool.respond({
        sessionId: p1Snap.session.sessionId,
        requestId: pool
          .listSessions(false, 'owner-r6', 'r6')
          .length > 0
          ? (
              await pool.wait(p1Snap.session.sessionId, 0, 0, 'owner-r6', 'r6')
            ).pendingRequests![0]!.requestId
          : '',
        resolution: { outcome: 'approved' },
        callerOwnerId: 'owner-r6',
        waitMs: 5_000,
      });
      expect(Date.now() - respondedStart).toBeLessThan(1_000);
      expect(afterOutOfTurn.session.state).toBe('idle');
      expect((await outOfTurnPromise).outcome).toBe('approved');

      // Finding #7: `worker-2` resumes session -> stopping `worker-1` MUST NOT cancel `worker-2`'s turn!
      const w2Running = await pool.resume({
        sessionId: p1Snap.session.sessionId,
        prompt: 'SLOW_TURN',
        callerOwnerId: 'owner-r6',
        workerConversationId: 'worker-2',
        waitMs: 30,
      });
      expect(w2Running.status).toBe('running');
      expect(await pool.interruptByOwnerConversation('worker-1', 'r6')).toEqual([]);
      expect(pool.peek(p1Snap.session.sessionId, 0, 1, 'owner-r6', 'r6').session.state).toBe(
        'running',
      );
      expect(await pool.interruptByOwnerConversation('worker-2', 'r6')).toEqual([
        p1Snap.session.sessionId,
      ]);
      await pool.close(p1Snap.session.sessionId, 'owner-r6', 'r6');

      // Finding #8: `resume` is rejected both while a failed turn's `handle.close()` is pending AND after it settles into `failed`!
      const errInit = await pool.run({
        driver: 'r6',
        target: 'err-slow-close',
        prompt: 'HELLO',
        cwd: wsDir,
        callerOwnerId: 'owner-r6',
        waitMs: 5_000,
      });
      expect(errInit.status).toBe('settled');
      expect(errInit.stopReason).toBe('completed');
      const errTurnPromise = pool.resume({
        sessionId: errInit.session.sessionId,
        prompt: 'ERROR_TURN',
        callerOwnerId: 'owner-r6',
        waitMs: 5_000,
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(pool.activeSessionCount).toBe(1);
      await expect(
        pool.resume({
          sessionId: errInit.session.sessionId,
          prompt: 'SNEAK_IN',
          callerOwnerId: 'owner-r6',
        }),
      ).rejects.toThrow(/already closed/);
      releaseErrorClose();
      const errSnap = await errTurnPromise;
      expect(errSnap.status).toBe('settled');
      expect(errSnap.stopReason).toBe('error');
      expect(errSnap.session.state).toBe('failed');
      expect(pool.activeSessionCount).toBe(0);
      await expect(
        pool.resume({
          sessionId: errInit.session.sessionId,
          prompt: 'AFTER_FAIL',
          callerOwnerId: 'owner-r6',
        }),
      ).rejects.toThrow(/has failed/);

      // Finding #10: `sink.onClosed` awaits `handle.close()` before releasing `activeSessionCount`!
      const crashInit = await pool.run({
        driver: 'r6',
        target: 'crash-close',
        prompt: 'HELLO',
        cwd: wsDir,
        callerOwnerId: 'owner-r6',
        waitMs: 5_000,
      });
      expect(crashInit.status).toBe('settled');
      expect(crashInit.stopReason).toBe('completed');
      sinks.get('crash-close')!.onClosed!('peer died');
      await new Promise((r) => setTimeout(r, 30));
      expect(crashClosedCalled).toBe(false);
      expect(pool.activeSessionCount).toBe(1);
      releaseCrashClose();
      await new Promise((r) => setTimeout(r, 30));
      expect(crashClosedCalled).toBe(true);
      expect(pool.activeSessionCount).toBe(0);
    } finally {
      await pool.disposeAll();
    }
  });
});

describe('Milestone 1-4 Core Contracts (v8)', () => {
  it('enforces LegacyConfigHoldError cutover, protocol v10 custom Windows pipe versioning, and DaemonClient daemon.hello version handshake', async () => {
    expect(DAEMON_PROTOCOL_VERSION).toBe(10);

    // 1. Custom Windows pipe gets `-v10` suffix when customStateDir is provided
    const customPaths = resolveDaemonPaths(makeTempDir('custom-paths-v10-'));
    if (process.platform === 'win32') {
      expect(customPaths.socketPath).toMatch(/-v10$/);
    } else {
      expect(customPaths.socketPath).toContain('daemon-v10.sock');
    }

    // 2. Global-only retired `subagents.json` throws LegacyConfigHoldError
    const xdgDir = makeTempDir('legacy-xdg-');
    const wsDir = makeTempDir('legacy-ws-');
    mkdirSync(join(xdgDir, 'hagency'), { recursive: true });
    writeFileSync(
      join(xdgDir, 'hagency', 'subagents.json'),
      JSON.stringify({ maxPermissionTier: 'read-only' }),
    );
    expect(() => loadHarnessPluginConfig({ env: { XDG_CONFIG_HOME: xdgDir }, cwd: wsDir })).toThrow(
      LegacyConfigHoldError,
    );

    // Coexistence (`harness-plugins.json` + `subagents.json`) loads `harness-plugins.json` cleanly
    writeFileSync(
      join(xdgDir, 'hagency', 'harness-plugins.json'),
      JSON.stringify({ maxPermissionTier: 'workspace-write' }),
    );
    const loadedGlobal = loadHarnessPluginConfig({ env: { XDG_CONFIG_HOME: xdgDir } });
    expect(loadedGlobal.merged.maxPermissionTier).toBe('workspace-write');

    // 3. Workspace-only retired `.agents/subagents.json` throws LegacyConfigHoldError
    mkdirSync(join(wsDir, '.agents'), { recursive: true });
    writeFileSync(
      join(wsDir, '.agents', 'subagents.json'),
      JSON.stringify({ maxPermissionTier: 'read-only' }),
    );
    expect(() => loadHarnessPluginConfig({ env: { XDG_CONFIG_HOME: xdgDir }, cwd: wsDir })).toThrow(
      LegacyConfigHoldError,
    );

    // Workspace `.agents/config/hagency/harness-plugins.json` resolves hold & enforces narrowing-only defaultPermissionTier!
    mkdirSync(join(wsDir, '.agents', 'config', 'hagency'), { recursive: true });
    writeFileSync(
      join(wsDir, '.agents', 'config', 'hagency', 'harness-plugins.json'),
      JSON.stringify({ defaultPermissionTier: 'full-access' }),
    );
    writeFileSync(
      join(xdgDir, 'hagency', 'harness-plugins.json'),
      JSON.stringify({ defaultPermissionTier: 'read-only', maxPermissionTier: 'full-access' }),
    );
    const narrowedWs = loadHarnessPluginConfig({ env: { XDG_CONFIG_HOME: xdgDir }, cwd: wsDir });
    expect(narrowedWs.merged.defaultPermissionTier).toBe('read-only');

    // 4. Pure `resolveDaemonPaths` does not mutate disk until `ensureDaemonStateDir`, and version-scoped
    //    `v7` `DaemonClient` never connects to an older `daemon-v6.sock` endpoint in the same state root!
    const pureParent = makeTempDir('pure-daemon-paths-');
    const uncreatedStateDir = join(pureParent, 'nested-state');
    const purePaths = resolveDaemonPaths(uncreatedStateDir);
    expect(existsSync(uncreatedStateDir)).toBe(false);
    ensureDaemonStateDir(purePaths);
    expect(existsSync(uncreatedStateDir)).toBe(true);

    if (process.platform !== 'win32') {
      const legacyV6Sock = join(uncreatedStateDir, 'daemon-v6.sock');
      const mockV6Server = createServer((socket) => socket.end());
      await new Promise<void>((res) => mockV6Server.listen(legacyV6Sock, () => res()));
      try {
        const client = new DaemonClient({
          daemonEntryScript: join(__dirname, 'nonexistent-daemon.js'),
          customStateDir: uncreatedStateDir,
          autoStart: false,
        });
        await expect(client.listTargets('codex', wsDir)).rejects.toThrow(/not running/i);
      } finally {
        await new Promise<void>((res) => mockV6Server.close(() => res()));
      }
    }
  });

  it('resolves 6-layer session choices (review pinning, workspace narrowing, Orca effort reset, T3Code custom catalog) and CAS global preferences writer', async () => {
    const root = makeTempDir('v7-choices-cas-');
    const globalPath = join(root, 'hagency', 'harness-plugins.json');
    const pluginDir = join(root, 'plugin-data');
    const wsDir = join(root, 'ws');
    mkdirSync(pluginDir, { recursive: true });
    mkdirSync(join(wsDir, '.agents', 'config', 'hagency'), { recursive: true });

    // Initial absent revision -> CAS write creates file atomically
    const rev0 = readGlobalConfigWithRevision({ globalConfigPath: globalPath });
    expect(rev0.revision).toBe('absent');

    // Read-only fields MUST be rejected over MCP patch writer, while built-in `maxPermissionTier` defaults conservatively to `workspace-write`
    expect(DEFAULT_SUBAGENT_CONFIG.defaultPermissionTier).toBe('workspace-write');
    expect(DEFAULT_SUBAGENT_CONFIG.maxPermissionTier).toBe('workspace-write');
    await expect(
      writeGlobalHarnessPluginConfigPatch(
        { maxPermissionTier: 'full-access' },
        { expectedRevision: 'absent', globalConfigPath: globalPath },
      ),
    ).rejects.toThrow(/confirmWidenCeiling/);
    await expect(
      writeGlobalHarnessPluginConfigPatch(
        { maxActiveSessions: 99 } as never,
        { expectedRevision: 'absent', globalConfigPath: globalPath },
      ),
    ).rejects.toThrow(/read-only over MCP/);
    await expect(
      writeGlobalHarnessPluginConfigPatch(
        { codex: { windowsSandbox: 'elevated' } } as never,
        { expectedRevision: 'absent', globalConfigPath: globalPath },
      ),
    ).rejects.toThrow(/read-only over MCP/);
    await expect(
      writeGlobalHarnessPluginConfigPatch(
        { acp: { targets: {} } } as never,
        { expectedRevision: 'absent', globalConfigPath: globalPath },
      ),
    ).rejects.toThrow(/read-only over MCP/);

    // Write user-edited base config with `maxPermissionTier: 'workspace-write'` and custom `commands`
    mkdirSync(dirname(globalPath), { recursive: true });
    writeFileSync(
      globalPath,
      JSON.stringify(
        {
          defaultPermissionTier: 'workspace-write',
          maxPermissionTier: 'workspace-write',
          codex: {
            commands: { posix: '/opt/codex/bin/codex' },
            windowsSandbox: 'mxc',
          },
          acp: {
            targets: {
              dsh: { command: 'dsh', args: ['acp'] },
            },
          },
        },
        null,
        2,
      ),
    );

    const rev1 = readGlobalConfigWithRevision({ globalConfigPath: globalPath });
    expect(rev1.revision).not.toBe('absent');

    // Stale `expectedRevision` fails with `ConfigRevisionConflictError`
    await expect(
      writeGlobalHarnessPluginConfigPatch(
        { codex: { defaultModel: 'gpt-5.4' } },
        { expectedRevision: 'stale-sha', globalConfigPath: globalPath },
      ),
    ).rejects.toThrow(ConfigRevisionConflictError);

    // Valid CAS patch updates Codex preferences while preserving `maxPermissionTier`, `commands`, `windowsSandbox`, and `acp.targets`!
    const rev2 = await writeGlobalHarnessPluginConfigPatch(
      {
        defaultPermissionTier: 'full-access', // clamped to ceiling `workspace-write`!
        codex: { defaultModel: 'gpt-5.4', defaultEffort: 'xhigh' },
        acp: {
          defaultTarget: 'dsh',
          targetDefaults: {
            dsh: { defaultModel: 'deepseek-v4', defaultEffort: 'high', defaultPermissionTier: 'read-only' },
          },
        },
      },
      {
        expectedRevision: rev1.revision,
        globalConfigPath: globalPath,
        allowedAcpTargetIds: new Set(['dsh', 'opencode']),
      },
    );
    expect(rev2.config.defaultPermissionTier).toBe('workspace-write');
    expect(rev2.config.maxPermissionTier).toBe('workspace-write');
    expect(rev2.config.codex.commands.posix).toBe('/opt/codex/bin/codex');
    expect(rev2.config.codex.windowsSandbox).toBe('mxc');
    expect(rev2.config.codex.defaultModel).toBe('gpt-5.4');
    expect(rev2.config.codex.defaultEffort).toBe('xhigh');
    expect(rev2.config.acp.targetDefaults.dsh?.defaultModel).toBe('deepseek-v4');

    // Plugin layer & workspace layer
    writeFileSync(
      join(pluginDir, 'config.json'),
      JSON.stringify({ codex: { defaultEffort: 'high' } }),
    );
    writeFileSync(
      join(wsDir, '.agents', 'config', 'hagency', 'harness-plugins.json'),
      JSON.stringify({
        defaultPermissionTier: 'full-access', // untrusted workspace trying to widen -> ignored!
        codex: { defaultModel: 'gpt-5.4-mini' },
      }),
    );

    const loaded = loadHarnessPluginConfig({
      globalConfigPath: globalPath,
      pluginDataDir: pluginDir,
      cwd: wsDir,
    });

    const sampleCatalog: TargetModelCatalog = {
      driver: 'codex',
      targetId: 'codex',
      origin: 'probed',
      fetchedAt: Date.now(),
      supportsModelSelection: true,
      supportsEffortSelection: true,
      defaultModel: 'gpt-5.4',
      models: [
        {
          id: 'gpt-5.4',
          label: 'GPT-5.4',
          efforts: [
            { id: 'medium', label: 'Medium' },
            { id: 'high', label: 'High' },
            { id: 'xhigh', label: 'X-High' },
          ],
          defaultEffort: 'high',
        },
        {
          id: 'gpt-5.4-mini',
          label: 'GPT-5.4 Mini',
          efforts: [
            { id: 'low', label: 'Low' },
            { id: 'medium', label: 'Medium' },
          ],
          defaultEffort: 'medium',
        },
      ],
    };

    // `intent: 'review'` pins `effectiveTier = 'read-only'` even if explicit `permissionTier: 'full-access'` is passed!
    const reviewChoices = resolveEffectiveSessionChoices({
      driverId: 'codex',
      loadedConfig: loaded,
      explicit: { intent: 'review', permissionTier: 'full-access' },
      catalog: sampleCatalog,
    });
    expect(reviewChoices.effectiveTier).toBe('read-only');
    expect(reviewChoices.tierProvenance).toBe('review-enforced');
    expect(reviewChoices.model).toBe('gpt-5.4-mini');
    expect(reviewChoices.modelProvenance).toBe('workspace');

    // Incompatible inherited `high` effort on `gpt-5.4-mini` resets cleanly to `medium` via `selectCompatibleEffortForModel`!
    const compatReset = selectCompatibleEffortForModel(sampleCatalog, 'gpt-5.4-mini', 'high');
    expect(compatReset).toEqual({ effort: 'medium', reset: true });
    expect(selectCompatibleEffortForModel(sampleCatalog, 'gpt-5.4', 'high')).toEqual({
      effort: 'high',
      reset: false,
    });

    // `T3Code` rule: custom model/effort strings are preserved as `(Custom)` options
    const augmented = augmentCatalogWithCustomChoices(
      sampleCatalog,
      'o4-internal-preview',
      'ultra',
    );
    expect(augmented.models[0]).toMatchObject({
      id: 'o4-internal-preview',
      isCustom: true,
      status: 'custom',
    });
    expect(augmented.models[0]!.efforts[0]).toMatchObject({
      id: 'ultra',
      isCustom: true,
    });

    // ConversationDefaultsStore + caller-partitioned CatalogCacheStore (zero secret env values in keys/disk)
    const convStore = new ConversationDefaultsStore(join(root, 'conv-defaults.json'));
    await convStore.patch('conv-1', 'codex', {
      permissionTier: 'read-only',
      targetOverrides: { codex: { model: 'gpt-5.4', effort: 'high' } },
    });
    expect(convStore.get('conv-1', 'codex')?.permissionTier).toBe('read-only');

    const catFile = join(root, 'catalog-cache.json');
    const catStore = new CatalogCacheStore(catFile);
    const scopeA = buildCatalogPartitionKey({
      driver: 'codex',
      targetId: 'codex',
      binaryPath: '/usr/bin/codex',
      homeDir: '/home/alice/.codex',
      envKeys: ['OPENAI_API_KEY', 'CODEX_HOME'],
    });
    const scopeAWithIrrelevantEnv = buildCatalogPartitionKey({
      driver: 'codex',
      targetId: 'codex',
      binaryPath: '/usr/bin/codex',
      homeDir: '/home/alice/.codex',
      envKeys: ['CODEX_HOME', 'RANDOM_UNRELATED_VAR'],
    });
    expect(scopeA).toBe(scopeAWithIrrelevantEnv);
    const scopeB = buildCatalogPartitionKey({
      driver: 'codex',
      targetId: 'codex',
      binaryPath: '/usr/bin/codex',
      homeDir: '/home/bob/.codex',
      envKeys: ['OPENAI_API_KEY'],
    });
    expect(scopeA).not.toBe(scopeB);
    await catStore.set(scopeA, sampleCatalog);
    expect(catStore.get(scopeB)).toBeUndefined();
    const cachedA = catStore.get(scopeA)!;
    expect(cachedA.origin).toBe('cached');
    expect(cachedA.models[0]!.status).toBe('cached');
  });

  it('retains multi-turn transcripts across close() and daemon restarts, bounds 28 CJK pending requests <= 24 KiB UTF-8, supports batch one-shot respond, and enforces name aliases', async () => {
    const root = makeTempDir('v7-pool-retained-');
    const stateDir = join(root, 'state');
    const wsDir = join(root, 'ws');
    mkdirSync(wsDir, { recursive: true });

    // 1. Event compaction inserts explicit `{ type: 'gap' }` markers while pinning turn boundaries
    const rawEvents: SessionEvent[] = [
      {
        seq: 1,
        timestamp: 1_000,
        payload: { type: 'turn_started', turnId: 'turn-1', promptPreview: 'Audit repo' },
      },
      ...Array.from({ length: 40 }, (_, idx) => ({
        seq: idx + 2,
        timestamp: 1_001 + idx,
        payload: {
          type: 'tool_call' as const,
          toolCallId: `tc-${idx}`,
          title: `Tool ${idx} ${'X'.repeat(512)}`,
          status: 'completed' as const,
        },
      })),
      {
        seq: 42,
        timestamp: 2_000,
        payload: {
          type: 'turn_completed',
          turnId: 'turn-1',
          stopReason: 'completed',
          finalText: 'done',
        },
      },
    ];
    const compacted = compactEventsWithGapMarkers(rawEvents, 4_096);
    expect(compacted[0]!.payload.type).toBe('turn_started');
    expect(compacted[compacted.length - 1]!.payload.type).toBe('turn_completed');
    expect(compacted.some((e) => e.payload.type === 'gap')).toBe(true);

    // 2. Routing stub round-trip (`<= 256 B`, untrusted UUID extraction)
    const stubSessionId = '12345678-1234-4234-8234-123456789abc';
    const stub = writeSessionRoutingStub({
      baseDir: stateDir,
      sessionId: stubSessionId,
      driver: 'codex',
    });
    expect(parseSessionIdFromStubOrUri(stub.fileUri)).toBe(stubSessionId);

    // 3. SessionPool: 28 CJK pending requests (`<= 24,576 B` UTF-8), batch one-shot `respond`,
    //    idempotent `resolvedRequests` + `needsConversationWake`, `name` aliases, and retained multi-turn transcripts!
    const v7Driver: SubagentDriver = {
      driverId: 'codex',
      async listTargets() {
        return [];
      },
      async probeCatalog(opts) {
        return {
          driver: 'codex',
          targetId: opts.targetId ?? 'codex',
          origin: 'unknown',
          supportsModelSelection: true,
          supportsEffortSelection: true,
          models: [],
        };
      },
      async openSession(spec, sink) {
        let turnNum = 0;
        return {
          nativeSessionId: `nat-${spec.target ?? 'codex'}`,
          resolvedRuntime: 'wsl',
          targetId: spec.target ?? 'codex',
          effectivePermissionTier: spec.permissionTier,
          capabilities: { steer: false, resume: true },
          async startTurn(prompt) {
            turnNum += 1;
            if (prompt === 'BURST_28_CJK') {
              sink.emit({ type: 'thought_delta', text: 'PRIVATE_CHILD_THOUGHT_MUST_NOT_LEAK' });
              sink.emit({
                type: 'tool_call',
                toolCallId: 'tc-secret',
                title: 'PRIVATE_TOOL_TRACE_MUST_NOT_LEAK',
                status: 'in_progress',
              });
              const cjkTitle = '审'.repeat(1_024);
              const resolutions = await Promise.all(
                Array.from({ length: 28 }, (_, i) =>
                  sink.requestAction({
                    kind: 'permission',
                    title: `[#${i + 1}] ${cjkTitle}`,
                    operation: 'execute',
                  }),
                ),
              );
              return {
                stopReason: 'completed',
                finalText: `resolved=${resolutions.filter((r) => r.outcome === 'approved').length}`,
              };
            }
            if (prompt === 'SINGLE_IDLE_WAKE_CHECK') {
              const res = await sink.requestAction({
                kind: 'permission',
                title: 'Approve build',
                operation: 'execute',
              });
              await new Promise((r) => setTimeout(r, 40));
              return { stopReason: 'completed', finalText: `wake=${res.outcome}` };
            }
            if (prompt === 'CHOOSER_BATCH_GUARD') {
              const [r1, r2] = await Promise.all([
                sink.requestAction({
                  kind: 'permission',
                  title: 'Simple exec',
                  operation: 'execute',
                }),
                sink.requestAction({
                  kind: 'permission',
                  title: 'Multi-choice permission',
                  operation: 'execute',
                  options: [
                    { optionId: 'opt-a', label: 'Allow read only', kind: 'allow_once' },
                    { optionId: 'opt-b', label: 'Allow full write', kind: 'allow_once' },
                  ],
                }),
              ]);
              return {
                stopReason: 'completed',
                finalText: `${r1.outcome}:${r2.outcome === 'selected' ? r2.optionId : r2.outcome}`,
              };
            }
            const out = `Turn-${turnNum}-🚀-${prompt}`;
            sink.emit({ type: 'text_delta', text: out });
            return { stopReason: 'completed', finalText: out };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const pool1 = new SessionPool({
      drivers: new Map([['codex', v7Driver]]),
      stateDir,
    });

    let retainedSessionId = '';
    try {
      // Reserved name `lead` rejected; valid lowercase aliases accepted & resolve on `resume`!
      await expect(
        pool1.run({
          driver: 'codex',
          name: 'lead',
          prompt: 'HI',
          cwd: wsDir,
          callerOwnerId: 'owner-v7',
        }),
      ).rejects.toThrow(/reserved/i);
      expect(assertSessionAliasName('con')).toBe('con');

      const sNamed = await pool1.run({
        driver: 'codex',
        name: 'codex-1',
        prompt: 'FIRST',
        cwd: wsDir,
        callerOwnerId: 'owner-v7',
        waitMs: 5_000,
      });
      retainedSessionId = sNamed.session.sessionId;
      expect(sNamed.session.name).toBe('codex-1');
      expect(sNamed.session.transcriptFileUri).toContain('.codex-subagent');

      // Duplicate active name in same conversation+driver rejected
      await expect(
        pool1.run({
          driver: 'codex',
          name: 'codex-1',
          prompt: 'DUP',
          cwd: wsDir,
          callerOwnerId: 'owner-v7',
        }),
      ).rejects.toThrow(/already in use/i);

      // Resume by `name: 'codex-1'`!
      const sTurn2 = await pool1.resume({
        sessionId: 'codex-1',
        prompt: 'SECOND',
        callerOwnerId: 'owner-v7',
        waitMs: 5_000,
      });
      expect(sTurn2.output).toBe('Turn-2-🚀-SECOND');

      // 28 CJK pending requests -> pre-IPC UTF-8 byte cap <= 24,576 B, zero thought/tool leakage, ALL 28 IDs enumerated!
      const burstSnap = await pool1.resume({
        sessionId: 'codex-1',
        prompt: 'BURST_28_CJK',
        callerOwnerId: 'owner-v7',
        waitMs: 5_000,
      });
      expect(burstSnap.status).toBe('requires_action');
      const serializedBurst = JSON.stringify(burstSnap);
      expect(Buffer.byteLength(serializedBurst, 'utf8')).toBeLessThanOrEqual(24_576);
      expect(serializedBurst).not.toContain('PRIVATE_CHILD_THOUGHT_MUST_NOT_LEAK');
      expect(serializedBurst).not.toContain('PRIVATE_TOOL_TRACE_MUST_NOT_LEAK');

      const all28Ids = [
        ...(burstSnap.pendingRequests ?? []).map((r) => r.requestId),
        ...(burstSnap.omittedPendingRequests ?? []).map((r) => r.requestId),
      ];
      expect(all28Ids).toHaveLength(28);

      // Batch one-shot `respond(requestIds)` resolves all 28 atomically!
      const burstDone = await pool1.respond({
        sessionId: retainedSessionId,
        requestIds: all28Ids,
        resolution: { outcome: 'approved' },
        callerOwnerId: 'owner-v7',
        waitMs: 5_000,
      });
      expect(burstDone.status).toBe('settled');
      expect(burstDone.stopReason).toBe('completed');
      expect(burstDone.output).toBe('resolved=28');

      // Batch `respond` atomic pre-commit rejection when batch includes a chooser-guarded request or `rememberForSession`!
      const chooserSnap = await pool1.resume({
        sessionId: retainedSessionId,
        prompt: 'CHOOSER_BATCH_GUARD',
        callerOwnerId: 'owner-v7',
        waitMs: 5_000,
      });
      expect(chooserSnap.status).toBe('requires_action');
      const chooserIds = chooserSnap.pendingRequests!.map((r) => r.requestId);
      await expect(
        pool1.respond({
          sessionId: retainedSessionId,
          requestIds: chooserIds,
          resolution: { outcome: 'approved' },
          callerOwnerId: 'owner-v7',
        }),
      ).rejects.toThrow(/chooser-guarded|decision="selected"/i);
      // Pre-commit atomicity: NEITHER request was consumed!
      const stillPending = await pool1.wait(retainedSessionId, 0, 0, 'owner-v7', 'codex');
      expect(stillPending.pendingRequests).toHaveLength(2);
      await pool1.respond({
        sessionId: retainedSessionId,
        requestId: chooserIds[0]!,
        resolution: { outcome: 'approved' },
        callerOwnerId: 'owner-v7',
        waitMs: 20,
      });
      const chooserDone = await pool1.respond({
        sessionId: retainedSessionId,
        requestId: chooserIds[1]!,
        resolution: { outcome: 'selected', optionId: 'opt-a' },
        callerOwnerId: 'owner-v7',
        waitMs: 5_000,
      });
      expect(chooserDone.output).toBe('approved:opt-a');

      // UI resolves pending checkpoint while worker has NO active `wait()` -> sets `needsConversationWake: true` once turn settles,
      // AND duplicate worker `respond()` returns idempotent `alreadyResolved: true` without throwing!
      const wakeSnap = await pool1.resume({
        sessionId: retainedSessionId,
        prompt: 'SINGLE_IDLE_WAKE_CHECK',
        callerOwnerId: 'owner-v7',
        waitMs: 5_000,
      });
      const wakeReqId = wakeSnap.pendingRequests![0]!.requestId;
      await pool1.respond({
        sessionId: retainedSessionId,
        requestId: wakeReqId,
        resolution: { outcome: 'approved' },
        callerOwnerId: 'owner-v7',
        origin: 'ui',
        waitMs: 5_000,
      });
      const wakeTr = pool1.readTranscript({
        sessionId: retainedSessionId,
        callerOwnerId: 'owner-v7',
        expectedDriver: 'codex',
      });
      expect(wakeTr.needsConversationWake).toBe(true);

      const dupWorkerRespond = await pool1.respond({
        sessionId: retainedSessionId,
        requestId: wakeReqId,
        resolution: { outcome: 'approved' },
        callerOwnerId: 'owner-v7',
        origin: 'mcp',
        waitMs: 5_000,
      });
      expect(dupWorkerRespond.alreadyResolved).toBe(true);
      expect(dupWorkerRespond.status).toBe('settled');
      expect(dupWorkerRespond.stopReason).toBe('completed');
      expect(dupWorkerRespond.output).toBe('wake=approved');

      // Close session -> BOTH `wait(..., turnId)` within the 60s retention window AND `peek` serve retained outputs!
      await pool1.close(retainedSessionId, 'owner-v7', 'codex');
      const waitTurn1AfterClose = await pool1.wait(
        retainedSessionId,
        0,
        0,
        'owner-v7',
        'codex',
        undefined,
        'turn-1',
      );
      expect(waitTurn1AfterClose.status).toBe('settled');
      expect(waitTurn1AfterClose.session.state).toBe('closed');
      expect(waitTurn1AfterClose.output).toBe('Turn-1-🚀-FIRST');

      const turn1AfterClose = pool1.peek(
        retainedSessionId,
        0,
        0,
        'owner-v7',
        'codex',
        0,
        64,
        undefined,
        undefined,
        undefined,
        'turn-1',
      );
      expect(turn1AfterClose.outputSlice).toBe('Turn-1-🚀-FIRST');
      const turn2AfterClose = pool1.peek(
        retainedSessionId,
        0,
        0,
        'owner-v7',
        'codex',
        0,
        64,
        undefined,
        undefined,
        undefined,
        'turn-2',
      );
      expect(turn2AfterClose.outputSlice).toBe('Turn-2-🚀-SECOND');
    } finally {
      await pool1.disposeAll();
    }

    // 4. Instantiate a BRAND NEW `SessionPool` on the same `stateDir` (daemon restart!) -> retained turns survive!
    const poolRestarted = new SessionPool({
      drivers: new Map([['codex', v7Driver]]),
      stateDir,
    });
    try {
      const survived = poolRestarted.readTranscript({
        sessionId: retainedSessionId,
        callerOwnerId: 'owner-v7',
        expectedDriver: 'codex',
      });
      expect(survived.status).toBe('retained');
      const turn1Rec = survived.turns.find((t) => t.turnId === 'turn-1')!;
      expect(turn1Rec).toBeDefined();
      // Multi-turn retained transcript omits historical turn bodies by default (P1.8), providing preview + on-demand load
      expect(turn1Rec.outputText).toBeUndefined();
      expect(turn1Rec.outputPreview).toBe('Turn-1-🚀-FIRST');
      const survivedWithTurn1Body = poolRestarted.readTranscript({
        sessionId: retainedSessionId,
        callerOwnerId: 'owner-v7',
        expectedDriver: 'codex',
        includeOutputForTurnId: 'turn-1',
      });
      expect(
        survivedWithTurn1Body.turns.find((t) => t.turnId === 'turn-1')?.outputText,
      ).toBe('Turn-1-🚀-FIRST');

      // Wrong conversation owner is still strictly rejected after restart
      expect(() =>
        poolRestarted.readTranscript({
          sessionId: retainedSessionId,
          callerOwnerId: 'foreign-owner',
          expectedDriver: 'codex',
        }),
      ).toThrow(/different host conversation/);
    } finally {
      await poolRestarted.disposeAll();
    }
  });

  it('preserves single pending request options on 256B preview shrink, compacts 1240 events in O(N), honors retainTranscripts=false, cleans startup/evicted routing stubs, and omits unchanged turns on knownTurnsVersion', async () => {
    const root = makeTempDir('review-remediation-');
    const stateDir = join(root, 'state');
    const wsOk = join(root, 'ws-ok');
    const wsNoRetain = join(root, 'ws-no-retain');
    mkdirSync(wsOk, { recursive: true });
    mkdirSync(join(wsNoRetain, '.agents', 'config', 'hagency'), { recursive: true });
    writeFileSync(
      join(wsNoRetain, '.agents', 'config', 'hagency', 'harness-plugins.json'),
      JSON.stringify({ retainTranscripts: false }),
    );

    // 1. O(N) compaction of 1,240 events (~500 KB+) completes quickly while keeping turn boundaries & gap marker
    const largeEventList: SessionEvent[] = [
      {
        seq: 1,
        timestamp: 1_000,
        payload: { type: 'turn_started', turnId: 'turn-1', promptPreview: 'Benchmark' },
      },
      ...Array.from({ length: 1_238 }, (_, i) => ({
        seq: i + 2,
        timestamp: 1_001 + i,
        payload: {
          type: 'tool_call' as const,
          toolCallId: `tc-${i}`,
          title: `Step ${i} ${'Y'.repeat(420)}`,
          status: 'completed' as const,
        },
      })),
      {
        seq: 1_240,
        timestamp: 3_000,
        payload: {
          type: 'turn_completed',
          turnId: 'turn-1',
          stopReason: 'completed',
          finalText: 'settled',
        },
      },
    ];
    const t0 = performance.now();
    const fastCompacted = compactEventsWithGapMarkers(largeEventList, 64 * 1024);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(150);
    expect(fastCompacted[0]!.payload.type).toBe('turn_started');
    expect(fastCompacted[fastCompacted.length - 1]!.payload.type).toBe('turn_completed');
    expect(fastCompacted.some((e) => e.payload.type === 'gap')).toBe(true);

    // 2. Single pending request with 4 KB detailsPreview + 16 KB prior turn output shrinks preview to <=256B while preserving options!
    const driver: SubagentDriver = {
      driverId: 'codex',
      async listTargets() {
        return [];
      },
      async probeCatalog() {
        throw new Error('Authentication required');
      },
      async openSession(spec, sink) {
        if (spec.target === 'fail-open') {
          throw new Error('simulated startup crash');
        }
        return {
          nativeSessionId: 'nat-1',
          resolvedRuntime: 'linux',
          targetId: 'codex',
          effectivePermissionTier: spec.permissionTier,
          capabilities: { steer: false, resume: true },
          async startTurn(prompt) {
            if (prompt === 'BIG_OUT') {
              return { stopReason: 'completed', finalText: 'Z'.repeat(18_000) };
            }
            if (prompt === 'SINGLE_BIG_PREVIEW_OPTIONS') {
              const res = await sink.requestAction({
                kind: 'permission',
                title: 'Choose execution mode',
                operation: 'execute',
                details: { payload: 'D'.repeat(6_000) },
                options: [
                  { optionId: 'allow_sandbox', label: 'Run in sandbox', kind: 'allow_once' },
                  { optionId: 'deny_cmd', label: 'Deny', kind: 'reject_once' },
                ],
              });
              return {
                stopReason: 'completed',
                finalText: res.outcome === 'selected' ? res.optionId : res.outcome,
              };
            }
            return { stopReason: 'completed', finalText: `ok:${prompt}` };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const pool = new SessionPool({ drivers: new Map([['codex', driver]]), stateDir });
    try {
      // Probe error surfaces cleanly in `catalog.diagnostic` instead of silent empty catalog
      const failedProbe = await pool.probeCatalog({ driver: 'codex', force: true });
      expect(failedProbe.origin).toBe('probed');
      expect(failedProbe.models).toEqual([]);
      expect(failedProbe.diagnostic).toContain('Authentication required');

      // Startup failure (`turnCount === 0`) cleans up both retained record and `.codex-subagent` routing stub!
      await expect(
        pool.run({
          driver: 'codex',
          target: 'fail-open',
          prompt: 'CRASH',
          cwd: wsOk,
          callerOwnerId: 'owner-1',
          waitMs: 5_000,
        }),
      ).rejects.toThrow(/simulated startup crash/);
      const sessionsStubDir = join(stateDir, 'sessions');
      if (existsSync(sessionsStubDir)) {
        const { readdirSync } = await import('node:fs');
        expect(readdirSync(sessionsStubDir)).toEqual([]);
      }

      // Turn 1 produces 18 KB output; Turn 2 pauses on single request with 6 KB details + options
      const sBig = await pool.run({
        driver: 'codex',
        prompt: 'BIG_OUT',
        cwd: wsOk,
        callerOwnerId: 'owner-1',
        waitMs: 5_000,
      });
      // `currentTurnSettled` is false during turn-2, so also test `readTranscript` `knownTurnsVersion` first!
      const trInitial = pool.readTranscript({
        sessionId: sBig.session.sessionId,
        callerOwnerId: 'owner-1',
        expectedDriver: 'codex',
      });
      expect(trInitial.turns).toHaveLength(1);
      expect(trInitial.turnsVersion).toBeTruthy();
      const trIncremental = pool.readTranscript({
        sessionId: sBig.session.sessionId,
        afterSeq: trInitial.cursor,
        knownTurnsVersion: trInitial.turnsVersion,
        callerOwnerId: 'owner-1',
        expectedDriver: 'codex',
      });
      expect(trIncremental.turnsOmitted).toBe(true);
      expect(trIncremental.turns).toEqual([]);

      // Trigger single pending request with 6 KB details + options, AND verify historical `turn-1` query stays isolated from `turn-2`!
      const sPaused = await pool.resume({
        sessionId: sBig.session.sessionId,
        prompt: 'SINGLE_BIG_PREVIEW_OPTIONS',
        callerOwnerId: 'owner-1',
        waitMs: 5_000,
      });
      expect(Buffer.byteLength(JSON.stringify(sPaused), 'utf8')).toBeLessThanOrEqual(24_576);
      expect(sPaused.pendingRequests).toHaveLength(1);
      expect(sPaused.pendingRequests![0]!.detailsTruncated).toBe(true);
      expect(sPaused.pendingRequests![0]!.options?.map((o) => o.optionId)).toEqual([
        'allow_sandbox',
        'deny_cmd',
      ]);

      const histTurn1Snap = await pool.wait(
        sBig.session.sessionId,
        0,
        0,
        'owner-1',
        'codex',
        undefined,
        'turn-1',
      );
      expect(histTurn1Snap.status).toBe('settled');
      expect(histTurn1Snap.stopReason).toBe('completed');
      expect(histTurn1Snap.turnId).toBe('turn-1');
      expect(histTurn1Snap.outputByteLength).toBe(16 * 1024);
      expect(histTurn1Snap.pendingRequests).toBeUndefined();
      await expect(
        pool.wait(sBig.session.sessionId, 0, 0, 'owner-1', 'codex', undefined, 'turn-999'),
      ).rejects.toThrow(/Turn "turn-999" not found/);
      expect(() =>
        pool.peek(
          sBig.session.sessionId,
          0,
          0,
          'owner-1',
          'codex',
          0,
          100,
          undefined,
          undefined,
          undefined,
          'turn-999',
        ),
      ).toThrow(/Turn "turn-999" not found/);

      await pool.respond({
        sessionId: sBig.session.sessionId,
        requestId: sPaused.pendingRequests![0]!.requestId,
        resolution: { outcome: 'selected', optionId: 'allow_sandbox' },
        callerOwnerId: 'owner-1',
        waitMs: 5_000,
      });
      await pool.close(sBig.session.sessionId, 'owner-1', 'codex');

      // `retainTranscripts: false` workspace opt-out leaves zero retained directory and removes routing stub on close()!
      const sNoRetain = await pool.run({
        driver: 'codex',
        prompt: 'EPHEMERAL',
        cwd: wsNoRetain,
        callerOwnerId: 'owner-1',
        waitMs: 5_000,
      });
      const stubPath = fileURLToPath(sNoRetain.session.transcriptFileUri!);
      expect(existsSync(stubPath)).toBe(true);
      await pool.close(sNoRetain.session.sessionId, 'owner-1', 'codex');
      expect(existsSync(stubPath)).toBe(false);
      expect(
        existsSync(join(resolveDaemonPaths(stateDir).transcriptsDir, sNoRetain.session.sessionId)),
      ).toBe(false);

      // Evicting retained closed session via `pruneClosedSessions` also unlinks its routing stub!
      const retainedStubPath = fileURLToPath(sBig.session.transcriptFileUri!);
      expect(existsSync(retainedStubPath)).toBe(true);
      const store = new RetainedTranscriptStore(resolveDaemonPaths(stateDir).transcriptsDir);
      const removed = store.pruneClosedSessions(new Set(), { maxClosedSessions: 0 });
      expect(removed).toContain(sBig.session.sessionId);
      expect(existsSync(retainedStubPath)).toBe(false);
    } finally {
      await pool.disposeAll();
    }
  });

  it('covers review regressions: surrogate-pair UTF-8 truncation, corrupt/live mutex locks, shared-daemon XDG profile & catalog isolation, ACP target default resolution, delayed-write close() readability, 600-request 24KiB cap, dynamic retainTranscripts & TTL expiry on read, and non-destructive idle model errors', async () => {
    // 1. P1.1: `truncateUtf8Safe("中a😀中bcdef", 9)` previously hung in an infinite loop!
    const tricky = truncateUtf8Safe('中a😀中bcdef', 9);
    expect(tricky).toEqual({ slice: '中a😀', byteLength: 8, truncated: true });
    const mixed = 'aé中😀🚀b中😀x';
    for (let cap = 0; cap <= Buffer.byteLength(mixed, 'utf8') + 2; cap++) {
      const res = truncateUtf8Safe(mixed, cap);
      expect(res.byteLength).toBeLessThanOrEqual(cap);
      expect(res.slice).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }

    // 2. P2.8: Corrupt non-empty lock file (> 1s old) is recovered, while live-PID lock is never stolen!
    const root = makeTempDir('v7-review-core-');
    const corruptLock = join(root, 'corrupt.lock');
    writeFileSync(corruptLock, '{truncated-json');
    const pastSec = new Date(Date.now() - 3_000);
    const { utimesSync, readFileSync: readFsSync } = await import('node:fs');
    utimesSync(corruptLock, pastSec, pastSec);
    const acquiredAfterCorrupt = tryAcquireMutexLock(corruptLock);
    expect(acquiredAfterCorrupt).toBeDefined();
    // Simulate an aged lock still held by LIVE `process.pid` -> must NOT be stolen!
    utimesSync(corruptLock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expect(tryAcquireMutexLock(corruptLock)).toBeUndefined();
    releaseDaemonLock(acquiredAfterCorrupt, corruptLock);

    // 3. P1.3 + P2.5: Shared daemon isolates per-caller `XDG_CONFIG_HOME` for reads, writes, AND catalogs!
    const daemonStateDir = join(root, 'daemon-state');
    const xdgA = join(root, 'xdg-A');
    const xdgB = join(root, 'xdg-B');
    const cfgPathA = join(xdgA, 'hagency', 'harness-plugins.json');
    const cfgPathB = join(xdgB, 'hagency', 'harness-plugins.json');
    mkdirSync(dirname(cfgPathA), { recursive: true });
    mkdirSync(dirname(cfgPathB), { recursive: true });
    writeFileSync(cfgPathA, JSON.stringify({ codex: { defaultModel: 'model-profile-A' } }));
    writeFileSync(cfgPathB, JSON.stringify({ codex: { defaultModel: 'model-profile-B' } }));

    const profileDriver: SubagentDriver = {
      driverId: 'codex',
      async listTargets(_cwd, _dataDir, callerEnv) {
        const xdg = callerEnv?.XDG_CONFIG_HOME ?? '';
        return [
          {
            id: 'linux:PATH',
            driver: 'codex',
            label: 'Codex',
            available: true,
            runtime: 'linux',
            binaryPath: '/usr/bin/codex',
            homeDir: join(xdg, '.codex'),
            isDefault: true,
          },
        ];
      },
      async probeCatalog(opts) {
        const tag = opts.callerEnv?.XDG_CONFIG_HOME?.endsWith('xdg-B') ? 'B' : 'A';
        return {
          driver: 'codex',
          targetId: 'codex',
          origin: 'probed',
          fetchedAt: Date.now(),
          supportsModelSelection: true,
          supportsEffortSelection: true,
          models: [{ id: `probed-${tag}`, label: `probed-${tag}`, efforts: [] }],
        };
      },
      async openSession() {
        throw new Error('unused');
      },
    };

    const daemon = await startDaemonServer({
      customStateDir: daemonStateDir,
      startupConfigPath: cfgPathA, // Started under profile A!
      drivers: [profileDriver],
    });
    const clientA = new DaemonClient({
      daemonEntryScript: 'unused',
      customStateDir: daemonStateDir,
      autoStart: false,
    });
    const clientB = new DaemonClient({
      daemonEntryScript: 'unused',
      customStateDir: daemonStateDir,
      autoStart: false,
    });
    try {
      const envA = { XDG_CONFIG_HOME: xdgA, HOME: join(root, 'home-A') };
      const envB = { XDG_CONFIG_HOME: xdgB, HOME: join(root, 'home-B') };

      const snapA = await clientA.getGlobalPanelState('codex', { callerEnv: envA });
      const snapB = await clientB.getGlobalPanelState('codex', { callerEnv: envB });
      expect(snapA.globalConfigPath).toBe(cfgPathA);
      expect(snapA.defaultModel).toBe('model-profile-A');
      expect(snapB.globalConfigPath).toBe(cfgPathB);
      expect(snapB.defaultModel).toBe('model-profile-B');

      // Profile B saves preferences -> writes ONLY to `cfgPathB`, leaving `cfgPathA` untouched!
      await clientB.setGlobalPreferences(
        'codex',
        snapB.configRevision,
        { codex: { defaultModel: 'updated-only-in-B' } },
        { callerEnv: envB },
      );
      expect(JSON.parse(readFsSync(cfgPathA, 'utf8')).codex.defaultModel).toBe('model-profile-A');
      expect(JSON.parse(readFsSync(cfgPathB, 'utf8')).codex.defaultModel).toBe('updated-only-in-B');

      // Catalog probes for A and B do not leak across profiles in RAM or disk!
      const catA = await clientA.probeCatalog('codex', { force: true, callerEnv: envA });
      expect(catA.models.map((m) => m.id)).toEqual(['probed-A']);
      const passiveBBeforeProbe = await clientB.probeCatalog('codex', {
        force: false,
        callerEnv: envB,
      });
      expect(passiveBBeforeProbe.origin).toBe('unknown');
      const catB = await clientB.probeCatalog('codex', { force: true, callerEnv: envB });
      expect(catB.models.map((m) => m.id)).toEqual(['probed-B']);
    } finally {
      clientA.disconnect();
      clientB.disconnect();
      await daemon.close();
    }

    // 4. P1.6 + P1.7 + P1.8 + P2.3 + P2.7 + C.3: ACP auto-discovered target defaults, delayed save close() race,
    //    600-request <= 24 KiB cap, dynamic retainTranscripts toggle before close(), TTL read expiry, and non-destructive model error!
    const poolStateDir = join(root, 'pool-state');
    const wsDir = join(root, 'ws');
    const xdgPool = join(root, 'xdg-pool');
    const poolGlobalCfg = join(xdgPool, 'hagency', 'harness-plugins.json');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(dirname(poolGlobalCfg), { recursive: true });
    writeFileSync(
      poolGlobalCfg,
      JSON.stringify({
        defaultPermissionTier: 'workspace-write',
        maxPermissionTier: 'workspace-write',
        acp: {
          targetDefaults: {
            opencode: {
              defaultPermissionTier: 'read-only',
              defaultModel: 'deepseek/deepseek-v4',
            },
          },
        },
      }),
    );
    const poolCallerEnv = { XDG_CONFIG_HOME: xdgPool, HOME: join(root, 'home-pool') };

    const acpMock: SubagentDriver = {
      driverId: 'acp',
      async listTargets() {
        return [
          {
            id: 'opencode',
            driver: 'acp',
            label: 'OpenCode',
            available: true,
            runtime: 'linux',
            isDefault: true,
          },
        ];
      },
      async probeCatalog() {
        return {
          driver: 'acp',
          targetId: 'opencode',
          origin: 'probed',
          supportsModelSelection: true,
          supportsEffortSelection: true,
          models: [],
        };
      },
      async openSession(spec, sink) {
        let currentTier = spec.permissionTier;
        let currentModel = spec.model;
        return {
          nativeSessionId: 'acp-sess-1',
          resolvedRuntime: 'linux',
          targetId: spec.target ?? 'opencode',
          get effectivePermissionTier() {
            return currentTier;
          },
          get currentModel() {
            return currentModel;
          },
          capabilities: { steer: true, resume: true },
          async applySessionDefaults(patch) {
            if (patch.model === 'unsupported-bogus-model') {
              throw new Error('Model "unsupported-bogus-model" is not advertised');
            }
            if (patch.permissionTier) currentTier = patch.permissionTier;
            if (patch.model !== undefined) currentModel = patch.model ?? undefined;
          },
          async startTurn(prompt) {
            if (prompt === 'BURST_600') {
              const all = await Promise.all(
                Array.from({ length: 600 }, (_, i) =>
                  sink.requestAction({
                    kind: 'permission',
                    title: `Request #${i + 1} ${'路径'.repeat(30)}`,
                    operation: 'execute',
                  }),
                ),
              );
              return { stopReason: 'completed', finalText: `count=${all.length}` };
            }
            return {
              stopReason: 'completed',
              finalText: `tier=${currentTier},model=${currentModel ?? 'none'},target=${spec.target ?? 'none'}`,
            };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const pool = new SessionPool({
      drivers: new Map([['acp', acpMock]]),
      stateDir: poolStateDir,
    });
    // Inject a 120ms async delay into `saveTurnCompleted` to test the P1.7 `run` -> `close()` -> `peek` race!
    const internalRetained = (
      pool as unknown as { retainedStore: RetainedTranscriptStore }
    ).retainedStore;
    const origSaveTurnCompleted = internalRetained.saveTurnCompleted.bind(internalRetained);
    internalRetained.saveTurnCompleted = async (...args) => {
      await new Promise((r) => setTimeout(r, 120));
      return origSaveTurnCompleted(...args);
    };

    try {
      // P1.6: With no explicit `target` or `acp.defaultTarget`, `run()` discovers `opencode` and honors its `read-only` + model defaults!
      const sAutoTarget = await pool.run({
        driver: 'acp',
        prompt: 'CHECK_DEFAULTS',
        cwd: wsDir,
        callerOwnerId: 'conv-acp',
        callerEnv: poolCallerEnv,
        waitMs: 5_000,
      });
      expect(sAutoTarget.session.targetId).toBe('opencode');
      expect(sAutoTarget.session.permissionTier).toBe('read-only');
      expect(sAutoTarget.output).toBe(
        'tier=read-only,model=deepseek/deepseek-v4,target=opencode',
      );

      // C.3: Rejected model change on idle session preserves the session alive (`state === 'idle'`) and returns `applyWarning`!
      const badModelSnap = await pool.setConversationDefaults({
        driver: 'acp',
        callerOwnerId: 'conv-acp',
        cwd: wsDir,
        callerEnv: poolCallerEnv,
        patch: {
          targetOverrides: { opencode: { model: 'unsupported-bogus-model' } },
        },
      });
      expect(badModelSnap.applyWarning).toContain('unsupported-bogus-model');
      const liveAfterReject = pool.listSessions(false, 'conv-acp', 'acp');
      expect(liveAfterReject).toHaveLength(1);
      expect(liveAfterReject[0]!.state).toBe('idle');

      // P2.7: 600 pending requests stay strictly <= 24,576 UTF-8 bytes with `omittedPendingTotalCount`!
      const s600 = await pool.resume({
        sessionId: sAutoTarget.session.sessionId,
        prompt: 'BURST_600',
        callerOwnerId: 'conv-acp',
        callerEnv: poolCallerEnv,
        waitMs: 5_000,
      });
      expect(Buffer.byteLength(JSON.stringify(s600), 'utf8')).toBeLessThanOrEqual(24_576);
      expect(
        (s600.pendingRequests?.length ?? 0) + (s600.omittedPendingTotalCount ?? 0),
      ).toBe(600);

      // P1.7: Immediate `close()` right after turn completion waits for delayed `saveTurnCompleted` so `peek` reads full output!
      const sDelayed = await pool.run({
        driver: 'acp',
        prompt: 'DELAYED_PERSIST_CHECK',
        cwd: wsDir,
        callerOwnerId: 'conv-acp',
        callerEnv: poolCallerEnv,
        waitMs: 5_000,
      });
      await pool.close(sDelayed.session.sessionId, 'conv-acp', 'acp');
      const peekImmediatelyAfterClose = pool.peek(
        sDelayed.session.sessionId,
        0,
        0,
        'conv-acp',
        'acp',
        0,
        1_000,
      );
      expect(peekImmediatelyAfterClose.outputSlice).toContain('target=opencode');

      // P2.3a: Unchecking `retainTranscripts` BEFORE closing an existing live session purges its disk artifacts and omits dead `transcriptFileUri`!
      const gBefore = await pool.getGlobalPanelState({
        driver: 'acp',
        callerEnv: poolCallerEnv,
      });
      await pool.setGlobalPreferences({
        driver: 'acp',
        expectedRevision: gBefore.configRevision,
        patch: { retainTranscripts: false },
        callerEnv: poolCallerEnv,
      });
      const closedUnretained = await pool.close(
        sAutoTarget.session.sessionId,
        'conv-acp',
        'acp',
      );
      expect(closedUnretained.transcriptFileUri).toBeUndefined();
      expect(
        existsSync(
          join(resolveDaemonPaths(poolStateDir).transcriptsDir, sAutoTarget.session.sessionId),
        ),
      ).toBe(false);

      // P2.3b: Expired retained record on disk (`closedAt` > RETAINED_TTL_MS ago) is evicted lazily on access before any reaper sweep!
      const freshStore = new RetainedTranscriptStore(
        resolveDaemonPaths(poolStateDir).transcriptsDir,
      );
      const staleRec = freshStore.readSessionRecord(sDelayed.session.sessionId, {
        enforceTtl: false,
      })!;
      await freshStore.saveSessionRecord({
        ...staleRec,
        closedAt: Date.now() - RETAINED_TTL_MS - 60 * 60_000,
        updatedAt: Date.now() - RETAINED_TTL_MS - 60 * 60_000,
      });
      const restartedStore = new RetainedTranscriptStore(
        resolveDaemonPaths(poolStateDir).transcriptsDir,
      );
      const expiredRes = restartedStore.readAuthorizedRetainedTranscript({
        sessionId: sDelayed.session.sessionId,
        callerOwnerId: 'conv-acp',
        expectedDriver: 'acp',
      });
      expect(expiredRes.status).toBe('expired');

      // P1.8 + P2.1 + P2.2: Twenty 1 MiB turns enforce the <= 16 MiB per-session budget (evicting t-1..t-4),
      // stay bounded well below the 32 MiB IPC limit on `readTranscript`, and load individual turn bodies in O(1)!
      const bigStoreDir = join(root, 'paged-transcripts');
      const bigStore = new RetainedTranscriptStore(bigStoreDir);
      const oneMib = 'A'.repeat(1024 * 1024);
      const twentyTurnIds: string[] = [];
      for (let idx = 1; idx <= 20; idx++) {
        twentyTurnIds.push(`t-${idx}`);
      }
      const nowRecent = Date.now();
      await bigStore.saveSessionRecord({
        schemaVersion: 1,
        sessionId: 'sess-20m',
        driver: 'codex',
        targetId: 'codex',
        ownerConversationId: 'conv-20m',
        cwd: wsDir,
        permissionTier: 'workspace-write',
        state: 'closed',
        createdAt: nowRecent - 10_000,
        updatedAt: nowRecent,
        closedAt: nowRecent,
        turnIds: twentyTurnIds,
        lastTurnId: 't-20',
      });
      for (let idx = 1; idx <= 20; idx++) {
        await bigStore.saveTurnCompleted(
          'sess-20m',
          {
            turnId: `t-${idx}`,
            turnNumber: idx,
            promptPreview: `prompt-${idx}`,
            status: 'completed',
            startedAt: nowRecent - 5_000 + idx,
            completedAt: nowRecent - 1_000 + idx,
            outputTotalChars: oneMib.length,
          },
          oneMib,
        );
      }
      const pagedRetained = bigStore.readAuthorizedRetainedTranscript({
        sessionId: 'sess-20m',
        callerOwnerId: 'conv-20m',
        expectedDriver: 'codex',
      });
      expect(pagedRetained.status).toBe('retained');
      // Oldest 4 x 1 MiB turns (`t-1..t-4`) were evicted to stay <= 16 MiB per session (P2.2)
      expect(pagedRetained.turns.some((t) => t.turnId === 't-1')).toBe(false);
      expect(pagedRetained.turns.some((t) => t.turnId === 't-6')).toBe(true);
      // 15+ MiB of retained answers produces < 250 KiB wire payload (only latest turn capped to <= 64 KiB inline)
      expect(Buffer.byteLength(JSON.stringify(pagedRetained), 'utf8')).toBeLessThan(250_000);
      expect(pagedRetained.turns.find((t) => t.turnId === 't-6')?.outputText).toBeUndefined();
      // `readSingleTurnRecord` reads only 1 turn's files without scanning the other turns!
      const singleRec = bigStore.readSingleTurnRecord('sess-20m', 't-6', 2 * 1024 * 1024)!;
      expect(singleRec.outputText?.length).toBe(oneMib.length);

      // v8 regression: workerConversationId persists across turn settlement & close(), unscoped UUIDv4 read succeeds while alias/other-conv fails, and failed turns stay state="failed" in retention!
      const failWorkerPool = new SessionPool({
        drivers: new Map<string, SubagentDriver>([
          [
            'acp',
            {
              driverId: 'acp',
              async listTargets() {
                return [
                  {
                    id: 'opencode',
                    label: 'OpenCode',
                    driver: 'acp',
                    runtime: 'wsl',
                    available: true,
                    isDefault: true,
                  },
                ];
              },
              async openSession() {
                return {
                  nativeSessionId: 'nat-fail-1',
                  resolvedRuntime: 'wsl',
                  targetId: 'opencode',
                  effectivePermissionTier: 'workspace-write',
                  capabilities: { steer: false, resume: true },
                  async startTurn(_prompt, _tier, _sig) {
                    return {
                      stopReason: 'error',
                      finalText: '',
                      diagnostic: 'ECONNREFUSED upstream',
                      handleClosed: true,
                    };
                  },
                  async interruptTurn() {},
                  async close() {},
                };
              },
            },
          ],
        ]),
        stateDir: makeTempDir('worker-auth-failed-state-'),
      });
      try {
        const failedSnap = await failWorkerPool.run({
          driver: 'acp',
          prompt: 'RUN_FAIL',
          cwd: wsDir,
          name: 'acp-fail-alias',
          callerOwnerId: 'root-conv-1',
          workerConversationId: 'worker-sub-1',
        });
        expect(failedSnap.status).toBe('settled');
        expect(failedSnap.stopReason).toBe('error');
        expect(failedSnap.session.state).toBe('failed');
        const fid = failedSnap.session.sessionId;

        // Worker conversation can read live transcript after turn settlement even though activeTurnWorkerId was cleared
        const liveByWorker = failWorkerPool.readTranscript({
          sessionId: fid,
          callerOwnerId: 'worker-sub-1',
          expectedDriver: 'acp',
          scope: 'card',
        });
        expect(liveByWorker.session?.state).toBe('failed');

        // Reap/close into RetainedTranscriptStore preserves `state: "failed"` AND `authorizedWorkerIds`
        await failWorkerPool.close(fid, 'root-conv-1', 'acp');
        const retainedByWorker = failWorkerPool.readTranscript({
          sessionId: fid,
          callerOwnerId: 'worker-sub-1',
          expectedDriver: 'acp',
          scope: 'card',
        });
        expect(retainedByWorker.status).toBe('retained');
        expect(retainedByWorker.session?.state).toBe('failed');
        expect(retainedByWorker.turns[0]?.diagnostic).toContain('ECONNREFUSED');

        // Capability-gated `viewToken` from the `0600` routing stub allows `_meta`-less fileView reads,
        // whereas bare UUID without `callerOwnerId` or `viewToken`, unscoped alias, and wrong explicit conversation all fail!
        const stubFilePath = fileURLToPath(retainedByWorker.session!.transcriptFileUri!);
        const parsedStub = parseRoutingStubInfo(readFileSync(stubFilePath, 'utf8'));
        expect(parsedStub.viewToken).toBeDefined();

        expect(() =>
          failWorkerPool.readTranscript({
            sessionId: fid,
            expectedDriver: 'acp',
            scope: 'full',
          }),
        ).toThrow(/different host conversation/i);

        const stubTokenRead = failWorkerPool.readTranscript({
          sessionId: fid,
          expectedDriver: 'acp',
          viewToken: parsedStub.viewToken,
          scope: 'full',
        });
        expect(stubTokenRead.session?.sessionId).toBe(fid);
        expect(() =>
          failWorkerPool.readTranscript({
            sessionId: 'acp-fail-alias',
            expectedDriver: 'acp',
            viewToken: parsedStub.viewToken,
          }),
        ).toThrow(/not found|different host conversation/i);
        expect(() =>
          failWorkerPool.readTranscript({
            sessionId: fid,
            callerOwnerId: 'intruder-conv-9',
            expectedDriver: 'acp',
            viewToken: parsedStub.viewToken,
          }),
        ).toThrow(/different host conversation/i);
      } finally {
        await failWorkerPool.disposeAll();
      }
    } finally {
      await pool.disposeAll();
    }
  });
});

describe('Direct-MCP Lifecycle, Wake Leases, Security, & Delivery Invariants', () => {
  function createLifecycleMockDriver(): SubagentDriver {
    return {
      driverId: 'acp',
      async listTargets() {
        return [
          {
            id: 'opencode',
            label: 'OpenCode',
            driver: 'acp',
            runtime: 'wsl',
            available: true,
            isDefault: true,
          },
        ];
      },
      async openSession(spec, sink) {
        const key = spec.target ?? 'opencode';
        return {
          nativeSessionId: `nat-${key}`,
          resolvedRuntime: 'wsl',
          targetId: key,
          effectivePermissionTier: spec.permissionTier,
          capabilities: { steer: true, resume: true },
          async startTurn(prompt, _tier, sig) {
            if (prompt.startsWith('STOP:')) {
              const reason = prompt.slice('STOP:'.length) as
                | 'completed'
                | 'cancelled'
                | 'max_tokens'
                | 'max_turn_requests'
                | 'refusal'
                | 'error';
              return {
                stopReason: reason,
                finalText: `out:${reason}`,
                ...(reason === 'error' ? { diagnostic: 'fatal-stop', handleClosed: true } : {}),
              };
            }
            if (prompt === 'FORCE_CLOSE_CANCEL') {
              return {
                stopReason: 'cancelled',
                finalText: 'partial-before-force-close',
                handleClosed: true,
              };
            }
            if (prompt === 'CRASH_MID_TURN') {
              return {
                stopReason: 'error',
                finalText: 'partial-before-crash',
                diagnostic: 'peer died mid-turn',
                handleClosed: true,
              };
            }
            if (prompt === 'HOLD_UNTIL_ABORT') {
              sink.emit({ type: 'text_delta', text: 'partial-before-abort' });
              await new Promise<void>((resolveHold) => {
                if (sig.aborted) resolveHold();
                else sig.addEventListener('abort', () => resolveHold(), { once: true });
              });
              return { stopReason: 'cancelled', finalText: 'partial-before-abort' };
            }
            if (prompt === 'ASYNC_DETACHED_TURN') {
              await new Promise((r) => setTimeout(r, 40));
              return { stopReason: 'completed', finalText: 'detached-final-answer' };
            }
            if (prompt === 'BIG_32K') {
              await new Promise((r) => setTimeout(r, 25));
              return { stopReason: 'completed', finalText: 'L'.repeat(32_000) };
            }
            return { stopReason: 'completed', finalText: `done:${prompt}` };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };
  }

  it('enforces stopReason/canSend matrix and persists partial output across force-close cancel and mid-turn crash', async () => {
    const root = makeTempDir('v10-stop-matrix-');
    const stateDir = join(root, 'state');
    const wsOk = join(root, 'ws-ok');
    mkdirSync(wsOk, { recursive: true });

    const pool = new SessionPool({
      drivers: new Map([['acp', createLifecycleMockDriver()]]),
      stateDir,
      globalConfigPath: join(root, 'isolated-global.json'),
    });

    try {
      for (const reason of [
        'completed',
        'cancelled',
        'max_tokens',
        'max_turn_requests',
        'refusal',
      ] as const) {
        const snap = await pool.run({
          driver: 'acp',
          prompt: `STOP:${reason}`,
          cwd: wsOk,
          callerOwnerId: 'conv-v9',
        });
        expect(snap.status).toBe('settled');
        expect(snap.stopReason).toBe(reason);
        expect(snap.session.state).toBe('idle');
        expect(snap.session.canSend).toBe(true);
        const closed = await pool.close(snap.session.sessionId, 'conv-v9', 'acp');
        expect(closed.state).toBe('closed');
        expect(closed.canSend).toBe(false);
        expect(closed.lastStopReason).toBe(reason);
      }

      const errSnap = await pool.run({
        driver: 'acp',
        prompt: 'STOP:error',
        cwd: wsOk,
        callerOwnerId: 'conv-v9',
      });
      expect(errSnap.status).toBe('settled');
      expect(errSnap.stopReason).toBe('error');
      expect(errSnap.session.state).toBe('failed');
      expect(errSnap.session.canSend).toBe(false);

      const forceCancelRun = await pool.run({
        driver: 'acp',
        target: 'force-cancel-target',
        prompt: 'FORCE_CLOSE_CANCEL',
        cwd: wsOk,
        callerOwnerId: 'conv-v9',
        waitMs: 5_000,
      });
      expect(forceCancelRun.stopReason).toBe('cancelled');
      expect(forceCancelRun.session.state).toBe('closed');
      expect(
        pool.readTranscript({
          sessionId: forceCancelRun.session.sessionId,
          callerOwnerId: 'conv-v9',
          expectedDriver: 'acp',
        }).turns[0]?.outputText,
      ).toBe('partial-before-force-close');

      const crashRun = await pool.run({
        driver: 'acp',
        target: 'crash-target',
        prompt: 'CRASH_MID_TURN',
        cwd: wsOk,
        callerOwnerId: 'conv-v9',
        waitMs: 5_000,
      });
      expect(crashRun.session.state).toBe('failed');
      expect(
        pool.readTranscript({
          sessionId: crashRun.session.sessionId,
          callerOwnerId: 'conv-v9',
          expectedDriver: 'acp',
        }).turns[0]?.outputText,
      ).toBe('partial-before-crash');
    } finally {
      await pool.disposeAll();
    }
  });

  it('reclaims delivered ephemeral idle sessions at capacity and keeps plain interrupt() ephemeral unless preserveKeepOpen=true', async () => {
    const root = makeTempDir('v10-ephemeral-linger-');
    const stateDir = join(root, 'state');
    const wsOk = join(root, 'ws-ok');
    mkdirSync(wsOk, { recursive: true });

    const pool = new SessionPool({
      drivers: new Map([['acp', createLifecycleMockDriver()]]),
      stateDir,
      globalConfigPath: join(root, 'isolated-global.json'),
      maxActiveSessions: 1,
      ephemeralIdleLingerMs: 30,
      sessionIdleTtlMs: 60_000,
    });

    try {
      const eph1 = await pool.run({
        driver: 'acp',
        prompt: 'EPH_1',
        cwd: wsOk,
        callerOwnerId: 'conv-v9',
      });
      expect(eph1.session.state).toBe('idle');

      // Starting `pinned` (`keepOpen: true`) automatically reclaims `eph1`
      const pinned = await pool.run({
        driver: 'acp',
        prompt: 'PINNED_1',
        keepOpen: true,
        cwd: wsOk,
        callerOwnerId: 'conv-v9',
      });
      expect(pinned.status).toBe('settled');
      expect(
        pool.readTranscript({
          sessionId: eph1.session.sessionId,
          callerOwnerId: 'conv-v9',
          expectedDriver: 'acp',
        }).status,
      ).toBe('retained');

      await expect(
        pool.run({
          driver: 'acp',
          prompt: 'BLOCKED_BY_PINNED',
          cwd: wsOk,
          callerOwnerId: 'conv-v9',
        }),
      ).rejects.toThrow(/capacity reached/);

      await new Promise((r) => setTimeout(r, 45));
      await pool.reapIdleSessions();
      expect(pool.activeSessionCount).toBe(1);
      await pool.close(pinned.session.sessionId, 'conv-v9', 'acp');

      // Plain `interrupt()` (Stop button / Stop hook) keeps `keepOpen: false`, so short linger reaps it!
      const stopSession = await pool.run({
        driver: 'acp',
        prompt: 'HOLD_UNTIL_ABORT',
        cwd: wsOk,
        callerOwnerId: 'conv-v9',
        waitMs: 15,
      });
      expect(stopSession.status).toBe('running');
      await pool.interrupt(stopSession.session.sessionId, 'conv-v9', 'acp');
      await pool.wait(stopSession.session.sessionId, 2_000, 0, 'conv-v9', 'acp');
      await new Promise((r) => setTimeout(r, 45));
      await pool.reapIdleSessions();
      expect(pool.activeSessionCount).toBe(0);

      // `cancel(scope="turn")` (`interrupt` with `{ preserveKeepOpen: true }`) opts the session into `sessionIdleTtlMs`!
      const turnCancelSession = await pool.run({
        driver: 'acp',
        prompt: 'HOLD_UNTIL_ABORT',
        cwd: wsOk,
        callerOwnerId: 'conv-v9',
        waitMs: 15,
      });
      await pool.cancel(turnCancelSession.session.sessionId, 'turn', 'conv-v9', 'acp');
      await pool.wait(turnCancelSession.session.sessionId, 2_000, 0, 'conv-v9', 'acp');
      await new Promise((r) => setTimeout(r, 45));
      await pool.reapIdleSessions();
      expect(pool.activeSessionCount).toBe(1);
    } finally {
      await pool.disposeAll();
    }
  });

  it('buffers unretained transcripts in RAM past 60s until MCP delivery and blocks idle daemon expiry until multi-page output is paged', async () => {
    const root = makeTempDir('v10-unretained-ram-');
    const stateDir = join(root, 'state');
    const wsNoRetain = join(root, 'ws-no-retain');
    mkdirSync(join(wsNoRetain, '.agents', 'config', 'hagency'), { recursive: true });
    writeFileSync(
      join(wsNoRetain, '.agents', 'config', 'hagency', 'harness-plugins.json'),
      JSON.stringify({ retainTranscripts: false }),
    );

    let idleExpiredCount = 0;
    const pool = new SessionPool({
      drivers: new Map([['acp', createLifecycleMockDriver()]]),
      stateDir,
      globalConfigPath: join(root, 'isolated-global.json'),
      daemonIdleTtlMs: 5,
      onIdleEmpty: () => {
        idleExpiredCount += 1;
      },
    });

    try {
      const unret = await pool.run({
        driver: 'acp',
        prompt: 'ASYNC_DETACHED_TURN',
        cwd: wsNoRetain,
        callerOwnerId: 'conv-v9',
        waitMs: 0,
      });
      await new Promise((r) => setTimeout(r, 75));
      await pool.close(unret.session.sessionId, 'conv-v9', 'acp');

      const sessionsMap = (
        pool as unknown as {
          sessions: Map<
            string,
            { updatedAt: number; idleTtlMs: number; firstDeliveredAt?: number }
          >;
        }
      ).sessions;
      const closedRec = sessionsMap.get(unret.session.sessionId)!;
      expect(closedRec.firstDeliveredAt).toBeUndefined();
      closedRec.idleTtlMs = 300_000;
      closedRec.updatedAt = Date.now() - 120_000;
      await pool.reapIdleSessions();
      expect(sessionsMap.has(unret.session.sessionId)).toBe(true);

      const deliveredLate = await pool.wait(unret.session.sessionId, 0, 0, 'conv-v9', 'acp');
      expect(deliveredLate.output).toBe('detached-final-answer');
      expect(deliveredLate.session.transcriptFileUri).toBeUndefined();
      expect(closedRec.firstDeliveredAt).toBeDefined();
      closedRec.firstDeliveredAt = Date.now() - 65_000;
      await pool.reapIdleSessions();
      expect(sessionsMap.has(unret.session.sessionId)).toBe(false);
      expect(
        existsSync(join(resolveDaemonPaths(stateDir).transcriptsDir, unret.session.sessionId)),
      ).toBe(false);

      // Multi-page (`32 KiB`) unretained output blocks `checkIdleDaemonExpiry()` until final `peek` page!
      const unretPaged = await pool.run({
        driver: 'acp',
        prompt: 'BIG_32K',
        cwd: wsNoRetain,
        callerOwnerId: 'conv-v9',
        waitMs: 0,
      });
      await new Promise((r) => setTimeout(r, 65));
      await pool.close(unretPaged.session.sessionId, 'conv-v9', 'acp');
      const page1 = await pool.wait(
        unretPaged.session.sessionId,
        0,
        0,
        undefined,
        'acp',
        undefined,
        undefined,
        'mcp',
        unretPaged.waitToken,
      );
      expect(page1.outputTruncated).toBe(true);
      idleExpiredCount = 0;
      await new Promise((r) => setTimeout(r, 15));
      pool.checkIdleDaemonExpiry();
      expect(idleExpiredCount).toBe(0);

      const page2 = pool.peek(
        unretPaged.session.sessionId,
        0,
        0,
        undefined,
        'acp',
        page1.output!.length,
        20_000,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          origin: 'mcp',
          waitToken: unretPaged.waitToken,
        },
      );
      expect(page2.outputHasMore).toBe(false);
      expect(page1.output!.length + page2.outputSlice!.length).toBe(32_000);
      await new Promise((r) => setTimeout(r, 15));
      pool.checkIdleDaemonExpiry();
      expect(idleExpiredCount).toBeGreaterThanOrEqual(1);
    } finally {
      await pool.disposeAll();
    }
  });

  it('verifies POSIX stateDir ownership/permissions before connect and sweeps obsolete v<old> daemon state & routing stubs', async () => {
    if (process.platform !== 'win32') {
      const parentDir = makeTempDir('posix-pre-conn-');
      const openDir = join(parentDir, 'open-state');
      mkdirSync(openDir, { mode: 0o777 });
      chmodSync(openDir, 0o777);
      const sockPath = resolveDaemonPaths(openDir).socketPath;
      const rogueSrv = createServer((s) => s.destroy());
      await new Promise<void>((r) => rogueSrv.listen(sockPath, () => r()));
      try {
        const client = new DaemonClient({
          daemonEntryScript: '/nonexistent/daemon.js',
          customStateDir: openDir,
          autoStart: false,
        });
        await expect(client.listTargets('acp')).rejects.toThrow(/non-private directory/i);

        const symDir = join(parentDir, 'sym-state');
        symlinkSync(openDir, symDir);
        const symClient = new DaemonClient({
          daemonEntryScript: '/nonexistent/daemon.js',
          customStateDir: symDir,
          autoStart: false,
        });
        await expect(symClient.listTargets('acp')).rejects.toThrow(/symlink/i);
      } finally {
        await new Promise<void>((r) => rogueSrv.close(() => r()));
      }
    }

    // Sweep retired `v7` artifacts + unlink referenced `.subagent` routing stubs while preserving `v${DAEMON_PROTOCOL_VERSION}`
    const sweepRoot = makeTempDir('sweep-v-old-');
    const stateDir = join(sweepRoot, 'state');
    const stubBaseDir = join(sweepRoot, 'plugin-data');
    const paths = ensureDaemonStateDir(resolveDaemonPaths(stateDir));
    mkdirSync(paths.transcriptsDir, { recursive: true });

    const oldStub = writeSessionRoutingStub({
      baseDir: stubBaseDir,
      sessionId: '77777777-7777-4777-8777-777777777777',
      driver: 'acp',
      viewToken: 'oldtoken1234',
    });
    const currentStub = writeSessionRoutingStub({
      baseDir: stubBaseDir,
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      driver: 'acp',
      viewToken: 'curtoken1234',
    });
    const oldTranscriptSessionDir = join(
      stateDir,
      'transcripts-v7',
      '77777777-7777-4777-8777-777777777777',
    );
    mkdirSync(oldTranscriptSessionDir, { recursive: true });
    writeFileSync(
      join(oldTranscriptSessionDir, 'session.json'),
      JSON.stringify({ transcriptFileUri: oldStub.fileUri }),
    );
    writeFileSync(join(stateDir, 'daemon-v7.lock'), '12345');

    sweepObsoleteDaemonVersionState(paths);
    expect(existsSync(join(stateDir, 'transcripts-v7'))).toBe(false);
    expect(existsSync(join(stateDir, 'daemon-v7.lock'))).toBe(false);
    expect(existsSync(oldStub.filePath)).toBe(false);
    expect(existsSync(paths.transcriptsDir)).toBe(true);
    expect(existsSync(currentStub.filePath)).toBe(true);
  });

  it('enforces onApprovalRequest="deny" over rememberedScopes, prefers decline over cancel, and records user_input auto-denials as status_note', async () => {
    const stateDir = makeTempDir('v10-deny-policy-');
    const wsRetain = makeTempDir('v10-deny-ws-');
    const globalCfgPath = join(stateDir, 'isolated-global.json');
    writeFileSync(
      globalCfgPath,
      JSON.stringify({
        defaultPermissionTier: 'workspace-write',
        maxPermissionTier: 'full-access',
      }),
    );

    const approvalDriver: SubagentDriver = {
      driverId: 'acp',
      async listTargets() {
        return [
          {
            id: 'opencode',
            displayName: 'OpenCode',
            available: true,
            supportedRuntimes: ['posix'],
            capabilities: { steer: true, resume: true },
          },
        ];
      },
      async openSession(spec: DriverOpenSpec, sink: DriverSessionSink): Promise<DriverSessionHandle> {
        let tier = spec.permissionTier;
        return {
          nativeSessionId: 'v10-approval-native',
          resolvedRuntime: 'posix',
          capabilities: { steer: true, resume: true },
          get effectivePermissionTier() {
            return tier;
          },
          validateTierChange(next) {
            tier = next;
          },
          async startTurn(prompt, nextTier, signal) {
            tier = nextTier;
            if (prompt === 'ASK_USER_INPUT') {
              sink.emit({ type: 'thought_delta', text: 'Real model reasoning.' });
              const res = await sink.requestAction(
                {
                  requestId: `ui-req-${Date.now()}`,
                  kind: 'user_input',
                  title: 'Clarify deployment target',
                },
                signal,
              );
              return { stopReason: 'completed', finalText: `user_input:${res.outcome}` };
            }
            const outsidePath = join(stateDir, 'outside-secret.txt');
            const access = sink.evaluateAccess({
              operation: 'write',
              paths: [outsidePath],
              scopeKey: 'outside-write',
            });
            if (access === 'escalate') {
              const res = await sink.requestAction(
                {
                  requestId: `req-${Date.now()}`,
                  kind: 'permission',
                  title: 'Write outside workspace',
                  scopeKey: 'outside-write',
                  operation: 'write',
                  paths: [outsidePath],
                  options: [
                    { optionId: 'cancel', label: 'Cancel turn', kind: 'reject_once' },
                    { optionId: 'decline', label: 'Decline command', kind: 'reject_once' },
                    { optionId: 'accept', label: 'Accept once', kind: 'allow_once' },
                  ],
                },
                signal,
              );
              const chosen = res.outcome === 'selected' ? res.optionId : res.outcome;
              return { stopReason: 'completed', finalText: `resolved:${chosen}` };
            }
            return { stopReason: 'completed', finalText: 'allowed-from-remembered' };
          },
          async steer() {},
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const pool = new SessionPool({
      drivers: new Map([['acp', approvalDriver]]),
      stateDir,
      globalConfigPath: globalCfgPath,
    });

    try {
      const askRun = await pool.run({
        driver: 'acp',
        prompt: 'ESCALATE_OUTSIDE',
        cwd: wsRetain,
        callerOwnerId: 'owner-A',
        waitMs: 5_000,
      });
      expect(askRun.status).toBe('requires_action');

      const rememberedDone = await pool.respond({
        sessionId: askRun.session.sessionId,
        requestId: askRun.pendingRequests![0]!.requestId,
        resolution: { outcome: 'approved', rememberForSession: true },
        callerOwnerId: 'owner-A',
        expectedDriver: 'acp',
        waitMs: 5_000,
      });
      expect(rememberedDone.output).toBe('resolved:approved');

      const reusedGrant = await pool.resume({
        sessionId: askRun.session.sessionId,
        prompt: 'ESCALATE_OUTSIDE',
        callerOwnerId: 'owner-A',
        waitMs: 5_000,
      });
      expect(reusedGrant.output).toBe('allowed-from-remembered');

      const deniedTurn = await pool.resume({
        sessionId: askRun.session.sessionId,
        prompt: 'ESCALATE_OUTSIDE',
        onApprovalRequest: 'deny',
        callerOwnerId: 'owner-A',
        waitMs: 5_000,
      });
      expect(deniedTurn.output).toBe('resolved:decline');
      expect(deniedTurn.autoDeniedCount).toBe(1);

      // Auto-denied `user_input` records a `status_note` and NEVER contaminates `thought_delta`!
      const userInputDenied = await pool.run({
        driver: 'acp',
        prompt: 'ASK_USER_INPUT',
        onApprovalRequest: 'deny',
        cwd: wsRetain,
        callerOwnerId: 'owner-A',
        waitMs: 5_000,
      });
      expect(userInputDenied.output).toBe('user_input:denied');
      expect(userInputDenied.autoDeniedCount).toBe(1);
      const tr = pool.readTranscript({
        sessionId: userInputDenied.session.sessionId,
        callerOwnerId: 'owner-A',
        expectedDriver: 'acp',
        scope: 'full',
      });
      const thoughts = tr.events.filter((e) => e.payload.type === 'thought_delta');
      const notes = tr.events.filter((e) => e.payload.type === 'status_note');
      expect(thoughts).toHaveLength(1);
      expect((thoughts[0]!.payload as { text: string }).text).toBe('Real model reasoning.');
      expect(
        notes.some((e) => (e.payload as { text: string }).text.includes('auto-denied user_input')),
      ).toBe(true);
    } finally {
      await pool.disposeAll();
    }
  });

  it('isolates observer/UI/MCP delivery, enforces 15s wake claim leases with release & expiry, and scopes viewer focus per owner', async () => {
    const stateDir = makeTempDir('v10-wake-lease-');
    const wsRetain = makeTempDir('v10-wake-ws-');
    const pool = new SessionPool({
      drivers: new Map([['acp', createLifecycleMockDriver()]]),
      stateDir,
      globalConfigPath: join(stateDir, 'isolated-global.json'),
      ephemeralIdleLingerMs: 30,
    });

    try {
      const det = await pool.run({
        driver: 'acp',
        prompt: 'BIG_32K',
        cwd: wsRetain,
        callerOwnerId: 'owner-A',
        waitMs: 0,
      });
      expect(det.waitToken).toBeDefined();
      await new Promise((r) => setTimeout(r, 70));

      // Observer wait sees settled status WITHOUT leaking output or clearing needsConversationWake
      const obsSettled = await pool.wait(
        det.session.sessionId,
        0,
        0,
        undefined,
        'acp',
        undefined,
        undefined,
        'observer',
      );
      expect(obsSettled.status).toBe('settled');
      expect(obsSettled.output).toBeUndefined();

      // UI `peek` reads slice WITHOUT marking turn delivered to MCP
      const uiPeek = pool.peek(
        det.session.sessionId,
        0,
        0,
        'owner-A',
        'acp',
        0,
        1024,
        undefined,
        undefined,
        undefined,
        undefined,
        { origin: 'ui' },
      );
      expect(uiPeek.outputSlice?.length).toBe(1024);
      expect(
        pool.readTranscript({
          sessionId: det.session.sessionId,
          callerOwnerId: 'owner-A',
          expectedDriver: 'acp',
          scope: 'card',
        }).needsConversationWake,
      ).toBe(true);

      // Viewer focus isolation per owner
      expect(pool.resolveTranscriptViewerBootstrap({ driver: 'acp' }).recentSessions).toEqual([]);
      expect(() => pool.focusTranscriptSession('acp', det.session.sessionId)).toThrow(
        /verified callerOwnerId/i,
      );
      pool.focusTranscriptSession('acp', det.session.sessionId, 'owner-A');
      expect(
        pool.resolveTranscriptViewerBootstrap({ driver: 'acp', callerOwnerId: 'owner-B' }).sessionId,
      ).toBeUndefined();
      expect(
        pool.resolveTranscriptViewerBootstrap({ driver: 'acp', callerOwnerId: 'owner-A' }).sessionId,
      ).toBe(det.session.sessionId);

      // Phase 1 lease (`lease: true`): deduplicates concurrent claims, hides banner during lease, and auto-recovers on expiry!
      const lease1 = await pool.acknowledgeConversationWake(
        det.session.sessionId,
        'owner-A',
        'acp',
        { turnId: 'turn-1', lease: true },
      );
      expect(lease1).toEqual({ ok: true, claimed: true, turnId: 'turn-1' });
      expect(
        pool.readTranscript({
          sessionId: det.session.sessionId,
          callerOwnerId: 'owner-A',
          expectedDriver: 'acp',
          scope: 'card',
        }).needsConversationWake,
      ).toBeFalsy();

      const concurrentLease = await pool.acknowledgeConversationWake(
        det.session.sessionId,
        'owner-A',
        'acp',
        { turnId: 'turn-1', lease: true },
      );
      expect(concurrentLease.claimed).toBe(false);

      // Simulate iframe crash before confirm/release by backdating the in-memory lease past 15s!
      const leasesMap = (
        pool as unknown as {
          wakeClaimLeases: Map<string, { turnId: string; expiresAt: number }>;
        }
      ).wakeClaimLeases;
      leasesMap.set(det.session.sessionId, { turnId: 'turn-1', expiresAt: Date.now() - 1 });
      expect(
        pool.readTranscript({
          sessionId: det.session.sessionId,
          callerOwnerId: 'owner-A',
          expectedDriver: 'acp',
          scope: 'card',
        }).needsConversationWake,
      ).toBe(true);

      // Explicit release (`release: true`) also restores `needsConversationWake` immediately
      const lease2 = await pool.acknowledgeConversationWake(
        det.session.sessionId,
        'owner-A',
        'acp',
        { turnId: 'turn-1', lease: true },
      );
      expect(lease2.claimed).toBe(true);
      await pool.acknowledgeConversationWake(det.session.sessionId, 'owner-A', 'acp', {
        turnId: 'turn-1',
        release: true,
      });
      expect(
        pool.readTranscript({
          sessionId: det.session.sessionId,
          callerOwnerId: 'owner-A',
          expectedDriver: 'acp',
          scope: 'card',
        }).needsConversationWake,
      ).toBe(true);

      // Background `reapIdleSessions()` into `RetainedTranscriptStore` preserves `needsConversationWake` AND `outputTruncated` metadata,
      // and permanent `acknowledgeConversationWake` clears it on disk too!
      await new Promise((r) => setTimeout(r, 40));
      await pool.reapIdleSessions();
      const retainedBeforeAck = pool.readTranscript({
        sessionId: det.session.sessionId,
        callerOwnerId: 'owner-A',
        expectedDriver: 'acp',
        scope: 'card',
      });
      expect(retainedBeforeAck.status).toBe('retained');
      expect(retainedBeforeAck.needsConversationWake).toBe(true);
      await pool.acknowledgeConversationWake(det.session.sessionId, 'owner-A', 'acp', {
        turnId: 'turn-1',
      });
      expect(
        pool.readTranscript({
          sessionId: det.session.sessionId,
          callerOwnerId: 'owner-A',
          expectedDriver: 'acp',
          scope: 'card',
        }).needsConversationWake,
      ).toBeFalsy();

      const retainedClosedWait = await pool.wait(
        det.session.sessionId,
        0,
        0,
        undefined,
        'acp',
        undefined,
        undefined,
        'mcp',
        det.waitToken,
      );
      expect(retainedClosedWait.outputTruncated).toBe(true);
      expect(retainedClosedWait.outputTotalChars).toBe(32_000);
    } finally {
      await pool.disposeAll();
    }
  });

  it('reserves active session capacity across concurrent run() startup and preserves partial cancelled text on mid-turn close()', async () => {
    const stateDir = makeTempDir('v10-cap-close-');
    const wsRetain = makeTempDir('v10-cap-ws-');
    const globalCfgPath = join(stateDir, 'isolated-global.json');

    const closePool = new SessionPool({
      drivers: new Map([['acp', createLifecycleMockDriver()]]),
      stateDir,
      globalConfigPath: globalCfgPath,
    });
    try {
      const streamCloseRun = await closePool.run({
        driver: 'acp',
        prompt: 'HOLD_UNTIL_ABORT',
        cwd: wsRetain,
        callerOwnerId: 'owner-A',
        waitMs: 20,
      });
      await closePool.close(streamCloseRun.session.sessionId, 'owner-A', 'acp');
      const cancelledSnap = await closePool.wait(
        streamCloseRun.session.sessionId,
        0,
        0,
        'owner-A',
        'acp',
      );
      expect(cancelledSnap.stopReason).toBe('cancelled');
      expect(cancelledSnap.output).toBe('partial-before-abort');
    } finally {
      await closePool.disposeAll();
    }

    let releaseGate!: () => void;
    const gatePromise = new Promise<void>((r) => {
      releaseGate = r;
    });
    const baseDriver = createLifecycleMockDriver();
    const gatedDriver: SubagentDriver = {
      ...baseDriver,
      driverId: 'gated',
      async listTargets(opts) {
        await gatePromise;
        return baseDriver.listTargets(opts);
      },
    };
    const capPool = new SessionPool({
      drivers: new Map([['gated', gatedDriver]]),
      stateDir: makeTempDir('v10-cap-only-'),
      globalConfigPath: globalCfgPath,
      maxActiveSessions: 1,
    });
    try {
      const p1 = capPool.run({ driver: 'gated', prompt: '1', cwd: wsRetain, waitMs: 0 });
      const p2 = capPool.run({ driver: 'gated', prompt: '2', cwd: wsRetain, waitMs: 0 });
      await expect(p2).rejects.toThrow(/capacity reached/i);
      releaseGate();
      const r1 = await p1;
      expect(r1.session.sessionId).toBeDefined();
    } finally {
      releaseGate?.();
      await capPool.disposeAll();
    }
  });

  it('preserves schema-versioned transcripts-s1 across sweeps, resolves retained aliases, and cold-resumes closed ACP sessions', async () => {
    const root = makeTempDir('v10-cold-resume-');
    const stateDir = join(root, 'state');
    const wsDir = join(root, 'ws');
    const globalCfgPath = join(root, 'isolated-global.json');
    mkdirSync(wsDir, { recursive: true });

    const paths = resolveDaemonPaths(stateDir);
    expect(paths.transcriptsDir).toContain(`transcripts-s${DAEMON_STORE_SCHEMA_VERSION}`);

    const seenResumeSpecs: Array<string | undefined> = [];
    const coldAcpDriver: SubagentDriver = {
      driverId: 'acp',
      supportsColdResume: true,
      async listTargets() {
        return [
          {
            id: 'opencode',
            driver: 'acp',
            label: 'OpenCode',
            runtime: 'wsl',
            available: true,
            isDefault: true,
          },
        ];
      },
      async openSession(spec) {
        seenResumeSpecs.push(spec.resumeNativeSessionId);
        const natId = spec.resumeNativeSessionId ?? 'ses_mock_persisted_1';
        return {
          nativeSessionId: natId,
          resolvedRuntime: 'wsl',
          targetId: spec.target ?? 'opencode',
          effectivePermissionTier: spec.permissionTier,
          capabilities: { steer: true, resume: true },
          async startTurn(prompt) {
            return {
              stopReason: 'completed',
              finalText: `nat=${natId}:${prompt}`,
            };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const pool1 = new SessionPool({
      drivers: new Map([['acp', coldAcpDriver]]),
      stateDir,
      globalConfigPath: globalCfgPath,
    });
    let originalSessionId = '';
    try {
      const turn1 = await pool1.run({
        driver: 'acp',
        target: 'opencode',
        name: 'hgc-refactor',
        label: 'Refactor hgc config',
        prompt: 'TURN_ONE',
        cwd: wsDir,
        callerOwnerId: 'conv-owner-1',
      });
      expect(turn1.output).toBe('nat=ses_mock_persisted_1:TURN_ONE');
      originalSessionId = turn1.session.sessionId;
      await pool1.close(originalSessionId, 'conv-owner-1', 'acp');
    } finally {
      await pool1.disposeAll();
    }

    // Simulate daemon restart + startup sweep: `transcripts-s1` and recent sessions survive!
    sweepObsoleteDaemonVersionState(paths);
    const pool2 = new SessionPool({
      drivers: new Map([['acp', coldAcpDriver]]),
      stateDir,
      globalConfigPath: globalCfgPath,
    });
    try {
      const listed = pool2.listSessions(true, 'conv-owner-1', 'acp');
      expect(listed).toHaveLength(1);
      expect(listed[0]?.sessionId).toBe(originalSessionId);
      expect(listed[0]?.name).toBe('hgc-refactor');

      // `resolveAuthorizedPromptRoots` + `resume` (`send`) work by `name` alias on a retained closed session!
      const roots = pool2.resolveAuthorizedPromptRoots('hgc-refactor', 'conv-owner-1', 'acp');
      expect(roots.sessionId).toBe(originalSessionId);
      expect(roots.cwd).toBe(wsDir);

      const turn2 = await pool2.resume({
        sessionId: 'hgc-refactor',
        prompt: 'TURN_TWO_FOLLOWUP',
        callerOwnerId: 'conv-owner-1',
        expectedDriver: 'acp',
      });
      expect(turn2.session.sessionId).toBe(originalSessionId);
      expect(turn2.turnId).toBe('turn-2');
      expect(turn2.output).toBe('nat=ses_mock_persisted_1:TURN_TWO_FOLLOWUP');
      expect(seenResumeSpecs).toEqual([undefined, 'ses_mock_persisted_1']);

      const fullTr = pool2.readTranscript({
        sessionId: originalSessionId,
        callerOwnerId: 'conv-owner-1',
        expectedDriver: 'acp',
        scope: 'full',
      });
      expect(fullTr.turns.map((t) => t.turnId)).toEqual(['turn-1', 'turn-2']);
    } finally {
      await pool2.disposeAll();
    }
  });

  it('hydrates missing local history via session/load on cold-resume and repairs stub sessions without leaking cross-conversation bindings', async () => {
    const root = makeTempDir('v11-hydrate-');
    const stateDir = join(root, 'state');
    const wsDir = join(root, 'ws');
    const globalCfgPath = join(root, 'isolated-global.json');
    mkdirSync(wsDir, { recursive: true });

    const seenOpenHydrateFlags: Array<boolean | undefined> = [];
    const hydratingDriver: SubagentDriver = {
      driverId: 'acp',
      supportsColdResume: true,
      async listTargets() {
        return [
          {
            id: 'opencode',
            driver: 'acp',
            label: 'OpenCode',
            runtime: 'wsl',
            available: true,
            isDefault: true,
          },
        ];
      },
      async probeCatalog() {
        return {
          driver: 'acp',
          targetId: 'opencode',
          origin: 'unknown',
          supportsModelSelection: true,
          supportsEffortSelection: true,
          models: [],
        };
      },
      async listNativeSessions() {
        return {
          targetId: 'opencode',
          cwd: wsDir,
          sessions: [
            {
              nativeSessionId: 'ses_stub_missing_events',
              targetId: 'opencode',
              cwd: wsDir,
              title: 'Stub session missing local events',
            },
          ],
        };
      },
      async openSession(spec) {
        seenOpenHydrateFlags.push(spec.hydrateHistory);
        if (spec.hydrateHistory && spec.onHistoryHydrated) {
          spec.onHistoryHydrated([
            {
              promptText: 'Original turn-1 prompt from native DB',
              outputText: 'Original turn-1 full answer from native DB',
              stopReason: 'completed',
              events: [
                { type: 'thought_delta', text: 'Hydrated thought' },
                {
                  type: 'tool_call',
                  toolCallId: 'tc_hyd_1',
                  title: 'Read src/lib.rs',
                  kind: 'read',
                  status: 'completed',
                  outputSnapshot: 'ok',
                },
              ],
            },
          ]);
        }
        return {
          nativeSessionId: spec.resumeNativeSessionId ?? 'ses_new',
          resolvedRuntime: 'wsl',
          targetId: spec.target ?? 'opencode',
          effectivePermissionTier: spec.permissionTier,
          capabilities: { steer: true, resume: true },
          async startTurn(prompt) {
            return {
              stopReason: 'completed',
              finalText: `followup:${prompt}`,
            };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const paths = ensureDaemonStateDir(resolveDaemonPaths(stateDir));
    const store = new RetainedTranscriptStore(paths.transcriptsDir);
    const stubSessionId = '5749e0b6-68af-428e-b454-6281910ffd3b';
    await store.saveSessionRecord({
      version: 1,
      sessionId: stubSessionId,
      name: 'hgc-config-refactor-v2',
      ownerConversationId: 'owner-A',
      driver: 'acp',
      targetId: 'opencode',
      nativeSessionId: 'ses_stub_missing_events',
      cwd: wsDir,
      permissionTier: 'full-access',
      state: 'failed',
      turnCount: 1,
      latestSeq: 0,
      lastStopReason: 'error',
      lastDiagnostic: 'ECONNREFUSED',
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now() - 5_000,
    });

    const pool = new SessionPool({
      drivers: new Map([['acp', hydratingDriver]]),
      daemonPaths: paths,
      globalConfigPath: globalCfgPath,
    });
    try {
      // Owner-B must NOT see Owner-A's boundSessionId or alias!
      const ownerBList = await pool.listNativeSessions({
        driver: 'acp',
        cwd: wsDir,
        callerOwnerId: 'owner-B',
      });
      expect(ownerBList.sessions[0]?.boundSessionId).toBeUndefined();
      expect(ownerBList.sessions[0]?.boundSessionName).toBeUndefined();

      // Owner-A sees boundSessionId with `historyHydrated: false` before hydration!
      const ownerAListBefore = await pool.listNativeSessions({
        driver: 'acp',
        cwd: wsDir,
        callerOwnerId: 'owner-A',
      });
      expect(ownerAListBefore.sessions[0]?.boundSessionId).toBe(stubSessionId);
      expect(ownerAListBefore.sessions[0]?.boundSessionName).toBe('hgc-config-refactor-v2');
      expect(ownerAListBefore.sessions[0]?.historyHydrated).toBe(false);

      // Cold-resuming the failed multi-turn stub hydrates `turn-1` via `session/load` and runs `turn-2`!
      const resumed = await pool.resume({
        sessionId: 'hgc-config-refactor-v2',
        prompt: 'Process .local/review/new.md',
        callerOwnerId: 'owner-A',
        expectedDriver: 'acp',
      });
      expect(resumed.turnId).toBe('turn-2');
      expect(resumed.output).toBe('followup:Process .local/review/new.md');
      expect(seenOpenHydrateFlags).toEqual([true]);

      await pool.close(stubSessionId, 'owner-A', 'acp');

      const tr = pool.readTranscript({
        sessionId: stubSessionId,
        callerOwnerId: 'owner-A',
        expectedDriver: 'acp',
        scope: 'full',
      });
      expect(tr.turns.map((t) => t.turnId)).toEqual(['turn-1', 'turn-2']);
      expect(tr.turns[0]?.promptText).toBe('Original turn-1 prompt from native DB');
      expect(
        tr.events.some(
          (e) => e.turnId === 'turn-1' && e.payload.type === 'tool_call' && e.payload.toolCallId === 'tc_hyd_1',
        ),
      ).toBe(true);

      // Subsequent cold-resume sees local events intact and skips `hydrateHistory` (`session/resume` fast path)!
      const turn3 = await pool.resume({
        sessionId: stubSessionId,
        prompt: 'Turn 3',
        callerOwnerId: 'owner-A',
        expectedDriver: 'acp',
      });
      expect(turn3.turnId).toBe('turn-3');
      expect(seenOpenHydrateFlags).toEqual([true, undefined]);
    } finally {
      await pool.disposeAll();
    }
  });

  it('enforces single-owner native binding, waitMs=0 resumeNativeSessionId turn alignment, concurrent repair serialization, post-restart alias immunity, observer redaction, and live daemon lock preservation', async () => {
    const stateDir = makeTempDir('core-review-regressions-');
    const wsDir = makeTempDir('core-review-ws-');
    const globalCfgPath = join(stateDir, 'harness-plugins.json');
    writeFileSync(
      globalCfgPath,
      JSON.stringify({
        defaultPermissionTier: 'full-access',
        maxPermissionTier: 'full-access',
        retainTranscripts: true,
      }),
    );

    // 1. `sweepObsoleteDaemonVersionState` preserves live older daemon locks (`daemon-v9.lock` with current PID) while removing dead `daemon-v8.*`!
    const paths = ensureDaemonStateDir(resolveDaemonPaths(stateDir));
    writeFileSync(join(stateDir, 'daemon-v9.sock'), '');
    writeFileSync(
      join(stateDir, 'daemon-v9.lock'),
      JSON.stringify({ pid: process.pid, version: 9 }),
    );
    mkdirSync(join(stateDir, 'pids-v9'), { recursive: true });
    writeFileSync(join(stateDir, 'daemon-v8.sock'), '');
    writeFileSync(join(stateDir, 'daemon-v8.lock'), JSON.stringify({ pid: 99999999, version: 8 }));
    mkdirSync(join(stateDir, 'pids-v8'), { recursive: true });

    sweepObsoleteDaemonVersionState(paths);
    expect(existsSync(join(stateDir, 'daemon-v9.sock'))).toBe(true);
    expect(existsSync(join(stateDir, 'daemon-v9.lock'))).toBe(true);
    expect(existsSync(join(stateDir, 'pids-v9'))).toBe(true);
    expect(existsSync(join(stateDir, 'daemon-v8.sock'))).toBe(false);
    expect(existsSync(join(stateDir, 'daemon-v8.lock'))).toBe(false);
    expect(existsSync(join(stateDir, 'pids-v8'))).toBe(false);

    let slowRepairGate: (() => void) | undefined;
    let slowTurnGate: (() => void) | undefined;

    const mockDriver: SubagentDriver = {
      driverId: 'acp',
      supportsColdResume: true,
      async listTargets() {
        return [
          {
            id: 'opencode',
            displayName: 'OpenCode',
            available: true,
            supportedRuntimes: ['wsl'],
            capabilities: { steer: true, resume: true },
          },
        ];
      },
      async listNativeSessions() {
        return {
          targetId: 'opencode',
          cwd: wsDir,
          sessions: [
            {
              nativeSessionId: 'ses_shared_1',
              targetId: 'opencode',
              cwd: wsDir,
              title: 'Owner A Native Work',
            },
          ],
        };
      },
      async openSession(spec) {
        if (spec.resumeNativeSessionId === 'ses_slow_repair' && slowRepairGate === undefined) {
          await new Promise<void>((r) => {
            slowRepairGate = r;
          });
        }
        if (spec.hydrateHistory && spec.onHistoryHydrated) {
          spec.onHistoryHydrated(
            [
              {
                promptText: 'Historical native turn 1',
                outputText: 'HISTORICAL_TURN_1_ANSWER',
                stopReason: 'completed',
                events: [],
              },
            ],
            1,
          );
        }
        return {
          nativeSessionId: spec.resumeNativeSessionId ?? `ses_gen_${Math.random().toString(36).slice(2, 8)}`,
          resolvedRuntime: 'wsl',
          targetId: spec.target ?? 'opencode',
          effectivePermissionTier: spec.permissionTier,
          capabilities: { steer: true, resume: true },
          async startTurn(prompt) {
            if (prompt === 'SLOW_RESUME_TURN') {
              await new Promise<void>((r) => {
                slowTurnGate = r;
              });
            }
            return {
              stopReason: 'completed',
              finalText: `LIVE_TURN_ANSWER:${prompt}`,
            };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const initStore = new RetainedTranscriptStore(paths.transcriptsDir);
    const unhydratedUuid = '66666666-7777-4888-9999-aaaaaaaaaaaa';
    await initStore.saveSessionRecord({
      version: 1,
      sessionId: unhydratedUuid,
      name: 'repair-target',
      ownerConversationId: 'owner-A',
      driver: 'acp',
      targetId: 'opencode',
      nativeSessionId: 'ses_slow_repair',
      cwd: wsDir,
      permissionTier: 'full-access',
      state: 'closed',
      turnCount: 1,
      latestSeq: 5,
      createdAt: Date.now() - 5_000,
      updatedAt: Date.now() - 1_000,
    });

    const pool = new SessionPool({
      drivers: new Map([['acp', mockDriver]]),
      daemonPaths: paths,
      globalConfigPath: globalCfgPath,
    });

    try {
      // 2. `run(resumeNativeSessionId, waitMs: 0)` does NOT preset `turn-1` before hydration,
      //    and subsequent `wait` settles on `turn-2` (`LIVE_TURN_ANSWER`), never historical `turn-1`!
      const bgResumed = await pool.run({
        driver: 'acp',
        prompt: 'SLOW_RESUME_TURN',
        cwd: wsDir,
        resumeNativeSessionId: 'ses_shared_1',
        callerOwnerId: 'owner-A',
        label: 'Private Owner A Label',
        waitMs: 0,
      });
      expect(bgResumed.status).toBe('running');
      expect(bgResumed.turnId).not.toBe('turn-1');

      // Observer wait redacts `transcriptFileUri`, `nativeSessionId`, `name`, and `label`!
      const obsSnap = await pool.wait(
        bgResumed.session.sessionId,
        0,
        0,
        undefined,
        'acp',
        undefined,
        undefined,
        'observer',
      );
      expect(obsSnap.session.transcriptFileUri).toBeUndefined();
      expect(obsSnap.session.nativeSessionId).toBe('');
      expect(obsSnap.session.name).toBeUndefined();
      expect(obsSnap.session.label).toBeUndefined();

      for (let i = 0; i < 40 && !slowTurnGate; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      slowTurnGate?.();

      const settledBg = await pool.wait(bgResumed.session.sessionId, 5_000, 0, 'owner-A', 'acp');
      expect(settledBg.status).toBe('settled');
      expect(settledBg.turnId).toBe('turn-2');
      expect(settledBg.output).toBe('LIVE_TURN_ANSWER:SLOW_RESUME_TURN');

      // 3. Q1 Strict Single-Owner Binding:
      //    - `owner-B` sees `boundElsewhere: true` without leaking `owner-A`'s `sessionId` or `name`
      //    - `owner-B` `run(resumeNativeSessionId)` & `importNativeSession` are strictly rejected without leaking `owner-A` identifiers
      //    - `owner-A` duplicate `run(resumeNativeSessionId)` is rejected with a hint to call `send(...)`
      const bListed = await pool.listNativeSessions({
        driver: 'acp',
        cwd: wsDir,
        callerOwnerId: 'owner-B',
      });
      expect(bListed.sessions[0]?.boundElsewhere).toBe(true);
      expect(bListed.sessions[0]?.boundSessionId).toBeUndefined();
      expect(bListed.sessions[0]?.boundSessionName).toBeUndefined();

      let crossRunErr = '';
      try {
        await pool.run({
          driver: 'acp',
          prompt: 'Hijack attempt',
          cwd: wsDir,
          resumeNativeSessionId: 'ses_shared_1',
          callerOwnerId: 'owner-B',
        });
      } catch (e: unknown) {
        crossRunErr = e instanceof Error ? e.message : String(e);
      }
      expect(crossRunErr).toMatch(/already bound to another conversation/i);
      expect(crossRunErr).not.toContain(bgResumed.session.sessionId);
      expect(crossRunErr).not.toContain('acp-1');

      await expect(
        pool.importNativeSession({
          driver: 'acp',
          nativeSessionId: 'ses_shared_1',
          cwd: wsDir,
          callerOwnerId: 'owner-B',
        }),
      ).rejects.toThrow(/already bound to another conversation/i);

      await expect(
        pool.run({
          driver: 'acp',
          prompt: 'Duplicate same-owner run',
          cwd: wsDir,
          resumeNativeSessionId: 'ses_shared_1',
          callerOwnerId: 'owner-A',
        }),
      ).rejects.toThrow(/call send\(sessionId=/i);

      await pool.close(bgResumed.session.sessionId, 'owner-A', 'acp');

      // Even after `owner-A` closes `ses_shared_1` (retained on disk), `owner-B` STILL cannot attach it!
      await expect(
        pool.importNativeSession({
          driver: 'acp',
          nativeSessionId: 'ses_shared_1',
          cwd: wsDir,
          callerOwnerId: 'owner-B',
        }),
      ).rejects.toThrow(/already bound to another conversation/i);

      // 4. Concurrent `importNativeSession` repair serializes against concurrent `resume` (`send`)!
      const repairPromise = pool.importNativeSession({
        driver: 'acp',
        nativeSessionId: 'ses_slow_repair',
        cwd: wsDir,
        callerOwnerId: 'owner-A',
      });
      for (let i = 0; i < 40 && !slowRepairGate; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await expect(
        pool.resume({
          sessionId: unhydratedUuid,
          prompt: 'Concurrent send while repairing',
          callerOwnerId: 'owner-A',
          expectedDriver: 'acp',
        }),
      ).rejects.toThrow(/currently starting/i);

      slowRepairGate?.();
      const repaired = await repairPromise;
      expect(repaired.state).toBe('closed');
      expect(repaired.latestSeq).toBeGreaterThan(5);
      const repairedTr = pool.readTranscript({
        sessionId: unhydratedUuid,
        callerOwnerId: 'owner-A',
        expectedDriver: 'acp',
        scope: 'full',
      });
      expect(repairedTr.turnsVersion).toMatch(/^retained:1:/);
    } finally {
      await pool.disposeAll();
    }

    // 5. Post-restart auto-alias collision immunity: new `SessionPool` seeds `aliasCounters` from retained `acp-1`,
    //    assigns `acp-2` to a new session, AND cold-resumes retained `acp-1` by UUID cleanly!
    const poolAfterRestart = new SessionPool({
      drivers: new Map([['acp', mockDriver]]),
      daemonPaths: paths,
      globalConfigPath: globalCfgPath,
    });
    try {
      const freshAfterRestart = await poolAfterRestart.run({
        driver: 'acp',
        prompt: 'Fresh post-restart turn',
        cwd: wsDir,
        callerOwnerId: 'owner-A',
      });
      expect(freshAfterRestart.session.name).toBe('acp-2');

      const retainedAcp1Id = poolAfterRestart
        .listSessions(true, 'owner-A', 'acp')
        .find((s) => s.name === 'acp-1')!.sessionId;
      const coldResumedAcp1 = await poolAfterRestart.resume({
        sessionId: retainedAcp1Id,
        prompt: 'Cold resume old acp-1 after restart',
        callerOwnerId: 'owner-A',
        expectedDriver: 'acp',
      });
      expect(coldResumedAcp1.status).toBe('settled');
      expect(coldResumedAcp1.turnId).toBe('turn-3');
    } finally {
      await poolAfterRestart.disposeAll();
    }
  });
});

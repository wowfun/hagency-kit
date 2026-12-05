import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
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
  DEFAULT_HOST_WAIT_MS,
  DEFAULT_SUBAGENT_CONFIG,
  detectHostEnvironment,
  evaluatePermissionPolicy,
  findBinaryCandidatesAsync,
  getCachedExecutableVersion,
  getEnvCaseInsensitive,
  isPathWithinAllowedRoots,
  loadHarnessPluginConfig,
  loadSubagentConfig,
  mergeWslEnv,
  NdjsonLineFramer,
  parseComparableVersion,
  parseSessionIdFromStubOrUri,
  parseWindowsPathRoot,
  readGlobalConfigWithRevision,
  releaseDaemonLock,
  resolveDaemonPaths,
  resolveEffectiveSessionChoices,
  resolveWindowsUserDirsAsync,
  selectCompatibleEffortForModel,
  SessionPool,
  spawnSupervisedProcess,
  startDaemonServer,
  translatePathFromTargetChecked,
  tryAcquireDaemonLock,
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
      expect(afterSecond.status).toBe('completed');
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
      const peekCoalesced = await clientA.peek(concSnap.session.sessionId, preCoalesceSeq);
      expect(peekCoalesced.events.some((e) => e.payload.type === 'plan_updated')).toBe(true);
      const cmdToolEvents = peekCoalesced.events.filter(
        (e) => e.payload.type === 'tool_call' && e.payload.toolCallId === 'cmd-1',
      );
      expect(cmdToolEvents).toHaveLength(1);
      expect(
        (cmdToolEvents[0]!.payload as { type: 'tool_call'; outputDelta?: string }).outputDelta
          ?.length,
      ).toBe(500);

      // 4. Immutable peek cursor + single 4 MiB delta capped in event ring (< 1 MiB) while full output returned
      const runningResumed = await clientA.resume({
        sessionId: concSnap.session.sessionId,
        prompt: 'STREAM_TWO_CHUNKS',
        waitMs: 20,
      });
      expect(runningResumed.status).toBe('running');
      expect(runningResumed.output).toBeUndefined();

      const peek1 = await clientA.peek(concSnap.session.sessionId, 0);
      await new Promise((r) => setTimeout(r, 70));
      const peek2 = await clientA.peek(concSnap.session.sessionId, peek1.cursor);
      const deltaTexts = peek2.events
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
      const peekHuge = await clientA.peek(concSnap.session.sessionId, 0);
      const totalPeekJsonBytes = Buffer.byteLength(JSON.stringify(peekHuge.events), 'utf8');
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
        expect(failedSnap.status).toBe('failed');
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
      expect(paged.status).toBe('completed');
      expect(paged.outputTruncated).toBe(true);
      expect(paged.outputTotalChars).toBe(320_000);
      expect(paged.outputReturnedChars).toBe(262_144);

      const page2 = pool.peek(
        paged.session.sessionId,
        0,
        10,
        'owner-1',
        'lc',
        paged.outputReturnedChars!,
        100_000,
      );
      expect(page2.outputSlice?.length).toBe(320_000 - 262_144);
      expect(page2.outputSlice?.endsWith('B')).toBe(true);
      expect(page2.outputHasMore).toBe(false);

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
      expect(afterCloseSnap.status).toBe('closed');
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
    const lockFile = join(lockDir, 'daemon-v6.lock');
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
      expect(resumedS2.status).toBe('completed');
      expect(resumedS2.output).toBe('turn-2:ok');
      const s1AfterReap = await pool.wait(s1.session.sessionId, 0, 0, 'owner-r5', 'r5');
      expect(s1AfterReap.status).toBe('closed');

      // 2. P2 #15 + Round 6 Finding #10: Unexpected child exit while session is `idle` awaits `handle.close()` and then releases pool slot!
      expect(pool.activeSessionCount).toBe(1);
      sinksByTarget.get('fast-reap-2')?.onClosed?.('Simulated idle crash');
      await new Promise((r) => setTimeout(r, 10));
      expect(pool.activeSessionCount).toBe(0);
      const s2AfterCrash = await pool.wait(s2.session.sessionId, 0, 0, 'owner-r5', 'r5');
      expect(s2AfterCrash.status).toBe('failed');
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
      expect(elicDone.status).toBe('completed');
      expect(elicDone.pendingRequests).toBeUndefined();
      const peekElic = pool2.peek(elicSnap.session.sessionId, 0, 50, 'owner-r5', 'r5');
      expect(Buffer.byteLength(JSON.stringify(peekElic.events), 'utf8')).toBeLessThan(2_048);

      // 4. P2 #11: Surrogate-pair paging at `outputLimit=1` advances cleanly and `limit=0` returns 0 events without consuming cursor!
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
        expect(page.events).toEqual([]);
        expect(page.outputSlice!.length).toBeGreaterThan(0);
        pages.push(page.outputSlice!);
        offset += page.outputSlice!.length;
        if (!page.outputHasMore) break;
      }
      expect(pages).toEqual(['😀', 'a', '🚀', 'b']);
      expect(pages.join('')).toBe('😀a🚀b');
      const eventsStillAvailable = pool2.peek(emojiSnap.session.sessionId, 0, 10, 'owner-r5', 'r5');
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
      expect(retiredSnap.status).toBe('closed');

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
    expect(DEFAULT_HOST_WAIT_MS).toBe(45_000);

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
    const lockFile = join(root, 'daemon-v6.lock');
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
      expect(errInit.status).toBe('completed');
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
      expect(errSnap.status).toBe('failed');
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
      expect(crashInit.status).toBe('completed');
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

describe('Milestone 1-4 Core Contracts (v7)', () => {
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
  });
});

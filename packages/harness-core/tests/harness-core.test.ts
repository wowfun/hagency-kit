import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildEnvironmentFromPolicy,
  detectHostEnvironment,
  HarnessExecutionError,
  HarnessRuntimeCache,
  isHarnessExecutionError,
  isUnsupportedWindowsShimError,
  probeInvocationRaw,
  raceStartupHandshake,
  resolveExplicitInvocation,
  spawnSupervisedProcess,
  UnsupportedWindowsShimError,
  unwrapWindowsLauncherShim,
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

describe('@hagency/harness-core pure mechanism contracts', () => {
  it('isolates raw version probes across distinct .mjs scripts under the same node executable and across env digests', async () => {
    const dir = makeTempDir('hc-probe-iso-');
    const scriptA = join(dir, 'cli-a.mjs');
    const scriptB = join(dir, 'cli-b.mjs');
    writeFileSync(
      scriptA,
      `process.stdout.write('tool-a ' + (process.env.TOOL_CHANNEL || 'stable') + ' 1.2.3\\n');\n`,
    );
    writeFileSync(scriptB, `process.stdout.write('tool-b 9.8.7\\n');\n`);

    const cache = new HarnessRuntimeCache();
    const invAStable = await resolveExplicitInvocation({
      command: scriptA,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: { PATH: process.env.PATH ?? '' },
        allowKeys: [],
        explicitEnv: { TOOL_CHANNEL: 'stable' },
      },
    });
    const invABeta = await resolveExplicitInvocation({
      command: scriptA,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: { PATH: process.env.PATH ?? '' },
        allowKeys: [],
        explicitEnv: { TOOL_CHANNEL: 'beta' },
      },
    });
    const invB = await resolveExplicitInvocation({
      command: scriptB,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: { PATH: process.env.PATH ?? '' },
        allowKeys: [],
      },
    });

    expect(invAStable.executable).toBe(process.execPath);
    expect(invB.executable).toBe(process.execPath);
    expect(invAStable.resolvedEnvDigest).not.toBe(invABeta.resolvedEnvDigest);

    const obsAStable = await probeInvocationRaw(invAStable, { cache });
    const obsB = await probeInvocationRaw(invB, { cache });
    const obsABeta = await probeInvocationRaw(invABeta, { cache });

    expect(obsAStable.firstLine).toBe('tool-a stable 1.2.3');
    expect(obsB.firstLine).toBe('tool-b 9.8.7');
    expect(obsABeta.firstLine).toBe('tool-a beta 1.2.3');
  });

  it('unwraps all 6 deterministic Windows / WSL shim shapes without cmd.exe and rejects opaque shims with UnsupportedWindowsShimError', async () => {
    const root = makeTempDir('hc-shims-');
    const specialDir = join(root, 'Program Files (x86) & Tools');
    const binDir = join(specialDir, 'bin');
    const pkgDir = join(specialDir, 'node_modules', 'demo-cli');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });

    const fakeNativeExe = join(binDir, 'native-tool.exe');
    const fakeCliJs = join(pkgDir, 'cli.js');
    const fakeCliMjs = join(pkgDir, 'cli.mjs');
    const fakeWinNodeExe = join(binDir, 'node.exe');
    writeFileSync(fakeNativeExe, 'MZ');
    writeFileSync(fakeCliJs, 'console.log("ok");\n');
    writeFileSync(fakeCliMjs, 'console.log("ok-mjs");\n');
    writeFileSync(fakeWinNodeExe, 'MZ');

    const posixHost = detectHostEnvironment({
      platform: 'linux',
      isWsl: false,
      hostRuntime: 'linux',
    });

    // Shape 1 & 2: Direct POSIX binary and direct .mjs entrypoint
    const posixBin = join(binDir, 'direct-posix');
    writeFileSync(posixBin, `#!/bin/sh\necho ok\n`);
    chmodSync(posixBin, 0o755);
    const invDirectBin = await resolveExplicitInvocation({
      command: posixBin,
      baseArgs: ['--acp'],
      envPolicy: { mode: 'strict-allowlist', sourceEnv: {}, allowKeys: [] },
      hostEnv: posixHost,
    });
    expect(invDirectBin.executable).toBe(posixBin);
    expect(invDirectBin.fixedPrefixArgs).toEqual(['--acp']);

    const invDirectMjs = await resolveExplicitInvocation({
      command: fakeCliMjs,
      baseArgs: ['serve'],
      envPolicy: { mode: 'strict-allowlist', sourceEnv: {}, allowKeys: [] },
      hostEnv: posixHost,
    });
    expect(invDirectMjs.executable).toBe(process.execPath);
    expect(invDirectMjs.fixedPrefixArgs).toEqual([fakeCliMjs, 'serve']);

    // Shape 3: npm/pnpm .cmd / .bat native .exe forwarder (with spaces, () and & in directory path)
    const cmdExeShim = join(binDir, 'native-tool.cmd');
    writeFileSync(
      cmdExeShim,
      `@ECHO off\r\nSETLOCAL\r\n"%~dp0native-tool.exe" %*\r\n`,
    );
    const unwrappedExeCmd = unwrapWindowsLauncherShim(cmdExeShim, { hostEnv: posixHost });
    expect(unwrappedExeCmd.executable).toBe(fakeNativeExe);
    expect(unwrappedExeCmd.prefixArgs).toEqual([]);
    expect(unwrappedExeCmd.unwrappedShimPath).toBe(cmdExeShim);

    // Shape 4: standard npm IF EXIST "%~dp0\node.exe" .cmd Node JS forwarder
    const cmdJsShim = join(binDir, 'demo-js.cmd');
    writeFileSync(
      cmdJsShim,
      `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\nIF EXIST "%dp0%\\node.exe" (\r\n  "%dp0%\\node.exe" "%dp0%\\..\\node_modules\\demo-cli\\cli.js" %*\r\n) ELSE (\r\n  node "%dp0%\\..\\node_modules\\demo-cli\\cli.js" %*\r\n)\r\n`,
    );
    const unwrappedJsCmd = unwrapWindowsLauncherShim(cmdJsShim, {
      hostEnv: posixHost,
      nodeExecOverride: process.execPath,
    });
    expect(unwrappedJsCmd.executable).toBe(process.execPath);
    expect(unwrappedJsCmd.prefixArgs).toEqual([fakeCliJs]);

    // Shape 4b: .cmd forwarder with quoted literal absolute path to node.exe (e.g. toolcache / Volta / test shims)
    const cmdAbsNodeShim = join(binDir, 'demo-abs-node.cmd');
    writeFileSync(
      cmdAbsNodeShim,
      `@echo off\r\n"C:\\hostedtoolcache\\windows\\node\\24.13.0\\x64\\node.exe" "%~dp0..\\node_modules\\demo-cli\\cli.mjs" %*\r\n`,
    );
    const unwrappedAbsNodeCmd = unwrapWindowsLauncherShim(cmdAbsNodeShim, {
      hostEnv: posixHost,
      nodeExecOverride: process.execPath,
    });
    expect(unwrappedAbsNodeCmd.executable).toBe(process.execPath);
    expect(unwrappedAbsNodeCmd.prefixArgs).toEqual([fakeCliMjs]);

    // Shape 5: PowerShell .ps1 literal forwarder (both .exe and node + .mjs)
    const ps1ExeShim = join(binDir, 'native-tool.ps1');
    writeFileSync(
      ps1ExeShim,
      `#!/usr/bin/env pwsh\n$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n& "$basedir/native-tool.exe" $args\nexit $LASTEXITCODE\n`,
    );
    expect(unwrapWindowsLauncherShim(ps1ExeShim, { hostEnv: posixHost }).executable).toBe(
      fakeNativeExe,
    );

    const ps1JsShim = join(binDir, 'demo-mjs.ps1');
    writeFileSync(
      ps1JsShim,
      `#!/usr/bin/env pwsh\n$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n& "$basedir/node$exe" "$basedir/../node_modules/demo-cli/cli.mjs" $args\n`,
    );
    const unwrappedPs1Js = unwrapWindowsLauncherShim(ps1JsShim, {
      hostEnv: posixHost,
      nodeExecOverride: process.execPath,
    });
    expect(unwrappedPs1Js.executable).toBe(process.execPath);
    expect(unwrappedPs1Js.prefixArgs).toEqual([fakeCliMjs]);

    // Shape 6: WSL -> Windows cross-OS .cmd JS forwarder translates script path to Windows drive letter for Windows node.exe
    const fakeWslMount = makeTempDir('hc-wsl-mnt-');
    const wslWinBin = join(fakeWslMount, 'c', 'Users', 'alice', 'AppData', 'Roaming', 'npm');
    const wslWinMod = join(wslWinBin, 'node_modules', 'opencode');
    mkdirSync(wslWinMod, { recursive: true });
    const wslNodeExe = join(wslWinBin, 'node.exe');
    const wslCliJs = join(wslWinMod, 'bin.js');
    const wslCmd = join(wslWinBin, 'opencode.cmd');
    writeFileSync(wslNodeExe, 'MZ');
    writeFileSync(wslCliJs, 'console.log(1);\n');
    writeFileSync(wslCmd, `@echo off\r\n"%~dp0node.exe" "%~dp0node_modules\\opencode\\bin.js" %*\r\n`);

    const fakeWslHost = detectHostEnvironment({
      platform: 'linux',
      isWsl: true,
      wslDistroName: 'Ubuntu',
      hostRuntime: 'wsl',
      windowsMountRoot: fakeWslMount,
      windowsUserDirs: [join(fakeWslMount, 'c', 'Users', 'alice')],
    });
    const unwrappedWsl = unwrapWindowsLauncherShim(wslCmd, { hostEnv: fakeWslHost });
    expect(unwrappedWsl.executable).toBe(wslNodeExe);
    expect(unwrappedWsl.prefixArgs).toEqual([
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\opencode\\bin.js',
    ]);

    // Reject opaque shims (NODE_OPTIONS mutation, injected extra flags, or non-forwarder batch script)
    const nodeOptsShim = join(binDir, 'bad-nodeopts.cmd');
    writeFileSync(
      nodeOptsShim,
      `@echo off\r\nSET NODE_OPTIONS=--require ./hook.js\r\n"%~dp0node.exe" "%~dp0..\\node_modules\\demo-cli\\cli.js" %*\r\n`,
    );
    expect(() => unwrapWindowsLauncherShim(nodeOptsShim, { hostEnv: posixHost })).toThrowError(
      UnsupportedWindowsShimError,
    );

    const extraFlagShim = join(binDir, 'bad-extraflag.cmd');
    writeFileSync(extraFlagShim, `@echo off\r\n"%~dp0native-tool.exe" --hidden-flag %*\r\n`);
    try {
      unwrapWindowsLauncherShim(extraFlagShim, { hostEnv: posixHost });
      expect.unreachable('Expected UnsupportedWindowsShimError');
    } catch (err) {
      expect(isUnsupportedWindowsShimError(err)).toBe(true);
      if (isUnsupportedWindowsShimError(err)) {
        expect(err.code).toBe('UNSUPPORTED_WINDOWS_SHIM');
        expect(err.shimPath).toBe(extraFlagShim);
      }
    }
  });

  it('folds Windows environment keys case-insensitively, rejects conflicting explicitEnv duplicates, and enforces zero host secret leak in strict-allowlist probes', async () => {
    const winHost = detectHostEnvironment({
      platform: 'win32',
      isWsl: false,
      hostRuntime: 'windows',
    });

    expect(() =>
      buildEnvironmentFromPolicy(
        {
          mode: 'strict-allowlist',
          sourceEnv: { Path: 'C:\\Windows\\System32' },
          allowKeys: [],
          explicitEnv: {
            Path: 'C:\\Custom',
            PATH: 'C:\\Conflict',
          },
        },
        'windows',
        winHost,
      ),
    ).toThrow(/Duplicate case-insensitive environment key/);

    const folded = buildEnvironmentFromPolicy(
      {
        mode: 'strict-allowlist',
        sourceEnv: {
          Path: 'C:\\Windows\\System32',
          DEEPSEEK_API_KEY: 'sk-allowed-secret-value',
          UNLISTED_HOST_TOKEN: 'sk-unlisted-must-not-enter',
        },
        allowKeys: ['deepseek_api_key'],
        secretAllowKeys: ['DEEPSEEK_API_KEY'],
        explicitEnv: {
          PATH: 'C:\\Tools;C:\\Windows\\System32',
        },
        extraRedactionSecrets: ['ephemeral-opencode-pw-999'],
      },
      'windows',
      winHost,
    );
    const pathKeys = Object.keys(folded.env).filter((k) => k.toUpperCase() === 'PATH');
    expect(pathKeys).toHaveLength(1);
    expect(folded.env[pathKeys[0]!]).toBe('C:\\Tools;C:\\Windows\\System32');
    expect(folded.env.UNLISTED_HOST_TOKEN).toBeUndefined();
    expect(folded.redactionSecrets).toContain('sk-allowed-secret-value');
    expect(folded.redactionSecrets).toContain('ephemeral-opencode-pw-999');

    // End-to-end subprocess check: strict-allowlist probe receives zero unlisted host secrets
    const dir = makeTempDir('hc-strict-probe-');
    const inspector = join(dir, 'inspect-env.mjs');
    writeFileSync(
      inspector,
      `process.stdout.write(JSON.stringify({ hasSecret: Boolean(process.env.HOST_TOP_SECRET_KEY), hasXdg: Boolean(process.env.XDG_CONFIG_HOME), allowed: process.env.EXPLICIT_ALLOWED_KEY || null }) + '\\n');\n`,
    );
    const inv = await resolveExplicitInvocation({
      command: inspector,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: {
          PATH: process.env.PATH ?? '',
          HOST_TOP_SECRET_KEY: 'super-secret-host-cred',
          XDG_CONFIG_HOME: '/host/xdg',
          EXPLICIT_ALLOWED_KEY: 'permitted-1',
        },
        allowKeys: ['EXPLICIT_ALLOWED_KEY'],
      },
    });
    const probeRes = await probeInvocationRaw(inv, { args: [] });
    expect(JSON.parse(probeRes.stdout.trim())).toEqual({
      hasSecret: false,
      hasXdg: false,
      allowed: 'permitted-1',
    });
  });

  it('redacts secrets at HarnessExecutionError construction time and rethrows signal.reason verbatim on external abort', async () => {
    const secretA = 'sk-live-secret-alpha-12345';
    const secretB = 'pw-ephemeral-beta-67890';
    const err = new HarnessExecutionError({
      message: `Auth failed with key ${secretA}`,
      stage: 'prompt',
      dispatchState: 'rejected_by_peer',
      handleState: 'usable',
      stderrTail: `stderr leaked ${secretB} and ${secretA}`,
      rpcError: {
        code: -32603,
        message: `Upstream rejected ${secretA}`,
        data: {
          nestedHeader: `Bearer ${secretA}`,
          items: [`token=${secretB}`],
          status: 401,
        },
      },
      httpStatus: 401,
      redactionSecrets: [secretA, secretB],
    });

    expect(isHarnessExecutionError(err)).toBe(true);
    const serialized = JSON.stringify({
      msg: err.message,
      stderr: err.stderrTail,
      rpc: err.rpcError,
    });
    expect(serialized).not.toContain(secretA);
    expect(serialized).not.toContain(secretB);
    expect(err.message).toContain('[redacted]');
    expect(err.rpcError?.message).toContain('[redacted]');

    // External AbortSignal must wait for process cleanup and throw exact signal.reason reference
    const dir = makeTempDir('hc-abort-reason-');
    const sleeper = join(dir, 'sleeper.mjs');
    writeFileSync(sleeper, `setInterval(() => {}, 1000);\n`);
    const inv = await resolveExplicitInvocation({
      command: sleeper,
      envPolicy: {
        mode: 'strict-allowlist',
        sourceEnv: { PATH: process.env.PATH ?? '' },
        allowKeys: [],
      },
    });

    const customReason = { leaseExpired: true, marker: Symbol('lease') };
    const ac = new AbortController();
    setTimeout(() => ac.abort(customReason), 60);

    let caughtProbe: unknown;
    try {
      await probeInvocationRaw(inv, { signal: ac.signal, timeoutMs: 10_000 });
    } catch (e) {
      caughtProbe = e;
    }
    expect(caughtProbe).toBe(customReason);
    expect(isHarnessExecutionError(caughtProbe)).toBe(false);

    // Same verbatim reason guarantee on raceStartupHandshake
    const proc = spawnSupervisedProcess({
      invocation: inv,
      cwd: dir,
      eofGraceMs: 50,
      termGraceMs: 100,
    });
    const ac2 = new AbortController();
    const customReason2 = new Error('ExactExternalCancel');
    setTimeout(() => ac2.abort(customReason2), 60);

    let caughtStartup: unknown;
    try {
      await raceStartupHandshake({
        label: 'sleeper',
        proc,
        timeoutMs: 10_000,
        startupSignal: ac2.signal,
        handshakeFn: () => new Promise<void>(() => {}),
      });
    } catch (e) {
      caughtStartup = e;
    }
    expect(caughtStartup).toBe(customReason2);
  });
});

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildInteractiveAccessProfile,
  detectHostEnvironment,
  mintCallerPrincipal,
  parseComparableVersion,
  SessionPool,
} from '../../extra-core/src/index.js';
import {
  buildCodexAppServerLaunchArgs,
  CodexJsonRpcPeer,
  CodexSubagentDriver,
  discoverCodexCandidatesAsync,
  isCodexSqliteContentionError,
  listCodexTargets,
  mapAccessProfileToTurnStartParams,
  selectCodexCandidate,
  type DiscoveredCodexCandidate,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createPortableMockExecutable(dir: string, baseName: string, cjsCode: string): string {
  const jsFile = join(dir, `${baseName}-impl.cjs`);
  writeFileSync(jsFile, cjsCode);

  if (process.platform === 'win32') {
    const cmdFile = join(dir, `${baseName}.cmd`);
    writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`);
    return cmdFile;
  }

  const shFile = join(dir, baseName);
  writeFileSync(shFile, `#!${process.execPath}\nrequire(${JSON.stringify(jsFile)});\n`);
  chmodSync(shFile, 0o755);
  return shFile;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Codex WSL + Windows dual-runtime selection priority & wire validation', () => {
  const wslHost = detectHostEnvironment({
    platform: 'linux',
    isWsl: true,
    wslDistroName: 'Ubuntu-26.04',
    hostRuntime: 'wsl',
    windowsMountRoot: '/mnt',
    windowsUserDirs: ['/mnt/c/Users/kevinhp'],
  });

  const wslCand: DiscoveredCodexCandidate = {
    id: 'codex-wsl',
    label: 'Codex WSL',
    command: '/home/kevinhp/.local/bin/codex',
    runtime: 'wsl',
    codexHome: '/home/kevinhp/.codex',
    prependPathDirs: [],
    source: 'PATH',
  };

  const winCand: DiscoveredCodexCandidate = {
    id: 'codex-windows',
    label: 'Codex Windows',
    command: '/mnt/c/Users/kevinhp/.vscode/extensions/openai.chatgpt/bin/windows-x86_64/codex.exe',
    runtime: 'windows',
    codexHome: '/mnt/c/Users/kevinhp/.codex',
    prependPathDirs: [],
    source: 'Windows IDE extension',
  };

  it('prefers same-environment WSL Codex when both WSL and Windows are detected under auto', () => {
    const picked = selectCodexCandidate([winCand, wslCand], 'auto', wslHost);
    expect(picked.runtime).toBe('wsl');
    expect(picked.command).toBe(wslCand.command);
  });

  it('falls back to Windows codex.exe when WSL Codex is absent under auto', () => {
    const picked = selectCodexCandidate([winCand], 'auto', wslHost);
    expect(picked.runtime).toBe('windows');
    expect(picked.command).toBe(winCand.command);
  });

  it('honors explicit runtime="windows", runtime="wsl", strict runtime="native", and rejects invalid tiers / closed stdin', async () => {
    expect(selectCodexCandidate([wslCand, winCand], 'windows', wslHost).runtime).toBe('windows');
    expect(selectCodexCandidate([winCand, wslCand], 'wsl', wslHost).runtime).toBe('wsl');
    expect(() => selectCodexCandidate([winCand], 'native', wslHost)).toThrow(/runtime="native"/);

    // P0 regression: invalid tier MUST throw instead of returning undefined and stripping sandboxPolicy!
    expect(() =>
      mapAccessProfileToTurnStartParams(
        buildInteractiveAccessProfile('read_only' as never, 'codex'),
        '/tmp/ws',
        [],
      ),
    ).toThrow(/Invalid permissionTier/);

    // Only genuine SQLite lock contention is retried; permanent `sqlite_corrupt` (even behind generic wrapper prefix) is NOT retried!
    expect(isCodexSqliteContentionError(new Error('database is locked'))).toBe(true);
    expect(isCodexSqliteContentionError(new Error('sqlite_corrupt: disk image malformed'))).toBe(
      false,
    );
    expect(
      isCodexSqliteContentionError(
        new Error(
          'failed to initialize sqlite state runtime: sqlite_corrupt: disk image malformed',
        ),
      ),
    ).toBe(false);

    // WSL discovery translates configured Windows `C:\...` paths to WSL mount paths!
    if (process.platform !== 'win32') {
      const fakeMount = makeTempDir('fake-win-mnt-');
      const fakeBinDir = join(fakeMount, 'c', 'Tools');
      mkdirSync(fakeBinDir, { recursive: true });
      const fakeExe = join(fakeBinDir, 'codex.exe');
      writeFileSync(fakeExe, '#!/bin/sh\nexit 0\n');
      chmodSync(fakeExe, 0o755);

      const customWslHost = detectHostEnvironment({
        platform: 'linux',
        isWsl: true,
        wslDistroName: 'Ubuntu-26.04',
        hostRuntime: 'wsl',
        windowsMountRoot: fakeMount,
        windowsUserDirs: [],
      });
      const found = await discoverCodexCandidatesAsync({
        hostEnv: customWslHost,
        runtimeHint: 'windows',
        envPath: '',
        codexConfig: {
          runtime: 'windows',
          commands: { windows: 'C:\\Tools\\codex.exe' },
          windowsSandbox: 'auto',
          suppressNotify: true,
          env: {},
        },
      });
      expect(found).toHaveLength(1);
      expect(found[0]!.command).toBe(fakeExe);
      expect(found[0]!.runtime).toBe('windows');
    }

    // P1.6 regression: destroyed stdin rejects requestWithReceipt immediately instead of hanging forever
    const out = new PassThrough();
    const inp = new PassThrough();
    inp.destroy();
    const peer = new CodexJsonRpcPeer(out, inp, {
      onNotification() {},
      async onServerRequest() {
        return {};
      },
      onProtocolClosed() {},
    });
    await expect(peer.requestWithReceipt('initialize', {})).rejects.toThrow(/stdin is closed/);
    peer.close();

    // Tier 2 multiple same-named `codex` executables: prefers highest version within 3s budget, or first match on timeout!
    const multiRoot = makeTempDir('codex-tier2-ver-');
    const emptyHome = join(multiRoot, 'home');
    const dirOld = join(multiRoot, 'bin-old');
    const dirNew = join(multiRoot, 'bin-new');
    const dirSlow = join(multiRoot, 'bin-slow');
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(dirOld, { recursive: true });
    mkdirSync(dirNew, { recursive: true });
    mkdirSync(dirSlow, { recursive: true });

    const binOld = createPortableMockExecutable(
      dirOld,
      'codex',
      `process.stdout.write('codex-cli 999.1.0\\n');`,
    );
    const binNew = createPortableMockExecutable(
      dirNew,
      'codex',
      `process.stdout.write('codex-cli 999.2.0\\n');`,
    );
    const binSlow = createPortableMockExecutable(
      dirSlow,
      'codex',
      `setTimeout(() => process.stdout.write('codex-cli 999.9.0\\n'), 5000);`,
    );

    const sep = process.platform === 'win32' ? ';' : ':';
    const nativeHost = detectHostEnvironment({ windowsUserDirs: [] });
    const baseCfg = {
      defaultPermissionTier: 'workspace-write' as const,
      retainTranscripts: true,
      sessionIdleTtlMs: 60_000,
      daemonIdleTtlMs: 60_000,
      maxActiveSessions: 4,
      acp: { runtime: 'native' as const, targets: {}, targetDefaults: {} },
      codex: {
        runtime: 'native' as const,
        commands: {},
        windowsSandbox: 'auto' as const,
        suppressNotify: true,
        env: {},
      },
    };

    const targets = await listCodexTargets({
      hostEnv: nativeHost,
      homeDir: emptyHome,
      envPath: [dirOld, dirNew].join(sep),
      runtimeHint: 'native',
      codexConfig: baseCfg.codex,
    });
    expect(targets.length).toBeGreaterThanOrEqual(2);
    expect(targets[0]!.binaryPath).toBe(binNew);
    expect(targets[0]!.isDefault).toBe(true);
    expect(targets[0]!.version).toBe('codex-cli 999.2.0');
    expect(targets[1]!.binaryPath).toBe(binOld);
    expect(targets[1]!.isDefault).toBe(false);
    expect(targets[1]!.version).toBe('codex-cli 999.1.0');
    expect(targets[0]!.id).not.toBe(targets[1]!.id);

    const timedOutCands = await discoverCodexCandidatesAsync({
      hostEnv: nativeHost,
      homeDir: emptyHome,
      envPath: [dirOld, dirSlow].join(sep),
      runtimeHint: 'native',
      codexConfig: baseCfg.codex,
      versionRankBudgetMs: 180,
    });
    expect(selectCodexCandidate(timedOutCands, 'native', nativeHost).command).toBe(binOld);
  });
});

describe('CodexSubagentDriver per-turn sandbox downgrade, unresponsive cancel detachment, & crash safety', () => {
  it('retries genuine stderr SQLite lock 3 times on real subprocesses and avoids unhandled rejections on mid-start exit', async () => {
    const dir = makeTempDir('codex-sqlite-real-');
    const stateDir = join(dir, 'state');
    const pluginDataDir = join(dir, 'plugin-data');
    const workspaceDir = join(dir, 'workspace');
    mkdirSync(pluginDataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });

    const counterFile = join(dir, 'attempts.txt');
    writeFileSync(counterFile, '0');

    const mockCodexBin = createPortableMockExecutable(
      dir,
      'codex',
      `
const fs = require('node:fs');
const readline = require('node:readline');
const count = Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) + 1;
fs.writeFileSync(${JSON.stringify(counterFile)}, String(count));

if (count < 3) {
  process.stderr.write('Error: failed to initialize state runtime: database is locked (sqlite_busy)\\n');
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  } else if (msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-1', ephemeral: true } } }) + '\\n');
  } else if (msg.method === 'turn/start') {
    const text = msg.params.input[0].text;
    if (text === 'EXIT_BEFORE_ACK') {
      process.stderr.write('simulated crash before turn/start ack\\n');
      process.exit(2);
    }
    const tid = 't-ok';
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } }) + '\\n');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { threadId: 'thr-1', turnId: tid, item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'attempts=' + count } }
    }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: tid, status: 'completed' } } }) + '\\n');
  }
});
`,
    );

    writeFileSync(
      join(pluginDataDir, 'config.json'),
      JSON.stringify({
        codex: {
          runtime: 'native',
          commands: { posix: mockCodexBin, windows: mockCodexBin },
        },
      }),
    );

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const driver = new CodexSubagentDriver({ customStateDir: stateDir });
    const pool = new SessionPool({ drivers: new Map([['codex', driver]]) });
    const ownerCodex = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'owner-codex',
      uiNegotiated: false,
    });

    try {
      const s1 = await pool.runSubagent(ownerCodex, {
        agent: 'codex',
        prompt: 'CHECK_RETRY',
        cwd: workspaceDir,
        pluginDataDir,
        waitMs: 10_000,
      });
      expect(s1.status).toBe('settled');
      expect(s1.stopReason).toBe('completed');
      expect(s1.output).toBe('attempts=3');

      const sCrash = await pool.sendSubagent(ownerCodex, {
        sessionId: s1.session.sessionId,
        prompt: 'EXIT_BEFORE_ACK',
        waitMs: 10_000,
      });
      expect(sCrash.status).toBe('settled');
      expect(sCrash.stopReason).toBe('error');
      expect(sCrash.session.state).toBe('failed');
      await new Promise((r) => setTimeout(r, 100));
      expect(unhandled).toHaveLength(0);

      // P2 #22: Wrapped `sqlite_corrupt` behind generic prefix MUST fail in 1 attempt (never retried 4x)!
      const corruptCounter = join(dir, 'corrupt-attempts.txt');
      writeFileSync(corruptCounter, '0');
      const corruptBin = createPortableMockExecutable(
        dir,
        'codex-corrupt',
        `
if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.173.0\\n');
  process.exit(0);
}
const fs = require('node:fs');
const c = Number(fs.readFileSync(${JSON.stringify(corruptCounter)}, 'utf8')) + 1;
fs.writeFileSync(${JSON.stringify(corruptCounter)}, String(c));
process.stderr.write('Error: failed to initialize sqlite state runtime: sqlite_corrupt: disk image malformed\\n');
process.exit(1);
`,
      );
      const corruptDataDir = join(dir, 'corrupt-data');
      mkdirSync(corruptDataDir, { recursive: true });
      writeFileSync(
        join(corruptDataDir, 'config.json'),
        JSON.stringify({
          codex: {
            runtime: 'native',
            commands: { posix: corruptBin, windows: corruptBin },
          },
        }),
      );
      await expect(
        pool.runSubagent(ownerCodex, {
          agent: 'codex',
          prompt: 'NEVER',
          cwd: workspaceDir,
          pluginDataDir: corruptDataDir,
          waitMs: 5_000,
        }),
      ).rejects.toThrow(/sqlite_corrupt/);
      const { readFileSync } = await import('node:fs');
      expect(readFileSync(corruptCounter, 'utf8')).toBe('1');

      // P1 #10: `listTargets` scopes `CODEX_HOME` & `HOME` strictly to `callerEnv` without inheriting daemon `process.env.CODEX_HOME`!
      const scopedDriverConfig = {
        acp: { runtime: 'auto' as const, targets: {} },
        codex: {
          runtime: 'native' as const,
          commands: { posix: mockCodexBin, windows: mockCodexBin },
          windowsSandbox: 'auto' as const,
          suppressNotify: true,
          env: {},
        },
      };
      const prevDaemonCodexHome = process.env.CODEX_HOME;
      process.env.CODEX_HOME = '/poisoned-daemon-codex-home';
      try {
        const targetsCustom = await driver.listTargets({
          cwd: workspaceDir,
          driverConfig: scopedDriverConfig,
          callerEnv: {
            CODEX_HOME: join(dir, 'caller-a-codex'),
            PATH: '',
          },
        });
        expect(targetsCustom[0]?.homeDir).toBe(join(dir, 'caller-a-codex'));

        const fakeCallerHomeB = join(dir, 'caller-b-home');
        const targetsDefaultHome = await driver.listTargets({
          cwd: workspaceDir,
          driverConfig: scopedDriverConfig,
          callerEnv: {
            HOME: fakeCallerHomeB,
            USERPROFILE: fakeCallerHomeB,
            PATH: '',
          },
        });
        expect(targetsDefaultHome[0]?.homeDir).toBe(join(fakeCallerHomeB, '.codex'));
      } finally {
        if (prevDaemonCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = prevDaemonCodexHome;
      }
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await pool.disposeAll();
    }
  });

  it('applies per-turn sandboxPolicy downgrades + writableRoots, interrupts pre-ack cancels, and detaches dead handles when peer ignores turn/interrupt', async () => {
    const dir = makeTempDir('codex-wire-test-');
    const stateDir = join(dir, 'state');
    const pluginDataDir = join(dir, 'plugin-data');
    const workspaceDir = join(dir, 'workspace');
    const extraDir = join(dir, 'shared-lib');
    mkdirSync(pluginDataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(extraDir, { recursive: true });

    const interruptMarker = join(dir, 'interrupted-turn.txt');

    const mockCodexBin = createPortableMockExecutable(
      dir,
      'codex',
      `
const fs = require('node:fs');
const readline = require('node:readline');

let turnIdx = 0;
let ignoreInterrupt = false;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\r\\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.id === 888 && msg.result) {
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-mock-1',
        turnId: 'turn-' + turnIdx,
        item: { id: 'msg-cmd-dec', type: 'agentMessage', phase: 'final_answer', text: 'cmdDecision=' + JSON.stringify(msg.result.decision) },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thr-mock-1', turn: { id: 'turn-' + turnIdx, status: 'completed' } },
    });
    return;
  }

  if (msg.id === 777 && msg.result) {
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-mock-1',
        turnId: 'turn-' + turnIdx,
        item: { id: 'msg-sec', type: 'agentMessage', phase: 'final_answer', text: 'secretAnswers=' + JSON.stringify(msg.result.answers) },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thr-mock-1', turn: { id: 'turn-' + turnIdx, status: 'completed' } },
    });
    return;
  }

  if (msg.id === 666 && msg.result) {
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-mock-1',
        turnId: 'turn-' + turnIdx,
        item: { id: 'msg-perms', type: 'agentMessage', phase: 'final_answer', text: 'permsRes=' + JSON.stringify(msg.result) },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thr-mock-1', turn: { id: 'turn-' + turnIdx, status: 'completed' } },
    });
    return;
  }

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'mock-codex' } } });
    return;
  }

  if (msg.method === 'thread/start') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { thread: { id: 'thr-mock-1', ephemeral: Boolean(msg.params.ephemeral), cwd: msg.params.cwd } },
    });
    return;
  }

  if (msg.method === 'turn/interrupt') {
    fs.writeFileSync(${JSON.stringify(interruptMarker)}, String(msg.params.turnId));
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    if (!ignoreInterrupt) {
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: 'thr-mock-1', turn: { id: msg.params.turnId, status: 'interrupted' } },
      });
    }
    return;
  }

  if (msg.method === 'turn/start') {
    turnIdx += 1;
    const tid = 'turn-' + turnIdx;
    const promptText = msg.params.input.map(i => i.text).join('');

    if (promptText === 'DELAYED_ACK_TURN') {
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
      }, 150);
      return;
    }

    if (
      promptText === 'TRIGGER_COMMAND_APPROVAL' ||
      promptText === 'TRIGGER_COMMAND_APPROVAL_RM' ||
      promptText === 'TRIGGER_COMMAND_APPROVAL_NET' ||
      promptText === 'TRIGGER_COMMAND_STDIN'
    ) {
      send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
      send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-mock-1', turn: { id: tid } } });
      send({
        jsonrpc: '2.0',
        id: 888,
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: 'thr-mock-1',
          turnId: tid,
          itemId: 'cmd-item-1',
          ...(promptText === 'TRIGGER_COMMAND_STDIN' ? { kind: 'stdin' } : { kind: 'command' }),
          command: promptText === 'TRIGGER_COMMAND_APPROVAL_RM' ? 'rm -rf build' : 'git push --force',
          cwd: ${JSON.stringify(workspaceDir)},
          ...(promptText === 'TRIGGER_COMMAND_APPROVAL_NET'
            ? { networkApprovalContext: { host: 'evil.example', protocol: 'https' } }
            : {}),
        },
      });
      return;
    }

    if (promptText === 'TRIGGER_PERMS_APPROVAL') {
      send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
      send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-mock-1', turn: { id: tid } } });
      send({
        jsonrpc: '2.0',
        id: 666,
        method: 'item/permissions/requestApproval',
        params: {
          threadId: 'thr-mock-1',
          turnId: tid,
          itemId: 'perm-item-1',
          permissions: { network: { enabled: true } },
        },
      });
      return;
    }

    if (promptText === 'ASK_SECRET_QUESTION' || promptText === 'ASK_PUBLIC_QUESTION') {
      send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
      send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-mock-1', turn: { id: tid } } });
      send({
        jsonrpc: '2.0',
        id: 777,
        method: 'item/tool/requestUserInput',
        params: {
          threadId: 'thr-mock-1',
          turnId: tid,
          itemId: 'q-item-1',
          questions: [
            {
              id: 'api_token',
              header: 'API Token',
              question: 'Paste token',
              isSecret: promptText === 'ASK_SECRET_QUESTION',
              isOther: false,
              options: null,
            },
          ],
        },
      });
      return;
    }

    if (promptText === 'HANG_IGNORE_INTERRUPT') {
      ignoreInterrupt = true;
      send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
      send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-mock-1', turn: { id: tid } } });
      return;
    }

    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-mock-1', turn: { id: tid } } });

    const report = JSON.stringify({
      sandboxPolicy: msg.params.sandboxPolicy,
      approvalPolicy: msg.params.approvalPolicy,
      codexHome: process.env.CODEX_HOME,
    });
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-mock-1',
        turnId: tid,
        item: { id: 'msg-' + turnIdx, type: 'agentMessage', phase: 'final_answer', text: report },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thr-mock-1', turn: { id: tid, status: 'completed' } },
    });
  }
});
`,
    );

    writeFileSync(
      join(pluginDataDir, 'config.json'),
      JSON.stringify({
        defaultPermissionTier: 'full-access',
        codex: {
          runtime: 'native',
          commands: { posix: mockCodexBin, windows: mockCodexBin },
        },
      }),
    );

    const driver = new CodexSubagentDriver({ customStateDir: stateDir });
    const pool = new SessionPool({ drivers: new Map([['codex', driver]]) });
    const ownerCodex = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'owner-codex',
      uiNegotiated: false,
    });

    try {
      const t1 = await pool.runSubagent(ownerCodex, {
        agent: 'codex',
        prompt: 'INSPECT_POLICY',
        cwd: workspaceDir,
        additionalDirectories: [extraDir],
        permissionTier: 'full-access',
        pluginDataDir,
        waitMs: 10_000,
      });
      expect(t1.status).toBe('settled');
      expect(t1.stopReason).toBe('completed');
      const parsed1 = JSON.parse(t1.output!);
      expect(parsed1.sandboxPolicy).toEqual({ type: 'dangerFullAccess' });
      expect(parsed1.approvalPolicy).toEqual({
        granular: {
          mcp_elicitations: true,
          request_permissions: false,
          rules: false,
          sandbox_approval: false,
          skill_approval: false,
        },
      });
      expect(typeof parsed1.codexHome).toBe('string');

      // Round 6 Finding #4: At `full-access`, `item/permissions/requestApproval` MUST grant `scope: "turn"`
      // (NOT `"session"`), so later downgrade to `workspace-write`/`read-only` remains allowed!
      const tFullPerms = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'TRIGGER_PERMS_APPROVAL',
        permissionTier: 'full-access',
        waitMs: 10_000,
      });
      expect(tFullPerms.status).toBe('settled');
      expect(tFullPerms.stopReason).toBe('completed');
      expect(tFullPerms.output).toBe('permsRes={"permissions":{"network":{"enabled":true}},"scope":"turn"}');

      const t2 = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'INSPECT_POLICY',
        permissionTier: 'workspace-write',
        waitMs: 10_000,
      });
      const parsed2 = JSON.parse(t2.output!);
      expect(parsed2.sandboxPolicy.type).toBe('workspaceWrite');
      expect(parsed2.sandboxPolicy.writableRoots).toContain(extraDir);

      const t3 = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'INSPECT_POLICY',
        permissionTier: 'read-only',
        waitMs: 10_000,
      });
      const parsed3 = JSON.parse(t3.output!);
      expect(parsed3.sandboxPolicy).toEqual({ type: 'readOnly', networkAccess: false });

      // H-1 regression: a session initially started at `full-access` and resumed at `read-only`
      // MUST escalate `item/commandExecution/requestApproval` to `requires_action` instead of auto-accepting!
      const tCmdRo = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'TRIGGER_COMMAND_APPROVAL',
        permissionTier: 'read-only',
        waitMs: 10_000,
      });
      expect(tCmdRo.status).toBe('requires_action');
      const cmdResolved = await pool.respond(ownerCodex, {
        sessionId: t1.session.sessionId,
        requestId: tCmdRo.pendingRequests![0]!.requestId,
        resolution: { outcome: 'denied' },
        waitMs: 10_000,
      });
      expect(cmdResolved.status).toBe('settled');
      expect(cmdResolved.stopReason).toBe('completed');
      expect(cmdResolved.output).toBe('cmdDecision="decline"');

      // P1 #4 regression: `approved` + `rememberForSession: true` sends one-shot `"accept"` (NEVER `"acceptForSession"`),
      // scopes bridge grant to exact command, AND preserves subsequent `read-only` downgrade!
      const tRemember1 = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'TRIGGER_COMMAND_APPROVAL',
        permissionTier: 'workspace-write',
        waitMs: 10_000,
      });
      expect(tRemember1.status).toBe('requires_action');
      const tRemember1Done = await pool.respond(ownerCodex, {
        sessionId: t1.session.sessionId,
        requestId: tRemember1.pendingRequests![0]!.requestId,
        resolution: { outcome: 'approved', rememberForSession: true },
        waitMs: 10_000,
      });
      expect(tRemember1Done.status).toBe('settled');
      expect(tRemember1Done.stopReason).toBe('completed');
      expect(tRemember1Done.output).toBe('cmdDecision="accept"');

      // Same command at `workspace-write` auto-approves via bridge `sessionGrants` without prompting!
      const tRemember2 = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'TRIGGER_COMMAND_APPROVAL',
        permissionTier: 'workspace-write',
        waitMs: 10_000,
      });
      expect(tRemember2.status).toBe('settled');
      expect(tRemember2.stopReason).toBe('completed');
      expect(tRemember2.output).toBe('cmdDecision="accept"');

      // Different command (`rm -rf build`) at `workspace-write` STILL escalates!
      const tDiffCmd = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'TRIGGER_COMMAND_APPROVAL_RM',
        permissionTier: 'workspace-write',
        waitMs: 10_000,
      });
      expect(tDiffCmd.status).toBe('requires_action');
      await pool.respond(ownerCodex, {
        sessionId: t1.session.sessionId,
        requestId: tDiffCmd.pendingRequests![0]!.requestId,
        resolution: { outcome: 'denied' },
        waitMs: 10_000,
      });

      // Round 6 Finding #3: Same `[cwd, command]` WITH `networkApprovalContext` OR `kind: "stdin"` MUST NOT reuse grant!
      const tNetDiff = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'TRIGGER_COMMAND_APPROVAL_NET',
        permissionTier: 'workspace-write',
        waitMs: 10_000,
      });
      expect(tNetDiff.status).toBe('requires_action');
      await pool.respond(ownerCodex, {
        sessionId: t1.session.sessionId,
        requestId: tNetDiff.pendingRequests![0]!.requestId,
        resolution: { outcome: 'denied' },
        waitMs: 10_000,
      });

      const tStdinKind = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'TRIGGER_COMMAND_STDIN',
        permissionTier: 'workspace-write',
        waitMs: 10_000,
      });
      expect(tStdinKind.status).toBe('requires_action');
      await pool.respond(ownerCodex, {
        sessionId: t1.session.sessionId,
        requestId: tStdinKind.pendingRequests![0]!.requestId,
        resolution: { outcome: 'denied' },
        waitMs: 10_000,
      });

      // Switching `permissionTier` to `"read-only"` on `sendSubagent` auto-denies `item/permissions/requestApproval` (`permissions: {}`)!
      const tReadOnlyPerms = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'TRIGGER_PERMS_APPROVAL',
        permissionTier: 'read-only',
        waitMs: 10_000,
      });
      expect(tReadOnlyPerms.status).toBe('settled');
      expect(tReadOnlyPerms.stopReason).toBe('completed');
      expect(tReadOnlyPerms.session.permissionTier).toBe('read-only');
      expect(tReadOnlyPerms.output).toBe('permsRes={"permissions":{},"scope":"turn"}');

      // Subsequent downgrade to `read-only` SUCCEEDS cleanly and pauses bridge grant!
      const tDowngradedAfterRemember = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'TRIGGER_COMMAND_APPROVAL',
        permissionTier: 'read-only',
        waitMs: 10_000,
      });
      expect(tDowngradedAfterRemember.status).toBe('requires_action');
      await pool.respond(ownerCodex, {
        sessionId: t1.session.sessionId,
        requestId: tDowngradedAfterRemember.pendingRequests![0]!.requestId,
        resolution: { outcome: 'denied' },
        waitMs: 10_000,
      });

      // Secret `isSecret: true` user_input question MUST be declined automatically without exposing to host transcript!
      const tSecret = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'ASK_SECRET_QUESTION',
        waitMs: 10_000,
      });
      expect(tSecret.status).toBe('settled');
      expect(tSecret.stopReason).toBe('completed');
      expect(tSecret.output).toBe('secretAnswers={}');

      // `onApprovalRequest: 'deny'` auto-declines command, permission-grant, and public `user_input` prompts per-turn!
      const tAutoDenyCmd = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'TRIGGER_COMMAND_APPROVAL_RM',
        permissionTier: 'workspace-write',
        onApprovalRequest: 'deny',
        waitMs: 10_000,
      });
      expect(tAutoDenyCmd.status).toBe('settled');
      expect(tAutoDenyCmd.autoDeniedCount).toBe(1);
      expect(tAutoDenyCmd.output).toBe('cmdDecision="decline"');

      const tAutoDenyPerms = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'TRIGGER_PERMS_APPROVAL',
        permissionTier: 'workspace-write',
        onApprovalRequest: 'deny',
        waitMs: 10_000,
      });
      expect(tAutoDenyPerms.status).toBe('settled');
      expect(tAutoDenyPerms.autoDeniedCount).toBe(1);
      expect(tAutoDenyPerms.output).toBe('permsRes={"permissions":{},"scope":"turn"}');

      const tAutoDenyQuestion = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'ASK_PUBLIC_QUESTION',
        permissionTier: 'workspace-write',
        onApprovalRequest: 'deny',
        waitMs: 10_000,
      });
      expect(tAutoDenyQuestion.status).toBe('settled');
      expect(tAutoDenyQuestion.autoDeniedCount).toBe(1);
      expect(tAutoDenyQuestion.output).toBe('secretAnswers={}');

      // Cancel BEFORE turn/start ack arrives
      const runningDelayed = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'DELAYED_ACK_TURN',
        waitMs: 20,
      });
      expect(runningDelayed.status).toBe('running');
      await pool.cancel(ownerCodex, t1.session.sessionId, 'turn');
      await new Promise((r) => setTimeout(r, 250));
      const { readFileSync } = await import('node:fs');
      expect(readFileSync(interruptMarker, 'utf8')).toMatch(/^turn-\d+$/);

      // P1.6 regression: when peer ignores turn/interrupt, force-dispose MUST detach dead handle & transition to 'closed'!
      const hungSnap = await pool.sendSubagent(ownerCodex, {
        sessionId: t1.session.sessionId,
        prompt: 'HANG_IGNORE_INTERRUPT',
        waitMs: 40,
      });
      expect(hungSnap.status).toBe('running');
      const afterHungInterrupt = await pool.cancel(ownerCodex, t1.session.sessionId, 'turn');
      expect(afterHungInterrupt.state).toBe('closed');
      expect(pool.activeSessionCount).toBe(0);
    } finally {
      await pool.disposeAll();
    }
  });
});

describe('Milestone 1-4 Codex Hardening & Catalog Probing', () => {
  it('builds Windows sandbox/notify/unload launch args and guards WSL -> Windows CODEX_HOME fallback', async () => {
    const winCandidate: DiscoveredCodexCandidate = {
      id: 'codex-windows',
      label: 'Codex Windows',
      command: 'C:\\Tools\\codex.exe',
      runtime: 'windows',
      codexHome: 'C:\\Users\\alice\\.codex',
      prependPathDirs: [],
      source: 'Windows PATH',
    };
    const cfg = {
      defaultPermissionTier: 'workspace-write' as const,
      retainTranscripts: true,
      sessionIdleTtlMs: 60_000,
      daemonIdleTtlMs: 60_000,
      maxActiveSessions: 4,
      acp: { runtime: 'auto' as const, targets: {}, targetDefaults: {} },
      codex: {
        runtime: 'windows' as const,
        commands: {},
        windowsSandbox: 'auto' as const,
        suppressNotify: true,
        env: {},
      },
    };

    const argsModern = buildCodexAppServerLaunchArgs({
      chosen: winCandidate,
      codexConfig: cfg.codex,
      accessProfile: buildInteractiveAccessProfile('workspace-write', 'codex'),
      windowsSandboxToApply: 'mxc',
      parsedVersion: parseComparableVersion('0.173.0-alpha.4.1'),
    });
    expect(argsModern).toEqual([
      'app-server',
      '--stdio',
      '-c',
      'plugins.codex-extra-harness@hagency-kit.enabled=false',
      '-c',
      'notify=[]',
      '-c',
      'thread_unload_delay_secs=0',
      '-c',
      'windows.sandbox="mxc"',
    ]);

    const argsOldInherit = buildCodexAppServerLaunchArgs({
      chosen: winCandidate,
      codexConfig: { ...cfg.codex, suppressNotify: false, windowsSandbox: 'inherit' },
      accessProfile: buildInteractiveAccessProfile('full-access', 'codex'),
      parsedVersion: parseComparableVersion('0.116.0'),
    });
    expect(argsOldInherit).toEqual(['app-server', '--stdio', '-c', 'plugins.codex-extra-harness@hagency-kit.enabled=false']);

    // WSL -> Windows CODEX_HOME guard: unmounted `/home/alice/.codex` is ignored on Windows fallback,
    // whereas mounted `/mnt/c/Users/alice/.codex` is preserved!
    if (process.platform !== 'win32') {
      const fakeMnt = makeTempDir('codex-wsl-home-mnt-');
      const winUser = join(fakeMnt, 'c', 'Users', 'alice');
      const winBinDir = join(fakeMnt, 'c', 'Tools');
      mkdirSync(join(winUser, '.codex'), { recursive: true });
      mkdirSync(winBinDir, { recursive: true });
      const fakeExe = join(winBinDir, 'codex.exe');
      writeFileSync(fakeExe, '#!/bin/sh\nexit 0\n');
      chmodSync(fakeExe, 0o755);

      const mockHost = detectHostEnvironment({
        platform: 'linux',
        isWsl: true,
        wslDistroName: 'Ubuntu-26.04',
        hostRuntime: 'wsl',
        windowsMountRoot: fakeMnt,
        windowsUserDirs: [winUser],
      });

      const unmountedCaller = await discoverCodexCandidatesAsync({
        hostEnv: mockHost,
        runtimeHint: 'windows',
        envPath: '',
        callerEnv: { CODEX_HOME: '/home/alice/.codex' },
        codexConfig: { ...cfg.codex, commands: { windows: 'C:\\Tools\\codex.exe' } },
      });
      expect(unmountedCaller[0]!.codexHome).toBe(join(winUser, '.codex'));

      const mountedCustom = join(fakeMnt, 'c', 'CustomCodexHome');
      mkdirSync(mountedCustom, { recursive: true });
      const mountedCaller = await discoverCodexCandidatesAsync({
        hostEnv: mockHost,
        runtimeHint: 'windows',
        envPath: '',
        callerEnv: { CODEX_HOME: mountedCustom },
        codexConfig: { ...cfg.codex, commands: { windows: 'C:\\Tools\\codex.exe' } },
      });
      expect(mountedCaller[0]!.codexHome).toBe(mountedCustom);
    }
  });

  it('covers paginated zero-ghost-session probeCatalog, amendment polarity & persistent-grant downgrade guard, full-access network/MDM escalation, serverRequest/resolved revocation, URL elicitation cancel, dynamic tool failure, commentary separation, fileChange locations, and 250ms stdout EOF drain', async () => {
    const dir = makeTempDir('codex-v7-hardening-');
    const stateDir = join(dir, 'state');
    const pluginDataDir = join(dir, 'plugin-data');
    const workspaceDir = join(dir, 'workspace');
    const threadStartCountFile = join(dir, 'thread-starts.txt');
    mkdirSync(pluginDataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(threadStartCountFile, '0');

    const mockCodexBin = createPortableMockExecutable(
      dir,
      'codex',
      `
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.173.0\\n');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let turnCounter = 0;
let managedReqActive = false;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  // Server-request responses from driver:
  if (msg.id === 901 && msg.result) {
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-v7',
        turn: { id: 'turn-' + turnCounter },
        item: { id: 'm-901', type: 'agentMessage', phase: 'final_answer', text: 'netAmend=' + JSON.stringify(msg.result.decision) },
      },
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-v7', turn: { id: 'turn-' + turnCounter, status: 'completed' } } });
    return;
  }
  if (msg.id === 902 && msg.result) {
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-v7',
        turnId: 'turn-' + turnCounter,
        item: { id: 'm-902', type: 'agentMessage', phase: 'final_answer', text: 'elicRes=' + JSON.stringify(msg.result) },
      },
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-v7', turn: { id: 'turn-' + turnCounter, status: 'completed' } } });
    return;
  }
  if (msg.id === 903 && msg.result) {
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-v7',
        turnId: 'turn-' + turnCounter,
        item: { id: 'm-903', type: 'agentMessage', phase: 'final_answer', text: 'dynTool=' + JSON.stringify(msg.result) },
      },
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-v7', turn: { id: 'turn-' + turnCounter, status: 'completed' } } });
    return;
  }
  if (msg.id === 904 && msg.result) {
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-v7',
        turnId: 'turn-' + turnCounter,
        item: { id: 'm-904', type: 'agentMessage', phase: 'final_answer', text: 'fullEsc=' + JSON.stringify(msg.result.decision) },
      },
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-v7', turn: { id: 'turn-' + turnCounter, status: 'completed' } } });
    return;
  }

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex-v7', version: '0.173.0' } } });
    return;
  }
  if (msg.method === 'config/read') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { config: { model: 'gpt-5.4', model_reasoning_effort: 'high', windows: { sandbox: 'mxc' } } },
    });
    return;
  }
  if (msg.method === 'configRequirements/read') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { requirements: managedReqActive ? { allowedApprovalPolicies: ['on-request'] } : null },
    });
    return;
  }
  if (msg.method === 'windowsSandbox/readiness') {
    send({ jsonrpc: '2.0', id: msg.id, result: { status: 'ready' } });
    return;
  }
  if (msg.method === 'model/list') {
    if (!msg.params || !msg.params.cursor) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          data: [
            {
              id: 'gpt-5.4',
              displayName: 'GPT-5.4',
              isDefault: true,
              defaultReasoningEffort: 'high',
              supportedReasoningEfforts: [
                { reasoningEffort: 'medium', description: 'Balanced' },
                { reasoningEffort: 'high', description: 'Deep' },
              ],
            },
          ],
          nextCursor: 'page-2',
        },
      });
    } else {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          data: [
            {
              id: 'gpt-5.4-mini',
              displayName: 'GPT-5.4 Mini',
              defaultReasoningEffort: 'low',
              supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast' }],
            },
          ],
          nextCursor: null,
        },
      });
    }
    return;
  }
  if (msg.method === 'thread/start') {
    const prev = Number(fs.readFileSync(${JSON.stringify(threadStartCountFile)}, 'utf8'));
    fs.writeFileSync(${JSON.stringify(threadStartCountFile)}, String(prev + 1));
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-v7', cwd: msg.params.cwd } } });
    return;
  }
  if (msg.method === 'turn/start') {
    turnCounter += 1;
    const tid = 'turn-' + turnCounter;
    const promptText = msg.params.input.map((i) => i.text).join('');

    if (promptText === 'PRE_ACK_AND_COMMENTARY') {
      // Emit commentary + fileChange + final_answer + turn/completed BEFORE turn/start response!
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId: 'thr-v7',
          turn: { id: tid },
          item: { id: 'c-1', type: 'agentMessage', phase: 'commentary', text: 'Checking files first...' },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: {
          threadId: 'thr-v7',
          turnId: tid,
          item: {
            id: 'cmd-long-1',
            type: 'commandExecution',
            command: 'pnpm test\\npnpm typecheck',
            cwd: ${JSON.stringify(workspaceDir)},
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/commandExecution/outputDelta',
        params: {
          threadId: 'thr-v7',
          turnId: tid,
          itemId: 'cmd-long-1',
          delta: 'chunk-1\\n',
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId: 'thr-v7',
          turnId: tid,
          item: {
            id: 'cmd-long-1',
            type: 'commandExecution',
            status: 'failed',
            command: 'pnpm test\\npnpm typecheck',
            cwd: ${JSON.stringify(workspaceDir)},
            exitCode: 1,
            aggregatedOutput: 'chunk-1\\n' + 'Z'.repeat(5_500),
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId: 'thr-v7',
          turnId: tid,
          item: {
            id: 'mcp-1',
            type: 'mcpToolCall',
            status: 'completed',
            server: 'github',
            tool: 'list_issues',
            arguments: { repo: 'pretty-aui', limit: 25 },
            result: { content: [{ type: 'text', text: 'Issue #1\\nIssue #2' }] },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId: 'thr-v7',
          turn: { id: tid },
          item: {
            id: 'fc-1',
            type: 'fileChange',
            status: 'completed',
            changes: [
              {
                path: ${JSON.stringify(join(workspaceDir, 'patched.ts'))},
                oldText: 'export const x = 1;\\n',
                newText: 'export const x = 2;\\n',
              },
            ],
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId: 'thr-v7',
          turn: { id: tid },
          item: { id: 'f-1', type: 'agentMessage', phase: 'final_answer', text: 'CLEAN_FINAL_ANSWER' },
        },
      });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-v7', turn: { id: tid, status: 'completed' } } });
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
      }, 20);
      return;
    }

    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-v7', turn: { id: tid } } });

    if (promptText === 'REVOKED_REQUEST') {
      send({
        jsonrpc: '2.0',
        id: 900,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'thr-v7', turnId: tid, itemId: 'cmd-rev', command: 'npm publish', cwd: ${JSON.stringify(workspaceDir)} },
      });
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'serverRequest/resolved', params: { threadId: 'thr-v7', requestId: 900 } });
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: { threadId: 'thr-v7', turnId: tid, item: { id: 'm-rev', type: 'agentMessage', phase: 'final_answer', text: 'revoked-cleanly' } },
        });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-v7', turn: { id: tid, status: 'completed' } } });
      }, 60);
      return;
    }

    if (promptText === 'URL_ELICITATION') {
      send({
        jsonrpc: '2.0',
        id: 902,
        method: 'mcpServer/elicitation/request',
        params: { threadId: 'thr-v7', turnId: tid, serverName: 'github', mode: 'url', url: 'https://github.com/login/oauth' },
      });
      return;
    }

    if (promptText === 'DYNAMIC_TOOL_CALL') {
      send({
        jsonrpc: '2.0',
        id: 903,
        method: 'item/tool/call',
        params: { threadId: 'thr-v7', turnId: tid, callId: 'call-1', tool: 'browser_click', arguments: {} },
      });
      return;
    }

    if (promptText === 'FULL_ACCESS_NET_GUARD') {
      send({
        jsonrpc: '2.0',
        id: 904,
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: 'thr-v7',
          turnId: tid,
          itemId: 'cmd-net',
          command: 'curl https://corp.example',
          cwd: ${JSON.stringify(workspaceDir)},
          networkApprovalContext: { host: 'corp.example', protocol: 'https' },
        },
      });
      return;
    }

    if (promptText === 'AMENDMENT_POLARITY') {
      send({
        jsonrpc: '2.0',
        id: 901,
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: 'thr-v7',
          turnId: tid,
          itemId: 'cmd-amend',
          command: 'curl https://api.example.com',
          cwd: ${JSON.stringify(workspaceDir)},
          availableDecisions: [
            'accept',
            {
              applyNetworkPolicyAmendment: {
                network_policy_amendment: { host: 'api.example.com', action: 'allow' },
              },
            },
            {
              applyNetworkPolicyAmendment: {
                network_policy_amendment: { host: 'api.example.com', action: 'deny' },
              },
            },
            'decline',
          ],
        },
      });
      return;
    }

    if (promptText === 'EOF_DRAIN_EXIT') {
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: { threadId: 'thr-v7', turnId: tid, item: { id: 'm-eof', type: 'agentMessage', phase: 'final_answer', text: 'drained-before-exit' } },
      });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-v7', turn: { id: tid, status: 'completed' } } });
      process.stdout.end(() => process.exit(0));
      return;
    }
  }
});
`,
    );

    writeFileSync(
      join(pluginDataDir, 'config.json'),
      JSON.stringify({
        defaultPermissionTier: 'full-access',
        codex: {
          runtime: 'native',
          commands: { posix: mockCodexBin, windows: mockCodexBin },
        },
      }),
    );

    const driver = new CodexSubagentDriver({ customStateDir: stateDir });

    // 1. `probeCatalog` paginates `model/list` (`page-1` + `page-2`) with ZERO `thread/start` calls!
    const catalog = await driver.probeCatalog({
      cwd: workspaceDir,
      driverConfig: {
        acp: { runtime: 'auto', targets: {} },
        codex: {
          runtime: 'native',
          commands: { posix: mockCodexBin, windows: mockCodexBin },
          windowsSandbox: 'auto',
          suppressNotify: true,
          env: {},
        },
      },
    });
    expect(catalog.models.map((m) => m.id)).toEqual(['gpt-5.4', 'gpt-5.4-mini']);
    expect(catalog.defaultModel).toBe('gpt-5.4');
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(threadStartCountFile, 'utf8')).toBe('0');

    const pool = new SessionPool({ drivers: new Map([['codex', driver]]), stateDir });
    const ownerV7 = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'owner-v7',
      uiNegotiated: false,
    });
    try {
      // 2. Pre-ack `turn/completed` + `turn.id` correlation + `commentary` excluded from `finalText` + `fileChange` locations!
      const s1 = await pool.runSubagent(ownerV7, {
        agent: 'codex',
        prompt: 'PRE_ACK_AND_COMMENTARY',
        cwd: workspaceDir,
        permissionTier: 'full-access',
        pluginDataDir,
        waitMs: 10_000,
      });
      expect(s1.status).toBe('settled');
      expect(s1.stopReason).toBe('completed');
      expect(s1.output).toBe('CLEAN_FINAL_ANSWER');
      const tr1 = pool.readTranscript(ownerV7, s1.session.sessionId);
      expect(
        tr1.events.some(
          (e) =>
            e.payload.type === 'message_segment' &&
            e.payload.role === 'thought' &&
            e.payload.text.includes('Checking files first...'),
        ),
      ).toBe(true);
      expect(
        tr1.events.some(
          (e) =>
            e.payload.type === 'tool_call' &&
            e.payload.locations?.includes(join(workspaceDir, 'patched.ts')) &&
            e.payload.presentation?.kind === 'diff' &&
            e.payload.presentation.oldText === 'export const x = 1;\n' &&
            e.payload.presentation.newText === 'export const x = 2;\n',
        ),
      ).toBe(true);
      expect(
        tr1.events.some(
          (e) =>
            e.payload.type === 'tool_call' &&
            e.payload.toolCallId === 'cmd-long-1' &&
            e.payload.outputDelta === 'chunk-1\n' &&
            e.payload.title === 'pnpm test\npnpm typecheck' &&
            e.payload.presentation?.kind === 'terminal',
        ),
      ).toBe(true);
      expect(
        tr1.events.some(
          (e) =>
            e.payload.type === 'tool_call' &&
            e.payload.toolCallId === 'cmd-long-1' &&
            e.payload.status === 'failed' &&
            e.payload.outputSnapshot?.length === 5_508 &&
            e.payload.presentation?.kind === 'terminal' &&
            e.payload.presentation.exitCode === 1,
        ),
      ).toBe(true);
      expect(
        tr1.events.some(
          (e) =>
            e.payload.type === 'tool_call' &&
            e.payload.toolCallId === 'mcp-1' &&
            e.payload.title === 'github/list_issues' &&
            e.payload.inputText?.includes('"repo": "pretty-aui"') &&
            e.payload.outputSnapshot === 'Issue #1\nIssue #2',
        ),
      ).toBe(true);

      // 3. `serverRequest/resolved` revokes pending request automatically and settles turn without `respond()`!
      const sRevoked = await pool.sendSubagent(ownerV7, {
        sessionId: s1.session.sessionId,
        prompt: 'REVOKED_REQUEST',
        permissionTier: 'workspace-write',
        waitMs: 10_000,
      });
      if (sRevoked.status === 'requires_action') {
        await new Promise((r) => setTimeout(r, 120));
        const sRevokedSettled = await pool.wait(ownerV7, s1.session.sessionId, {
          waitMs: 5_000,
        });
        expect(sRevokedSettled.status).toBe('settled');
        expect(sRevokedSettled.stopReason).toBe('completed');
        expect(sRevokedSettled.output).toBe('revoked-cleanly');
      } else {
        expect(sRevoked.status).toBe('settled');
        expect(sRevoked.stopReason).toBe('completed');
        expect(sRevoked.output).toBe('revoked-cleanly');
      }

      // 4. `mcpServer/elicitation/request` with `mode: 'url'` auto-cancels cleanly
      const sUrlElic = await pool.sendSubagent(ownerV7, {
        sessionId: s1.session.sessionId,
        prompt: 'URL_ELICITATION',
        permissionTier: 'workspace-write',
        waitMs: 10_000,
      });
      expect(JSON.parse(sUrlElic.output!.slice('elicRes='.length))).toMatchObject({
        action: 'cancel',
      });

      // 5. `item/tool/call` returns deterministic failure object instead of hanging
      const sDynTool = await pool.sendSubagent(ownerV7, {
        sessionId: s1.session.sessionId,
        prompt: 'DYNAMIC_TOOL_CALL',
        permissionTier: 'workspace-write',
        waitMs: 10_000,
      });
      expect(sDynTool.output).toContain('"success":false');

      // 6. `full-access` auto-accept guard: `networkApprovalContext` escalates instead of auto-accepting!
      const sFullNet = await pool.sendSubagent(ownerV7, {
        sessionId: s1.session.sessionId,
        prompt: 'FULL_ACCESS_NET_GUARD',
        permissionTier: 'full-access',
        waitMs: 10_000,
      });
      expect(sFullNet.status).toBe('requires_action');
      const sFullNetDone = await pool.respond(ownerV7, {
        sessionId: s1.session.sessionId,
        requestId: sFullNet.pendingRequests![0]!.requestId,
        resolution: { outcome: 'denied' },
        waitMs: 10_000,
      });
      expect(sFullNetDone.output).toBe('fullEsc="decline"');

      // 7. `onApprovalRequest: 'deny'` on `AMENDMENT_POLARITY` chooses one-shot `'decline'` (NEVER persistent `reject_always` amendment!),
      //    then default `'ask'` escalates and verifies amendment polarity (`allow` -> `allow_always`, `deny` -> `reject_always`)!
      const sAmendAutoDeny = await pool.sendSubagent(ownerV7, {
        sessionId: s1.session.sessionId,
        prompt: 'AMENDMENT_POLARITY',
        permissionTier: 'workspace-write',
        onApprovalRequest: 'deny',
        waitMs: 10_000,
      });
      expect(sAmendAutoDeny.status).toBe('settled');
      expect(sAmendAutoDeny.autoDeniedCount).toBe(1);
      expect(sAmendAutoDeny.output).toBe('netAmend="decline"');

      const sAmend = await pool.sendSubagent(ownerV7, {
        sessionId: s1.session.sessionId,
        prompt: 'AMENDMENT_POLARITY',
        permissionTier: 'workspace-write',
        waitMs: 10_000,
      });
      expect(sAmend.status).toBe('requires_action');
      const opts = sAmend.pendingRequests![0]!.options!;
      const allowAmend = opts.find((o) =>
        o.optionId.startsWith('applyNetworkPolicyAmendment:allow:'),
      )!;
      const denyAmend = opts.find((o) =>
        o.optionId.startsWith('applyNetworkPolicyAmendment:deny:'),
      )!;
      expect(allowAmend.kind).toBe('allow_always');
      expect(denyAmend.kind).toBe('reject_always');

      const sAmendDone = await pool.respond(ownerV7, {
        sessionId: s1.session.sessionId,
        requestId: sAmend.pendingRequests![0]!.requestId,
        resolution: { outcome: 'selected', optionId: allowAmend.optionId },
        waitMs: 10_000,
      });
      expect(sAmendDone.output).toContain('"action":"allow"');

      // Because an agent-side persistent amendment was granted, in-place downgrade to `read-only` MUST be rejected!
      await expect(
        pool.sendSubagent(ownerV7, {
          sessionId: s1.session.sessionId,
          prompt: 'EOF_DRAIN_EXIT',
          permissionTier: 'read-only',
        }),
      ).rejects.toThrow(/persistent grant|downgrade/i);

      // 8. `250 ms` stdout EOF drain: `turn/completed` flushed right before `process.exit(0)` settles `completed` cleanly!
      const sDrain = await pool.sendSubagent(ownerV7, {
        sessionId: s1.session.sessionId,
        prompt: 'EOF_DRAIN_EXIT',
        permissionTier: 'workspace-write',
        waitMs: 10_000,
      });
      expect(sDrain.status).toBe('settled');
      expect(sDrain.stopReason).toBe('completed');
      expect(sDrain.output).toBe('drained-before-exit');
    } finally {
      await pool.disposeAll();
    }
  });

  it('enforces managed configRequirements across item/permissions/requestApproval under full-access, keeps targetId="codex" so conversation overrides apply on resume, and preserves requested first-turn effort', async () => {
    const root = makeTempDir('codex-managed-and-resume-');
    const workspaceDir = join(root, 'ws');
    const pluginDataDir = join(root, 'plugin-data');
    const stateDir = join(root, 'state');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(pluginDataDir, { recursive: true });

    const mockCodexBin = createPortableMockExecutable(
      root,
      'codex',
      `
const readline = require('node:readline');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const pendingReqs = new Map();
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n'); }

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const cb = pendingReqs.get(msg.id);
    if (cb) {
      pendingReqs.delete(msg.id);
      cb(msg.result);
    }
    return;
  }
  if (!msg.method) return;
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-managed-mock' } });
    return;
  }
  if (msg.method === 'config/read') {
    send({ jsonrpc: '2.0', id: msg.id, result: { config: {} } });
    return;
  }
  if (msg.method === 'configRequirements/read') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        requirements: {
          allowedApprovalPolicies: ['on-request'],
        },
      },
    });
    return;
  }
  if (msg.method === 'thread/start') {
    // Advertise native default reasoningEffort='low' to ensure explicit 'high' is NOT clobbered!
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        thread: { id: 'thr-managed-1' },
        model: 'gpt-default',
        reasoningEffort: 'low',
      },
    });
    return;
  }
  if (msg.method === 'turn/start') {
    const p = msg.params || {};
    const text = p.input?.[0]?.text ?? '';
    const tid = 'turn-' + Date.now();
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-managed-1', turn: { id: tid } } });

    if (text === 'MANAGED_PERM_CHECK') {
      pendingReqs.set(501, (res) => {
        const granted = Object.keys(res?.permissions ?? {}).length > 0;
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId: 'thr-managed-1',
            turnId: tid,
            item: {
              id: 'm1',
              type: 'agentMessage',
              phase: 'final_answer',
              text: \`granted=\${granted},model=\${p.model ?? 'none'},effort=\${p.effort ?? 'none'}\`,
            },
          },
        });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-managed-1', turn: { id: tid, status: 'completed' } } });
      });
      send({
        jsonrpc: '2.0',
        id: 501,
        method: 'item/permissions/requestApproval',
        params: {
          threadId: 'thr-managed-1',
          turnId: tid,
          cwd: ${JSON.stringify(workspaceDir)},
          reason: 'Managed org policy check',
          permissions: { network: { enabled: true } },
        },
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-managed-1',
        turnId: tid,
        item: {
          id: 'm2',
          type: 'agentMessage',
          phase: 'final_answer',
          text: \`resumed:model=\${p.model ?? 'none'},effort=\${p.effort ?? 'none'}\`,
        },
      },
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-managed-1', turn: { id: tid, status: 'completed' } } });
  }
});
`,
    );

    writeFileSync(
      join(pluginDataDir, 'config.json'),
      JSON.stringify({
        defaultPermissionTier: 'full-access',
        codex: {
          runtime: 'native',
          commands: { posix: mockCodexBin, windows: mockCodexBin },
        },
      }),
    );

    const driver = new CodexSubagentDriver({ customStateDir: stateDir });
    const globalConfigPath = join(stateDir, 'global-config.json');
    const pool = new SessionPool({
      drivers: new Map([['codex', driver]]),
      stateDir,
      globalConfigPath,
    });
    const ownerManaged = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'owner-managed',
      uiNegotiated: false,
    });
    const appManaged = mintCallerPrincipal({
      kind: 'mcp_app',
      ownerConversationId: 'owner-managed',
    });
    try {
      // 1. Even under `full-access`, `hasManagedPolicyOverride` prevents `evaluateAccess` fallback from auto-approving!
      //    And explicit `effort: 'high'` survives `thread/start`'s `reasoningEffort: 'low'`, with `targetId === 'codex'`!
      const s1 = await pool.runSubagent(ownerManaged, {
        agent: 'codex',
        prompt: 'MANAGED_PERM_CHECK',
        cwd: workspaceDir,
        permissionTier: 'full-access',
        effort: 'high',
        pluginDataDir,
        waitMs: 10_000,
      });
      expect(s1.session.targetId).toBe('codex');
      expect(s1.status).toBe('requires_action');
      const s1Settled = await pool.respond(ownerManaged, {
        sessionId: s1.session.sessionId,
        requestId: s1.pendingRequests![0]!.requestId,
        resolution: { outcome: 'selected', optionId: 'deny' },
        waitMs: 10_000,
      });
      expect(s1Settled.output).toBe('granted=false,model=gpt-default,effort=high');

      // 2. Subagent overrides isolate existing session `s1` (`pinnedChoices`) while seeding future `codex` sessions!
      await pool.setGlobalPreferences(
        appManaged,
        {
          subagent: {
            codex: { defaultModel: 'gpt-6.2-sol', defaultEffort: 'xhigh' },
          },
        },
        { cwd: workspaceDir, pluginDataDir },
      );

      const s1Unchanged = await pool.sendSubagent(ownerManaged, {
        sessionId: s1.session.sessionId,
        prompt: 'RESUME_EXISTING_PINNED',
        waitMs: 10_000,
      });
      expect(s1Unchanged.output).toBe('resumed:model=gpt-default,effort=high');

      const sFuture = await pool.runSubagent(ownerManaged, {
        agent: 'codex',
        prompt: 'FUTURE_WITH_OVERRIDE',
        cwd: workspaceDir,
        pluginDataDir,
        waitMs: 10_000,
      });
      expect(sFuture.status).toBe('settled');
      expect(sFuture.stopReason).toBe('completed');
      expect(sFuture.output).toBe('resumed:model=gpt-6.2-sol,effort=xhigh');
    } finally {
      await pool.disposeAll();
    }
  });

  it('bounds pre-ack notification bursts without un-correlated turn bleed and terminates background terminals with singular processId RPCs', async () => {
    const dir = makeTempDir('codex-v10-');
    const stateDir = join(dir, 'state');
    const pluginDataDir = join(dir, 'plugin-data');
    const workspaceDir = join(dir, 'workspace');
    const termLogFile = join(dir, 'term-calls.ndjson');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(pluginDataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });

    const mockCodexBin = createPortableMockExecutable(
      dir,
      'codex-v10',
      `
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.173.0\\n');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'config/read') {
    send({ jsonrpc: '2.0', id: msg.id, result: { config: {} } });
  } else if (msg.method === 'configRequirements/read') {
    send({ jsonrpc: '2.0', id: msg.id, result: { requirements: null } });
  } else if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-v10' } } });
  } else if (msg.method === 'thread/backgroundTerminals/terminate') {
    fs.appendFileSync(${JSON.stringify(termLogFile)}, JSON.stringify(msg.params) + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'turn/interrupt') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thr-v10', turn: { id: msg.params.turnId, status: 'interrupted' } },
    });
  } else if (msg.method === 'turn/start') {
    const promptText = msg.params?.input?.[0]?.text ?? '';
    if (promptText === 'INTERRUPT_BG_TERMS') {
      const tid = 'turn-v10-2';
      send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
      send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-v10', turn: { id: tid } } });
      send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: {
          threadId: 'thr-v10',
          turnId: tid,
          item: { id: 'cmd-1', type: 'commandExecution', command: 'sleep 30', processId: 'bg-proc-1' },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: {
          threadId: 'thr-v10',
          turnId: tid,
          item: { id: 'cmd-2', type: 'commandExecution', command: 'sleep 60', processId: 'bg-proc-2' },
        },
      });
      return;
    }
    const tid = 'turn-v10-1';
    // Emit > 70 pre-ack notifications BEFORE sending turn/started OR the turn/start RPC response!
    for (let i = 0; i < 75; i++) {
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId: 'thr-v10', turnId: tid, itemId: 'm1', delta: 'd' },
      });
    }
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-v10',
        turnId: tid,
        item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'clean-after-burst' },
      },
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-v10', turn: { id: tid, status: 'completed' } } });
    // Only NOW acknowledge turn/start RPC (exercising preAckBuffer overflow reclaim)!
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
  }
});
`,
    );

    writeFileSync(
      join(pluginDataDir, 'config.json'),
      JSON.stringify({
        defaultPermissionTier: 'workspace-write',
        codex: {
          runtime: 'native',
          commands: { posix: mockCodexBin, windows: mockCodexBin },
        },
      }),
    );

    const driver = new CodexSubagentDriver({ customStateDir: stateDir });
    const pool = new SessionPool({
      drivers: new Map([['codex', driver]]),
      stateDir,
      globalConfigPath: join(pluginDataDir, 'config.json'),
    });
    const ownerV10 = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'owner-v10',
      uiNegotiated: false,
    });
    try {
      const res = await pool.runSubagent(ownerV10, {
        agent: 'codex',
        prompt: 'PRE_ACK_BURST',
        cwd: workspaceDir,
        pluginDataDir,
        waitMs: 10_000,
      });
      expect(res.status).toBe('settled');
      expect(res.stopReason).toBe('completed');
      expect(res.output).toBe('clean-after-burst');

      // Turn 2: start active background terminals and interrupt -> verifies singular `{ threadId, processId }` RPCs!
      const runningBg = await pool.sendSubagent(ownerV10, {
        sessionId: res.session.sessionId,
        prompt: 'INTERRUPT_BG_TERMS',
        waitMs: 80,
      });
      expect(runningBg.status).toBe('running');
      await pool.cancel(ownerV10, res.session.sessionId, 'turn');

      await new Promise((r) => setTimeout(r, 80));
      const termCalls = readFileSync(termLogFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(termCalls).toEqual([
        { threadId: 'thr-v10', processId: 'bg-proc-1' },
        { threadId: 'thr-v10', processId: 'bg-proc-2' },
      ]);
      for (const call of termCalls) {
        expect(call).not.toHaveProperty('processIds');
      }
    } finally {
      await pool.disposeAll();
    }
  });

  it('forwards native slash skills as Codex turn/start UserInput skill items alongside rewritten $skill mentions', async () => {
    const dir = makeTempDir('codex-skills-');
    const stateDir = join(dir, 'state');
    const pluginDataDir = join(dir, 'plugin-data');
    const workspaceDir = join(dir, 'workspace');
    const skillDir = join(workspaceDir, '.agents', 'skills', 'tdd');
    const turnLogFile = join(dir, 'turn-start-calls.ndjson');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(pluginDataDir, { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: tdd\ndescription: Red green refactor\n---\n# TDD\nWrite a failing test first.',
    );

    const mockCodexBin = createPortableMockExecutable(
      dir,
      'codex-skills',
      `
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.179.0\\n');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'config/read') {
    send({ jsonrpc: '2.0', id: msg.id, result: { config: {} } });
  } else if (msg.method === 'configRequirements/read') {
    send({ jsonrpc: '2.0', id: msg.id, result: { requirements: null } });
  } else if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-skills' } } });
  } else if (msg.method === 'skills/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        data: [
          {
            cwd: ${JSON.stringify(workspaceDir)},
            skills: [
              {
                name: 'plugin:codex-live',
                description: 'Live Codex plugin skill',
                path: ${JSON.stringify(join(skillDir, 'SKILL.md'))},
                scope: 'user',
                enabled: true,
              },
            ],
            errors: [],
          },
        ],
      },
    });
  } else if (msg.method === 'thread/compact/start') {
    fs.appendFileSync(${JSON.stringify(turnLogFile)}, JSON.stringify({ method: msg.method, ...msg.params }) + '\\n');
    const tid = 'turn-compact-1';
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-skills', turn: { id: tid } } });
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-skills',
        turnId: tid,
        item: { id: 'cmp-1', type: 'contextCompaction' },
      },
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-skills', turn: { id: tid, status: 'completed' } } });
  } else if (msg.method === 'turn/start') {
    fs.appendFileSync(${JSON.stringify(turnLogFile)}, JSON.stringify({ method: msg.method, ...msg.params }) + '\\n');
    const tid = 'turn-skills-1';
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-skills', turn: { id: tid } } });
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-skills',
        turnId: tid,
        item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'skill-ok' },
      },
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-skills', turn: { id: tid, status: 'completed' } } });
  }
});
`,
    );

    writeFileSync(
      join(pluginDataDir, 'config.json'),
      JSON.stringify({
        defaultPermissionTier: 'workspace-write',
        codex: {
          runtime: 'native',
          commands: { posix: mockCodexBin, windows: mockCodexBin },
        },
      }),
    );

    const driver = new CodexSubagentDriver({ customStateDir: stateDir });
    const pool = new SessionPool({
      drivers: new Map([['codex', driver]]),
      stateDir,
      globalConfigPath: join(pluginDataDir, 'config.json'),
    });
    const wbPrincipal = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-codex-skills',
    });
    try {
      const res = await pool.sendSideChat(wbPrincipal, {
        agent: 'codex',
        prompt: '/tdd add tests',
        cwd: workspaceDir,
        pluginDataDir,
        waitMs: 10_000,
      });
      expect(res.status).toBe('settled');

      // Native `/compact` is advertised in slash items and routes via `thread/compact/start`
      const slash = await pool.listSlashItems(wbPrincipal, {
        sessionId: res.session.sessionId,
        pluginDataDir,
      });
      expect(slash.commands.map((c) => c.name)).toContain('compact');
      expect(slash.skills.map((s) => s.name)).toContain('tdd');
      expect(slash.skills.map((s) => s.name)).toContain('plugin:codex-live');

      const compactRes = await pool.sendSideChat(wbPrincipal, {
        sessionId: res.session.sessionId,
        prompt: '/compact',
        pluginDataDir,
        waitMs: 10_000,
      });
      expect(compactRes.status).toBe('settled');
      expect(compactRes.output).toBe('Context compacted.');

      const turnCalls = readFileSync(turnLogFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { method?: string; input?: Array<Record<string, unknown>> });
      expect(turnCalls).toHaveLength(2);
      expect(turnCalls[0]?.method).toBe('turn/start');
      expect(turnCalls[0]?.input?.[0]).toEqual({
        type: 'text',
        text: '$tdd add tests',
        text_elements: [],
      });
      expect(turnCalls[0]?.input?.[1]).toMatchObject({
        type: 'skill',
        name: 'tdd',
      });
      expect(String(turnCalls[0]?.input?.[1]?.path ?? '')).toMatch(/tdd[/\\]SKILL\.md$/);
      expect(turnCalls[1]).toEqual({
        method: 'thread/compact/start',
        threadId: 'thr-skills',
      });
    } finally {
      await pool.disposeAll();
    }
  });
});

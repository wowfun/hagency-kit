import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { DaemonClient } from '@hagency/subagent-core';
import {
  appendRollingLog,
  formatPeekText,
  formatTargetsText,
  renderPendingRequestBlock,
} from '../src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(__dirname, '../../..');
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

function parseMcpText(res: {
  content?: unknown;
  structuredContent?: unknown;
}): {
  text: string;
  status?: string;
  sessionId?: string;
  nativeSessionId?: string;
  stopReason?: string;
  runtime?: string;
} {
  expect(res.structuredContent).toBeUndefined();
  const text = (res.content as Array<{ text: string }>)[0]!.text;
  const matchField = (re: RegExp): string | undefined => re.exec(text)?.[1];
  return {
    text,
    status: matchField(/^status:\s*(\S+)/m),
    sessionId: matchField(/^sessionId:\s*(\S+)/m),
    nativeSessionId: matchField(/^nativeSessionId:\s*(\S+)/m),
    stopReason: matchField(/^stopReason:\s*(\S+)/m),
    runtime: matchField(/\(runtime:\s*([^,)]+)/m),
  };
}

describe('Staged plugin bundle merge-gate E2E (per-call _meta ownership over ONE MCP transport, notifications/cancelled, live Stop cancel, cross-driver isolation)', () => {
  it(
    'multiplexes two Antigravity conversations through ONE MCP transport via _meta["antigravity.google/root_conversation_id"], cancels abandoned waits without killing turns, and isolates Stop hooks',
    async () => {
      const dir = makeTempDir('staged-e2e-');
      const stagedPluginsOut = join(dir, 'plugins');

      // L-12: Unknown `--only` plugin name MUST fail explicitly instead of silently staging nothing!
      expect(() =>
        execFileSync(
          process.execPath,
          [
            join(workspaceRoot, 'scripts', 'stage-agy-plugins.mjs'),
            '--out-dir',
            stagedPluginsOut,
            '--only',
            'unknown-plugin',
          ],
          { cwd: workspaceRoot, stdio: 'pipe' },
        ),
      ).toThrow(/Unknown plugin name/);

      execFileSync(
        process.execPath,
        [join(workspaceRoot, 'scripts', 'stage-agy-plugins.mjs'), '--out-dir', stagedPluginsOut],
        {
          cwd: workspaceRoot,
          stdio: 'pipe',
        },
      );

      const stagedCodexDir = join(stagedPluginsOut, 'agy-subagent-codex');
      const stagedAcpDir = join(stagedPluginsOut, 'agy-subagent-acp');
      const stagedMcpEntry = join(stagedCodexDir, 'scripts', 'mcp-entry.mjs');
      const stagedAcpEntry = join(stagedAcpDir, 'scripts', 'mcp-entry.mjs');
      const stagedHookStop = join(stagedCodexDir, 'scripts', 'hook-stop.mjs');
      const stagedDaemonMain = join(stagedCodexDir, 'scripts', 'runtime', 'dist', 'daemon-main.js');
      expect(existsSync(stagedMcpEntry)).toBe(true);
      expect(existsSync(stagedAcpEntry)).toBe(true);
      expect(existsSync(stagedHookStop)).toBe(true);
      expect(existsSync(stagedDaemonMain)).toBe(true);
      expect(existsSync(join(stagedCodexDir, 'scripts', 'run-node.sh'))).toBe(false);
      expect(existsSync(join(stagedAcpDir, 'scripts', 'run-node.sh'))).toBe(false);
      // Verify `host-mcp/dist` is NOT duplicated inside `runtime/node_modules/@hagency/subagent-host-mcp`!
      expect(
        existsSync(
          join(stagedCodexDir, 'scripts', 'runtime', 'node_modules', '@hagency', 'subagent-host-mcp'),
        ),
      ).toBe(false);
      // Verify `@modelcontextprotocol/sdk` web-server bloat is NOT shipped in staged runtime!
      expect(
        existsSync(
          join(stagedCodexDir, 'scripts', 'runtime', 'node_modules', '@modelcontextprotocol'),
        ),
      ).toBe(false);

      const stateDir = join(dir, 'daemon-state');
      const dataDir = join(dir, 'plugin-data');
      const wsDir = join(dir, 'workspace');
      const pidDir = join(dir, 'child-pids');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(wsDir, { recursive: true });
      mkdirSync(pidDir, { recursive: true });

      const mockCodex = createPortableMockExecutable(
        dir,
        'codex',
        `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.173.0-staged-e2e\\n');
  process.exit(0);
}

let threadId = null;
let slowTimer = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    if (fs.existsSync(path.join(${JSON.stringify(dir)}, 'slow-startup.flag'))) {
      fs.writeFileSync(path.join(${JSON.stringify(pidDir)}, 'slow-startup.pid'), String(process.pid));
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex' } } });
      }, 1500);
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex' } } });
  } else if (msg.method === 'thread/start') {
    threadId = 'thr-' + process.pid;
    fs.writeFileSync(path.join(${JSON.stringify(pidDir)}, threadId + '.pid'), String(process.pid));
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: threadId, ephemeral: true } } });
  } else if (msg.method === 'turn/interrupt') {
    if (slowTimer) clearTimeout(slowTimer);
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: msg.params.turnId, status: 'interrupted' } } });
  } else if (msg.method === 'turn/start') {
    const tid = 'turn-' + Date.now();
    const text = msg.params.input[0].text;
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: tid } } });

    if (text === 'SLOW_WORK') {
      slowTimer = setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: { threadId, turnId: tid, item: { id: 'm-slow', type: 'agentMessage', phase: 'final_answer', text: 'SLOW_FINISHED:' + JSON.stringify(msg.params.sandboxPolicy) } }
        });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turnId: tid, turn: { id: tid, status: 'completed' } } });
      }, 800);
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { threadId, turnId: tid, item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'POLICY=' + JSON.stringify(msg.params.sandboxPolicy) } }
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: tid, status: 'completed' } } });
  }
});
`,
      );

      writeFileSync(
        join(dataDir, 'config.json'),
        JSON.stringify({
          defaultPermissionTier: 'workspace-write',
          maxPermissionTier: 'workspace-write',
          codex: {
            runtime: 'native',
            commands: { wsl: mockCodex, windows: mockCodex },
          },
        }),
      );

      // Strip `ANTIGRAVITY_CONVERSATION_ID` completely from the MCP process environment!
      // Both `conv-live-1` AND `conv-live-2` share THIS SINGLE `sharedTransport` / `sharedClient`!
      const cleanEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && k !== 'ANTIGRAVITY_CONVERSATION_ID') {
          cleanEnv[k] = v;
        }
      }

      const sharedTransport = new StdioClientTransport({
        command: process.execPath,
        args: [
          stagedMcpEntry,
          '--driver',
          'codex',
          '--shared',
          '--data-dir',
          dataDir,
          '--state-dir',
          stateDir,
        ],
        env: cleanEnv,
      });
      const transportAcp = new StdioClientTransport({
        command: process.execPath,
        args: [
          stagedAcpEntry,
          '--driver',
          'acp',
          '--shared',
          '--data-dir',
          dataDir,
          '--state-dir',
          stateDir,
        ],
        env: cleanEnv,
      });
      const dedicatedTransport = new StdioClientTransport({
        command: process.execPath,
        args: [stagedMcpEntry, '--driver', 'codex', '--data-dir', dataDir, '--state-dir', stateDir],
        env: cleanEnv,
      });

      const sharedClient = new Client({ name: 'shared-codex-host', version: '1.0.0' });
      const clientAcp = new Client({ name: 'shared-acp-host', version: '1.0.0' });
      const dedicatedClient = new Client({ name: 'dedicated-codex-host', version: '1.0.0' });
      await sharedClient.connect(sharedTransport);
      await clientAcp.connect(transportAcp);
      await dedicatedClient.connect(dedicatedTransport);

      const metaConv1 = { 'antigravity.google/root_conversation_id': 'conv-live-1' };
      const metaConv2 = { 'antigravity.google/root_conversation_id': 'conv-live-2' };

      try {
        // Round 6 Finding #6: `--shared` transport rejects missing `_meta` on Call #1 BEFORE any `_meta` call arrives!
        const firstCallNoMeta = await sharedClient.callTool({
          name: 'list_sessions',
          arguments: {},
        });
        expect(firstCallNoMeta.isError).toBe(true);
        expect(parseMcpText(firstCallNoMeta).text).toContain(
          'Missing conversation identity in MCP _meta on a shared multiplexed transport',
        );

        // 0. Invalid `permissionTier`, missing/relative `cwd`, and non-string `prompt` MUST fail closed BEFORE spawning daemon!
        const missingCwdRes = await sharedClient.callTool({
          name: 'run',
          arguments: { prompt: 'NO_CWD' },
          _meta: metaConv1,
        });
        expect(missingCwdRes.isError).toBe(true);
        expect(parseMcpText(missingCwdRes).text).toMatch(/cwd is required/);

        const relativeCwdRes = await sharedClient.callTool({
          name: 'run',
          arguments: { prompt: 'REL_CWD', cwd: 'relative/subpath' },
          _meta: metaConv1,
        });
        expect(relativeCwdRes.isError).toBe(true);
        expect(parseMcpText(relativeCwdRes).text).toMatch(/absolute workspace path/);

        const nonStringPromptRes = await sharedClient.callTool({
          name: 'run',
          arguments: { prompt: { bad: 1 }, cwd: wsDir },
          _meta: metaConv1,
        });
        expect(nonStringPromptRes.isError).toBe(true);
        expect(parseMcpText(nonStringPromptRes).text).toMatch(/prompt is required/);

        const badTierRes = await sharedClient.callTool({
          name: 'run',
          arguments: {
            prompt: 'BAD_TIER',
            cwd: wsDir,
            permissionTier: 'read_only',
          },
          _meta: metaConv1,
        });
        expect(badTierRes.isError).toBe(true);
        expect((badTierRes.content as Array<{ text: string }>)[0]!.text).toContain(
          'Invalid permissionTier',
        );
        // Daemon socket MUST NOT even have been created yet after rejected malformed calls!
        expect(existsSync(join(stateDir, 'daemon-v7.sock'))).toBe(false);

        // Conversely, a dedicated transport (without `--shared`) allows mixing `_meta` and un-annotated calls!
        const dedWithMeta = await dedicatedClient.callTool({
          name: 'list_sessions',
          arguments: {},
          _meta: metaConv1,
        });
        expect(dedWithMeta.isError).toBeFalsy();
        const dedWithoutMetaAfter = await dedicatedClient.callTool({
          name: 'list_sessions',
          arguments: {},
        });
        expect(dedWithoutMetaAfter.isError).toBeFalsy();

        // 1. Start Session 1 (`conv-live-1`) with a human-readable `label` through `sharedClient`
        const r1 = await sharedClient.callTool({
          name: 'run',
          arguments: {
            prompt: 'INITIAL_FAST',
            cwd: wsDir,
            label: 'Auth Audit Thread',
            permissionTier: 'workspace-write',
          },
          _meta: metaConv1,
        });
        const r1Parsed = parseMcpText(r1);
        expect(r1Parsed.status).toBe('completed');
        expect(r1Parsed.sessionId).toBeDefined();
        expect(r1Parsed.nativeSessionId).toBeDefined();
        expect(r1Parsed.text).toContain('"type":"workspaceWrite"');

        // Verify per-call ownership isolation on the SAME `sharedClient` transport + `label` in `list_sessions`!
        const listConv1 = await sharedClient.callTool({
          name: 'list_sessions',
          arguments: {},
          _meta: metaConv1,
        });
        const listConv1Text = parseMcpText(listConv1).text;
        expect(listConv1Text).toContain(r1Parsed.sessionId!);
        expect(listConv1Text).toContain('Auth Audit Thread');

        const listConv2Empty = await sharedClient.callTool({
          name: 'list_sessions',
          arguments: {},
          _meta: metaConv2,
        });
        expect(parseMcpText(listConv2Empty).text).toBe(
          'No active sessions for this conversation.',
        );

        // `conv-live-2` on the SAME transport CANNOT peek or close `conv-live-1`'s session!
        const crossConvPeek = await sharedClient.callTool({
          name: 'peek',
          arguments: { sessionId: r1Parsed.sessionId! },
          _meta: metaConv2,
        });
        expect(crossConvPeek.isError).toBe(true);
        expect(parseMcpText(crossConvPeek).text).toContain(
          'belongs to a different host conversation',
        );

        // P2 #17: Once a shared multiplexed transport has observed explicit `_meta` conversations,
        // omitting `_meta` MUST fail closed rather than collapsing multiple un-tagged callers onto one fallback ID!
        const listNoMeta = await sharedClient.callTool({
          name: 'list_sessions',
          arguments: {},
        });
        expect(listNoMeta.isError).toBe(true);
        expect(parseMcpText(listNoMeta).text).toContain(
          'Missing conversation identity in MCP _meta on a shared multiplexed transport',
        );

        // Cross-driver isolation: `agy-subagent-acp` (even with SAME `_meta` conversation!) MUST NOT close Codex session!
        const crossDriverClose = await clientAcp.callTool({
          name: 'close',
          arguments: { sessionId: r1Parsed.sessionId! },
          _meta: metaConv1,
        });
        expect(crossDriverClose.isError).toBe(true);
        expect(parseMcpText(crossDriverClose).text).toContain('belongs to driver "codex"');

        // 2. Start Session 2 (`conv-live-2`) on a slow turn via the SAME `sharedClient` transport!
        const r2Running = await sharedClient.callTool({
          name: 'run',
          arguments: {
            prompt: 'SLOW_WORK',
            cwd: wsDir,
            permissionTier: 'read-only',
            waitMs: 50,
          },
          _meta: metaConv2,
        });
        const r2Parsed = parseMcpText(r2Running);
        expect(r2Parsed.status).toBe('running');

        // 2b. Cancel an MCP `wait` call via `AbortSignal` (`notifications/cancelled`) and verify
        // the abandoned wait detaches WITHOUT killing `conv-live-2`'s background turn!
        const mcpWaitAbort = new AbortController();
        setTimeout(() => mcpWaitAbort.abort(), 80);
        await expect(
          sharedClient.callTool(
            {
              name: 'wait',
              arguments: { sessionId: r2Parsed.sessionId!, waitMs: 30_000 },
              _meta: metaConv2,
            },
            undefined,
            { signal: mcpWaitAbort.signal },
          ),
        ).rejects.toThrow();

        // 3. Resume Session 1 (`conv-live-1`) downgraded to `read-only` on a slow turn (`waitMs: 50`)
        const r1Resumed = await sharedClient.callTool({
          name: 'resume',
          arguments: {
            sessionId: r1Parsed.sessionId!,
            prompt: 'SLOW_WORK',
            permissionTier: 'read-only',
            waitMs: 50,
          },
          _meta: metaConv1,
        });
        const r1ResumedText = parseMcpText(r1Resumed).text;
        expect(r1ResumedText).toContain('status: running');
        expect(r1ResumedText).not.toContain('SUBAGENT OUTPUT');

        // 4a. ACP Stop hook (`--driver acp`) for `conv-live-1` MUST NOT interrupt Codex Session 1!
        await new Promise<void>((res) => {
          const hp = spawn(
            process.execPath,
            [stagedHookStop, '--driver', 'acp', '--state-dir', stateDir],
            { stdio: ['pipe', 'pipe', 'pipe'] },
          );
          hp.on('close', () => res());
          hp.stdin.end(
            JSON.stringify({
              conversationId: 'conv-live-1',
              terminationReason: 'USER_CANCELED',
            }),
          );
        });

        // 4b. Codex Stop hook (`--driver codex`) cancels `conv-live-1` while leaving `conv-live-2` untouched!
        const hookRes = await new Promise<{ code: number | null; stdout: string }>((res) => {
          const hp = spawn(
            process.execPath,
            [stagedHookStop, '--driver', 'codex', '--state-dir', stateDir],
            { stdio: ['pipe', 'pipe', 'pipe'] },
          );
          let out = '';
          hp.stdout.on('data', (c) => {
            out += String(c);
          });
          hp.on('close', (code) => res({ code, stdout: out.trim() }));
          hp.stdin.end(
            JSON.stringify({
              conversationId: 'conv-live-1',
              terminationReason: 'USER_CANCELED',
            }),
          );
        });
        expect(hookRes.code).toBe(0);
        expect(hookRes.stdout).toBe('{}');

        const s1AfterStop = await sharedClient.callTool({
          name: 'wait',
          arguments: { sessionId: r1Parsed.sessionId!, waitMs: 2_000 },
          _meta: metaConv1,
        });
        expect(parseMcpText(s1AfterStop).stopReason).toBe('cancelled');

        // `conv-live-2` (whose earlier MCP `wait` was cancelled!) STILL completes normally!
        const s2Completed = await sharedClient.callTool({
          name: 'wait',
          arguments: { sessionId: r2Parsed.sessionId!, waitMs: 5_000 },
          _meta: metaConv2,
        });
        const s2Parsed = parseMcpText(s2Completed);
        expect(s2Parsed.status).toBe('completed');
        expect(s2Parsed.text).toContain('"type":"readOnly"');

        // 5. Close Session 1 and verify its native child PID exited AND closed summary keeps identity!
        const childPid = Number(
          readFileSync(join(pidDir, `${r1Parsed.nativeSessionId!}.pid`), 'utf8').trim(),
        );
        expect(childPid).toBeGreaterThan(0);

        const closeRes = await sharedClient.callTool({
          name: 'close',
          arguments: { sessionId: r1Parsed.sessionId! },
          _meta: metaConv1,
        });
        expect(parseMcpText(closeRes).text).toContain('state=closed');

        const closedListRes = await sharedClient.callTool({
          name: 'list_sessions',
          arguments: { includeClosed: true },
          _meta: metaConv1,
        });
        const closedListText = parseMcpText(closedListRes).text;
        expect(closedListText).toContain(`nativeId=${r1Parsed.nativeSessionId!}`);

        let alive = true;
        try {
          process.kill(childPid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);

        // 5b. P2 #17: Sibling nested subagent workers (`worker-A`, `worker-B`) under the SAME `root-shared`
        // share session visibility under `root-shared`, while stopping `worker-A` cancels ONLY `worker-A`'s session!
        const metaWorkerA = {
          'antigravity.google/root_conversation_id': 'root-shared',
          'antigravity.google/conversation_id': 'worker-A',
        };
        const metaWorkerB = {
          'antigravity.google/root_conversation_id': 'root-shared',
          'antigravity.google/conversation_id': 'worker-B',
        };
        const wARun = await sharedClient.callTool({
          name: 'run',
          arguments: { prompt: 'SLOW_WORK', cwd: wsDir, waitMs: 50 },
          _meta: metaWorkerA,
        });
        const wBRun = await sharedClient.callTool({
          name: 'run',
          arguments: { prompt: 'SLOW_WORK', cwd: wsDir, waitMs: 50 },
          _meta: metaWorkerB,
        });
        const wAParsed = parseMcpText(wARun);
        const wBParsed = parseMcpText(wBRun);
        expect(wAParsed.status).toBe('running');
        expect(wBParsed.status).toBe('running');

        await new Promise<void>((res) => {
          const hp = spawn(
            process.execPath,
            [stagedHookStop, '--driver', 'codex', '--state-dir', stateDir],
            { stdio: ['pipe', 'pipe', 'pipe'] },
          );
          hp.on('close', () => res());
          hp.stdin.end(
            JSON.stringify({
              conversationId: 'worker-A',
              terminationReason: 'USER_CANCELED',
            }),
          );
        });

        const wAAfterStop = await sharedClient.callTool({
          name: 'wait',
          arguments: { sessionId: wAParsed.sessionId!, waitMs: 2_000 },
          _meta: metaWorkerA,
        });
        expect(parseMcpText(wAAfterStop).stopReason).toBe('cancelled');

        const wBCompleted = await sharedClient.callTool({
          name: 'wait',
          arguments: { sessionId: wBParsed.sessionId!, waitMs: 5_000 },
          _meta: metaWorkerB,
        });
        expect(parseMcpText(wBCompleted).status).toBe('completed');
        await sharedClient.callTool({
          name: 'close',
          arguments: { sessionId: wAParsed.sessionId! },
          _meta: metaWorkerA,
        });
        await sharedClient.callTool({
          name: 'close',
          arguments: { sessionId: wBParsed.sessionId! },
          _meta: metaWorkerB,
        });

        // 6. Cancel a session DURING STARTUP (`resolvedRuntime` is pending/undefined before open!) via `hook-stop.mjs`
        writeFileSync(join(dir, 'slow-startup.flag'), '1');
        const startingRun = await sharedClient.callTool({
          name: 'run',
          arguments: {
            prompt: 'NEVER_REACHED',
            cwd: wsDir,
            waitMs: 100,
          },
          _meta: metaConv1,
        });
        const startingParsed = parseMcpText(startingRun);
        expect(startingParsed.status).toBe('running');
        expect(startingParsed.runtime).toBe('pending');

        await new Promise<void>((res) => {
          const hp = spawn(
            process.execPath,
            [stagedHookStop, '--driver', 'codex', '--state-dir', stateDir],
            { stdio: ['pipe', 'pipe', 'pipe'] },
          );
          hp.on('close', () => res());
          hp.stdin.end(
            JSON.stringify({
              conversationId: 'conv-live-1',
              terminationReason: 'USER_CANCELED',
            }),
          );
        });

        const startupPidFile = join(pidDir, 'slow-startup.pid');
        if (existsSync(startupPidFile)) {
          const startupPid = Number(readFileSync(startupPidFile, 'utf8').trim());
          let startupAlive = true;
          try {
            process.kill(startupPid, 0);
          } catch {
            startupAlive = false;
          }
          expect(startupAlive).toBe(false);
        }

        const afterStartupCancel = await sharedClient.callTool({
          name: 'wait',
          arguments: { sessionId: startingParsed.sessionId!, waitMs: 3_000 },
          _meta: metaConv1,
        });
        const afterCancelParsed = parseMcpText(afterStartupCancel);
        expect(afterCancelParsed.status).toBe('closed');
        expect(afterCancelParsed.stopReason).toBe('cancelled');
      } finally {
        await dedicatedClient.close().catch(() => {});
        await sharedClient.close().catch(() => {});
        await clientAcp.close().catch(() => {});
        const cleanupClient = new DaemonClient({
          daemonEntryScript: stagedDaemonMain,
          customStateDir: stateDir,
          autoStart: false,
        });
        await cleanupClient.shutdownDaemon(true);
      }
    },
    60_000,
  );

  it('guards physical staging directory aliases, non-destructive rollback backups, bounded 64 KiB rolling logs, structured elicitation schemas, and diagnostic peek/target formatting', async () => {
    const dir = makeTempDir('host-mcp-r5-unit-');

    const stageScriptUrl = pathToFileURL(join(workspaceRoot, 'scripts', 'stage-agy-plugins.mjs')).href;
    const { isSamePhysicalDirectory, swapDirectoryNonDestructive } = (await import(
      stageScriptUrl
    )) as {
      isSamePhysicalDirectory(a: string, b: string): boolean;
      swapDirectoryNonDestructive(
        stagingDir: string,
        publishedDir: string,
        backupDir: string,
        renameFn?: (oldPath: string, newPath: string) => void,
      ): void;
    };

    // 1. P1 #2: Physical directory identity check catches symlinks/junctions AND Win32 case-differing paths!
    const realDir = join(dir, 'PluginsReal');
    const linkDir = join(dir, 'plugins-alias');
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    expect(isSamePhysicalDirectory(realDir, linkDir)).toBe(true);
    if (process.platform === 'win32') {
      expect(isSamePhysicalDirectory(realDir.toLowerCase(), realDir.toUpperCase())).toBe(true);
    }

    // 2. P2 #26: When swap AND restore both fail, `backupDir` is preserved on disk (never deleted)!
    const stagingDir = join(dir, 'staging');
    const publishedDir = join(dir, 'published');
    const backupDir = join(dir, 'backup-prev');
    mkdirSync(stagingDir, { recursive: true });
    mkdirSync(publishedDir, { recursive: true });
    writeFileSync(join(publishedDir, 'keep-me.txt'), 'precious-bundle');

    let renameStep = 0;
    expect(() =>
      swapDirectoryNonDestructive(stagingDir, publishedDir, backupDir, (from, to) => {
        renameStep += 1;
        if (renameStep === 1) {
          // Move published -> backup succeeds
          mkdirSync(to, { recursive: true });
          writeFileSync(join(to, 'keep-me.txt'), readFileSync(join(from, 'keep-me.txt')));
          rmSync(from, { recursive: true, force: true });
          return;
        }
        throw new Error('EBUSY locked directory');
      }),
    ).toThrow(/recoverable previous bundle preserved/);
    expect(existsSync(join(backupDir, 'keep-me.txt'))).toBe(true);
    expect(readFileSync(join(backupDir, 'keep-me.txt'), 'utf8')).toBe('precious-bundle');

    // 3. P2 #28 + Round 6 Finding #18: non-blocking `appendRollingLog` caps single huge entries (`<= 16 KiB`) and keeps rotated logs `<= 64 KiB`!
    const logPath = join(dir, 'daemon-v6.startup.log');
    for (let i = 0; i < 6; i++) {
      await appendRollingLog(logPath, `entry-${i}-🚀-${'X'.repeat(100 * 1024)}`);
    }
    const logSize = statSync(logPath).size;
    expect(logSize).toBeLessThanOrEqual(64 * 1024);
    expect(readFileSync(logPath, 'utf8')).toContain('[truncated]');

    // 4. P2 #13: Structured elicitation schema renders required fields + enums upfront even after a 6,000-char prose field!
    const renderedReq = renderPendingRequestBlock({
      requestId: 'req-elic-1',
      kind: 'elicitation',
      title: 'Configure deployment target',
      details: {
        requestedSchema: {
          type: 'object',
          required: ['api_region'],
          properties: {
            optional_notes: {
              type: 'string',
              description: 'Long prose '.repeat(600),
            },
            api_region: {
              type: 'string',
              title: 'Deployment Region',
              enum: ['us-east', 'eu-west'],
            },
          },
        },
      },
    }).join('\n');
    expect(renderedReq).toContain(
      'field [api_region] (string, required, enum=["us-east","eu-west"]): Deployment Region',
    );
    expect(renderedReq).toContain('field [optional_notes] (string, optional):');

    // 5. Model-safe zero-event `formatPeekText` renders `turnId`, output paging, and request details paging; `formatTargetsText` shows `homeDir` & `notes`!
    const peekText = formatPeekText({
      session: {
        sessionId: 's-1',
        name: 'acp-1',
        driver: 'acp',
        targetId: 'dsh',
        nativeSessionId: 'nat-1',
        state: 'idle',
        permissionTier: 'read-only',
        cwd: dir,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        turnCount: 2,
        latestSeq: 5,
        pendingRequestCount: 0,
        capabilities: { steer: false, resume: true },
      },
      turnId: 'turn-2',
      cursor: 5,
      events: [],
      outputSlice: 'page-1',
      outputOffset: 0,
      outputTotalChars: 20,
      outputHasMore: true,
      detailsSlice: '{"schema":true}',
      detailsOffset: 0,
      detailsTotalChars: 64,
      detailsHasMore: true,
    });
    expect(peekText).toContain('[acp-1]');
    expect(peekText).toContain('turnId: turn-2');
    expect(peekText).toContain('turnId="turn-2", outputOffset=6');
    expect(peekText).toContain('REQUEST DETAILS PAGE [0..15 of 64, hasMore=true]');

    const targetsText = formatTargetsText([
      {
        id: 'codex-windows',
        label: 'Codex Windows',
        driver: 'codex',
        runtime: 'windows',
        available: true,
        isDefault: false,
        binaryPath: 'C:\\Tools\\codex.exe',
        homeDir: 'C:\\Users\\alice\\.codex',
        notes: 'Excluded by configured runtime="native"',
      },
    ]);
    expect(targetsText).toContain('[home=C:\\Users\\alice\\.codex]');
    expect(targetsText).toContain('— Excluded by configured runtime="native"');

    // 6. Round 6 Finding #17: Cold-started detached daemon receives `--global-config` derived from launcher's `XDG_CONFIG_HOME`
    // so daemon-wide `maxActiveSessions` in `$XDG_CONFIG_HOME/hagency/harness-plugins.json` is enforced!
    const customXdg = makeTempDir('host-mcp-xdg-cap-');
    const customState = makeTempDir('host-mcp-xdg-state-');
    const tinyCodexImpl = join(customXdg, 'tiny-codex.cjs');
    writeFileSync(
      tinyCodexImpl,
      `const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', (l) => {
  const m = JSON.parse(l);
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: {} });
  else if (m.method === 'thread/start') send({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 't-1' } } });
  else if (m.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: m.id, result: { turn: { id: 'u-1', status: 'inProgress' } } });
    send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 't-1', turnId: 'u-1', item: { id: 'i-1', type: 'agentMessage', phase: 'final_answer', text: 'ok' } } });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 't-1', turn: { id: 'u-1', status: 'completed' } } });
  }
});`,
    );
    const tinyCodexBin =
      process.platform === 'win32'
        ? join(customXdg, 'tiny-codex.cmd')
        : join(customXdg, 'tiny-codex');
    if (process.platform === 'win32') {
      writeFileSync(tinyCodexBin, `@echo off\r\n"${process.execPath}" "${tinyCodexImpl}" %*\r\n`);
    } else {
      writeFileSync(tinyCodexBin, `#!${process.execPath}\nrequire(${JSON.stringify(tinyCodexImpl)});\n`);
      chmodSync(tinyCodexBin, 0o755);
    }
    mkdirSync(join(customXdg, 'hagency'), { recursive: true });
    writeFileSync(
      join(customXdg, 'hagency', 'harness-plugins.json'),
      JSON.stringify({
        maxActiveSessions: 1,
        codex: {
          runtime: 'native',
          commands: { posix: tinyCodexBin, windows: tinyCodexBin },
        },
      }),
    );
    const stagedDaemonMain = join(
      workspaceRoot,
      'packages',
      'host-mcp',
      'dist',
      'daemon-main.js',
    );
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = customXdg;
    const xdgClient = new DaemonClient({
      daemonEntryScript: stagedDaemonMain,
      customStateDir: customState,
      autoStart: true,
    });
    try {
      const s1 = await xdgClient.run({
        driver: 'codex',
        prompt: 'ONE',
        cwd: dir,
        callerOwnerId: 'xdg-owner',
      });
      expect(s1.status).toBe('completed');
      await expect(
        xdgClient.run({
          driver: 'codex',
          prompt: 'TWO',
          cwd: dir,
          callerOwnerId: 'xdg-owner',
        }),
      ).rejects.toThrow(/SessionPool capacity reached \(1 active sessions\)/);
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      await xdgClient.shutdownDaemon(true);
    }
  });

  it(
    'gates panel/view_transcript/app_* on io.modelcontextprotocol/ui, serves CSP-clean single-file card/panel HTML within byte budgets, separates Global vs Conversation panel scopes, and stages zero browser deps',
    async () => {
      const dir = makeTempDir('mcp-app-e2e-');
      const stagedPluginsOut = join(dir, 'plugins');
      const stateDir = join(dir, 'daemon-state');
      const dataDir = join(dir, 'plugin-data');
      const xdgDir = join(dir, 'xdg');
      const wsDir = join(dir, 'workspace');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(xdgDir, 'hagency'), { recursive: true });
      mkdirSync(wsDir, { recursive: true });

      execFileSync(
        process.execPath,
        [join(workspaceRoot, 'scripts', 'stage-agy-plugins.mjs'), '--out-dir', stagedPluginsOut],
        { cwd: workspaceRoot, stdio: 'pipe' },
      );

      const stagedCodexDir = join(stagedPluginsOut, 'agy-subagent-codex');
      const stagedMcpEntry = join(stagedCodexDir, 'scripts', 'mcp-entry.mjs');
      const stagedDaemonMain = join(stagedCodexDir, 'scripts', 'runtime', 'dist', 'daemon-main.js');
      const runtimeNm = join(stagedCodexDir, 'scripts', 'runtime', 'node_modules');

      // Zero browser/build/MCP-SDK bloat in staged runtime/node_modules!
      for (const forbiddenPkg of ['preact', 'esbuild', '@modelcontextprotocol']) {
        expect(existsSync(join(runtimeNm, forbiddenPkg))).toBe(false);
      }

      const mockCodex = createPortableMockExecutable(
        dir,
        'codex',
        `
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.173.0\\n');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', (l) => {
  if (!l.trim()) return;
  const m = JSON.parse(l);
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: {} });
  else if (m.method === 'config/read') send({ jsonrpc: '2.0', id: m.id, result: { config: { model: 'gpt-5.4', model_reasoning_effort: 'high' } } });
  else if (m.method === 'configRequirements/read') send({ jsonrpc: '2.0', id: m.id, result: { requirements: null } });
  else if (m.method === 'windowsSandbox/readiness') send({ jsonrpc: '2.0', id: m.id, result: { status: 'ready' } });
  else if (m.method === 'model/list') {
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        data: [{ id: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }],
        nextCursor: null,
      },
    });
  } else if (m.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-ui-1' } } });
  } else if (m.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: m.id, result: { turn: { id: 'turn-ui-1', status: 'inProgress' } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-ui-1', turn: { id: 'turn-ui-1' } } });
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { threadId: 'thr-ui-1', turn: { id: 'turn-ui-1' }, item: { id: 'c1', type: 'agentMessage', phase: 'commentary', text: 'HIDDEN_CHILD_THOUGHT' } },
    });
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { threadId: 'thr-ui-1', turn: { id: 'turn-ui-1' }, item: { id: 'f1', type: 'agentMessage', phase: 'final_answer', text: 'FINAL_CLEAN_SUMMARY' } },
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-ui-1', turn: { id: 'turn-ui-1', status: 'completed' } } });
  }
});
`,
      );

      writeFileSync(
        join(xdgDir, 'hagency', 'harness-plugins.json'),
        JSON.stringify({
          defaultPermissionTier: 'workspace-write',
          maxPermissionTier: 'workspace-write',
          codex: {
            runtime: 'native',
            commands: { posix: mockCodex, wsl: mockCodex, windows: mockCodex },
          },
        }),
      );

      const childEnv: Record<string, string | undefined> = {
        ...process.env,
        XDG_CONFIG_HOME: xdgDir,
      };
      delete childEnv.ANTIGRAVITY_CONVERSATION_ID;

      const cliClient = new Client(
        { name: 'agy-cli-text-only', version: '1.0.0' },
        { capabilities: {} },
      );
      const uiClient = new Client(
        { name: 'antigravity-ide-ui', version: '2.0.0' },
        {
          capabilities: {
            extensions: {
              'io.modelcontextprotocol/ui': {
                mimeTypes: ['text/html;profile=mcp-app'],
              },
            },
          } as never,
        },
      );

      try {
        await cliClient.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [
              stagedMcpEntry,
              '--driver',
              'codex',
              '--data-dir',
              dataDir,
              '--state-dir',
              stateDir,
            ],
            env: childEnv,
          }),
        );
        await uiClient.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [
              stagedMcpEntry,
              '--driver',
              'codex',
              '--data-dir',
              dataDir,
              '--state-dir',
              stateDir,
              '--shared',
            ],
            env: childEnv,
          }),
        );

        // 1. CLI client (`uiNegotiated=false`): UI tools hidden from `tools/list` AND rejected on `tools/call`!
        const cliTools = (await cliClient.listTools()).tools.map((t) => t.name);
        expect(cliTools).not.toContain('panel');
        expect(cliTools).not.toContain('view_transcript');
        expect(cliTools.some((n) => n.startsWith('app_'))).toBe(false);
        await expect(cliClient.callTool({ name: 'panel', arguments: {} })).rejects.toThrow(
          /Unknown tool|Method not found|-32601/i,
        );

        // 2. UI client (`uiNegotiated=true`): exposes `panel`, `view_transcript`, and `app_*`, plus CSP-clean resources!
        const uiToolsList = (await uiClient.listTools()).tools;
        const uiToolNames = uiToolsList.map((t) => t.name);
        expect(uiToolNames).toContain('panel');
        expect(uiToolNames).toContain('view_transcript');
        expect(uiToolNames).toContain('app_read_transcript');
        expect(uiToolNames).toContain('app_set_global_preferences');

        const cardRes = await uiClient.readResource({ uri: 'ui://codex/card.html' });
        const cardHtml = (cardRes.contents[0] as { text: string; mimeType?: string }).text;
        expect((cardRes.contents[0] as { mimeType?: string }).mimeType).toBe(
          'text/html;profile=mcp-app',
        );
        expect(Buffer.byteLength(cardHtml, 'utf8')).toBeLessThanOrEqual(48 * 1024);
        expect(cardHtml).not.toMatch(/<(?:script|link|img|iframe)\b[^>]*\b(?:src|href)=["']https?:/i);
        expect(cardHtml).not.toMatch(/\bfetch\s*\(|\bnew\s+WebSocket\s*\(/);
        expect(cardHtml).not.toContain('eval(');
        expect(cardHtml).not.toContain('new Function');

        const panelRes = await uiClient.readResource({ uri: 'ui://codex/panel.html' });
        const panelHtml = (panelRes.contents[0] as { text: string; mimeType?: string }).text;
        expect((panelRes.contents[0] as { mimeType?: string }).mimeType).toBe(
          'text/html;profile=mcp-app',
        );
        expect(Buffer.byteLength(panelHtml, 'utf8')).toBeLessThanOrEqual(96 * 1024);
        expect(panelHtml).not.toMatch(/<(?:script|link|img|iframe)\b[^>]*\b(?:src|href)=["']https?:/i);
        expect(panelHtml).not.toMatch(/\bfetch\s*\(|\bnew\s+WebSocket\s*\(/);
        expect(panelHtml).not.toContain('eval(');
        expect(panelHtml).not.toContain('new Function');

        // 3. `run` in UI mode emits `< 2 KiB` `structuredContent` bootstrap with `transcriptFileUri` and zero child thought leak!
        const metaConvA = {
          'antigravity.google/root_conversation_id': 'conv-ui-A',
          'antigravity.google/conversation_id': 'conv-ui-A',
        };
        const metaConvB = {
          'antigravity.google/root_conversation_id': 'conv-ui-B',
          'antigravity.google/conversation_id': 'conv-ui-B',
        };

        const runUi = await uiClient.callTool({
          name: 'run',
          arguments: { prompt: 'DO_WORK', name: 'codex-1', cwd: wsDir },
          _meta: metaConvA,
        });
        expect(runUi.structuredContent).toBeDefined();
        const scBytes = Buffer.byteLength(JSON.stringify(runUi.structuredContent), 'utf8');
        expect(scBytes).toBeLessThan(2_048);
        const sc = runUi.structuredContent as Record<string, unknown>;
        expect(sc.name).toBe('codex-1');
        expect(String(sc.transcriptFileUri)).toContain('.codex-subagent');
        const runText = (runUi.content as Array<{ text: string }>)[0]!.text;
        expect(runText).toContain('FINAL_CLEAN_SUMMARY');
        expect(runText).not.toContain('HIDDEN_CHILD_THOUGHT');

        // 4. Unscoped `panel` / `app_get_global_state` (no `_meta`, sidebar launch) returns `GlobalPanelSnapshot` with ZERO sessions,
        //    and `app_probe_catalog` through the staged `daemon-main.js` lazy driver wrapper discovers `gpt-5.4`!
        const globalSnapRes = await uiClient.callTool({
          name: 'panel',
          arguments: {},
        });
        const globalSnap = globalSnapRes.structuredContent as Record<string, unknown>;
        expect(globalSnap.scopeMode).toBe('global');
        expect('sessions' in globalSnap).toBe(false);

        const probedRes = await uiClient.callTool({
          name: 'app_probe_catalog',
          arguments: { targetId: 'codex', force: true },
        });
        expect(probedRes.isError).toBeFalsy();
        const probedCatalog = probedRes.structuredContent as {
          origin: string;
          models: Array<{ id: string }>;
        };
        expect(probedCatalog.origin).toBe('probed');
        expect(probedCatalog.models.map((m) => m.id)).toEqual(['gpt-5.4']);

        // Conversation-scoped `app_get_conversation_state` (`_meta: metaConvA`) includes `conv-ui-A`'s session, whereas `metaConvB` sees `[]`!
        const convASnapRes = await uiClient.callTool({
          name: 'app_get_conversation_state',
          arguments: { cwd: wsDir },
          _meta: metaConvA,
        });
        const convASnap = convASnapRes.structuredContent as {
          scopeMode: string;
          sessions: Array<{ sessionId: string }>;
          configRevision: string;
        };
        expect(convASnap.scopeMode).toBe('conversation');
        expect(convASnap.sessions.map((s) => s.sessionId)).toContain(String(sc.sessionId));

        const convBSnapRes = await uiClient.callTool({
          name: 'app_get_conversation_state',
          arguments: { cwd: wsDir },
          _meta: metaConvB,
        });
        const convBSnap = convBSnapRes.structuredContent as { sessions: unknown[] };
        expect(convBSnap.sessions).toEqual([]);

        // 5. `app_read_transcript` returns full `HIDDEN_CHILD_THOUGHT` to authorized UI (`metaConvA`) and rejects `metaConvB`!
        const trARes = await uiClient.callTool({
          name: 'app_read_transcript',
          arguments: { sessionId: String(sc.sessionId) },
          _meta: metaConvA,
        });
        expect(JSON.stringify(trARes.structuredContent)).toContain('HIDDEN_CHILD_THOUGHT');

        const trBRes = await uiClient.callTool({
          name: 'app_read_transcript',
          arguments: { sessionId: String(sc.sessionId) },
          _meta: metaConvB,
        });
        expect(trBRes.isError).toBe(true);

        // 6. `app_set_global_preferences` enforces CAS `expectedRevision` AND requires `confirmWidenCeiling: true` when raising `maxPermissionTier`!
        const unconfirmedWiden = await uiClient.callTool({
          name: 'app_set_global_preferences',
          arguments: {
            expectedRevision: convASnap.configRevision,
            patch: {
              maxPermissionTier: 'full-access',
              defaultPermissionTier: 'full-access',
            },
          },
        });
        expect(unconfirmedWiden.isError).toBe(true);
        expect((unconfirmedWiden.content as Array<{ text: string }>)[0]!.text).toContain(
          'confirmWidenCeiling',
        );

        const savedPrefs = await uiClient.callTool({
          name: 'app_set_global_preferences',
          arguments: {
            expectedRevision: convASnap.configRevision,
            patch: {
              maxPermissionTier: 'full-access',
              confirmWidenCeiling: true,
              defaultPermissionTier: 'full-access',
              codex: { defaultModel: 'gpt-5.4', defaultEffort: 'high' },
            },
          },
        });
        expect(savedPrefs.isError).toBeFalsy();
        const savedSnap = savedPrefs.structuredContent as {
          defaultPermissionTier: string;
          maxPermissionTier: string;
        };
        expect(savedSnap.defaultPermissionTier).toBe('full-access');
        expect(savedSnap.maxPermissionTier).toBe('full-access');

        const listedPoll = await uiClient.callTool({
          name: 'app_list_conversation_sessions',
          arguments: { includeClosed: true },
          _meta: metaConvA,
        });
        expect(listedPoll.isError).toBeFalsy();
        expect(
          ((listedPoll.structuredContent as { sessions: Array<{ sessionId: string }> }).sessions ??
            []).map((s) => s.sessionId),
        ).toContain(String(sc.sessionId));
        const staleSave = await uiClient.callTool({
          name: 'app_set_global_preferences',
          arguments: {
            expectedRevision: convASnap.configRevision, // now stale!
            patch: { defaultPermissionTier: 'workspace-write' },
          },
        });
        expect(staleSave.isError).toBe(true);
        expect((staleSave.content as Array<{ text: string }>)[0]!.text).toMatch(
          /CONFIG_REVISION_CONFLICT|modified concurrently/i,
        );
      } finally {
        await cliClient.close().catch(() => {});
        await uiClient.close().catch(() => {});
        const cleanupClient = new DaemonClient({
          daemonEntryScript: stagedDaemonMain,
          customStateDir: stateDir,
          autoStart: false,
        });
        await cleanupClient.shutdownDaemon(true);
      }
    },
    60_000,
  );
});

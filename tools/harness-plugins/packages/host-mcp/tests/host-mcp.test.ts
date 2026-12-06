import { execFile, execFileSync, spawn } from 'node:child_process';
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
import { DaemonClient, resolveDaemonPaths } from '@hagency/subagent-core';
import {
  appendRollingLog,
  buildToolDefinitions,
  createAndStartMcpServer,
  formatPeekText,
  formatSnapshotText,
  formatTargetsText,
  renderPendingRequestBlock,
  runWaitCli,
  UI_GATED_TOOL_NAMES,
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
          name: 'inspect',
          arguments: { action: 'sessions' },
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
        expect(existsSync(join(stateDir, 'daemon-v10.sock'))).toBe(false);

        // Conversely, a dedicated transport (without `--shared`) allows mixing `_meta` and un-annotated calls!
        const dedWithMeta = await dedicatedClient.callTool({
          name: 'inspect',
          arguments: { action: 'sessions' },
          _meta: metaConv1,
        });
        expect(dedWithMeta.isError).toBeFalsy();
        const dedWithoutMetaAfter = await dedicatedClient.callTool({
          name: 'inspect',
          arguments: { action: 'sessions' },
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
        expect(r1Parsed.status).toBe('settled');
        expect(r1Parsed.stopReason).toBe('completed');
        expect(r1Parsed.sessionId).toBeDefined();
        expect(r1Parsed.nativeSessionId).toBeDefined();
        expect(r1Parsed.text).toContain('"type":"workspaceWrite"');

        // Verify per-call ownership isolation on the SAME `sharedClient` transport + `label` in `inspect(action="sessions")`!
        const listConv1 = await sharedClient.callTool({
          name: 'inspect',
          arguments: { action: 'sessions' },
          _meta: metaConv1,
        });
        const listConv1Text = parseMcpText(listConv1).text;
        expect(listConv1Text).toContain(r1Parsed.sessionId!);
        expect(listConv1Text).toContain('Auth Audit Thread');
        expect(listConv1Text).toContain('canSend=true');

        const listConv2Empty = await sharedClient.callTool({
          name: 'inspect',
          arguments: { action: 'sessions' },
          _meta: metaConv2,
        });
        expect(parseMcpText(listConv2Empty).text).toBe(
          'No sessions found for this conversation.',
        );

        // `conv-live-2` on the SAME transport CANNOT inspect or cancel `conv-live-1`'s session!
        const crossConvPeek = await sharedClient.callTool({
          name: 'inspect',
          arguments: { action: 'output', sessionId: r1Parsed.sessionId! },
          _meta: metaConv2,
        });
        expect(crossConvPeek.isError).toBe(true);
        expect(parseMcpText(crossConvPeek).text).toContain(
          'belongs to a different host conversation',
        );

        // P2 #17: Once a shared multiplexed transport has observed explicit `_meta` conversations,
        // omitting `_meta` MUST fail closed rather than collapsing multiple un-tagged callers onto one fallback ID!
        const listNoMeta = await sharedClient.callTool({
          name: 'inspect',
          arguments: { action: 'sessions' },
        });
        expect(listNoMeta.isError).toBe(true);
        expect(parseMcpText(listNoMeta).text).toContain(
          'Missing conversation identity in MCP _meta on a shared multiplexed transport',
        );

        // Cross-driver isolation: `agy-subagent-acp` (even with SAME `_meta` conversation!) MUST NOT cancel Codex session!
        const crossDriverClose = await clientAcp.callTool({
          name: 'cancel',
          arguments: { sessionId: r1Parsed.sessionId! },
          _meta: metaConv1,
        });
        expect(crossDriverClose.isError).toBe(true);
        expect(parseMcpText(crossDriverClose).text).toContain('belongs to driver "codex"');

        // 2. Start Session 2 (`conv-live-2`) with identical `cwd` and identical `label` ('Auth Audit Thread') on a slow turn via the SAME `sharedClient` transport!
        const r2Running = await sharedClient.callTool({
          name: 'run',
          arguments: {
            prompt: 'SLOW_WORK',
            cwd: wsDir,
            label: 'Auth Audit Thread',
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

        // 3. Send follow-up to Session 1 (`conv-live-1`) downgraded to `read-only` on a slow turn (`waitMs: 50`)
        const r1Resumed = await sharedClient.callTool({
          name: 'send',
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
        expect(s2Parsed.status).toBe('settled');
        expect(s2Parsed.stopReason).toBe('completed');
        expect(s2Parsed.text).toContain('"type":"readOnly"');

        // 5. Cancel Session 1 (`scope: "session"`) and verify its native child PID exited AND closed summary keeps identity!
        const childPid = Number(
          readFileSync(join(pidDir, `${r1Parsed.nativeSessionId!}.pid`), 'utf8').trim(),
        );
        expect(childPid).toBeGreaterThan(0);

        const closeRes = await sharedClient.callTool({
          name: 'cancel',
          arguments: { sessionId: r1Parsed.sessionId! },
          _meta: metaConv1,
        });
        expect(parseMcpText(closeRes).text).toContain('state=closed');

        const closedListRes = await sharedClient.callTool({
          name: 'inspect',
          arguments: { action: 'sessions', includeClosed: true },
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
        expect(parseMcpText(wBCompleted).status).toBe('settled');
        expect(parseMcpText(wBCompleted).stopReason).toBe('completed');
        await sharedClient.callTool({
          name: 'cancel',
          arguments: { sessionId: wAParsed.sessionId! },
          _meta: metaWorkerA,
        });
        await sharedClient.callTool({
          name: 'cancel',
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
        expect(afterCancelParsed.status).toBe('settled');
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
    expect(peekText).toContain(
      'inspect(action="output", sessionId="s-1", turnId="turn-2", offset=6, limit=200000)',
    );
    expect(peekText).toContain('REQUEST DETAILS PAGE [0..15 of 64, hasMore=true]');
    expect(peekText).toContain('inspect(action="request", sessionId="s-1"');

    // Verify ZERO retired tool names (`list_targets`, `list_sessions`, `peek`, `resume`, `interrupt`, `call close`) leak in formatted outputs!
    const settledSnapText = formatSnapshotText({
      status: 'settled',
      stopReason: 'completed',
      autoDeniedCount: 2,
      turnId: 'turn-2',
      cursor: 5,
      output: 'All checks passed.',
      outputTruncated: true,
      outputTotalChars: 100,
      outputReturnedChars: 18,
      session: {
        sessionId: 's-1',
        name: 'acp-1',
        driver: 'acp',
        targetId: 'dsh',
        state: 'idle',
        canSend: true,
        permissionTier: 'read-only',
        cwd: dir,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        turnCount: 2,
        latestSeq: 5,
        pendingRequestCount: 0,
        capabilities: { steer: true, resume: true },
      },
    });
    expect(settledSnapText).toContain('autoDeniedRequests: 2');
    for (const rendered of [peekText, settledSnapText, renderedReq]) {
      expect(rendered).not.toMatch(/\b(?:list_targets|list_sessions|peek|resume|interrupt)\b/);
      expect(rendered).not.toContain('call `close`');
    }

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
      expect(s1.status).toBe('settled');
      // Ephemeral (`keepOpen: false` default) idle session is automatically reclaimed on capacity pressure!
      const s2Pinned = await xdgClient.run({
        driver: 'codex',
        prompt: 'TWO_PINNED',
        keepOpen: true,
        cwd: dir,
        callerOwnerId: 'xdg-owner',
      });
      expect(s2Pinned.status).toBe('settled');
      // Explicitly retained (`keepOpen: true`) session is NOT evicted and enforces `maxActiveSessions: 1`!
      await expect(
        xdgClient.run({
          driver: 'codex',
          prompt: 'THREE_OVER_CAP',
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
      const dataDir = join(dir, 'antigravity', 'plugin_data', 'agy-subagent-codex');
      const xdgDir = join(dir, 'xdg');
      const wsDir = join(dir, 'workspace');
      const extraAllowedDir = join(dir, 'extra-allowed');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(xdgDir, 'hagency'), { recursive: true });
      mkdirSync(wsDir, { recursive: true });
      mkdirSync(extraAllowedDir, { recursive: true });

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

        // 1. CLI client (`uiNegotiated=false`): exact 7 orthogonal tools exposed, bounded schema bytes, UI tools hidden & rejected!
        const cliToolsRaw = (await cliClient.listTools()).tools;
        const cliTools = cliToolsRaw.map((t) => t.name);
        expect(cliTools).toEqual(['run', 'send', 'steer', 'wait', 'respond', 'inspect', 'cancel']);
        const cliToolsBytes = Buffer.byteLength(JSON.stringify(cliToolsRaw), 'utf8');
        expect(cliToolsBytes).toBeLessThan(12 * 1024);
        expect(cliTools).not.toContain('panel');
        expect(cliTools).not.toContain('view_transcript');
        expect(cliTools.some((n) => n.startsWith('app_'))).toBe(false);
        await expect(cliClient.callTool({ name: 'panel', arguments: {} })).rejects.toThrow(
          /Unknown tool|Method not found|-32601/i,
        );

        // `inspect` without `action` fails explicitly
        const missingInspectAction = await cliClient.callTool({
          name: 'inspect',
          arguments: {},
        });
        expect(missingInspectAction.isError).toBe(true);
        expect(parseMcpText(missingInspectAction).text).toContain('Invalid action');

        // 2. UI client (`uiNegotiated=true`): exposes `7+1` model tools + `view_transcript` + `app_*`, attaches `card.html` ONLY to `run`/`send` (never `steer`/`wait`/`respond`/`inspect`/`cancel`), and serves CSP-clean resources!
        const uiToolsList = (await uiClient.listTools()).tools;
        const uiToolNames = uiToolsList.map((t) => t.name);
        expect(uiToolNames).toContain('panel');
        expect(uiToolNames).toContain('view_transcript');
        expect(uiToolNames).toContain('app_focus_transcript');
        expect(uiToolNames).toContain('app_read_transcript');
        expect(uiToolNames).toContain('app_set_global_preferences');
        for (const retired of ['list_targets', 'list_sessions', 'resume', 'peek', 'interrupt', 'close']) {
          expect(uiToolNames).not.toContain(retired);
        }
        expect(
          (uiToolsList.find((t) => t.name === 'run')?._meta as { ui?: { resourceUri?: string } })
            ?.ui?.resourceUri,
        ).toBe('ui://codex/card.html');
        expect(
          (uiToolsList.find((t) => t.name === 'send')?._meta as { ui?: { resourceUri?: string } })
            ?.ui?.resourceUri,
        ).toBe('ui://codex/card.html');
        for (const noCardTool of ['steer', 'wait', 'respond', 'inspect', 'cancel']) {
          expect(uiToolsList.find((t) => t.name === noCardTool)?._meta).toBeUndefined();
        }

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

        // 3. `run` in UI mode supports `promptFile` (inside brain artifacts or workspace), emits `< 2 KiB` `structuredContent` bootstrap with `completedAt` & `transcriptFileUri`, and leaks zero child thoughts!
        const metaConvA = {
          'antigravity.google/root_conversation_id': 'conv-ui-A',
          'antigravity.google/conversation_id': 'worker-sub-A',
        };
        const metaWorkerOnlyA = {
          'antigravity.google/conversation_id': 'worker-sub-A',
        };
        const metaConvB = {
          'antigravity.google/root_conversation_id': 'conv-ui-B',
          'antigravity.google/conversation_id': 'conv-ui-B',
        };
        const brainArtifactDir = join(dir, 'antigravity', 'brain', 'conv-ui-A');
        mkdirSync(brainArtifactDir, { recursive: true });
        const planArtifactFile = join(brainArtifactDir, 'implementation_plan.md');
        writeFileSync(planArtifactFile, '# Approved Plan\nRefactor config nodes cleanly.\n');

        const outsideSecretFile = join(dir, 'outside-secret.txt');
        writeFileSync(outsideSecretFile, 'TOP_SECRET');
        const rejectedPromptFile = await uiClient.callTool({
          name: 'run',
          arguments: { promptFile: outsideSecretFile, cwd: wsDir },
          _meta: metaConvA,
        });
        expect(rejectedPromptFile.isError).toBe(true);

        // Spoofed `/antigravity/brain/` substring outside canonical `<appDataDir>/brain` MUST also be rejected!
        const spoofedBrainDir = join(dir, 'evil-prefix', 'antigravity', 'brain', 'conv-ui-A');
        mkdirSync(spoofedBrainDir, { recursive: true });
        const spoofedBrainFile = join(spoofedBrainDir, 'spoof.md');
        writeFileSync(spoofedBrainFile, 'SPOOFED_SECRET');
        const rejectedSpoofBrain = await uiClient.callTool({
          name: 'run',
          arguments: { promptFile: spoofedBrainFile, cwd: wsDir },
          _meta: metaConvA,
        });
        expect(rejectedSpoofBrain.isError).toBe(true);

        const runUi = await uiClient.callTool({
          name: 'run',
          arguments: {
            prompt: 'Execute plan',
            promptFile: planArtifactFile,
            name: 'codex-1',
            cwd: wsDir,
            additionalDirectories: [extraAllowedDir],
          },
          _meta: metaConvA,
        });
        expect(runUi.isError).toBeFalsy();
        expect(runUi.structuredContent).toBeDefined();
        const scBytes = Buffer.byteLength(JSON.stringify(runUi.structuredContent), 'utf8');
        expect(scBytes).toBeLessThan(2_048);
        const sc = runUi.structuredContent as Record<string, unknown>;
        expect(sc.name).toBe('codex-1');
        expect(typeof sc.completedAt).toBe('number');
        expect(sc.stopReason).toBe('completed');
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

        // 5. `app_read_transcript` returns full `HIDDEN_CHILD_THOUGHT` to root owner (`metaConvA`), subagent worker (`metaWorkerOnlyA`), and unscoped exact UUID (`fileView`), while rejecting `metaConvB` and unscoped short aliases!
        const trARes = await uiClient.callTool({
          name: 'app_read_transcript',
          arguments: { sessionId: String(sc.sessionId) },
          _meta: metaConvA,
        });
        expect(JSON.stringify(trARes.structuredContent)).toContain('HIDDEN_CHILD_THOUGHT');
        // `metaConvA` had `conversation_id !== root_conversation_id` (`worker-sub-A` !== `conv-ui-A`) -> `origin: 'worker'`!
        expect(
          (trARes.structuredContent as { turns: Array<{ origin?: string }> }).turns[0]?.origin,
        ).toBe('worker');

        // Main Agent call (`metaConvB`: `conversation_id === root_conversation_id`) -> `origin: 'parent'`!
        const runParentUi = await uiClient.callTool({
          name: 'run',
          arguments: { prompt: 'MAIN_AGENT_DIRECT', cwd: wsDir, name: 'codex-parent' },
          _meta: metaConvB,
        });
        const parentSc = runParentUi.structuredContent as Record<string, unknown>;
        const trParentBRes = await uiClient.callTool({
          name: 'app_read_transcript',
          arguments: { sessionId: String(parentSc.sessionId) },
          _meta: metaConvB,
        });
        expect(
          (trParentBRes.structuredContent as { turns: Array<{ origin?: string }> }).turns[0]?.origin,
        ).toBe('parent');

        const trWorkerRes = await uiClient.callTool({
          name: 'app_read_transcript',
          arguments: { sessionId: String(sc.sessionId) },
          _meta: metaWorkerOnlyA,
        });
        expect(trWorkerRes.isError).toBeFalsy();
        expect(JSON.stringify(trWorkerRes.structuredContent)).toContain('HIDDEN_CHILD_THOUGHT');

        // Capability-gated `viewToken` allows `_meta`-less card/fileView reads, while bare UUID without `viewToken` fails!
        expect(typeof sc.viewToken).toBe('string');
        const trBareUuidRes = await uiClient.callTool({
          name: 'app_read_transcript',
          arguments: { sessionId: String(sc.sessionId) },
        });
        expect(trBareUuidRes.isError).toBe(true);

        const trUnscopedTokenRes = await uiClient.callTool({
          name: 'app_read_transcript',
          arguments: { sessionId: String(sc.sessionId), viewToken: String(sc.viewToken) },
        });
        expect(trUnscopedTokenRes.isError).toBeFalsy();
        expect(JSON.stringify(trUnscopedTokenRes.structuredContent)).toContain(
          'HIDDEN_CHILD_THOUGHT',
        );

        const trUnscopedAliasRes = await uiClient.callTool({
          name: 'app_read_transcript',
          arguments: { sessionId: 'codex-1' },
        });
        expect(trUnscopedAliasRes.isError).toBe(true);

        const trBRes = await uiClient.callTool({
          name: 'app_read_transcript',
          arguments: { sessionId: String(sc.sessionId), viewToken: String(sc.viewToken) },
          _meta: metaConvB,
        });
        expect(trBRes.isError).toBe(true);

        // `view_transcript` on `.codex-subagent` file URI resolves `sessionId` + `viewToken` without `_meta`,
        // while unscoped empty `{}` returns zero sessions and `app_focus_transcript` requires `_meta`!
        const fileViewRes = await uiClient.callTool({
          name: 'view_transcript',
          arguments: { uri: String(sc.transcriptFileUri) },
        });
        expect(fileViewRes.isError).toBeFalsy();
        const fileViewSc = fileViewRes.structuredContent as Record<string, unknown>;
        expect(fileViewSc.sessionId).toBe(String(sc.sessionId));
        expect(fileViewSc.viewToken).toBe(String(sc.viewToken));

        // Opaque `antigravity-file:` URIs are never scanned for embedded UUIDs without a readable routing stub
        const opaqueSchemeView = await uiClient.callTool({
          name: 'view_transcript',
          arguments: {
            uri: `antigravity-file://opaque/session-${String(sc.sessionId)}.codex-subagent`,
          },
        });
        expect(opaqueSchemeView.isError).toBeFalsy();
        const opaqueSc = opaqueSchemeView.structuredContent as Record<string, unknown>;
        expect(opaqueSc.sessionId).toBeUndefined();
        expect(opaqueSc.uri).toContain('antigravity-file://opaque/');

        const unscopedFocusRes = await uiClient.callTool({
          name: 'app_focus_transcript',
          arguments: { sessionId: String(sc.sessionId) },
        });
        expect(unscopedFocusRes.isError).toBe(true);

        const unscopedEmptyView = await uiClient.callTool({
          name: 'view_transcript',
          arguments: {},
        });
        expect(unscopedEmptyView.isError).toBeFalsy();
        expect(
          (unscopedEmptyView.structuredContent as { recentSessions: unknown[]; sessionId?: string })
            .recentSessions,
        ).toEqual([]);
        expect(
          (unscopedEmptyView.structuredContent as { sessionId?: string }).sessionId,
        ).toBeUndefined();

        const focusRes = await uiClient.callTool({
          name: 'app_focus_transcript',
          arguments: { sessionId: String(sc.sessionId) },
          _meta: metaConvA,
        });
        expect(focusRes.isError).toBeFalsy();
        const scopedEmptyViewRes = await uiClient.callTool({
          name: 'view_transcript',
          arguments: {},
          _meta: metaConvA,
        });
        expect(scopedEmptyViewRes.isError).toBeFalsy();
        const viewSc = scopedEmptyViewRes.structuredContent as Record<string, unknown>;
        expect(viewSc.mode).toBe('transcript');
        expect(viewSc.driver).toBe('codex');
        expect(viewSc.sessionId).toBe(String(sc.sessionId));

        // `send(promptFile)` honors session `additionalDirectories` via `resolvePromptRoots`!
        const extraPromptPath = join(extraAllowedDir, 'followup.md');
        writeFileSync(extraPromptPath, 'Follow-up instructions from extraAllowedDir.\n');
        const sendFromExtraDir = await uiClient.callTool({
          name: 'send',
          arguments: { sessionId: 'codex-1', promptFile: extraPromptPath },
          _meta: metaConvA,
        });
        expect(sendFromExtraDir.isError).toBeFalsy();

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

        const compactWait = formatSnapshotText(
          {
            status: 'running',
            turnId: 'turn-1',
            cursor: 3,
            session: {
              sessionId: String(sc.sessionId),
              driver: 'codex',
              targetId: 'codex',
              nativeSessionId: 'thr-ui-1',
              resolvedRuntime: 'wsl',
              cwd: wsDir,
              permissionTier: 'workspace-write',
              state: 'running',
              capabilities: { steer: true, resume: true },
              turnCount: 1,
              latestSeq: 3,
              pendingRequestCount: 0,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          },
          { compactRunning: true },
        );
        expect(compactWait.split('\n')).toHaveLength(3);
        expect(compactWait).not.toContain('Turn is actively running');

        const closedUiRes = await uiClient.callTool({
          name: 'cancel',
          arguments: { sessionId: String(sc.sessionId) },
          _meta: metaConvA,
        });
        expect((closedUiRes.content as Array<{ text: string }>)[0]!.text).toContain(
          'transcriptFileUri=file://',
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

  it('emits monotonic _meta.progressToken heartbeats while blocked and stops immediately on notifications/cancelled or response settlement', async () => {
    const { PassThrough } = await import('node:stream');
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();

    let unblockWait!: () => void;
    let settled = false;

    const fakeDaemonClient = {
      disconnect() {},
      async wait() {
        await new Promise<void>((r) => {
          unblockWait = r;
        });
        settled = true;
        return {
          status: 'settled' as const,
          stopReason: 'completed' as const,
          turnId: 'turn-1',
          cursor: 2,
          output: 'done',
          session: {
            sessionId: 'sess-hb',
            driver: 'acp',
            targetId: 'opencode',
            cwd: '/tmp',
            permissionTier: 'read-only' as const,
            state: 'idle' as const,
            canSend: true,
            capabilities: { steer: true, resume: true },
            turnCount: 1,
            latestSeq: 2,
            pendingRequestCount: 0,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        };
      },
    } as unknown as DaemonClient;

    const runningServer = await createAndStartMcpServer({
      driver: 'acp',
      daemonClient: fakeDaemonClient,
      stdin: clientToServer,
      stdout: serverToClient,
      progressHeartbeatIntervalMs: 25,
    });

    const frames: Array<Record<string, unknown>> = [];
    let rxBuf = '';
    serverToClient.on('data', (chunk) => {
      rxBuf += String(chunk);
      const parts = rxBuf.split('\n');
      rxBuf = parts.pop() ?? '';
      for (const line of parts) {
        if (line.trim()) frames.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const sendRpc = (obj: Record<string, unknown>) => {
      clientToServer.write(`${JSON.stringify(obj)}\n`);
    };

    try {
      sendRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'hb', version: '1' } },
      });
      await new Promise((r) => setTimeout(r, 20));

      // 1. Monotonic progress frames (`1, 2, ...`) during normal wait, ZERO frames after response settles!
      sendRpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'wait',
          arguments: { sessionId: 'sess-hb', waitMs: 5_000 },
          _meta: { progressToken: 'tok-settle' },
        },
      });
      await new Promise((r) => setTimeout(r, 85));
      const settleProgressBefore = frames
        .filter(
          (f) =>
            f.method === 'notifications/progress' &&
            (f.params as { progressToken?: string })?.progressToken === 'tok-settle',
        )
        .map((f) => (f.params as { progress: number }).progress);
      expect(settleProgressBefore.length).toBeGreaterThanOrEqual(2);
      expect(settleProgressBefore).toEqual(settleProgressBefore.map((_, idx) => idx + 1));

      unblockWait();
      await new Promise((r) => setTimeout(r, 25));
      expect(settled).toBe(true);
      expect(frames.some((f) => f.id === 2)).toBe(true);
      const countAtSettle = frames.filter(
        (f) =>
          f.method === 'notifications/progress' &&
          (f.params as { progressToken?: string })?.progressToken === 'tok-settle',
      ).length;
      await new Promise((r) => setTimeout(r, 70));
      expect(
        frames.filter(
          (f) =>
            f.method === 'notifications/progress' &&
            (f.params as { progressToken?: string })?.progressToken === 'tok-settle',
        ).length,
      ).toBe(countAtSettle);

      // 2. Cancelled call stops emitting progress frames immediately upon `notifications/cancelled`!
      sendRpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'wait',
          arguments: { sessionId: 'sess-hb', waitMs: 5_000 },
          _meta: { progressToken: 'tok-cancel' },
        },
      });
      await new Promise((r) => setTimeout(r, 60));
      const cancelCountBefore = frames.filter(
        (f) =>
          f.method === 'notifications/progress' &&
          (f.params as { progressToken?: string })?.progressToken === 'tok-cancel',
      ).length;
      expect(cancelCountBefore).toBeGreaterThanOrEqual(1);

      sendRpc({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 3, reason: 'User cancelled' },
      });
      await new Promise((r) => setTimeout(r, 10));
      const countRightAfterCancel = frames.filter(
        (f) =>
          f.method === 'notifications/progress' &&
          (f.params as { progressToken?: string })?.progressToken === 'tok-cancel',
      ).length;
      await new Promise((r) => setTimeout(r, 75));
      expect(
        frames.filter(
          (f) =>
            f.method === 'notifications/progress' &&
            (f.params as { progressToken?: string })?.progressToken === 'tok-cancel',
        ).length,
      ).toBe(countRightAfterCancel);
      expect(frames.some((f) => f.id === 3)).toBe(false);
      unblockWait?.();

      // 3. Backpressure on `stdout` (`write() === false`) suppresses `notifications/progress` until `'drain'`!
      const origWrite = serverToClient.write.bind(serverToClient);
      let simulateBackpressure = true;
      serverToClient.write = ((chunk: unknown, ...rest: unknown[]) => {
        const ok = (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
        return simulateBackpressure ? false : ok;
      }) as typeof serverToClient.write;

      sendRpc({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'wait',
          arguments: { sessionId: 'sess-hb', waitMs: 5_000 },
          _meta: { progressToken: 'tok-bp' },
        },
      });
      await new Promise((r) => setTimeout(r, 95));
      const bpProgressWhileClogged = frames.filter(
        (f) =>
          f.method === 'notifications/progress' &&
          (f.params as { progressToken?: string })?.progressToken === 'tok-bp',
      );
      // At most 1 initial heartbeat triggers `write() === false`; subsequent ticks are suppressed until `'drain'`!
      expect(bpProgressWhileClogged.length).toBeLessThanOrEqual(1);

      simulateBackpressure = false;
      serverToClient.emit('drain');
      await new Promise((r) => setTimeout(r, 70));
      const bpProgressAfterDrain = frames.filter(
        (f) =>
          f.method === 'notifications/progress' &&
          (f.params as { progressToken?: string })?.progressToken === 'tok-bp',
      );
      expect(bpProgressAfterDrain.length).toBeGreaterThan(bpProgressWhileClogged.length);
      unblockWait?.();
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      runningServer.close();
      clientToServer.end();
      serverToClient.end();
    }
  });

  it('adapts runWaitCli wakeup between inline short output (<= 6 KiB) and paged wait-outputs spill (> 6 KiB) when unretained', async () => {
    const targetUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const validToken = '0123456789abcdef0123456789abcdef';
    const dataDir = makeTempDir('wait-cli-data-');
    const emptyStateDir = makeTempDir('wait-cli-empty-state-');

    let waitCalls = 0;
    const shortMockClient = {
      wait: async (sid: string, _waitMs?: number, _afterSeq?: number, opts?: Record<string, unknown>) => {
        waitCalls += 1;
        expect(sid).toBe(targetUuid);
        expect(opts?.origin).toBe('mcp');
        expect(opts?.waitToken).toBe(validToken);
        if (waitCalls < 3) {
          return {
            status: 'running',
            cursor: waitCalls * 5,
            turnId: 'turn-1',
            session: {
              sessionId: targetUuid,
              driver: 'acp',
              targetId: 'opencode',
              state: 'running',
              canSend: false,
              permissionTier: 'workspace-write',
              resolvedRuntime: 'windows',
              createdAt: 1000,
              updatedAt: 2000,
              turnCount: 1,
              latestSeq: waitCalls * 5,
              pendingRequestCount: 0,
              capabilities: { steer: true, resume: true },
            },
          };
        }
        return {
          status: 'settled',
          stopReason: 'completed',
          cursor: 20,
          turnId: 'turn-1',
          output: 'Background task settled cleanly.',
          session: {
            sessionId: targetUuid,
            driver: 'acp',
            targetId: 'opencode',
            state: 'idle',
            canSend: true,
            permissionTier: 'workspace-write',
            resolvedRuntime: 'windows',
            createdAt: 1000,
            updatedAt: 3000,
            turnCount: 1,
            latestSeq: 20,
            pendingRequestCount: 0,
            capabilities: { steer: false, resume: true },
          },
        };
      },
      disconnect: () => {},
    } as unknown as DaemonClient;

    let shortPrinted = '';
    const shortSnap = await runWaitCli(
      [
        '--driver',
        'acp',
        '--session',
        targetUuid,
        '--wait-token',
        validToken,
        '--state-dir',
        emptyStateDir,
        '--data-dir',
        dataDir,
        '--timeout-ms',
        '5000',
      ],
      {
        daemonClient: shortMockClient,
        sliceWaitMs: 60,
        writeStdout: (txt) => {
          shortPrinted += txt;
        },
      },
    );
    expect(waitCalls).toBe(3);
    expect(shortSnap.status).toBe('settled');
    expect(shortPrinted).toContain('status: settled');
    expect(shortPrinted).toContain('Background task settled cleanly.');
    expect(shortPrinted).not.toContain('outputFile:');

    const fullLongAnswer = `${'HEADER_START\n'}${'X'.repeat(16_000)}${'\nPAGE_TWO_TAIL_END'}`;
    const firstChunk = fullLongAnswer.slice(0, 10_000);
    let peekCalls = 0;
    const longMockClient = {
      wait: async () => ({
        status: 'settled' as const,
        stopReason: 'completed' as const,
        cursor: 42,
        turnId: 'turn-2',
        output: firstChunk,
        outputTruncated: true,
        outputTotalChars: fullLongAnswer.length,
        session: {
          sessionId: targetUuid,
          driver: 'acp',
          targetId: 'opencode',
          state: 'idle' as const,
          canSend: true,
          permissionTier: 'workspace-write' as const,
          createdAt: 1000,
          updatedAt: 4000,
          turnCount: 2,
          latestSeq: 42,
          pendingRequestCount: 0,
          capabilities: { steer: false, resume: true },
        },
      }),
      peek: async (
        _sid: string,
        _afterSeq?: number,
        _maxEvents?: number,
        params?: {
          outputOffset?: number;
          outputLimit?: number;
          origin?: string;
          waitToken?: string;
        },
      ) => {
        peekCalls += 1;
        expect(params?.origin).toBe('mcp');
        expect(params?.waitToken).toBe(validToken);
        expect(params?.outputLimit).toBe(262_144);
        const offset = params?.outputOffset ?? 0;
        const slice = fullLongAnswer.slice(offset, offset + 5_000);
        const nextOffset = offset + slice.length;
        return {
          session: {
            sessionId: targetUuid,
            driver: 'acp',
            targetId: 'opencode',
            state: 'idle' as const,
            canSend: true,
            permissionTier: 'workspace-write' as const,
            createdAt: 1000,
            updatedAt: 4000,
            turnCount: 2,
            latestSeq: 42,
            pendingRequestCount: 0,
            capabilities: { steer: false, resume: true },
          },
          cursor: 42,
          outputSlice: slice,
          outputTotalChars: fullLongAnswer.length,
          outputHasMore: nextOffset < fullLongAnswer.length,
          ...(nextOffset < fullLongAnswer.length ? { nextOutputOffset: nextOffset } : {}),
        };
      },
      disconnect: () => {},
    } as unknown as DaemonClient;

    let longPrinted = '';
    await runWaitCli(
      [
        '--driver',
        'acp',
        '--session',
        targetUuid,
        '--wait-token',
        validToken,
        '--state-dir',
        emptyStateDir,
        '--data-dir',
        dataDir,
      ],
      {
        daemonClient: longMockClient,
        writeStdout: (txt) => {
          longPrinted += txt;
        },
      },
    );
    expect(peekCalls).toBe(2);
    expect(Buffer.byteLength(longPrinted, 'utf8')).toBeLessThan(600);
    expect(longPrinted).toContain('status: settled');
    expect(longPrinted).toContain('outputFile: ');
    expect(longPrinted).not.toContain('HEADER_START');

    const matchPath = longPrinted.match(/^outputFile:\s*(.+)$/m)?.[1]?.trim();
    expect(matchPath).toBeDefined();
    expect(matchPath!.startsWith(resolve(dataDir))).toBe(true);
    expect(readFileSync(matchPath!, 'utf8')).toBe(fullLongAnswer);
    if (process.platform !== 'win32') {
      expect(statSync(matchPath!).mode & 0o777).toBe(0o600);
    }
  });

  it('enforces strict CLI flag validation, absolute --output-file checks, and status-only observer mode in runWaitCli', async () => {
    const targetUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

    // Mistyped flag (`--waittoken`) is rejected immediately rather than silently downgrading to observer mode!
    await expect(
      runWaitCli(['--driver', 'acp', '--session', targetUuid, '--waittoken', 'abc']),
    ).rejects.toThrow(/Unknown option/i);

    // Relative `--output-file` is rejected
    await expect(
      runWaitCli(['--driver', 'acp', '--session', targetUuid, '--output-file', 'relative/out.txt']),
    ).rejects.toThrow(/absolute file path/i);

    let observerOriginSeen: string | undefined;
    let observedSliceMs = 0;
    const obsClient = {
      wait: async (_sid: string, wMs?: number, _seq?: number, opts?: Record<string, unknown>) => {
        observerOriginSeen = String(opts?.origin);
        observedSliceMs = wMs ?? 0;
        await new Promise((r) => setTimeout(r, 30));
        return {
          status: 'running' as const,
          cursor: 1,
          turnId: 'turn-1',
          session: {
            sessionId: targetUuid,
            driver: 'acp',
            targetId: 'opencode',
            state: 'running' as const,
            canSend: false,
            permissionTier: 'read-only' as const,
            createdAt: 1000,
            updatedAt: 1010,
            turnCount: 1,
            latestSeq: 1,
            pendingRequestCount: 0,
            capabilities: { steer: true, resume: true },
          },
        };
      },
      disconnect: () => {},
    } as unknown as DaemonClient;

    let obsPrinted = '';
    await runWaitCli(['--driver', 'acp', '--session', targetUuid, '--timeout-ms', '20'], {
      daemonClient: obsClient,
      sliceWaitMs: 60_000,
      writeStdout: (txt) => {
        obsPrinted += txt;
      },
    });
    expect(observerOriginSeen).toBe('observer');
    expect(observedSliceMs).toBeLessThanOrEqual(20);
    expect(obsPrinted).toContain('status: running');
  });

  it('reuses retained turn output.txt with zero copy in staged wait-entry.mjs and falls back to wait-outputs when retainTranscripts=false', async () => {
    const stagedDir = makeTempDir('staged-wait-bin-');
    const stateDir = join(stagedDir, 'state');
    const subDataDir = join(stagedDir, 'data');
    const wsRetain = join(stagedDir, 'ws-retain');
    const wsNoRetain = join(stagedDir, 'ws-no-retain');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(subDataDir, { recursive: true });
    mkdirSync(wsRetain, { recursive: true });
    mkdirSync(join(wsNoRetain, '.agents', 'config', 'hagency'), { recursive: true });
    writeFileSync(
      join(wsNoRetain, '.agents', 'config', 'hagency', 'harness-plugins.json'),
      JSON.stringify({ retainTranscripts: false }),
    );

    execFileSync(
      process.execPath,
      [join(workspaceRoot, 'scripts', 'stage-agy-plugins.mjs'), '--out-dir', stagedDir],
      { cwd: workspaceRoot, stdio: 'pipe' },
    );
    const stagedAcpWait = join(stagedDir, 'agy-subagent-acp', 'scripts', 'wait-entry.mjs');
    const stagedCodexWait = join(stagedDir, 'agy-subagent-codex', 'scripts', 'wait-entry.mjs');
    expect(existsSync(stagedAcpWait)).toBe(true);
    expect(existsSync(stagedCodexWait)).toBe(true);

    const { startDaemonServer } = await import('@hagency/subagent-core');
    const bigSubprocessAnswer = `SUBPROC_HEAD\n${'Z'.repeat(8_000)}\nSUBPROC_FOOT`;
    const srv = await startDaemonServer({
      customStateDir: stateDir,
      drivers: [
        {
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
          async openSession(spec) {
            return {
              nativeSessionId: 'sub-wait-1',
              resolvedRuntime: 'posix',
              capabilities: { steer: true, resume: true },
              effectivePermissionTier: spec.permissionTier,
              async startTurn() {
                await new Promise((r) => setTimeout(r, 35));
                return { stopReason: 'completed', finalText: bigSubprocessAnswer };
              },
              async steer() {},
              async interruptTurn() {},
              async close() {},
            };
          },
        },
      ],
    });
    try {
      // 1. Default `retainTranscripts: true`: points `outputFile:` directly at retained `transcripts-v10/.../output.txt` with zero duplicate `wait-outputs/` copy!
      const startedRetained = await srv.pool.run({
        driver: 'acp',
        prompt: 'GO_LONG_RETAINED',
        cwd: wsRetain,
        callerOwnerId: 'conv-wait-sub',
        waitMs: 0,
      });
      const retainedStdout = await new Promise<string>((resolveOut, rejectOut) => {
        execFile(
          process.execPath,
          [
            stagedAcpWait,
            '--session',
            startedRetained.session.sessionId,
            '--wait-token',
            startedRetained.waitToken!,
            '--state-dir',
            stateDir,
            '--data-dir',
            subDataDir,
            '--timeout-ms',
            '5000',
          ],
          { encoding: 'utf8' },
          (err, stdout) => {
            if (err) rejectOut(err);
            else resolveOut(stdout);
          },
        );
      });
      expect(retainedStdout).toContain('status: settled');
      expect(retainedStdout).not.toContain('SUBPROC_HEAD');
      const retainedOutPath = retainedStdout.match(/^outputFile:\s*(.+)$/m)?.[1]?.trim();
      expect(retainedOutPath).toBeDefined();
      expect(retainedOutPath!.startsWith(resolveDaemonPaths(stateDir).transcriptsDir)).toBe(true);
      expect(existsSync(join(subDataDir, 'wait-outputs'))).toBe(false);
      expect(readFileSync(retainedOutPath!, 'utf8')).toBe(bigSubprocessAnswer);

      // 2. `retainTranscripts: false`: falls back to `<subDataDir>/wait-outputs/`!
      const startedUnretained = await srv.pool.run({
        driver: 'acp',
        prompt: 'GO_LONG_UNRETAINED',
        cwd: wsNoRetain,
        callerOwnerId: 'conv-wait-sub',
        waitMs: 0,
      });
      const unretainedStdout = await new Promise<string>((resolveOut, rejectOut) => {
        execFile(
          process.execPath,
          [
            stagedAcpWait,
            '--session',
            startedUnretained.session.sessionId,
            '--wait-token',
            startedUnretained.waitToken!,
            '--state-dir',
            stateDir,
            '--data-dir',
            subDataDir,
            '--timeout-ms',
            '5000',
          ],
          { encoding: 'utf8' },
          (err, stdout) => {
            if (err) rejectOut(err);
            else resolveOut(stdout);
          },
        );
      });
      const fallbackSpillPath = unretainedStdout.match(/^outputFile:\s*(.+)$/m)?.[1]?.trim();
      expect(fallbackSpillPath).toBeDefined();
      expect(fallbackSpillPath!.startsWith(resolve(subDataDir))).toBe(true);
      expect(readFileSync(fallbackSpillPath!, 'utf8')).toBe(bigSubprocessAnswer);
    } finally {
      await srv.close();
    }
  });

  it('enforces UI_GATED_TOOL_NAMES completeness, per-conversation brain/<ownerId> promptFile scoping, and atomic output.txt + >2 MiB truncation hints in runWaitCli', async () => {
    // 1. Every UI-only tool MUST be listed in `UI_GATED_TOOL_NAMES`!
    for (const driver of ['acp', 'codex'] as const) {
      const coreSet = new Set(buildToolDefinitions(driver, false).map((t) => t.name));
      const uiSet = buildToolDefinitions(driver, true).map((t) => t.name);
      for (const name of uiSet) {
        if (!coreSet.has(name)) {
          expect(UI_GATED_TOOL_NAMES.has(name)).toBe(true);
        }
      }
    }

    // 2. Non-UI client (`uiNegotiated=false`) cannot invoke `app_list_native_sessions` or `app_import_native_session`,
    //    and `promptFile` inside `<appDataDir>/brain/<convA>` is rejected when called by `<convB>`!
    const rootDir = makeTempDir('mcp-sec-checks-');
    const appDataDir = join(rootDir, 'antigravity');
    const pluginDataDir = join(appDataDir, 'plugin_data', 'agy-subagent-acp');
    const brainADir = join(appDataDir, 'brain', 'conv-sec-A');
    const wsDir = join(rootDir, 'ws');
    mkdirSync(pluginDataDir, { recursive: true });
    mkdirSync(brainADir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    const convASecretPlan = join(brainADir, 'plan.md');
    writeFileSync(convASecretPlan, 'PRIVATE_CONV_A_ARTIFACT');

    const { PassThrough } = await import('node:stream');
    const c2s = new PassThrough();
    const s2c = new PassThrough();
    let seenRunPrompts: string[] = [];
    const fakeDaemon = {
      disconnect() {},
      async run(params: { prompt: string; cwd: string }) {
        seenRunPrompts.push(params.prompt);
        return {
          status: 'settled' as const,
          stopReason: 'completed' as const,
          turnId: 'turn-1',
          cursor: 1,
          output: 'ok',
          session: {
            sessionId: '11111111-2222-4333-8444-555555555555',
            driver: 'acp',
            targetId: 'opencode',
            cwd: params.cwd,
            permissionTier: 'workspace-write' as const,
            state: 'idle' as const,
            canSend: true,
            capabilities: { steer: true, resume: true },
            turnCount: 1,
            latestSeq: 1,
            pendingRequestCount: 0,
            createdAt: 1000,
            updatedAt: 1001,
          },
        };
      },
    } as unknown as DaemonClient;

    const srv = await createAndStartMcpServer({
      driver: 'acp',
      pluginDataDir,
      sharedTransport: true,
      daemonClient: fakeDaemon,
      stdin: c2s,
      stdout: s2c,
    });

    const responses = new Map<number, Record<string, unknown>>();
    let buf = '';
    s2c.on('data', (chunk) => {
      buf += String(chunk);
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const l of lines) {
        if (!l.trim()) continue;
        const parsed = JSON.parse(l) as Record<string, unknown>;
        if (typeof parsed.id === 'number') responses.set(parsed.id, parsed);
      }
    });
    const callRpc = async (id: number, method: string, params: Record<string, unknown>) => {
      c2s.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      for (let i = 0; i < 50 && !responses.has(id); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      return responses.get(id)!;
    };

    try {
      // Initialize WITHOUT UI capability
      await callRpc(1, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'cli-only', version: '1.0' },
      });

      const listNativeRejected = await callRpc(2, 'tools/call', {
        name: 'app_list_native_sessions',
        arguments: { cwd: wsDir },
        _meta: { 'antigravity.google/root_conversation_id': 'conv-sec-A' },
      });
      expect((listNativeRejected.error as { code?: number })?.code).toBe(-32601);
      expect((listNativeRejected.error as { message?: string })?.message).toContain(
        'io.modelcontextprotocol/ui',
      );

      const importNativeRejected = await callRpc(3, 'tools/call', {
        name: 'app_import_native_session',
        arguments: { nativeSessionId: 'ses_1', cwd: wsDir },
        _meta: { 'antigravity.google/root_conversation_id': 'conv-sec-A' },
      });
      expect((importNativeRejected.error as { code?: number })?.code).toBe(-32601);

      // `conv-sec-A` CAN read its own `brain/conv-sec-A/plan.md`
      const convAPromptOk = await callRpc(4, 'tools/call', {
        name: 'run',
        arguments: { promptFile: convASecretPlan, cwd: wsDir },
        _meta: { 'antigravity.google/root_conversation_id': 'conv-sec-A' },
      });
      expect((convAPromptOk.result as { isError?: boolean })?.isError).toBeFalsy();
      expect(seenRunPrompts).toEqual(['PRIVATE_CONV_A_ARTIFACT']);

      // `conv-sec-B` CANNOT read `brain/conv-sec-A/plan.md`!
      const convBPromptDenied = await callRpc(5, 'tools/call', {
        name: 'run',
        arguments: { promptFile: convASecretPlan, cwd: wsDir },
        _meta: { 'antigravity.google/root_conversation_id': 'conv-sec-B' },
      });
      expect((convBPromptDenied.result as { isError?: boolean })?.isError).toBe(true);
    } finally {
      srv.close();
      c2s.end();
      s2c.end();
    }

    // 3. `runWaitCli`: rejects `--output-file` inside `stateDir` or symlink, ignores incomplete `output.txt` without `completedAt`, and prints `outputTruncated: true` + `inspect` hint when `> 2 MiB`!
    const stateDir = join(rootDir, 'daemon-state');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const targetUuid = '22222222-3333-4444-8555-666666666666';

    await expect(
      runWaitCli([
        '--driver',
        'acp',
        '--session',
        targetUuid,
        '--state-dir',
        stateDir,
        '--output-file',
        join(stateDir, 'evil.txt'),
      ]),
    ).rejects.toThrow(/daemon state directories/i);

    if (process.platform !== 'win32') {
      const realOut = join(rootDir, 'real-out.txt');
      const linkOut = join(rootDir, 'link-out.txt');
      writeFileSync(realOut, 'x');
      symlinkSync(realOut, linkOut);
      await expect(
        runWaitCli(['--driver', 'acp', '--session', targetUuid, '--output-file', linkOut]),
      ).rejects.toThrow(/symbolic link/i);
    }

    // Write retained turn with `outputTruncated: true` (> 2 MiB) & completed `meta.json`
    const turnDir = join(
      resolveDaemonPaths(stateDir).transcriptsDir,
      targetUuid,
      'turns',
      'turn-1',
    );
    mkdirSync(turnDir, { recursive: true });
    const retainedOutFile = join(turnDir, 'output.txt');
    const sampleRetained = 'H'.repeat(9_000);
    writeFileSync(retainedOutFile, sampleRetained);
    writeFileSync(
      join(turnDir, 'meta.json'),
      JSON.stringify({
        turnId: 'turn-1',
        completedAt: 2000,
        outputTotalChars: 3_000_000,
        outputTruncated: true,
      }),
    );

    let truncPrinted = '';
    await runWaitCli(
      [
        '--driver',
        'acp',
        '--session',
        targetUuid,
        '--wait-token',
        'fedcba9876543210fedcba9876543210',
        '--state-dir',
        stateDir,
      ],
      {
        daemonClient: {
          wait: async () => ({
            status: 'settled' as const,
            stopReason: 'completed' as const,
            cursor: 10,
            turnId: 'turn-1',
            output: sampleRetained.slice(0, 8_000),
            outputTruncated: true,
            outputTotalChars: 3_000_000,
            session: {
              sessionId: targetUuid,
              driver: 'acp',
              targetId: 'opencode',
              state: 'closed' as const,
              canSend: true,
              permissionTier: 'read-only' as const,
              createdAt: 1000,
              updatedAt: 2000,
              turnCount: 1,
              latestSeq: 10,
              pendingRequestCount: 0,
              capabilities: { steer: false, resume: true },
            },
          }),
          disconnect: () => {},
        } as unknown as DaemonClient,
        writeStdout: (s) => {
          truncPrinted += s;
        },
      },
    );
    expect(truncPrinted).toContain('outputTruncated: true');
    expect(truncPrinted).toContain('inspect(action="output"');
  });
});

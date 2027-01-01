import { execFileSync, spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import {
  chmodSync,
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
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { resolvePluginData } from '../src/hosts.js';
import { readDesktopWorkspace } from '../src/codex-workspace.js';
import { codexSavedWorkspace } from '../src/context-seed.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parseDistributions, SidebarEnvironments } from '../src/sidebar-environments.js';
import type { McpCallToolResult } from '../src/mcp-server.js';
import { DaemonClient } from '@hagency/extra-core';
import {
  appendRollingLog,
  buildToolDefinitions,
  CARD_RESOURCE_URI,
  createAndStartMcpServer,
  deriveLocalCliOwnerId,
  extractMainConversationSnapshot,
  installSideCliLaunchers,
  META_ACTIVATE_KEY,
  META_LEASE_TOKEN_KEY,
  runSideCli,
  runStopHook,
  runWaitCli,
  SERVER_NAME,
  UiLeaseRegistry,
  VIEW_AUTH_ARG_KEY,
  VIEWER_RESOURCE_URI,
  WORKBENCH_RESOURCE_URI,
} from '../src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(__dirname, '../../..');
const harnessPluginsRoot = join(workspaceRoot, 'tools', 'harness-plugins');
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

function createFakeCodexAndAcpBinaries(dir: string): {
  readonly mockCodex: string;
  readonly mockAcp: string;
} {
  const mockCodex = createPortableMockExecutable(
    dir,
    'codex',
    `
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.173.0-e2e\\n');
  process.exit(0);
}
let threadId = null;
let slowTimer = null;
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex' } } });
  } else if (msg.method === 'model/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        data: [
          { id: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High' }] }
        ]
      }
    });
  } else if (msg.method === 'thread/start') {
    threadId = 'thr-' + process.pid;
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
    if (text.includes('SLOW_WORK')) {
      slowTimer = setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'ms', type: 'agentMessage', phase: 'final_answer', text: 'SLOW_DONE:' + text } } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turnId: tid, turn: { id: tid, status: 'completed' } } });
      }, 900);
      return;
    }
    if (text.includes('BIG_OUTPUT')) {
      const big = 'CHUNK_DATA_'.repeat(1200);
      send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'mb', type: 'agentMessage', phase: 'final_answer', text: big } } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turnId: tid, turn: { id: tid, status: 'completed' } } });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId,
        turnId: tid,
        item: {
          id: 'm1',
          type: 'agentMessage',
          phase: 'final_answer',
          text: 'CODEX_REPLY policy=' + JSON.stringify(msg.params.sandboxPolicy?.type) + ' prompt=' + text.slice(0, 120)
        }
      }
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turnId: tid, turn: { id: tid, status: 'completed' } } });
  }
});
`,
  );

  const mockAcp = createPortableMockExecutable(
    dir,
    'echo-acp',
    `
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write('echo-acp 1.0.0\\n');
  process.exit(0);
}
let nextReqId = 100;
const pending = new Map();
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const fn = pending.get(msg.id);
    if (fn) { pending.delete(msg.id); fn(msg.result); }
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'echo-acp', version: '1.0.0' }, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'ses-acp-' + process.pid,
        modes: {
          currentModeId: 'ask',
          availableModes: [{ id: 'plan', name: 'Plan' }, { id: 'ask', name: 'Ask' }, { id: 'auto', name: 'Auto' }]
        },
        configOptions: [
          { id: 'model', category: 'model', name: 'Model', currentValue: 'deepseek-reasoner', options: [{ value: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }] }
        ]
      }
    });
  } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    const promptText = (msg.params.prompt || []).map((b) => b.text || '').join('');
    if (promptText.includes('NEEDS_APPROVAL')) {
      const reqId = nextReqId++;
      pending.set(reqId, (res) => {
        const outcome = res && res.outcome ? res.outcome.outcome : 'cancelled';
        const opt = res && res.outcome ? res.outcome.optionId : '';
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_APPROVAL_RESULT=' + outcome + ':' + opt } }
          }
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      });
      send({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: 'tc-perm-1', title: 'Execute external verification', kind: 'execute' },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
          ]
        }
      });
      return;
    }
    const sawHandoff = promptText.includes('EXTRA_CONTEXT_HANDOFF_');
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'ACP_REPLY handoff=' + sawHandoff + ' len=' + promptText.length + ' prompt=' + promptText }
        }
      }
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
  );

  return { mockCodex, mockAcp };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

async function sendRawJsonRpc(
  serverStdin: PassThrough,
  nextLine: () => Promise<Record<string, unknown>>,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  serverStdin.write(`${JSON.stringify(payload)}\n`);
  return nextLine();
}

function createLineReader(stream: PassThrough): () => Promise<Record<string, unknown>> {
  let buf = '';
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(val: Record<string, unknown>) => void> = [];
  stream.on('data', (chunk: Buffer | string) => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.method !== 'notifications/progress') {
          const w = waiters.shift();
          if (w) w(parsed);
          else queue.push(parsed);
        }
      }
      nl = buf.indexOf('\n');
    }
  });
  return () =>
    queue.length > 0
      ? Promise.resolve(queue.shift()!)
      : new Promise<Record<string, unknown>>((r) => waiters.push(r));
}

describe('Unified agy-extra-harness MCP server, staged bundle, waiter CLI, and side-entry REPL', () => {
  it(
    'stages unified agy-extra-harness bundle, multiplexes conversations over one shared MCP transport, enforces permanent review lock & cross-agent handoff, and spares side_chat on hook-stop',
    async () => {
      const dir = makeTempDir('staged-unified-e2e-');
      const stagedPluginsOut = join(dir, 'plugins');

      expect(() =>
        execFileSync(
          process.execPath,
          [
            join(harnessPluginsRoot, 'scripts', 'stage-plugins.mjs'),
            '--out-dir',
            stagedPluginsOut,
            '--only',
            'agy-subagent-codex',
          ],
          { cwd: workspaceRoot, stdio: 'pipe' },
        ),
      ).toThrow(/Unknown plugin name/);

      execFileSync(
        process.execPath,
        [join(harnessPluginsRoot, 'scripts', 'stage-plugins.mjs'), '--out-dir', stagedPluginsOut],
        { cwd: workspaceRoot, stdio: 'pipe' },
      );

      const dshClient = join(stagedPluginsOut, 'dsh-extra-harness', 'scripts', 'client.js');
      expect(existsSync(dshClient)).toBe(true);
      const help = execFileSync(process.execPath, [join(dirname(dshClient), 'side-entry.mjs'), '--help'], { encoding: 'utf8' });
      expect(help).toContain('--data-dir');
      execFileSync(process.execPath, [
        join(harnessPluginsRoot, 'scripts', 'stage-plugins.mjs'), '--out-dir', stagedPluginsOut,
        '--clean', '--only', 'dsh-extra-harness',
      ]);
      expect(existsSync(dshClient)).toBe(false);
      const stagedPluginDir = join(stagedPluginsOut, 'agy-extra-harness');
      const stagedMcpEntry = join(stagedPluginDir, 'scripts', 'mcp-entry.mjs');
      const stagedHookStop = join(stagedPluginDir, 'scripts', 'hook-stop.mjs');
      const stagedWaitEntry = join(stagedPluginDir, 'scripts', 'wait-entry.mjs');
      const stagedSideEntry = join(stagedPluginDir, 'scripts', 'side-entry.mjs');
      const stagedSideExtra = join(stagedPluginDir, 'scripts', 'side-extra');
      expect(existsSync(stagedMcpEntry)).toBe(true);
      expect(existsSync(stagedHookStop)).toBe(true);
      expect(existsSync(stagedWaitEntry)).toBe(true);
      expect(existsSync(stagedSideEntry)).toBe(true);
      expect(existsSync(stagedSideExtra)).toBe(true);
      expect(existsSync(join(stagedPluginDir, 'skills', 'side-extra'))).toBe(false);
      expect(existsSync(join(stagedPluginDir, 'skills', 'extra-agents', 'SKILL.md'))).toBe(true);
      expect(
        existsSync(
          join(stagedPluginDir, 'scripts', 'runtime', 'node_modules', '@modelcontextprotocol'),
        ),
      ).toBe(false);

      const stateDir = join(dir, 'daemon-state');
      const dataDir = join(dir, 'plugin-data');
      const wsDir = join(dir, 'workspace');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(wsDir, { recursive: true });

      const { mockCodex, mockAcp } = createFakeCodexAndAcpBinaries(dir);
      writeFileSync(
        join(dataDir, 'config.json'),
        JSON.stringify({
          defaultAgent: 'codex',
          defaultPermissionTier: 'workspace-write',
          codex: {
            runtime: 'native',
            commands: { native: mockCodex, windows: mockCodex },
          },
          acp: {
            runtime: 'native',
            targets: {
              'echo-acp': {
                label: 'Echo ACP',
                command: mockAcp,
                args: [],
                modeMapping: {
                  'read-only': 'plan',
                  'workspace-write': 'ask',
                  'auto-review': 'ask',
                  'full-access': 'auto',
                },
              },
            },
          },
        }),
      );

      const cleanEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && k !== 'ANTIGRAVITY_CONVERSATION_ID') {
          cleanEnv[k] = v;
        }
      }

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [
          stagedMcpEntry,
          '--shared',
          '--data-dir',
          dataDir,
          '--state-dir',
          stateDir,
        ],
        env: cleanEnv,
      });
      const client = new Client({ name: 'test-agy-host', version: '1.0.0' }, { capabilities: {} });
      await client.connect(transport);

      const daemonAdmin = new DaemonClient({
        daemonEntryScript: join(stagedPluginDir, 'scripts', 'runtime', 'dist', 'daemon-main.js'),
        customStateDir: stateDir,
        autoStart: false,
      });

      try {
        expect(client.getServerVersion()?.name).toBe(SERVER_NAME);

        // 1. Discover both codex and echo-acp via inspect(action="agents")
        const agentsRes = await client.callTool({
          name: 'inspect',
          arguments: { action: 'agents', cwd: wsDir },
          _meta: { 'antigravity.google/root_conversation_id': 'conv-1' },
        });
        const agentsText = (agentsRes.content as Array<{ text: string }>)[0]!.text;
        expect(agentsText).toContain('codex [available, driver=codex');
        expect(agentsText).toContain('echo-acp [available, driver=acp');

        // 2. Run review-locked subagent on codex -> permanently readOnly + .extra-agent stub
        const runRes = await client.callTool({
          name: 'run',
          arguments: {
            cwd: wsDir,
            agent: 'codex',
            intent: 'review',
            keepOpen: true,
            prompt: 'Inspect architecture boundaries',
          },
          _meta: { 'antigravity.google/root_conversation_id': 'conv-1' },
        });
        const runText = (runRes.content as Array<{ text: string }>)[0]!.text;
        expect(runText).toContain('reviewLocked: true');
        expect(runText).toContain('CODEX_REPLY policy="readOnly"');
        expect(runText).toContain('.extra-agent');
        const sessionId = /^sessionId:\s*(\S+)/m.exec(runText)?.[1]!;
        expect(sessionId).toBeTruthy();

        // `send` rejects `intent` parameter AND preserves read-only even when permissionTier="workspace-write" is requested, while switching agent codex -> echo-acp with Portable Context Handoff!
        const rejectedIntent = await client.callTool({
          name: 'send',
          arguments: {
            sessionId,
            intent: 'task',
            prompt: 'Try to unlock review',
          },
          _meta: { 'antigravity.google/root_conversation_id': 'conv-1' },
        });
        expect(rejectedIntent.isError).toBe(true);

        const handoffSend = await client.callTool({
          name: 'send',
          arguments: {
            sessionId,
            agent: 'echo-acp',
            permissionTier: 'workspace-write',
            prompt: 'Continue review on ACP',
          },
          _meta: { 'antigravity.google/root_conversation_id': 'conv-1' },
        });
        const handoffText = (handoffSend.content as Array<{ text: string }>)[0]!.text;
        expect(handoffText).toContain('permissionTier: read-only, reviewLocked: true');
        expect(handoffText).toContain('ACP_REPLY handoff=true');

        // 3. Start a slow subagent turn AND an out-of-band side_chat session under conv-1; run hook-stop USER_CANCELED -> subagent is interrupted while side_chat survives!
        const slowSub = await client.callTool({
          name: 'run',
          arguments: {
            cwd: wsDir,
            agent: 'codex',
            prompt: 'SLOW_WORK',
            waitMs: 0,
          },
          _meta: { 'antigravity.google/root_conversation_id': 'conv-1' },
        });
        const slowSubText = (slowSub.content as Array<{ text: string }>)[0]!.text;
        const slowSubId = /^sessionId:\s*(\S+)/m.exec(slowSubText)?.[1]!;

        const appConv1Principal = {
          kind: 'mcp_app' as const,
          appScope: 'workbench' as const,
          verifiedOwnerConversationId: 'conv-1',
        };
        const sideSnap = await daemonAdmin.sendSideChat(
          {
            cwd: wsDir,
            agent: 'codex',
            prompt: 'SLOW_WORK',
            pluginDataDir: dataDir,
            waitMs: 0,
          },
          { principal: appConv1Principal },
        );
        const sideId = sideSnap.session.sessionId;

        execFileSync(
          process.execPath,
          [stagedHookStop, '--state-dir', stateDir],
          {
            cwd: workspaceRoot,
            input: JSON.stringify({
              terminationReason: 'USER_CANCELED',
              conversationId: 'conv-1',
            }),
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );

        const subAfterStop = await client.callTool({
          name: 'wait',
          arguments: { sessionId: slowSubId, waitMs: 3_000 },
          _meta: { 'antigravity.google/root_conversation_id': 'conv-1' },
        });
        expect((subAfterStop.content as Array<{ text: string }>)[0]!.text).toContain(
          'stopReason: cancelled',
        );

        const sideAfterStop = await daemonAdmin.wait(sideId, 3_000, {
          principal: appConv1Principal,
        });
        expect(sideAfterStop.output).toContain('SLOW_DONE');
      } finally {
        await client.close().catch(() => {});
        await daemonAdmin.shutdownDaemon(true).catch(() => {});
      }
    },
    45_000,
  );

  it(
    'enforces GUI vs TUI tool gating, open_side_chat privacy/worker/rate-limit rules, global_unscoped 3-tool allowlist, waiter CLI spill, and side-entry.mjs zero-token REPL',
    async () => {
      const dir = makeTempDir('host-mcp-matrix-');
      const stateDir = join(dir, 'state');
      const dataDir = join(dir, 'data');
      const wsDir = join(dir, 'ws');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(wsDir, { recursive: true });

      const { mockCodex, mockAcp } = createFakeCodexAndAcpBinaries(dir);
      writeFileSync(
        join(dataDir, 'config.json'),
        JSON.stringify({
          defaultAgent: 'codex',
          defaultPermissionTier: 'workspace-write',
          codex: {
            runtime: 'native',
            commands: { native: mockCodex, windows: mockCodex },
          },
          acp: {
            runtime: 'native',
            targets: {
              'echo-acp': {
                label: 'Echo ACP',
                command: mockAcp,
                args: [],
              },
            },
          },
        }),
      );

      // Verify static tool definitions for TUI vs GUI: main model ONLY ever sees the 7 subagent delegation tools!
      const expectedModelTools = ['run', 'send', 'steer', 'wait', 'respond', 'inspect', 'cancel'];
      const tuiDefs = buildToolDefinitions(false);
      const guiDefs = buildToolDefinitions(true);
      const tuiTools = tuiDefs.map((t) => t.name);
      const guiTools = guiDefs.map((t) => t.name);
      expect(tuiTools).toEqual(expectedModelTools);
      expect(guiTools).toContain('open_side_chat');
      expect(guiTools).toContain('open_files');
      expect(guiTools).toContain('view_transcript');
      expect(guiTools).toContain('app_search_workspace_files');
      expect(guiTools).toContain('app_search_workspace_text');
      expect(guiTools).toContain('app_list_workspace_directory');
      expect(guiTools).toContain('app_read_workspace_file');
      expect(guiTools).toContain('app_write_workspace_file');
      expect(guiTools).toContain('app_create_workspace_file');
      expect(guiTools).toContain('app_create_workspace_directory');
      expect(guiTools).toContain('app_rename_workspace_entry');
      expect(guiTools).toContain('app_reveal_in_file_manager');
      expect(guiTools).toContain('app_delete_workspace_entry');
      expect(guiTools).toContain('app_update_pinned_file');
      expect(guiTools).toContain('app_list_slash_items');
      expect(new Set(guiTools).size).toBe(guiTools.length);
      for (const def of guiDefs) {
        const qualified = `mcp_${SERVER_NAME}_ext_${def.name}`;
        expect(qualified.length, qualified).toBeLessThanOrEqual(64);
      }
      const guiModelVisible = guiDefs
        .filter((t) => {
          const vis = (t._meta?.ui as { visibility?: readonly string[] } | undefined)?.visibility;
          return !vis || vis.includes('model');
        })
        .map((t) => t.name);
      expect(guiModelVisible).toEqual(expectedModelTools);

      const openSideChatDef = guiDefs.find((t) => t.name === 'open_side_chat')!;
      expect((openSideChatDef._meta?.ui as { visibility?: readonly string[] }).visibility).toEqual([
        'app',
      ]);
      expect(
        (
          openSideChatDef._meta?.['com.google.antigravity/ui'] as {
            entrypoints: ReadonlyArray<Record<string, unknown>>;
          }
        ).entrypoints,
      ).toEqual([
        { type: 'aux_pane', title: 'Extra Side Chat', hideFloatingComposer: true },
        { type: 'global', title: 'Extra Harness' },
      ]);

      const openFilesDef = guiDefs.find((t) => t.name === 'open_files')!;
      expect((openFilesDef._meta?.ui as { visibility?: readonly string[] }).visibility).toEqual([
        'app',
      ]);
      expect(
        (
          openFilesDef._meta?.['com.google.antigravity/ui'] as {
            entrypoints: ReadonlyArray<Record<string, unknown>>;
          }
        ).entrypoints,
      ).toEqual([{ type: 'aux_pane', title: 'Extra Files', hideFloatingComposer: true }]);

      // Boot an in-process GUI-negotiated shared MCP server over PassThrough streams
      const guiIn = new PassThrough();
      const guiOut = new PassThrough();
      const nextGuiMsg = createLineReader(guiOut);
      const guiServer = await createAndStartMcpServer({
        pluginDataDir: dataDir,
        customStateDir: stateDir,
        sharedTransport: true,
        stdin: guiIn,
        stdout: guiOut,
      });

      const daemonAdmin = new DaemonClient({
        daemonEntryScript: join(workspaceRoot, 'packages', 'host-mcp', 'dist', 'daemon-main.js'),
        customStateDir: stateDir,
        autoStart: true,
      });

      try {
        const initRes = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {
              extensions: { 'io.modelcontextprotocol/ui': {} },
            },
            clientInfo: { name: 'agy-gui', version: '1.0.0' },
          },
        });
        expect((initRes.result as Record<string, unknown>).serverInfo).toEqual({
          name: SERVER_NAME,
          version: '0.1.0',
        });

        // Resources serve self-contained card.html, workbench.html, and viewer.html with embedded boot nonces,
        // while rejecting model tool-call _meta!
        const modelReadDenied = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: 2,
          method: 'resources/read',
          params: {
            uri: WORKBENCH_RESOURCE_URI,
            _meta: {
              'antigravity.google/root_conversation_id': 'conv-gui',
              progressToken: 'model-tok-1',
            },
          },
        });
        expect((modelReadDenied.error as { code: number }).code).toBe(-32001);

        const extractBootNonce = (html: string): string => {
          const m = /<meta\s+name="extra-view-boot"\s+content="([^"]+)">/.exec(html);
          expect(m?.[1]).toBeTruthy();
          return m![1]!;
        };

        const cardRes = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: 3,
          method: 'resources/read',
          params: { uri: CARD_RESOURCE_URI },
        });
        const cardHtml = (cardRes.result as { contents: Array<{ text: string }> }).contents[0]!.text;
        expect(cardHtml).toContain('<meta name="color-scheme" content="light dark">');
        const cardBootNonce = extractBootNonce(cardHtml);

        const panelRes = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: 4,
          method: 'resources/read',
          params: { uri: WORKBENCH_RESOURCE_URI },
        });
        const wbHtml = (panelRes.result as { contents: Array<{ text: string }> }).contents[0]!.text;
        expect(wbHtml).toContain('Extra Harness');
        const wbBootNonce = extractBootNonce(wbHtml);

        const viewerRes = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: 5,
          method: 'resources/read',
          params: { uri: VIEWER_RESOURCE_URI },
        });
        const viewerBootNonce = extractBootNonce(
          (viewerRes.result as { contents: Array<{ text: string }> }).contents[0]!.text,
        );

        let reqSeq = 10;

        // Direct model calls to open_side_chat / app_* are rejected with zero sensitive data!
        const modelDirectOpen = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'open_side_chat',
            arguments: {},
            _meta: {
              'antigravity.google/root_conversation_id': 'conv-gui',
              progressToken: 'model-prog-1',
            },
          },
        });
        expect((modelDirectOpen.result as { isError: boolean }).isError).toBe(true);

        const unleasedAppCall = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'app_get_workbench_state',
            arguments: {},
            _meta: { 'antigravity.google/root_conversation_id': 'conv-gui' },
          },
        });
        expect((unleasedAppCall.result as { isError: boolean }).isError).toBe(true);
        expect(
          (
            unleasedAppCall.result as {
              structuredContent: { errorCode: string };
            }
          ).structuredContent.errorCode,
        ).toBe('UI_LEASE_REQUIRED');

        // Cross-view escalation: pairing card.html bootNonce with open_side_chat workbench ticket MUST fail!
        const escalateTicketOpen = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: { name: 'open_side_chat', arguments: {} },
        });
        const escalateTicket = (
          escalateTicketOpen.result as { structuredContent: { launchTicket: string } }
        ).structuredContent.launchTicket;
        expect(escalateTicketOpen.result).not.toHaveProperty('structuredContent.workspaces');
        expect(escalateTicketOpen.result).not.toHaveProperty('structuredContent.sessions');

        const escalateAttempt = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'app_activate_view',
            arguments: {},
            _meta: {
              [META_ACTIVATE_KEY]: {
                bootNonce: cardBootNonce,
                launchTicket: escalateTicket,
              },
            },
          },
        });
        expect((escalateAttempt.result as { isError: boolean }).isError).toBe(true);
        expect(
          (escalateAttempt.result as { structuredContent: { errorCode: string } }).structuredContent
            .errorCode,
        ).toBe('AUTH_ROLE_MISMATCH');

        // 1. Global Extra Harness activation via Antigravity host bridge (`arguments.__viewAuth`, with iframe `_meta` stripped!) -> entrypoint === 'global'
        const globalOpen = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: { name: 'open_side_chat', arguments: {} },
        });
        const globalTicket = (
          globalOpen.result as { structuredContent: { mode: string; launchTicket: string } }
        ).structuredContent;
        expect(globalTicket.mode).toBe('boot');

        const globalAct = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'app_activate_view',
            arguments: {
              [VIEW_AUTH_ARG_KEY]: {
                bootNonce: wbBootNonce,
                launchTicket: globalTicket.launchTicket,
                hostSurfaceCaps: { openLink: true },
              },
            },
          },
        });
        const globalActSc = (
          globalAct.result as {
            content: Array<{ text: string }>;
            structuredContent: {
              entrypoint: string;
              leaseScope: string;
              leaseToken: string;
              snapshot: { scopeMode: string; entrypoint: string };
            };
          }
        ).structuredContent;
        expect(globalActSc.entrypoint).toBe('global');
        expect(globalActSc.leaseScope).toBe('workbench');
        expect(globalActSc.snapshot.scopeMode).toBe('workbench');
        // Zero token leakage in CallToolResult.content text!
        expect(
          (globalAct.result as { content: Array<{ text: string }> }).content[0]!.text,
        ).not.toContain(globalActSc.leaseToken);

        // Subsequent app_* call via Antigravity host bridge (`arguments.__viewAuth.leaseToken`, zero iframe `_meta`) succeeds and strips `__viewAuth`!
        const globalStateViaArgEnvelope = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'app_get_workbench_state',
            arguments: {
              [VIEW_AUTH_ARG_KEY]: { leaseToken: globalActSc.leaseToken },
            },
          },
        });
        expect((globalStateViaArgEnvelope.result as { isError?: boolean }).isError).not.toBe(true);

        // Smuggling bare top-level leaseToken in tool arguments is STILL rejected with AUTH_POLICY_VIOLATION!
        const smuggledArg = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'app_get_workbench_state',
            arguments: {
              leaseToken: globalActSc.leaseToken,
              [VIEW_AUTH_ARG_KEY]: { leaseToken: globalActSc.leaseToken },
            },
          },
        });
        expect((smuggledArg.result as { isError: boolean }).isError).toBe(true);
        expect(
          (smuggledArg.result as { structuredContent: { errorCode: string } }).structuredContent
            .errorCode,
        ).toBe('AUTH_POLICY_VIOLATION');

        // 2. Aux-pane Extra Side Chat activation (reusing cached wbBootNonce with fresh workbench ticket + message cap)
        const auxOpen = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'open_side_chat',
            arguments: {},
            _meta: { 'antigravity.google/root_conversation_id': 'conv-gui' },
          },
        });
        const auxTicket = (auxOpen.result as { structuredContent: { launchTicket: string } })
          .structuredContent.launchTicket;
        const auxAct = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'app_activate_view',
            arguments: {},
            _meta: {
              'antigravity.google/root_conversation_id': 'conv-gui',
              [META_ACTIVATE_KEY]: {
                bootNonce: wbBootNonce,
                launchTicket: auxTicket,
                hostSurfaceCaps: { message: true, updateModelContext: true },
              },
            },
          },
        });
        const auxActSc = (
          auxAct.result as {
            structuredContent: {
              entrypoint: string;
              leaseToken: string;
              snapshot: { entrypoint: string; ownerConversationId?: string };
            };
          }
        ).structuredContent;
        expect(auxActSc.entrypoint).toBe('aux_pane');
        expect(auxActSc.snapshot.ownerConversationId).toBe('conv-gui');

        // Turn-1 atomic draft send creates a ui_private side_chat session
        const appSendSide = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'app_send_session_message',
            arguments: { cwd: wsDir, agent: 'codex', message: 'Hello from workbench draft' },
            _meta: {
              'antigravity.google/root_conversation_id': 'conv-gui',
              [META_LEASE_TOKEN_KEY]: auxActSc.leaseToken,
            },
          },
        });
        expect((appSendSide.result as { isError?: boolean }).isError).toBeFalsy();

        // Main agent inspect(action="sessions") sees ZERO ui_private side_chat sessions!
        const inspectSessions = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'inspect',
            arguments: { action: 'sessions' },
            _meta: { 'antigravity.google/root_conversation_id': 'conv-gui' },
          },
        });
        expect(
          ((inspectSessions.result as { content: Array<{ text: string }> }).content[0]!.text),
        ).toContain('No sessions found');

        // Waiter CLI (`runWaitCli`) spills large subagent output (> maxInlineBytes) to outputFile using valid waitToken,
        // AND card bootstrap JSON is strictly <= 2 KiB + activates card_scoped lease + cross-owner viewer gets readonly_viewer!
        const bigRun = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'run',
            arguments: { cwd: wsDir, agent: 'codex', prompt: 'BIG_OUTPUT', waitMs: 0 },
            _meta: { 'antigravity.google/root_conversation_id': 'conv-gui' },
          },
        });
        const bigSc = (
          bigRun.result as {
            structuredContent: {
              sessionId: string;
              launchTicket: string;
              transcriptFileUri?: string;
            };
          }
        ).structuredContent;
        expect(Buffer.byteLength(JSON.stringify(bigSc), 'utf8')).toBeLessThanOrEqual(2048);

        // Activate card_scoped lease and verify it cannot invoke workbench tools
        const cardAct = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'app_activate_view',
            arguments: {},
            _meta: {
              'antigravity.google/root_conversation_id': 'conv-gui',
              [META_ACTIVATE_KEY]: {
                bootNonce: cardBootNonce,
                launchTicket: bigSc.launchTicket,
              },
            },
          },
        });
        const cardLeaseToken = (
          cardAct.result as { structuredContent: { leaseScope: string; leaseToken: string } }
        ).structuredContent;
        expect(cardLeaseToken.leaseScope).toBe('card_scoped');

        const cardDeniedWb = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'app_get_workbench_state',
            arguments: {},
            _meta: { [META_LEASE_TOKEN_KEY]: cardLeaseToken.leaseToken },
          },
        });
        expect((cardDeniedWb.result as { isError: boolean }).isError).toBe(true);

        // Cross-owner `.extra-agent` viewer gets `readonly_viewer` and cannot steer/send even if _meta is attached later!
        const viewOpenCross = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'view_transcript',
            arguments: { uri: bigSc.transcriptFileUri },
            _meta: { 'antigravity.google/root_conversation_id': 'conv-other-user' },
          },
        });
        const viewCrossTicket = (
          viewOpenCross.result as { structuredContent: { launchTicket: string } }
        ).structuredContent.launchTicket;
        const viewerActCross = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'app_activate_view',
            arguments: {},
            _meta: {
              'antigravity.google/root_conversation_id': 'conv-other-user',
              [META_ACTIVATE_KEY]: {
                bootNonce: viewerBootNonce,
                launchTicket: viewCrossTicket,
              },
            },
          },
        });
        const roViewerLease = (
          viewerActCross.result as {
            structuredContent: { leaseScope: string; leaseToken: string };
          }
        ).structuredContent;
        expect(roViewerLease.leaseScope).toBe('readonly_viewer');

        const roWriteAttempt = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: reqSeq++,
          method: 'tools/call',
          params: {
            name: 'app_send_session_message',
            arguments: {
              sessionId: bigSc.sessionId,
              role: 'subagent',
              mode: 'steer',
              message: 'blocked write on readonly_viewer',
            },
            // Even passing conv-gui in _meta on later call NEVER upgrades a readonly_viewer lease!
            _meta: {
              'antigravity.google/root_conversation_id': 'conv-gui',
              [META_LEASE_TOKEN_KEY]: roViewerLease.leaseToken,
            },
          },
        });
        expect((roWriteAttempt.result as { isError: boolean }).isError).toBe(true);
        expect(
          (roWriteAttempt.result as { structuredContent: { errorCode: string } }).structuredContent
            .errorCode,
        ).toBe('AUTH_READONLY_TOKEN');
        const bigText = ((bigRun.result as { content: Array<{ text: string }> }).content[0]!.text);
        const waitToken = /^waitToken:\s*(\S+)/m.exec(bigText)?.[1]!;
        expect(waitToken).toBeTruthy();

        const waitStdout: string[] = [];
        await runWaitCli(
          [
            '--session',
            bigSc.sessionId,
            `--wait-token=${waitToken}`,
            '--data-dir',
            dataDir,
            '--state-dir',
            stateDir,
            '--max-inline-bytes',
            '1024',
          ],
          {
            daemonClient: daemonAdmin,
            writeStdout: (line) => waitStdout.push(line),
          },
        );
        const waitJoined = waitStdout.join('\n');
        expect(waitJoined).toContain('outputFile:');
        const spilledPath = /^outputFile:\s*(.+)$/m.exec(waitJoined)?.[1]?.trim()!;
        expect(existsSync(spilledPath)).toBe(true);
        expect(readFileSync(spilledPath, 'utf8')).toContain('CHUNK_DATA_');

        // Zero-token terminal REPL (`runSideCli` / `side-entry.mjs`): local-cli:<cwdHash>, /agent switch, interactive approval, /sessions, /close
        const replIn = new PassThrough();
        const replOut = new PassThrough();
        let replTranscript = '';
        replOut.on('data', (c: Buffer | string) => {
          replTranscript += typeof c === 'string' ? c : c.toString('utf8');
        });

        const replPromise = runSideCli(
          ['--cwd', wsDir, '--agent', 'codex', '--data-dir', dataDir, '--state-dir', stateDir],
          {
            daemonClient: daemonAdmin,
            input: replIn,
            output: replOut,
          },
        );

        replIn.write('Hello from standalone REPL\n');
        replIn.write('/agent echo-acp\n');
        replIn.write('NEEDS_APPROVAL\n');
        replIn.write('1\n');
        replIn.write('/sessions\n');
        replIn.write('/close\n');
        replIn.write('/quit\n');
        replIn.end();

        await replPromise;
        expect(replTranscript).toContain(deriveLocalCliOwnerId(wsDir));
        expect(replTranscript).toContain('CODEX_REPLY');
        expect(replTranscript).toContain('Portable Context Handoff armed');
        expect(replTranscript).toContain('ACP_APPROVAL_RESULT=selected:allow_once');
        expect(replTranscript).toContain('Closed session');

        // `--install-bin` installs managed `agx` and `side-extra` launchers and refuses to clobber unrelated binaries
        const customBinDir = join(dir, 'custom-bin');
        mkdirSync(customBinDir, { recursive: true });
        const installOut = new PassThrough();
        let installText = '';
        installOut.on('data', (c: Buffer | string) => {
          installText += typeof c === 'string' ? c : c.toString('utf8');
        });
        await runSideCli(['--install-bin', '--bin-dir', customBinDir], {
          output: installOut,
          env: { PATH: customBinDir },
        });
        expect(existsSync(join(customBinDir, 'agx'))).toBe(true);
        expect(existsSync(join(customBinDir, 'side-extra'))).toBe(true);
        expect(installText).toContain(join(customBinDir, 'agx'));

        // Re-running `--install-bin` updates managed shims idempotently
        await runSideCli(['--install-bin', '--bin-dir', customBinDir], {
          output: new PassThrough(),
          env: { PATH: customBinDir },
        });

        // Unrelated pre-existing binary is protected from overwrite
        const foreignBinDir = join(dir, 'foreign-bin');
        mkdirSync(foreignBinDir, { recursive: true });
        writeFileSync(join(foreignBinDir, 'agx'), '#!/bin/sh\necho foreign\n', 'utf8');
        await expect(
          runSideCli(['--install-bin', '--bin-dir', foreignBinDir], {
            output: new PassThrough(),
          }),
        ).rejects.toThrow(/Refusing to overwrite/);

        // Bounded rolling log helper check (<= 64 KiB)
        const logFile = join(dir, 'daemon.log');
        for (let i = 0; i < 10; i += 1) {
          await appendRollingLog(logFile, 'X'.repeat(12_000));
        }
        expect(readFileSync(logFile).byteLength).toBeLessThanOrEqual(64 * 1024);
      } finally {
        guiServer.close();
        await daemonAdmin.shutdownDaemon(true).catch(() => {});
      }
    },
    45_000,
  );

  it(
    'resolves Side Chat workspace cwd from hook/transcript (ignoring PLUGIN_ROOT), injects /btw main-chat history on open & New with dismiss support, and stages generic file attachments',
    async () => {
      const dir = makeTempDir('host-mcp-side-context-');
      const stateDir = join(dir, 'state');
      const antigravityRoot = join(dir, 'antigravity');
      const dataDir = join(antigravityRoot, 'plugin_data', 'agy-extra-harness');
      const fakePluginRoot = join(dir, 'config', 'plugins', 'agy-extra-harness');
      const wsDir = join(dir, 'real-workspace');
      const convId = 'conv-btw-sync';
      const transcriptDir = join(
        antigravityRoot,
        'brain',
        convId,
        '.system_generated',
        'logs',
      );
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(fakePluginRoot, { recursive: true });
      mkdirSync(join(wsDir, '.git'), { recursive: true });
      mkdirSync(transcriptDir, { recursive: true });

      const { mockCodex, mockAcp } = createFakeCodexAndAcpBinaries(dir);
      writeFileSync(
        join(dataDir, 'config.json'),
        JSON.stringify({
          defaultAgent: 'echo-acp',
          defaultPermissionTier: 'workspace-write',
          codex: {
            runtime: 'native',
            commands: { native: mockCodex, windows: mockCodex },
          },
          acp: {
            runtime: 'native',
            targets: {
              'echo-acp': {
                label: 'Echo ACP',
                command: mockAcp,
                args: [],
              },
            },
          },
        }),
      );

      // Seed main conversation transcript with file reference inside wsDir + 2 dialogue messages
      const transcriptPath = join(transcriptDir, 'transcript.jsonl');
      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({
            step_index: 1,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\nPlease refactor the token compiler in pretty-aui.\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            content: 'I inspected the token compiler and identified the oklab surface seam.',
            tool_calls: [{ name: 'read_file', args: { Path: join(wsDir, 'src', 'index.ts') } }],
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const prevCwd = process.cwd();
      const guiIn = new PassThrough();
      const guiOut = new PassThrough();
      const nextGuiMsg = createLineReader(guiOut);
      process.chdir(fakePluginRoot);
      const guiServer = await createAndStartMcpServer({
        pluginDataDir: dataDir,
        customStateDir: stateDir,
        sharedTransport: true,
        stdin: guiIn,
        stdout: guiOut,
      });
      const daemonAdmin = new DaemonClient({
        daemonEntryScript: join(workspaceRoot, 'packages', 'host-mcp', 'dist', 'daemon-main.js'),
        customStateDir: stateDir,
        autoStart: true,
      });

      try {
        await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {
              extensions: {
                'io.modelcontextprotocol/ui': {
                  mimeTypes: ['text/html;profile=mcp-app'],
                },
              },
            },
            clientInfo: { name: 'AgyTestHost', version: '1.0' },
          },
        });

        // 1. Activate aux_pane workbench while process.cwd() === fakePluginRoot:
        // infers `wsDir` from transcript `.git`, creates ZERO 0-turn sessions, and returns reference-only mainContextPreview!
        const wbRead = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: 2,
          method: 'resources/read',
          params: { uri: WORKBENCH_RESOURCE_URI },
        });
        const wbNonce = /<meta\s+name="extra-view-boot"\s+content="([^"]+)">/.exec(
          (wbRead.result as { contents: Array<{ text: string }> }).contents[0]!.text,
        )![1]!;

        const opened = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'open_side_chat',
            arguments: {},
            _meta: { 'antigravity.google/root_conversation_id': convId },
          },
        });
        const launchTicket = (
          opened.result as { structuredContent: { launchTicket: string } }
        ).structuredContent.launchTicket;

        const activated = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'app_activate_view',
            arguments: {},
            _meta: {
              'antigravity.google/root_conversation_id': convId,
              [META_ACTIVATE_KEY]: {
                bootNonce: wbNonce,
                launchTicket,
                hostSurfaceCaps: { message: true, updateModelContext: true },
              },
            },
          },
        });
        const actSc = (
          activated.result as {
            structuredContent: {
              leaseToken: string;
              snapshot: {
                defaultWorkspaceCwd?: string;
                workspaceGroups: Array<{ cwd: string; sessions: unknown[] }>;
                mainContextPreview?: {
                  source: string;
                  ownerConversationId: string;
                  throughByteOffset: number;
                  digest: string;
                  messageCount: number;
                };
              };
            };
          }
        ).structuredContent;
        const leaseToken = actSc.leaseToken;
        expect(actSc.snapshot.defaultWorkspaceCwd).toBe(wsDir);
        expect(actSc.snapshot.workspaceGroups[0]?.sessions ?? []).toHaveLength(0);
        const seedPreview = actSc.snapshot.mainContextPreview!;
        expect(seedPreview.source).toBe('main_chat');
        expect(seedPreview.messageCount).toBe(2);

        // 2. Tampered digest on Turn-1 send throws STALE_CONTEXT_SEED and leaves ZERO temp files in attachments-staging!
        const fileBytes = Buffer.from('export const SEAM = 42;\n', 'utf8');
        const staleAttempt = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'app_send_session_message',
            arguments: {
              cwd: wsDir,
              role: 'side_chat',
              message: 'Attempt with stale digest',
              contextSeed: {
                mode: 'main_chat',
                ownerConversationId: convId,
                throughByteOffset: seedPreview.throughByteOffset,
                digest: 'f'.repeat(64),
              },
              attachments: [
                {
                  kind: 'file',
                  name: 'seam.ts',
                  mimeType: 'text/typescript',
                  byteLength: fileBytes.byteLength,
                  dataBase64: fileBytes.toString('base64'),
                },
              ],
              mode: 'send',
            },
            _meta: {
              'antigravity.google/root_conversation_id': convId,
              [META_LEASE_TOKEN_KEY]: leaseToken,
            },
          },
        });
        expect((staleAttempt.result as { isError: boolean }).isError).toBe(true);
        expect(
          (staleAttempt.result as { structuredContent: { errorCode: string } }).structuredContent
            .errorCode,
        ).toBe('STALE_CONTEXT_SEED');
        const stagingTempDir = join(stateDir, 'attachments-staging');
        if (existsSync(stagingTempDir)) {
          expect(readdirSync(stagingTempDir)).toHaveLength(0);
        }

        // 3. Valid Turn-1 atomic draft send WITH generic file attachment + verified main_chat reference seed!
        const turn1Res = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'app_send_session_message',
            arguments: {
              cwd: wsDir,
              role: 'side_chat',
              message: 'What did we discuss in main chat?',
              contextSeed: {
                mode: 'main_chat',
                ownerConversationId: convId,
                throughByteOffset: seedPreview.throughByteOffset,
                digest: seedPreview.digest,
              },
              attachments: [
                {
                  kind: 'file',
                  name: 'seam.ts',
                  mimeType: 'text/typescript',
                  byteLength: fileBytes.byteLength,
                  dataBase64: fileBytes.toString('base64'),
                },
              ],
              mode: 'send',
            },
            _meta: {
              'antigravity.google/root_conversation_id': convId,
              [META_LEASE_TOKEN_KEY]: leaseToken,
            },
          },
        });
        const turn1Structured = (
          turn1Res.result as {
            structuredContent: {
              session: { sessionId: string };
              transcript?: { turns?: Array<{ promptText?: string }> };
            };
          }
        ).structuredContent;
        const firstSessionId = turn1Structured.session.sessionId;
        expect(turn1Structured.transcript?.turns?.[0]?.promptText).toBe(
          'What did we discuss in main chat?',
        );

        const settled1 = await daemonAdmin.wait(firstSessionId, 10_000, {
          principal: {
            kind: 'mcp_app',
            appScope: 'workbench',
            verifiedOwnerConversationId: convId,
          },
        });
        expect(settled1.output).toContain('<main_conversation_context>');
        expect(settled1.output).toContain('oklab surface seam');
        expect(settled1.output).toContain('[Attached file: seam.ts');

        const stagedAttachmentDir = join(stateDir, 'attachments', firstSessionId);
        const stagedFiles = readdirSync(stagedAttachmentDir);
        expect(stagedFiles).toHaveLength(1);
        expect(stagedFiles[0]).toMatch(/seam\.ts$/);
        expect(readFileSync(join(stagedAttachmentDir, stagedFiles[0]!), 'utf8')).toBe(
          'export const SEAM = 42;\n',
        );

        // Verify stored transcript turn keeps clean user promptText + attachments summary (no context dump!)
        const readRes = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: {
            name: 'app_read_transcript',
            arguments: { sessionId: firstSessionId, afterSeq: 0, scope: 'full' },
            _meta: {
              'antigravity.google/root_conversation_id': convId,
              [META_LEASE_TOKEN_KEY]: leaseToken,
            },
          },
        });
        const turns1 = (
          readRes.result as {
            structuredContent: {
              turns: Array<{ promptText: string; attachments?: Array<{ name: string }> }>;
            };
          }
        ).structuredContent.turns;
        expect(turns1[0]?.promptText).toBe('What did we discuss in main chat?');
        expect(turns1[0]?.attachments?.[0]?.name).toBe('seam.ts');

        // 4. Append a new message to main chat transcript, record workspace via hook-stop.mjs PreInvocation,
        // preview updated 3-message seed via app_preview_context_seed, then send Turn 1 with contextSeed: { mode: 'none' }!
        const altWsDir = join(dir, 'hook-workspace');
        mkdirSync(altWsDir, { recursive: true });
        const stagedHookPluginsDir = join(dir, 'staged-hook-plugins');
        execFileSync(process.execPath, [
          join(harnessPluginsRoot, 'scripts', 'stage-plugins.mjs'),
          '--out-dir',
          stagedHookPluginsDir,
          '--only',
          'agy-extra-harness',
        ]);
        const hookStopScript = join(
          stagedHookPluginsDir,
          'agy-extra-harness',
          'scripts',
          'hook-stop.mjs',
        );
        execFileSync(process.execPath, [hookStopScript, '--state-dir', stateDir], {
          env: { ...process.env, PLUGIN_DATA: dataDir },
          input: JSON.stringify({
            hookEventName: 'PreInvocation',
            conversationId: convId,
            cwd: altWsDir,
            transcriptPath,
          }),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        writeFileSync(
          transcriptPath,
          readFileSync(transcriptPath, 'utf8') +
            JSON.stringify({
              step_index: 3,
              source: 'USER_EXPLICIT',
              type: 'USER_INPUT',
              content: '<USER_REQUEST>\nNow also check adaptive menu widths.\n</USER_REQUEST>',
            }) +
            '\n',
          'utf8',
        );

        const refreshedSeed = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: {
            name: 'app_preview_context_seed',
            arguments: { source: 'main_chat' },
            _meta: {
              'antigravity.google/root_conversation_id': convId,
              [META_LEASE_TOKEN_KEY]: leaseToken,
            },
          },
        });
        expect(
          (
            refreshedSeed.result as {
              structuredContent: { preview: { messageCount: number } };
            }
          ).structuredContent.preview.messageCount,
        ).toBe(3);

        const unseededRes = await sendRawJsonRpc(guiIn, nextGuiMsg, {
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: {
            name: 'app_send_session_message',
            arguments: {
              role: 'side_chat',
              message: 'Fresh unseeded question',
              contextSeed: { mode: 'none' },
              mode: 'send',
            },
            _meta: {
              'antigravity.google/root_conversation_id': convId,
              [META_LEASE_TOKEN_KEY]: leaseToken,
            },
          },
        });
        const session2 = (
          unseededRes.result as {
            structuredContent: { session: { sessionId: string; cwd: string } };
          }
        ).structuredContent.session;
        expect(session2.cwd).toBe(altWsDir);

        const settled2 = await daemonAdmin.wait(session2.sessionId, 10_000, {
          principal: {
            kind: 'mcp_app',
            appScope: 'workbench',
            verifiedOwnerConversationId: convId,
          },
        });
        expect(settled2.output).toContain('Fresh unseeded question');
        expect(settled2.output).not.toContain('<main_conversation_context>');
      } finally {
        process.chdir(prevCwd);
        guiServer.close();
        await daemonAdmin.shutdownDaemon(true).catch(() => {});
      }
    },
    45_000,
  );

  it('passes lexical rename allowlist scan with zero obsolete external-* plugin/URI/label tokens across source, plugin manifests, and docs', () => {
    const forbiddenPatterns = [
      /\bagy-external-agents\b/i,
      /\bside-external\b/i,
      /\.external-agent\b/i,
      /ui:\/\/external\//i,
      /\bExternal Side Chat\b/,
      /\bExternal Agents\b/,
      /\bExternal Subagent Transcript\b/,
      /\bhagency-external-agents\b/i,
    ];
    const allowlistedFiles = new Set([
      resolve(workspaceRoot, 'packages/host-mcp/src/generated/ui-assets.ts'),
    ]);

    const walkFiles = (dir: string, acc: string[] = []): string[] => {
      if (!existsSync(dir)) return acc;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walkFiles(full, acc);
        } else if (/\.(?:ts|mjs|json|md|css)$/.test(entry.name)) {
          acc.push(resolve(full));
        }
      }
      return acc;
    };

    const rootsToScan = [
      join(harnessPluginsRoot, 'plugins', 'agy-extra-harness'),
      join(harnessPluginsRoot, 'docs'),
      join(workspaceRoot, 'packages', 'harness-core', 'src'),
      join(workspaceRoot, 'packages', 'extra-core', 'src'),
      join(workspaceRoot, 'packages', 'driver-acp', 'src'),
      join(workspaceRoot, 'packages', 'driver-codex', 'src'),
      join(workspaceRoot, 'packages', 'host-mcp', 'src'),
    ];
    const files = rootsToScan.flatMap((r) => walkFiles(r));
    expect(files.length).toBeGreaterThan(20);

    for (const file of files) {
      if (allowlistedFiles.has(file)) continue;
      const content = readFileSync(file, 'utf8');
      for (const pat of forbiddenPatterns) {
        expect(content, `Residual obsolete token ${pat} in ${file}`).not.toMatch(pat);
      }
    }
  });

  it('re-activates open tabs and inline trajectory cards across remounts, >30s collapse/expand delays, and MCP server restarts via stateless HMAC bootNonce and launchTicket while blocking tampered tokens', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'boot-hmac-restart-'));
    const bootSecretKeyPath = join(dir, 'ui-boot-secret.key');
    let fakeNow = 1_700_000_000_000;
    try {
      const regBeforeRestart = new UiLeaseRegistry({
        bootSecretKeyPath,
        now: () => fakeNow,
      });
      const wbBootNonce = regBeforeRestart.mintBootNonce('workbench');
      const cardTicketBeforeRestart = regBeforeRestart.mintLaunchTicket({
        ticketClass: 'card',
        boundSessionId: '11111111-1111-4111-8111-111111111111',
        turnId: 'turn-1',
      });

      // Initial inline card mount activates cleanly
      const firstCardMount = await regBeforeRestart.activateView({
        callMeta: {},
        toolArgs: {},
        viewAuth: {
          bootNonce: regBeforeRestart.mintBootNonce('card'),
          launchTicket: cardTicketBeforeRestart,
        },
        currentCallOwnerId: 'conv-owner-1',
        resolveViewerAccess: async () => ({ leaseScope: 'readonly_viewer' }),
      });
      expect(firstCardMount.leaseScope).toBe('card_scoped');
      expect(firstCardMount.boundSessionId).toBe('11111111-1111-4111-8111-111111111111');
      expect(firstCardMount.turnId).toBe('turn-1');

      // Advance clock +45s (> old 15s cap) AND simulate MCP server restart (RefreshMcpServers) + user expanding collapsed `Worked for 1m` disclosure (replaying persisted CallToolResult.structuredContent.launchTicket)
      fakeNow += 45_000;
      const regAfterRestart = new UiLeaseRegistry({
        bootSecretKeyPath,
        now: () => fakeNow,
      });
      const remountedCard = await regAfterRestart.activateView({
        callMeta: {},
        toolArgs: {},
        viewAuth: {
          bootNonce: regAfterRestart.mintBootNonce('card'),
          launchTicket: cardTicketBeforeRestart,
        },
        currentCallOwnerId: 'conv-owner-1',
        resolveViewerAccess: async () => ({ leaseScope: 'readonly_viewer' }),
      });
      expect(remountedCard.leaseScope).toBe('card_scoped');
      expect(remountedCard.boundSessionId).toBe('11111111-1111-4111-8111-111111111111');

      const freshTicket = regAfterRestart.mintLaunchTicket({ ticketClass: 'workbench' });
      const activated = await regAfterRestart.activateView({
        callMeta: {},
        toolArgs: {},
        viewAuth: {
          bootNonce: wbBootNonce,
          launchTicket: freshTicket,
          hostSurfaceCaps: { openLink: true },
        },
        currentCallOwnerId: undefined,
        resolveViewerAccess: async () => ({ leaseScope: 'readonly_viewer' }),
      });
      expect(activated.viewClass).toBe('workbench');
      expect(activated.leaseScope).toBe('workbench');

      // Tampering payload or signature in HMAC-signed launchTicket MUST fail with UI_TICKET_INVALID!
      const tamperedTicket = `${cardTicketBeforeRestart.slice(0, -2)}AA`;
      await expect(
        regAfterRestart.activateView({
          callMeta: {},
          toolArgs: {},
          viewAuth: {
            bootNonce: regAfterRestart.mintBootNonce('card'),
            launchTicket: tamperedTicket,
          },
          currentCallOwnerId: 'conv-owner-1',
          resolveViewerAccess: async () => ({ leaseScope: 'readonly_viewer' }),
        }),
      ).rejects.toMatchObject({ code: 'UI_TICKET_INVALID' });

      // Tampering viewClass in HMAC-signed bootNonce (`workbench` -> `card`) MUST fail!
      const forgedNonce = wbBootNonce.replace(/^bn1_workbench_/, 'bn1_card_');
      await expect(
        regAfterRestart.activateView({
          callMeta: {},
          toolArgs: {},
          viewAuth: { bootNonce: forgedNonce, launchTicket: cardTicketBeforeRestart },
          currentCallOwnerId: undefined,
          resolveViewerAccess: async () => ({ leaseScope: 'readonly_viewer' }),
        }),
      ).rejects.toMatchObject({ code: 'UI_BOOT_INVALID' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('covers review regressions #4, #15, #26, #40, #41, #42, #43, and #44 across transcript verification, stop hook isolation, read-only waiter spills, launcher rollback, and terminal CLI routing/buffering', async () => {
    const base = makeTempDir('host-mcp-review-regs-');

    // 1. #15: Multibyte UTF-8 crossing 64 KiB backward scan chunk boundary + equal-length redaction digest change!
    const brainRoot = join(base, 'brain');
    const ownerId = '11111111-2222-4333-8444-555555555555';
    const logsDir = join(brainRoot, ownerId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const transcriptFile = join(logsDir, 'transcript.jsonl');

    // Construct a line whose multibyte CJK characters ('测试🚀') straddle the 65536-byte chunk boundary from EOF!
    const line1 = JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'SECRET_TOKEN_ALPHA_1234',
    });
    const cjkPayload = '测'.repeat(500) + '🚀'.repeat(200);
    const padLen = Math.max(100, 65_536 - Buffer.byteLength(cjkPayload, 'utf8') + 7);
    const line2 = JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: `${'A'.repeat(padLen)}${cjkPayload}`,
    });
    writeFileSync(transcriptFile, `${line1}\n${line2}\n`, 'utf8');

    const snapBefore = extractMainConversationSnapshot({
      ownerId,
      brainRoots: [brainRoot],
    });
    expect(snapBefore).toBeDefined();
    expect(snapBefore!.text).not.toContain('\uFFFD');
    expect(snapBefore!.text).toContain('SECRET_TOKEN_ALPHA_1234');

    // Equal-length redaction preserving exact file byte size and line newline offset MUST change digest!
    const redactedLine1 = JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'REDACTED_TOKEN_XXXXXXX_',
    });
    expect(Buffer.byteLength(redactedLine1, 'utf8')).toBe(Buffer.byteLength(line1, 'utf8'));
    writeFileSync(transcriptFile, `${redactedLine1}\n${line2}\n`, 'utf8');

    const snapAfterRedaction = extractMainConversationSnapshot({
      ownerId,
      brainRoots: [brainRoot],
      maxByteOffset: snapBefore!.throughByteOffset,
    });
    expect(snapAfterRedaction).toBeDefined();
    expect(snapAfterRedaction!.throughByteOffset).toBe(snapBefore!.throughByteOffset);
    expect(snapAfterRedaction!.digest).not.toBe(snapBefore!.digest);
    expect(snapAfterRedaction!.text).toContain('REDACTED_TOKEN_XXXXXXX_');

    // 2. #44: installSideCliLaunchers validates all destinations upfront before mutating `agx`!
    if (process.platform !== 'win32') {
      const binDir = join(base, 'bin-test');
      mkdirSync(binDir, { recursive: true });
      const targetScript = join(base, 'real-side-entry.mjs');
      const otherScript = join(base, 'unrelated-side-cli.js');
      writeFileSync(targetScript, '// target\n', 'utf8');
      writeFileSync(otherScript, '// other\n', 'utf8');
      const { symlinkSync, readlinkSync } = await import('node:fs');
      // First destination `agx` points to our owned targetScript (valid replacement),
      // while second destination `side-extra` is an unrelated regular file (invalid!).
      symlinkSync(targetScript, join(binDir, 'agx'));
      writeFileSync(join(binDir, 'side-extra'), 'UNRELATED_BINARY', 'utf8');

      expect(() =>
        installSideCliLaunchers({
          binDir,
          targetScript,
        }),
      ).toThrow(/Refusing to overwrite/);
      // `agx` symlink MUST remain untouched!
      expect(readlinkSync(join(binDir, 'agx'))).toBe(targetScript);

      // Also reject unrelated symlink even if substring looks like `side-cli.js`!
      rmSync(join(binDir, 'agx'), { force: true });
      rmSync(join(binDir, 'side-extra'), { force: true });
      symlinkSync(otherScript, join(binDir, 'agx'));
      expect(() =>
        installSideCliLaunchers({
          binDir,
          targetScript,
        }),
      ).toThrow(/Refusing to overwrite unrelated existing symlink/);
    }

    // 3. #4 & #43: runWaitCli streams long output without evicting expired private retained sessions, cleans expired owned spills, preserves unrelated .txt, and calls ackDelivery!
    const waitPersistBase = join(base, 'wait-data');
    const schemaPersistDir = join(waitPersistBase, 's2');
    const expiredSessDir = join(
      schemaPersistDir,
      'retained-sessions',
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );
    mkdirSync(expiredSessDir, { recursive: true });
    const expiredHeaderPath = join(expiredSessDir, 'session.json');
    writeFileSync(
      expiredHeaderPath,
      JSON.stringify({
        schemaVersion: 2,
        sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        role: 'side_chat',
        sideChatAccess: 'ui_private',
        revision: 1,
        cwd: base,
        pinnedChoices: {
          driver: 'acp',
          agentId: 'dsh',
          targetId: 'dsh',
          permissionTier: 'workspace-write',
        },
        nativeBindings: [
          {
            generation: 1,
            driver: 'acp',
            targetId: 'dsh',
            nativeSessionId: 'priv-should-survive',
            turnRange: [1, 1],
            boundAt: 1000,
          },
        ],
        turnCount: 1,
        latestSeq: 1,
        createdAt: 1000,
        updatedAt: 1000, // 56 years old -> would be evicted if wait-cli constructed writable RetainedTranscriptStore!
      }),
      'utf8',
    );
    const waitOutputsDir = join(waitPersistBase, 'wait-outputs');
    mkdirSync(waitOutputsDir, { recursive: true });
    const unrelatedNote = join(waitOutputsDir, 'keep-my-notes.txt');
    const expiredOwnedSpill = join(
      waitOutputsDir,
      'output-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb-turn-1-1000.txt',
    );
    writeFileSync(unrelatedNote, 'user note', 'utf8');
    writeFileSync(expiredOwnedSpill, 'old spill', 'utf8');
    const { utimesSync } = await import('node:fs');
    const oldDate = new Date(Date.now() - 48 * 3600_000);
    utimesSync(unrelatedNote, oldDate, oldDate);
    utimesSync(expiredOwnedSpill, oldDate, oldDate);

    let ackedTurns = 0;
    const fakeWaitClient = {
      async wait() {
        return {
          status: 'settled',
          settled: true,
          stopReason: 'completed',
          turnId: 'turn-1',
          output: 'FIRST_PAGE_',
          outputTruncated: true,
          outputTotalChars: 22,
          session: {
            sessionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            role: 'subagent',
            revision: 1,
            agentId: 'dsh',
            driver: 'acp',
            targetId: 'dsh',
            cwd: base,
            reviewLocked: false,
            permissionTier: 'workspace-write',
            state: 'idle',
            canSend: true,
            capabilities: { steer: true, resume: true },
            turnCount: 1,
            latestSeq: 2,
            pendingRequestCount: 0,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            transcriptFileUri: `file://${join(schemaPersistDir, 'retained-sessions', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'subagent.transcript.md')}`,
          },
          pendingRequests: [],
        };
      },
      async peek() {
        return {
          outputSlice: 'SECOND_PAGE',
          outputHasMore: false,
        };
      },
      async ackDelivery() {
        ackedTurns += 1;
        return { acknowledged: true };
      },
    } as unknown as DaemonClient;

    let waitStdout = '';
    await runWaitCli(
      [
        '--session',
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        '--wait-token=-tok-1234567890',
        '--data-dir',
        waitPersistBase,
        '--max-inline-bytes',
        '8',
      ],
      {
        daemonClient: fakeWaitClient,
        writeStdout: (t) => {
          waitStdout += t;
        },
      },
    );
    expect(existsSync(expiredHeaderPath)).toBe(true);
    expect(existsSync(unrelatedNote)).toBe(true);
    expect(existsSync(expiredOwnedSpill)).toBe(false);
    expect(ackedTurns).toBe(1);
    expect(waitStdout).toContain('saved to outputFile');

    // 4. #40, #41 & #42: side-cli fails on missing --session without creating, restricts --ui reuse to canonical cwd, processes 300-line single chunk without drops, and enforces --timeout-ms on first send with exitCode=1!
    const wsAlpha = join(base, 'ws-alpha');
    const wsBeta = join(base, 'ws-beta');
    mkdirSync(wsAlpha, { recursive: true });
    mkdirSync(wsBeta, { recursive: true });

    let sendCalls: Array<Record<string, unknown>> = [];
    const makeSummaryForCli = (id: string, cwd: string) => ({
      sessionId: id,
      role: 'side_chat' as const,
      sideChatAccess: 'ui_private' as const,
      revision: 1,
      agentId: 'dsh',
      driver: 'acp' as const,
      targetId: 'dsh',
      cwd,
      reviewLocked: false,
      permissionTier: 'workspace-write' as const,
      state: 'idle' as const,
      canSend: true,
      capabilities: { steer: true, resume: true },
      turnCount: 1,
      latestSeq: 2,
      pendingRequestCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const recordingCliClient = {
      async peek() {
        throw new Error('SESSION_NOT_FOUND: Unknown session missing-id');
      },
      async listSessions() {
        return [makeSummaryForCli('dddddddd-dddd-4ddd-8ddd-dddddddddddd', wsBeta)];
      },
      async sendSideChat(input: Record<string, unknown>) {
        sendCalls.push(input);
        return {
          status: 'idle',
          settled: true,
          stopReason: 'completed',
          turnId: `turn-${sendCalls.length}`,
          output: `ok-${sendCalls.length}`,
          session: makeSummaryForCli(
            (input.sessionId as string | undefined) ?? 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
            (input.cwd as string | undefined) ?? wsAlpha,
          ),
          pendingRequests: [],
        };
      },
    } as unknown as DaemonClient;

    // #40a: `--session missing-id --prompt hi` fails before sending or creating!
    const outStream1 = new PassThrough();
    await expect(
      runSideCli(['--cwd', wsAlpha, '--session', 'missing-id', '--prompt', 'hi'], {
        daemonClient: recordingCliClient,
        output: outStream1,
      }),
    ).rejects.toThrow(/missing-id/);
    expect(sendCalls).toHaveLength(0);

    // #40b: `--ui --cwd wsAlpha --prompt hi` does NOT send to wsBeta's session!
    const outStream2 = new PassThrough();
    await runSideCli(['--ui', '--cwd', wsAlpha, '--prompt', 'hi'], {
      daemonClient: recordingCliClient,
      output: outStream2,
    });
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.sessionId).toBeUndefined();
    expect(sendCalls[0]?.cwd).toBe(wsAlpha);

    // #42: 300 lines written in a single stream chunk execute all 300 sends!
    sendCalls = [];
    const replIn = new PassThrough();
    const replOut = new PassThrough();
    const replPromise = runSideCli(['--cwd', wsAlpha], {
      daemonClient: recordingCliClient,
      input: replIn,
      output: replOut,
    });
    const threeHundredLines =
      Array.from({ length: 300 }, (_, i) => `msg-${i + 1}`).join('\n') + '\n/quit\n';
    replIn.end(threeHundredLines);
    await replPromise;
    expect(sendCalls).toHaveLength(300);

    // #41: `--timeout-ms 50` aborts slow first sendSideChat and sets process.exitCode = 1!
    const prevExitCode = process.exitCode;
    let firstSendWaitMs = 0;
    const slowClient = {
      async listSessions() {
        return [];
      },
      async sendSideChat(
        input: Record<string, unknown>,
        opts?: { readonly signal?: AbortSignal },
      ) {
        firstSendWaitMs = Number(input.waitMs ?? 0);
        await new Promise<void>((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
        throw new Error('unreachable');
      },
      async cancel() {
        return {};
      },
    } as unknown as DaemonClient;
    try {
      process.exitCode = 0;
      const slowOut = new PassThrough();
      await runSideCli(['--cwd', wsAlpha, '--timeout-ms', '50', '--prompt', 'slow-turn'], {
        daemonClient: slowClient,
        output: slowOut,
      });
      expect(firstSendWaitMs).toBeLessThanOrEqual(50);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = prevExitCode;
    }

    // 5. #26: Stop hook with unwritable PLUGIN_DATA cache directory still exits 0 without throwing!
    if (process.platform !== 'win32') {
      const hookScript = resolve(workspaceRoot, 'packages/host-mcp/dist/hook-stop.js');
      if (existsSync(hookScript)) {
        const unwritablePluginData = join(base, 'plugin-data-file-blocker');
        writeFileSync(unwritablePluginData, 'not-a-directory', 'utf8');
        const payload = JSON.stringify({
          conversation_id: ownerId,
          stop_reason: 'USER_CANCELED',
          cwd: wsAlpha,
        });
        const out = execFileSync(
          process.execPath,
          ['-e', `import(${JSON.stringify(hookScript)}).then(m => m.runStopHook(['stop']))`],
          {
            input: payload,
            encoding: 'utf8',
            env: {
              ...process.env,
              PLUGIN_DATA: unwritablePluginData,
              XDG_RUNTIME_DIR: join(base, 'nonexistent-daemon-run'),
            },
          },
        );
        expect(out.trim()).toBe('{}');
      }
    }
  });

  it('serves workspace file browsing, reading, pinning, and filtered search strictly over authorized workbench leases', async () => {
    const base = makeTempDir('hagency-mcp-files-');
    const stateDir = join(base, 'state');
    const dataDir = join(base, 'data');
    const wsAuth = join(base, 'ws-auth');
    const wsOther = join(base, 'ws-other');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(stateDir, 0o700);
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(wsAuth, 'src'), { recursive: true });
    mkdirSync(wsOther, { recursive: true });
    writeFileSync(join(wsAuth, '.gitignore'), 'ignored.log\n');
    writeFileSync(join(wsAuth, 'ignored.log'), 'hello ignored\n');
    writeFileSync(join(wsAuth, 'src', 'hello.ts'), 'export const x = 1;\n');
    writeFileSync(join(wsOther, 'secret.txt'), 'secret\n');
    symlinkSync(wsOther, join(wsAuth, 'library'), process.platform === 'win32' ? 'junction' : 'dir');

    const guiIn = new PassThrough();
    const guiOut = new PassThrough();
    const nextMsg = createLineReader(guiOut);
    const guiServer = await createAndStartMcpServer({
      pluginDataDir: dataDir,
      customStateDir: stateDir,
      sharedTransport: true,
      stdin: guiIn,
      stdout: guiOut,
    });
    const daemonAdmin = new DaemonClient({
      daemonEntryScript: join(workspaceRoot, 'packages', 'host-mcp', 'dist', 'daemon-main.js'),
      customStateDir: stateDir,
      autoStart: true,
    });

    try {
      await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {
            extensions: {
              'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
            },
          },
          clientInfo: { name: 'AgyFilesTest', version: '1.0' },
        },
      });

      const wbRead = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/read',
        params: { uri: WORKBENCH_RESOURCE_URI },
      });
      const wbNonce = /<meta\s+name="extra-view-boot"\s+content="([^"]+)">/.exec(
        (wbRead.result as { contents: Array<{ text: string }> }).contents[0]!.text,
      )![1]!;

      const opened = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'open_side_chat',
          arguments: { cwd: wsAuth },
        },
      });
      const launchTicket = (opened.result as { structuredContent: { launchTicket: string } })
        .structuredContent.launchTicket;

      const activated = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'app_activate_view',
          arguments: {
            [VIEW_AUTH_ARG_KEY]: {
              bootNonce: wbNonce,
              launchTicket,
              hostSurfaceCaps: { message: false },
            },
          },
        },
      });
      const leaseToken = (activated.result as { structuredContent: { leaseToken: string } })
        .structuredContent.leaseToken;

      // Register wsAuth explicitly so it is authorized
      await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'app_register_workspace',
          arguments: { path: wsAuth, [VIEW_AUTH_ARG_KEY]: { leaseToken } },
        },
      });

      // 1. Authorized directory list succeeds; unauthorized arbitrary cwd fails closed (P1-1)
      const listOk = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'app_list_workspace_directory',
          arguments: { cwd: wsAuth, [VIEW_AUTH_ARG_KEY]: { leaseToken } },
        },
      });
      expect((listOk.result as { isError?: boolean }).isError).toBeUndefined();
      const entries = (
        listOk.result as { structuredContent: { entries: Array<{ name: string }> } }
      ).structuredContent.entries;
      expect(entries.map((e) => e.name)).toContain('src');
      expect(entries.find((e) => e.name === 'library')).toMatchObject({
        kind: 'directory', linkState: 'resolved', readOnly: true, canUnlink: true,
      });
      const linkedCall = (id: number, name: string, relativePath: string, extra = {}) =>
        sendRawJsonRpc(guiIn, nextMsg, {
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name,
            arguments: { cwd: wsAuth, relativePath, ...extra, [VIEW_AUTH_ARG_KEY]: { leaseToken } },
          },
        });
      const found = await linkedCall(104, 'app_search_workspace_text', 'src', { query: 'CONST' });
      expect(found.result).toMatchObject({
        structuredContent: {
          matches: [{ relativePath: 'src/hello.ts', hit: { line: 1, preview: 'export const x = 1;' } }],
          truncated: false,
        },
      });
      const invalid = await linkedCall(106, 'app_search_workspace_text', 'src', { query: 'line\nbreak' });
      expect(invalid.result).toMatchObject({ isError: true });
      const denied = await linkedCall(105, 'app_search_workspace_text', 'library', { query: 'secret' });
      expect(denied.result).toMatchObject({ isError: true });
      const linkedRead = await linkedCall(101, 'app_read_workspace_file', 'library/secret.txt');
      expect(linkedRead.result).toMatchObject({
        structuredContent: { relativePath: 'library/secret.txt', content: 'secret\n', editable: false, readOnly: true },
      });
      const unlink = { permanent: true, linkOnly: true };
      const staleLink = await linkedCall(102, 'app_delete_workspace_entry', 'src', unlink);
      expect(staleLink.result).toMatchObject({
        isError: true, structuredContent: { errorCode: 'CONFLICT_FILE_MODIFIED' },
      });
      const removed = await linkedCall(103, 'app_delete_workspace_entry', 'library', unlink);
      expect(removed.result).toMatchObject({ structuredContent: { relativePath: 'library' } });
      expect(existsSync(join(wsAuth, 'library'))).toBe(false);
      expect(readFileSync(join(wsOther, 'secret.txt'), 'utf8')).toBe('secret\n');

      const listDenied = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'app_list_workspace_directory',
          arguments: { cwd: wsOther, [VIEW_AUTH_ARG_KEY]: { leaseToken } },
        },
      });
      expect((listDenied.result as { isError?: boolean }).isError).toBe(true);
      expect(
        (listDenied.result as { structuredContent?: { errorCode?: string } }).structuredContent
          ?.errorCode,
      ).toBe('AUTH_POLICY_VIOLATION');

      // 2. Read file succeeds; reading directory returns IS_DIRECTORY structured errorCode across daemon IPC
      const readOk = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'app_read_workspace_file',
          arguments: {
            cwd: wsAuth,
            relativePath: 'src/hello.ts',
            [VIEW_AUTH_ARG_KEY]: { leaseToken },
          },
        },
      });
      expect(
        (readOk.result as { structuredContent: { content: string } }).structuredContent.content,
      ).toBe('export const x = 1;\n');

      const readDir = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'app_read_workspace_file',
          arguments: {
            cwd: wsAuth,
            relativePath: 'src',
            [VIEW_AUTH_ARG_KEY]: { leaseToken },
          },
        },
      });
      expect((readDir.result as { isError?: boolean }).isError).toBe(true);
      expect(
        (readDir.result as { structuredContent?: { errorCode?: string } }).structuredContent
          ?.errorCode,
      ).toBe('IS_DIRECTORY');

      // 3. Pin file -> projected in app_query_workbench_sessions, then unpin
      const pinRes = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'app_update_pinned_file',
          arguments: {
            workspaceCwd: wsAuth,
            relativePath: 'src/hello.ts',
            pinned: true,
            [VIEW_AUTH_ARG_KEY]: { leaseToken },
          },
        },
      });
      expect(
        (pinRes.result as { structuredContent: { pinnedFiles: Array<{ relativePath: string }> } })
          .structuredContent.pinnedFiles[0]?.relativePath,
      ).toBe('src/hello.ts');

      const queried = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'app_query_workbench_sessions',
          arguments: { [VIEW_AUTH_ARG_KEY]: { leaseToken } },
        },
      });
      expect(
        (queried.result as { structuredContent: { pinnedFiles: Array<{ relativePath: string }> } })
          .structuredContent.pinnedFiles[0]?.relativePath,
      ).toBe('src/hello.ts');

      // 4. Custom workbench search filters (`respectGitignore: false`, `limit: 100`)
      const searchIgnored = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'app_search_workspace_files',
          arguments: {
            cwd: wsAuth,
            query: 'ignored',
            limit: 100,
            respectGitignore: false,
            [VIEW_AUTH_ARG_KEY]: { leaseToken },
          },
        },
      });
      expect(
        (searchIgnored.result as { structuredContent: { items: Array<{ path: string }> } })
          .structuredContent.items
          .map((i) => i.path),
      ).toContain('ignored.log');

      // 5. Atomic write-back with expectedSha256, conflict detection, and force overwrite
      const readSha = (
        readOk.result as { structuredContent: { contentSha256: string } }
      ).structuredContent.contentSha256;
      expect(readSha).toMatch(/^[0-9a-f]{64}$/);
      const writeOk = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: {
          name: 'app_write_workspace_file',
          arguments: {
            cwd: wsAuth,
            relativePath: 'src/hello.ts',
            content: 'export const greeting = "saved";\n',
            expectedSha256: readSha,
            [VIEW_AUTH_ARG_KEY]: { leaseToken },
          },
        },
      });
      const writeOkRes = writeOk.result as {
        isError?: boolean;
        structuredContent: { contentSha256: string; size: number };
      };
      expect(writeOkRes.isError).toBeUndefined();
      expect(writeOkRes.structuredContent.contentSha256).not.toBe(readSha);

      // Stale expectedSha256 rejected with structured CONFLICT_FILE_MODIFIED
      const writeConflict = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: {
          name: 'app_write_workspace_file',
          arguments: {
            cwd: wsAuth,
            relativePath: 'src/hello.ts',
            content: 'stale overwrite',
            expectedSha256: readSha,
            [VIEW_AUTH_ARG_KEY]: { leaseToken },
          },
        },
      });
      expect((writeConflict.result as { isError?: boolean }).isError).toBe(true);
      expect(
        (writeConflict.result as { structuredContent?: { errorCode?: string; details?: { currentSha256?: string } } })
          .structuredContent,
      ).toMatchObject({
        errorCode: 'CONFLICT_FILE_MODIFIED',
        details: { currentSha256: writeOkRes.structuredContent.contentSha256 },
      });

      // Model-flagged write call denied
      const modelWriteCall = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 16,
        method: 'tools/call',
        params: {
          name: 'app_write_workspace_file',
          arguments: {
            cwd: wsAuth,
            relativePath: 'src/hello.ts',
            content: 'blocked',
            force: true,
            [VIEW_AUTH_ARG_KEY]: { leaseToken },
          },
          _meta: { progressToken: 'model-tok' },
        },
      });
      expect((modelWriteCall.result as { isError?: boolean }).isError).toBe(true);
      expect(
        (modelWriteCall.result as { structuredContent?: { errorCode?: string } }).structuredContent
          ?.errorCode,
      ).toBe('AUTH_DENIED');

      // 6. Create file/folder, rename/move with pinned migration, conflict error, reveal traversal check, and model-caller AUTH_DENIED
      const createDirOk = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 17,
        method: 'tools/call',
        params: {
          name: 'app_create_workspace_directory',
          arguments: {
            cwd: wsAuth,
            relativePath: 'archive',
            [VIEW_AUTH_ARG_KEY]: { leaseToken },
          },
        },
      });
      expect((createDirOk.result as { isError?: boolean }).isError).toBeUndefined();
      expect(
        (createDirOk.result as { structuredContent: { relativePath: string; kind: string } })
          .structuredContent,
      ).toMatchObject({ relativePath: 'archive', kind: 'directory' });

      const createFileOk = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 18,
        method: 'tools/call',
        params: {
          name: 'app_create_workspace_file',
          arguments: {
            cwd: wsAuth,
            relativePath: 'archive/new-note.md',
            [VIEW_AUTH_ARG_KEY]: { leaseToken },
          },
        },
      });
      expect((createFileOk.result as { isError?: boolean }).isError).toBeUndefined();
      expect(
        (createFileOk.result as { structuredContent: { relativePath: string; kind: string } })
          .structuredContent,
      ).toMatchObject({ relativePath: 'archive/new-note.md', kind: 'file' });

      // Duplicate file creation returns structured ALREADY_EXISTS
      const createDup = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 19,
        method: 'tools/call',
        params: {
          name: 'app_create_workspace_file',
          arguments: {
            cwd: wsAuth,
            relativePath: 'archive/new-note.md',
            [VIEW_AUTH_ARG_KEY]: { leaseToken },
          },
        },
      });
      expect((createDup.result as { isError?: boolean }).isError).toBe(true);
      expect(
        (createDup.result as { structuredContent?: { errorCode?: string } }).structuredContent
          ?.errorCode,
      ).toBe('ALREADY_EXISTS');

      // Move/rename pinned file `src/hello.ts` -> `archive/hello-moved.ts` migrates pinnedFiles!
      const movePinned = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: {
          name: 'app_rename_workspace_entry',
          arguments: {
            cwd: wsAuth,
            oldRelativePath: 'src/hello.ts',
            newRelativePath: 'archive/hello-moved.ts',
            [VIEW_AUTH_ARG_KEY]: { leaseToken },
          },
        },
      });
      expect((movePinned.result as { isError?: boolean }).isError).toBeUndefined();
      expect(
        (
          movePinned.result as {
            structuredContent: {
              newRelativePath: string;
              pinnedFiles?: Array<{ relativePath: string }>;
            };
          }
        ).structuredContent,
      ).toMatchObject({
        newRelativePath: 'archive/hello-moved.ts',
      });
      expect(
        (
          movePinned.result as {
            structuredContent: { pinnedFiles?: Array<{ relativePath: string }> };
          }
        ).structuredContent.pinnedFiles?.map((p) => p.relativePath),
      ).toContain('archive/hello-moved.ts');

      // Reveal traversal outside workspace rejected before spawning anything
      const revealTraversal = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'app_reveal_in_file_manager',
          arguments: {
            cwd: wsAuth,
            relativePath: '../ws-other/secret.txt',
            [VIEW_AUTH_ARG_KEY]: { leaseToken },
          },
        },
      });
      expect((revealTraversal.result as { isError?: boolean }).isError).toBe(true);
      expect(
        (revealTraversal.result as { structuredContent?: { errorCode?: string } })
          .structuredContent?.errorCode,
      ).toBe('OUTSIDE_WORKSPACE');

      // 7. Delete workspace entry (permanent delete with pinned cleanup, non-win32 permanent=false rejection, traversal rejection, model-caller AUTH_DENIED)
      if (process.platform !== 'win32') {
        const trashRejected = await sendRawJsonRpc(guiIn, nextMsg, {
          jsonrpc: '2.0',
          id: 26,
          method: 'tools/call',
          params: {
            name: 'app_delete_workspace_entry',
            arguments: {
              cwd: wsAuth,
              relativePath: 'archive/new-note.md',
              permanent: false,
              [VIEW_AUTH_ARG_KEY]: { leaseToken },
            },
          },
        });
        expect((trashRejected.result as { isError?: boolean }).isError).toBe(true);
        expect(
          (trashRejected.result as { structuredContent?: { errorCode?: string } }).structuredContent
            ?.errorCode,
        ).toBe('INVALID_NAME');
      }

      const deleteDirOk = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 27,
        method: 'tools/call',
        params: {
          name: 'app_delete_workspace_entry',
          arguments: {
            cwd: wsAuth,
            relativePath: 'archive',
            permanent: true,
            [VIEW_AUTH_ARG_KEY]: { leaseToken },
          },
        },
      });
      expect((deleteDirOk.result as { isError?: boolean }).isError).toBeUndefined();
      expect(
        (
          deleteDirOk.result as {
            structuredContent: {
              relativePath: string;
              kind: string;
              permanent: boolean;
              pinnedFiles?: Array<{ relativePath: string }>;
            };
          }
        ).structuredContent,
      ).toMatchObject({
        relativePath: 'archive',
        kind: 'directory',
        permanent: true,
      });
      expect(
        (
          deleteDirOk.result as {
            structuredContent: { pinnedFiles?: Array<{ relativePath: string }> };
          }
        ).structuredContent.pinnedFiles?.some((p) => p.relativePath === 'archive/hello-moved.ts'),
      ).toBe(false);
      expect(existsSync(join(wsAuth, 'archive'))).toBe(false);

      const deleteTraversal = await sendRawJsonRpc(guiIn, nextMsg, {
        jsonrpc: '2.0',
        id: 28,
        method: 'tools/call',
        params: {
          name: 'app_delete_workspace_entry',
          arguments: {
            cwd: wsAuth,
            relativePath: '../ws-other/secret.txt',
            permanent: true,
            [VIEW_AUTH_ARG_KEY]: { leaseToken },
          },
        },
      });
      expect((deleteTraversal.result as { isError?: boolean }).isError).toBe(true);
      expect(
        (deleteTraversal.result as { structuredContent?: { errorCode?: string } }).structuredContent
          ?.errorCode,
      ).toBe('OUTSIDE_WORKSPACE');

      // Model-flagged calls denied across create, rename, reveal, delete, and read
      for (const [id, toolName, toolArgs] of [
        [13, 'app_read_workspace_file', { cwd: wsAuth, relativePath: 'README.md' }],
        [22, 'app_create_workspace_file', { cwd: wsAuth, relativePath: 'blocked.ts' }],
        [23, 'app_create_workspace_directory', { cwd: wsAuth, relativePath: 'blocked-dir' }],
        [
          24,
          'app_rename_workspace_entry',
          { cwd: wsAuth, oldRelativePath: 'README.md', newRelativePath: 'x.ts' },
        ],
        [25, 'app_reveal_in_file_manager', { cwd: wsAuth, relativePath: 'README.md' }],
        [
          29,
          'app_delete_workspace_entry',
          { cwd: wsAuth, relativePath: 'README.md', permanent: true },
        ],
      ] as const) {
        const modelCall = await sendRawJsonRpc(guiIn, nextMsg, {
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: toolName,
            arguments: {
              ...toolArgs,
              [VIEW_AUTH_ARG_KEY]: { leaseToken },
            },
            _meta: { progressToken: 'model-tok' },
          },
        });
        expect((modelCall.result as { isError?: boolean }).isError).toBe(true);
        expect(
          (modelCall.result as { structuredContent?: { errorCode?: string } }).structuredContent
            ?.errorCode,
        ).toBe('AUTH_DENIED');
      }
    } finally {
      await daemonAdmin.shutdownDaemon(true).catch(() => {});
      daemonAdmin.disconnect();
      guiServer.close();
    }
  }, 30_000);

  it('aligns aux_pane workspace across per-conversation transcripts, ConversationService projectId resolution, live roots/list refresh, and open_files entrypoint', async () => {
    const tmpRoot = makeTempDir('agy-align-');
    const wsHagency = join(tmpRoot, 'hagency-kit');
    const wsPsycheval = join(tmpRoot, 'psycheval');
    const wsGamma = join(tmpRoot, 'gamma');
    mkdirSync(wsHagency, { recursive: true });
    mkdirSync(wsPsycheval, { recursive: true });
    mkdirSync(wsGamma, { recursive: true });

    const dataDir = join(tmpRoot, 'plugin-data');
    const stateDir = join(tmpRoot, 'state');
    const brainRoot = join(tmpRoot, 'brain');
    mkdirSync(dataDir, { recursive: true });

    // Record a past psycheval conversation via hook-stop with projectId="proj-psycheval"
    const pastPsyConvId = 'conv-psy-past';
    const newPsyConvId = 'conv-psy-new-empty';
    const transcriptConvId = 'conv-gamma-transcript';
    const rootsConvId = 'conv-roots-dynamic';

    // Write transcript with Command Working Directory at the HEAD (followed by >260 KiB padding so tail scan misses it!)
    const gammaLogDir = join(brainRoot, transcriptConvId, '.system_generated', 'logs');
    mkdirSync(gammaLogDir, { recursive: true });
    writeFileSync(
      join(gammaLogDir, 'transcript.jsonl'),
      `${JSON.stringify({ source: 'SYSTEM', type: 'INIT', content: `Active Workspaces:\n- ${wsGamma}\nCommand Working Directory: ${wsGamma}` })}\n` +
        `${JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'x'.repeat(270 * 1024) })}\n`,
    );

    // Pre-populate projectId mapping via hook-stop record for pastPsyConvId -> wsPsycheval
    mkdirSync(join(dataDir, 'workspaces'), { recursive: true });
    writeFileSync(
      join(dataDir, 'workspaces', `${pastPsyConvId}.json`),
      JSON.stringify({ cwd: wsPsycheval, projectId: 'proj-psycheval', updatedAt: Date.now() }),
    );

    // Mock Antigravity ConversationService HTTP+JSON server
    const convServer = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
          string,
          unknown
        >;
        if (req.url === '/product.v1.ConversationService/GetConversation') {
          if (body.conversationId === newPsyConvId) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: newPsyConvId,
                metadata: { projectId: 'proj-psycheval', rootConversationId: newPsyConvId },
              }),
            );
            return;
          }
          res.writeHead(404);
          res.end('{}');
          return;
        }
        if (req.url === '/product.v1.ConversationService/ListConversations') {
          if (body.projectId === 'proj-psycheval') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                conversations: [
                  { id: newPsyConvId, metadata: { projectId: 'proj-psycheval' } },
                  { id: pastPsyConvId, metadata: { projectId: 'proj-psycheval' } },
                ],
              }),
            );
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversations: [] }));
          return;
        }
        res.writeHead(404);
        res.end('{}');
      });
    });
    await new Promise<void>((r) => convServer.listen(0, '127.0.0.1', () => r()));
    const convPort = (convServer.address() as { port: number }).port;

    // Plugin data dir sits at <tmpRoot>/plugin_data/agy-extra-harness so discoverBrainRootDirs finds <tmpRoot>/brain
    const structuredPluginDataDir = join(tmpRoot, 'plugin_data', 'agy-extra-harness');
    mkdirSync(join(structuredPluginDataDir, 'workspaces'), { recursive: true });
    writeFileSync(
      join(structuredPluginDataDir, 'workspaces', `${pastPsyConvId}.json`),
      JSON.stringify({ cwd: wsPsycheval, projectId: 'proj-psycheval', updatedAt: Date.now() }),
    );

    const guiIn = new PassThrough();
    const guiOut = new PassThrough();
    const nextMsg = createLineReader(guiOut);
    let currentClientRoots = [pathToFileURL(wsHagency).href];

    // Helper that automatically answers server->client `roots/list` requests while awaiting client RPC response
    const rpcWithRoots = async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
      guiIn.write(`${JSON.stringify(payload)}\n`);
      while (true) {
        const msg = await nextMsg();
        if (msg.method === 'roots/list' && msg.id !== undefined) {
          guiIn.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { roots: currentClientRoots.map((uri) => ({ uri })) },
            })}\n`,
          );
          continue;
        }
        if (msg.id === payload.id) return msg;
      }
    };

    const guiServer = await createAndStartMcpServer({
      pluginDataDir: structuredPluginDataDir,
      customStateDir: stateDir,
      sharedTransport: true,
      conversationServiceBaseUrl: `http://127.0.0.1:${convPort}`,
      conversationServiceCsrfToken: 'test-csrf',
      stdin: guiIn,
      stdout: guiOut,
    });
    const daemonAdmin = new DaemonClient({
      daemonEntryScript: join(workspaceRoot, 'packages', 'host-mcp', 'dist', 'daemon-main.js'),
      customStateDir: stateDir,
      autoStart: true,
    });

    try {
      await rpcWithRoots({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {
            roots: { listChanged: true },
            extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
          },
          clientInfo: { name: 'antigravity-app', version: '2.0.0' },
        },
      });
      // Initialized triggers initial roots/list -> caches wsHagency!
      guiIn.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
      const initRootsReq = await nextMsg();
      expect(initRootsReq.method).toBe('roots/list');
      guiIn.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: initRootsReq.id,
          result: { roots: [{ uri: pathToFileURL(wsHagency).href }] },
        })}\n`,
      );

      const wbRead = await rpcWithRoots({
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/read',
        params: { uri: WORKBENCH_RESOURCE_URI },
      });
      const wbNonce = /<meta\s+name="extra-view-boot"\s+content="([^"]+)">/.exec(
        (wbRead.result as { contents: Array<{ text: string }> }).contents[0]!.text,
      )![1]!;

      // 1. Long transcript conversation (wsGamma) MUST beat stale connection-global roots/list (wsHagency)!
      const openGamma = await rpcWithRoots({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'open_side_chat',
          arguments: {},
          _meta: { 'antigravity.google/root_conversation_id': transcriptConvId },
        },
      });
      const gammaTicket = (openGamma.result as { structuredContent: { launchTicket: string } })
        .structuredContent.launchTicket;
      const actGamma = await rpcWithRoots({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'app_activate_view',
          arguments: {
            [VIEW_AUTH_ARG_KEY]: {
              bootNonce: wbNonce,
              launchTicket: gammaTicket,
              hostSurfaceCaps: { message: true, updateModelContext: true },
            },
          },
          _meta: { 'antigravity.google/root_conversation_id': transcriptConvId },
        },
      });
      const gammaSnap = (
        actGamma.result as {
          structuredContent: {
            snapshot: { defaultWorkspaceCwd?: string; conversationWorkspaceCwd?: string };
          };
        }
      ).structuredContent.snapshot;
      expect(gammaSnap.defaultWorkspaceCwd).toBe(wsGamma);
      expect(gammaSnap.conversationWorkspaceCwd).toBe(wsGamma);

      // 2. Brand-new empty psycheval conversation (zero hook record, zero transcript) aligns via ConversationService projectId + open_files returns initialView="files"!
      const openPsyFiles = await rpcWithRoots({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'open_files',
          arguments: {},
          _meta: { 'antigravity.google/root_conversation_id': newPsyConvId },
        },
      });
      const psySc = (
        openPsyFiles.result as {
          structuredContent: { mode: string; launchTicket: string; initialView?: string };
        }
      ).structuredContent;
      expect(psySc.mode).toBe('boot');
      expect(psySc.initialView).toBe('files');

      const actPsy = await rpcWithRoots({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'app_activate_view',
          arguments: {
            [VIEW_AUTH_ARG_KEY]: {
              bootNonce: wbNonce,
              launchTicket: psySc.launchTicket,
              hostSurfaceCaps: { message: true, updateModelContext: true },
            },
          },
          _meta: { 'antigravity.google/root_conversation_id': newPsyConvId },
        },
      });
      const psySnap = (
        actPsy.result as {
          structuredContent: {
            snapshot: { defaultWorkspaceCwd?: string; conversationWorkspaceCwd?: string };
          };
        }
      ).structuredContent.snapshot;
      expect(psySnap.defaultWorkspaceCwd).toBe(wsPsycheval);
      expect(psySnap.conversationWorkspaceCwd).toBe(wsPsycheval);
      // Sibling-derived hints MUST remain in-memory only and NEVER overwrite projects/<id>.json on disk!
      expect(existsSync(join(structuredPluginDataDir, 'projects', 'proj-psycheval.json'))).toBe(
        false,
      );

      // 3. When host switches active roots dynamically without list_changed, open_side_chat live-refreshes roots/list instead of staying stuck on wsHagency!
      currentClientRoots = [pathToFileURL(wsPsycheval).href];
      const openRoots = await rpcWithRoots({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'open_side_chat',
          arguments: {},
          _meta: { 'antigravity.google/root_conversation_id': rootsConvId },
        },
      });
      const rootsTicket = (openRoots.result as { structuredContent: { launchTicket: string } })
        .structuredContent.launchTicket;
      const actRoots = await rpcWithRoots({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'app_activate_view',
          arguments: {
            [VIEW_AUTH_ARG_KEY]: {
              bootNonce: wbNonce,
              launchTicket: rootsTicket,
              hostSurfaceCaps: { message: true, updateModelContext: true },
            },
          },
          _meta: { 'antigravity.google/root_conversation_id': rootsConvId },
        },
      });
      const rootsSnap = (
        actRoots.result as {
          structuredContent: {
            snapshot: { defaultWorkspaceCwd?: string; conversationWorkspaceCwd?: string };
          };
        }
      ).structuredContent.snapshot;
      expect(rootsSnap.defaultWorkspaceCwd).toBe(wsPsycheval);
      expect(rootsSnap.conversationWorkspaceCwd).toBe(wsPsycheval);
    } finally {
      await new Promise<void>((r) => convServer.close(() => r()));
      await daemonAdmin.shutdownDaemon(true).catch(() => {});
      daemonAdmin.disconnect();
      guiServer.close();
    }
  }, 30_000);

  it('uses effectivePluginDataDir for app_update_pinned_file (#17), does not cache transient ConversationService errors (#15), and settles pending roots/list RPCs on close (#18)', async () => {
    const tmpRoot = makeTempDir('hagency-mcp-review-');
    const stateDir = join(tmpRoot, 'state');
    const ws = join(tmpRoot, 'ws');
    const defaultPluginDataDir = join(tmpRoot, 'plugin_data', 'agy-extra-harness');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    chmodSync(stateDir, 0o700);
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(defaultPluginDataDir, 'projects'), { recursive: true });
    writeFileSync(join(ws, 'note.md'), '# Note\n', 'utf8');

    const flakyConvId = '55555555-5555-4555-8555-555555555555';
    writeFileSync(
      join(defaultPluginDataDir, 'projects', 'proj-flaky.json'),
      JSON.stringify({ cwd: ws, projectId: 'proj-flaky', updatedAt: Date.now() }),
    );

    let convAttempts = 0;
    const convServer = createHttpServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += String(c);
      });
      req.on('end', () => {
        if (req.url === '/product.v1.ConversationService/GetConversation') {
          convAttempts += 1;
          if (convAttempts === 1) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'transient upstream failure' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ metadata: { projectId: 'proj-flaky' } }));
          return;
        }
        res.writeHead(404);
        res.end('{}');
      });
    });
    await new Promise<void>((r) => convServer.listen(0, '127.0.0.1', () => r()));
    const convPort = (convServer.address() as { port: number }).port;

    const origPluginData = process.env.PLUGIN_DATA;
    process.env.PLUGIN_DATA = defaultPluginDataDir;

    const guiIn = new PassThrough();
    const guiOut = new PassThrough();
    const nextMsg = createLineReader(guiOut);
    const rpcNoRoots = async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
      guiIn.write(`${JSON.stringify(payload)}\n`);
      while (true) {
        const msg = await nextMsg();
        if (msg.id === payload.id && !('method' in msg)) return msg;
      }
    };

    // Intentionally omit `pluginDataDir` so effectivePluginDataDir() resolves via PLUGIN_DATA!
    const guiServer = await createAndStartMcpServer({
      customStateDir: stateDir,
      sharedTransport: true,
      conversationServiceBaseUrl: `http://127.0.0.1:${convPort}`,
      conversationServiceCsrfToken: 'test-csrf',
      stdin: guiIn,
      stdout: guiOut,
    });
    const daemonAdmin = new DaemonClient({
      daemonEntryScript: join(workspaceRoot, 'packages', 'host-mcp', 'dist', 'daemon-main.js'),
      customStateDir: stateDir,
      autoStart: true,
    });

    try {
      await rpcNoRoots({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {
            roots: { listChanged: true },
            extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
          },
          clientInfo: { name: 'antigravity-app', version: '2.0.0' },
        },
      });
      // Send initialized but deliberately DO NOT reply to server's `roots/list` request yet so we also test close() cleanup!
      guiIn.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
      const pendingRootsReq = await nextMsg();
      expect(pendingRootsReq.method).toBe('roots/list');

      const wbRead = await rpcNoRoots({
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/read',
        params: { uri: WORKBENCH_RESOURCE_URI },
      });
      const wbNonce = /<meta\s+name="extra-view-boot"\s+content="([^"]+)">/.exec(
        (wbRead.result as { contents: Array<{ text: string }> }).contents[0]!.text,
      )![1]!;

      // Attempt 1 hits transient 500 on ConversationService (NOT cached!)
      const open1 = await rpcNoRoots({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'open_files',
          arguments: {},
          _meta: { 'antigravity.google/root_conversation_id': flakyConvId },
        },
      });
      expect(convAttempts).toBe(1);
      expect((open1.result as { isError?: boolean }).isError).not.toBe(true);

      // Attempt 2 retries ConversationService and resolves `ws`!
      const open2 = await rpcNoRoots({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'open_files',
          arguments: {},
          _meta: { 'antigravity.google/root_conversation_id': flakyConvId },
        },
      });
      expect(convAttempts).toBe(2);
      const launchTicket = (open2.result as { structuredContent: { launchTicket: string } })
        .structuredContent.launchTicket;

      const act = await rpcNoRoots({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'app_activate_view',
          arguments: {
            [VIEW_AUTH_ARG_KEY]: {
              bootNonce: wbNonce,
              launchTicket,
              hostSurfaceCaps: { message: true, updateModelContext: true },
            },
          },
          _meta: { 'antigravity.google/root_conversation_id': flakyConvId },
        },
      });
      expect(act.error).toBeUndefined();
      expect((act.result as { isError?: boolean; content?: unknown }).isError, JSON.stringify(act)).not.toBe(true);
      const actSc = (
        act.result as {
          structuredContent: {
            leaseToken: string;
            snapshot: { defaultWorkspaceCwd?: string; conversationWorkspaceCwd?: string };
          };
        }
      ).structuredContent;
      expect(actSc.snapshot.conversationWorkspaceCwd).toBe(ws);

      // #17: app_update_pinned_file succeeds even when options.pluginDataDir was omitted
      const pinRes = await rpcNoRoots({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'app_update_pinned_file',
          arguments: {
            [VIEW_AUTH_ARG_KEY]: { leaseToken: actSc.leaseToken },
            workspaceCwd: ws,
            relativePath: 'note.md',
            pinned: true,
          },
          _meta: { 'antigravity.google/root_conversation_id': flakyConvId },
        },
      });
      expect((pinRes.result as { isError?: boolean }).isError).not.toBe(true);
      const pinnedFiles = (
        pinRes.result as { structuredContent: { pinnedFiles: Array<{ relativePath: string }> } }
      ).structuredContent.pinnedFiles;
      expect(pinnedFiles.map((p) => p.relativePath)).toEqual(['note.md']);
      expect(existsSync(join(defaultPluginDataDir, 'pinned-files.json'))).toBe(true);
    } finally {
      if (origPluginData === undefined) {
        delete process.env.PLUGIN_DATA;
      } else {
        process.env.PLUGIN_DATA = origPluginData;
      }
      // #18: closing server with an unanswered `roots/list` RPC settles cleanly without hanging
      guiServer.close();
      await new Promise<void>((r) => convServer.close(() => r()));
      await daemonAdmin.shutdownDaemon(true).catch(() => {});
      daemonAdmin.disconnect();
    }
  }, 30_000);
});

describe('Codex host integration', () => {
  // 2025-01-01 00:00 UTC, saved on the previous local calendar day.
  const threadId = '01941f29-7c00-7000-8000-000000000001';
  const otherId = '22222222-2222-4222-8222-222222222222';
  const ownerId = `codex-${threadId}`;
  const model = { threadId, sessionId: threadId, callId: 'test-model-call' };
  const app = { threadId, progressToken: 'desktop-ui' };
  const event = (payload: unknown) => ({ type: 'event_msg', payload });
  const lines = (...records: unknown[]) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';

  function makeRollout(dir: string) {
    const cwd = join(dir, 'workspace');
    const profile = join(dir, 'custom-profile');
    const dataDir = join(profile, 'plugins', 'data', 'agent-plugins', 'b'.repeat(64));
    const path = join(profile, 'sessions', '2024', '12', '31', `rollout-test-${threadId}.jsonl`);
    for (const d of [cwd, dataDir, dirname(path)]) mkdirSync(d, { recursive: true });
    const item = event({
      type: 'item_completed', thread_id: threadId,
      item: { type: 'AgentMessage', id: 'reply', content: [{ type: 'Text', text: 'Expected answer' }] },
    });
    const text = lines(
      { type: 'session_meta', payload: { id: threadId, cwd } },
      { type: 'response_item', payload: { role: 'user', content: 'hidden system instructions' } },
      event({ type: 'user_message', message: 'Expected question' }),
      event({ type: 'agent_reasoning', text: 'hidden reasoning' }),
      event({ type: 'item_completed', thread_id: otherId,
        item: { type: 'UserMessage', id: 'foreign', content: [{ type: 'text', text: 'hidden text' }] } }),
      item, item,
    );
    writeFileSync(path, text);
    return { path, text, dataDir, cwd, profile };
  }

  it.skipIf(process.platform === 'win32')('reads a loaded Desktop thread without resuming or requesting turns', async () => {
    const home = makeTempDir('codex-app-');
    const dir = join(home, 'app-server-control');
    mkdirSync(dir);
    const http = createHttpServer();
    const server = new WebSocketServer({ server: http });
    const calls: { method: string; params?: unknown }[] = [];
    let returnedId = threadId;
    server.on('connection', socket => {
      socket.on('message', bytes => {
        const { method, params, id } = JSON.parse(bytes.toString());
        calls.push({ method, params });
        if (method === 'initialize') socket.send(JSON.stringify({ id, result: {} }));
        if (method === 'thread/read') {
          socket.send(JSON.stringify({ id, result: { thread: { id: returnedId, cwd: home } } }));
        }
      });
    });
    await new Promise<void>(ok => http.listen(join(dir, 'app-server-control.sock'), ok));
    try {
      expect(await readDesktopWorkspace(home, ownerId)).toBe(home);
      expect(calls.map(c => c.method)).toEqual(['initialize', 'initialized', 'thread/read']);
      expect(calls[2]?.params).toEqual({ threadId, includeTurns: false });
      returnedId = otherId;
      expect(await readDesktopWorkspace(home, ownerId)).toBeUndefined();
      expect(await readDesktopWorkspace(home, ownerId)).toBeUndefined();
      expect(await readDesktopWorkspace(home, ownerId, AbortSignal.abort())).toBeUndefined();
      expect(calls).toHaveLength(6);
    } finally {
      server.close();
      http.close();
    }
  });

  it('resolves mixed-case plugin data without crossing host defaults', () => {
    const dir = makeTempDir('profile-');
    expect(resolvePluginData('codex', undefined, { Plugin_Data: dir }, () => '')).toBe(dir);
    const env = { DSH_HOME: dir, PLUGIN_DATA: join(dir, 'foreign') };
    expect(resolvePluginData('dsh', undefined, env, () => dir)).toBe(join(dir, 'extra-harness'));
    expect(resolvePluginData('dsh', dir, env, () => '')).toBe(dir);
  });

  it('accepts only the matching offline thread header across local date boundaries', () => {
    const { profile, path, cwd } = makeRollout(makeTempDir('codex-saved-'));
    const read = () => codexSavedWorkspace(profile, ownerId);
    expect(read()).toBe(cwd);
    for (const payload of [{ id: otherId, cwd }, { id: threadId, cwd: '.' }, { id: threadId, cwd, parent_thread_id: otherId }]) {
      writeFileSync(path, lines({ type: 'session_meta', payload }));
      expect(read()).toBeUndefined();
    }
  });

  it('uses only verifiable rollout messages and replays an exact, bounded prefix', () => {
    const dir = makeTempDir('codex-seed-');
    const { path, text, dataDir, cwd } = makeRollout(dir);
    const read = (draftCwd = cwd, maxByteOffset?: number, recordedTranscriptPath = path) =>
      extractMainConversationSnapshot({
        codex: { cwd, draftCwd, pluginDataDir: dataDir }, ownerId, brainRoots: [],
        recordedTranscriptPath, maxByteOffset,
      });
    const snapshot = read()!;
    expect(snapshot.text).toBe('[User]:\nExpected question\n\n[Assistant]:\nExpected answer');
    expect(snapshot.preview.messageCount).toBe(2);
    expect(read(dir)).toBeUndefined();
    expect(read(cwd, snapshot.throughByteOffset - 1)).toBeUndefined();
    writeFileSync(path, text + lines(event({ type: 'agent_message', message: 'Later message' })));
    expect(read(cwd, snapshot.throughByteOffset)?.digest).toBe(snapshot.digest);
    expect(read()?.digest).not.toBe(snapshot.digest);
    const foreign = join(dir, 'rollout-elsewhere.jsonl');
    writeFileSync(foreign, text);
    expect(read(cwd, undefined, foreign)).toBeUndefined();
    writeFileSync(path, text.replace(threadId, otherId));
    expect(read()).toBeUndefined();
    const moved = join(dirname(path), 'rollout-moved.jsonl');
    writeFileSync(moved, text);
    expect(read(cwd, undefined, moved)?.digest).not.toBe(snapshot.digest);
    writeFileSync(path, text + lines(event({ type: 'thread_rolled_back' })));
    expect(read()).toBeUndefined();
    expect(read(cwd, snapshot.throughByteOffset)).toBeUndefined();
  });

  it('advertises the app-only sidebar during Desktop catalog discovery before UI negotiation', () => {
    const catalog = buildToolDefinitions(false, 'codex');
    expect(catalog.map((tool) => tool.name)).toEqual([
      ...buildToolDefinitions(false, 'agy').map((tool) => tool.name), 'open_workbench', 'open_side_chat', 'open_files',
    ]);
    for (const negotiated of [false, true]) {
      const tools = buildToolDefinitions(negotiated, 'codex');
      for (const [name, title] of [['open_side_chat', 'Extra Side Chat'], ['open_files', 'Extra Files']]) {
        expect(tools.find(t => t.name === name)).toMatchObject({
          title, _meta: { ui: { visibility: ['app'] }, 'openai/ui': { entrypoints: [{ type: 'thread' }] } },
        });
      }
    }
    expect(catalog.filter((tool) => tool.name === 'open_workbench')).toMatchObject([{
      title: 'Extra Harness',
      _meta: {
        ui: { resourceUri: WORKBENCH_RESOURCE_URI, visibility: ['app'] },
        'openai/ui': { entrypoints: [{ type: 'global' }] },
      },
    }]);
  });

  it('discovers installed sidebar distributions and never silently falls back from a missing choice', async () => {
    const bytes = Buffer.from('\ufeffUbuntu-26.04\r\nUbuntu-26.04\r\ndocker-desktop\r\n-invalid\r\nDebian\r\n', 'utf16le');
    expect(parseDistributions(bytes)).toEqual(['Ubuntu-26.04', 'Debian']);
    expect(parseDistributions(Buffer.from('Debian\n'))).toEqual(['Debian']);
    const dir = makeTempDir('codex-sidebar-');
    const targets = new SidebarEnvironments(dir, async () => []);
    expect(targets.open(await targets.choices(undefined))).toBeUndefined();
    for (const invalid of ['{', 'null', '{}', '{"environment":42}', '{"environment":"bogus"}']) {
      writeFileSync(join(dir, 'sidebar-environment.json'), invalid);
      expect((await targets.choices(undefined)).current).toBe('local');
    }
    await expect(targets.choices(42)).rejects.toThrow(/Invalid/);
    targets.remember('wsl:Ubuntu-26.04');
    const saved = await targets.choices(undefined);
    expect(saved.current).toBe('wsl:Ubuntu-26.04');
    expect(() => targets.open(saved)).toThrow(/unavailable/);
    expect(targets.open(await targets.choices('local'))).toBeUndefined();
    expect((await targets.choices(undefined)).current).toBe(saved.current);
  });

  it('routes only authenticated sidebar leases to the selected child and releases them independently', async () => {
    const dir = makeTempDir('codex-sidebar-');
    const { dataDir, cwd } = makeRollout(dir);
    const stateDir = join(dir, 'native');
    const childState = join(dir, 'linux');
    const distro = 'wsl:Ubuntu-26.04';
    const servers = join(workspaceRoot, 'packages', 'host-mcp', 'dist');
    const url = pathToFileURL(join(servers, 'mcp-server.js')).href;
    const cli = 'import {runMcpCli} from ' + JSON.stringify(url) + '; await runMcpCli(process.argv.slice(1), "codex")';
    const launches: string[] = [];
    const targets = new SidebarEnvironments(dataDir, async () => ['Ubuntu-26.04'], (name) => {
      launches.push(name);
      return spawn(process.execPath, ['--input-type=module', '-e', cli, '--',
        '--shared', '--state-dir', childState, '--data-dir', dataDir], { stdio: 'pipe' });
    });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const next = createLineReader(stdout);
    const server = await createAndStartMcpServer({
      host: 'codex', pluginDataDir: dataDir, customStateDir: stateDir, sidebarEnvironments: targets, stdin, stdout,
    });
    let id = 0;
    const rpc = async (method: string, params: Record<string, unknown>) => {
      stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
      const msg = await next();
      expect(msg.error).toBeUndefined();
      return msg.result as McpCallToolResult;
    };
    const call = (name: string, args: Record<string, unknown>, meta: Record<string, string> = app) =>
      rpc('tools/call', { name, arguments: args, _meta: meta });
    try {
      await rpc('initialize', {
        protocolVersion: '2025-06-18', clientInfo: { name: 'Desktop', version: '1' },
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
      });
      stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const resource = await rpc('resources/read', { uri: WORKBENCH_RESOURCE_URI }) as unknown as { contents: { text: string }[] };
      const bootNonce = /name="extra-view-boot" content="([^"]+)"/.exec(resource.contents[0]!.text)![1];
      const ticket = async (meta: Record<string, string>, args = {}) => {
        const res = await call('open_workbench', args, meta);
        return (res._meta?.['extra.hagency/bootstrap'] as { launchTicket: string }).launchTicket;
      };
      const activate = (launchTicket: string, environment?: string) => call('app_activate_view', {
        [VIEW_AUTH_ARG_KEY]: { bootNonce, launchTicket, hostSurfaceCaps: { message: true },
          ...(environment ? { environment, rememberEnvironment: true } : {}) },
      });
      const project = await ticket(model);
      expect((await activate(project, distro)).isError).toBe(true);
      expect(launches).toEqual([]);
      const sidebar = await ticket(app);
      const linux = await activate(sidebar, distro);
      expect(linux.structuredContent, JSON.stringify(linux.content)).toMatchObject({
        entrypoint: 'global', environments: { current: distro }, snapshot: { scopeMode: 'workbench' },
      });
      expect(launches).toEqual(['Ubuntu-26.04']);
      expect((await targets.choices(undefined)).current).toBe(distro);
      for (const action of ['open_side_chat', 'open_files']) {
        // Desktop supplies only a thread ID. A saved workspace does not authorize a context seed.
        const start = await call(action, {}, app);
        const launch = start._meta?.['extra.hagency/bootstrap'] as { launchTicket: string };
        const view = await activate(launch.launchTicket);
        expect(view.structuredContent).toMatchObject({
          entrypoint: 'aux_pane', snapshot: { defaultWorkspaceCwd: cwd, conversationWorkspaceCwd: cwd },
        });
        expect(view.structuredContent?.snapshot).not.toHaveProperty('mainContextPreview');
        expect(view.structuredContent).not.toHaveProperty('environments');
      }
      const auth = { [VIEW_AUTH_ARG_KEY]: { leaseToken: linux.structuredContent!.leaseToken } };
      for (const other of [model, { threadId: otherId }]) {
        expect((await call('app_list_directory', { ...auth, path: cwd }, other)).isError).toBe(true);
      }
      expect((await call('app_list_directory', { ...auth, path: cwd })).structuredContent).toMatchObject({ path: cwd });
      expect((await activate(project)).structuredContent).not.toHaveProperty('environments');
      expect((await call('open_workbench', { entrypoint: 'global' }, model)).isError).toBe(true);
      expect((await call('open_workbench', { entrypoint: 'global', cwd })).isError).toBe(true);
      expect((await call('open_workbench', { entrypoint: 'unknown' })).isError).toBe(true);
      const renewed = await activate(await ticket(app, { entrypoint: 'thread' }));
      expect(renewed.structuredContent).toMatchObject({ entrypoint: 'aux_pane' });
      expect(renewed.structuredContent).not.toHaveProperty('environments');
      const local = await activate(await ticket(app, { entrypoint: 'global' }), 'local');
      expect(local.structuredContent).toMatchObject({ environments: { current: 'local' } });
      expect((await call('app_release_view', auth)).isError).not.toBe(true);
      expect((await call('app_get_workbench_state', auth)).isError).toBe(true);
      const localAuth = { [VIEW_AUTH_ARG_KEY]: { leaseToken: local.structuredContent!.leaseToken } };
      expect((await call('app_get_workbench_state', localAuth)).isError).not.toBe(true);
      expect(launches).toHaveLength(1);
    } finally {
      server.close();
      for (const customStateDir of [childState, stateDir]) {
        await new DaemonClient({ customStateDir, daemonEntryScript: join(servers, 'daemon-main.js'), autoStart: false })
          .shutdownDaemon(true).catch(() => {});
      }
    }
  }, 40_000);

  it('stages both hosts, shares history and rejects foreign identities, launch tickets, leases and stale seeds', async () => {
    const dir = makeTempDir('codex-host-');
    const out = join(dir, 'plugins');
    execFileSync(process.execPath, [join(harnessPluginsRoot, 'scripts', 'stage-plugins.mjs'), '--out-dir', out]);
    const staged = (host: string, file: string) => join(out, host + '-extra-harness', 'scripts', file);
    const { path, cwd, dataDir } = makeRollout(dir);
    const { mockCodex } = createFakeCodexAndAcpBinaries(dir);
    const stateDir = join(dir, 'state');
    const env = { ...process.env, PLUGIN_DATA: dataDir };
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
      codex: { runtime: 'native', commands: { native: mockCodex, windows: mockCodex } },
    }));
    const hook = (event: string, overrides = {}) => execFileSync(process.execPath, [
      staged('codex', 'hook-stop.mjs'), '--state-dir', stateDir,
    ], {
      env, input: JSON.stringify({
        session_id: threadId, hook_event_name: event, cwd, transcript_path: path, ...overrides,
      }),
    });
    hook('SessionStart');
    hook('PreToolUse', { agent_id: 'child', cwd: dir });
    const clients: Client[] = [];
    const daemon = new DaemonClient({
      daemonEntryScript: staged('codex', 'runtime/dist/daemon-main.js'),
      customStateDir: stateDir, autoStart: false,
    });
    async function connect(host: 'agy' | 'codex') {
      const client = new Client({ name: 'TestHost', version: '1' }, {
        capabilities: {
          extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
        },
      });
      clients.push(client);
      await client.connect(new StdioClientTransport({
        command: process.execPath, env: env as Record<string, string>,
        args: [staged(host, 'mcp-entry.mjs'), '--shared', '--state-dir', stateDir, '--data-dir', dataDir],
      }));
      return client;
    }
    try {
      const codex = await connect('codex');
      const agy = await connect('agy');
      expect(codex.getServerVersion()?.name).toBe('codex-extra-harness');
      const { tools } = await codex.listTools();
      const visible = tools.filter((tool) => (tool._meta?.ui as { visibility?: string[] } | undefined)?.visibility?.includes('model') ?? true).map((tool) => tool.name);
      expect(visible).toEqual([...buildToolDefinitions(false).map((tool) => tool.name), 'open_workbench', 'view_transcript']);
      const sidebar = tools.filter((tool) => {
        const ui = tool._meta?.['openai/ui'] as { entrypoints?: Array<{ type: string }> } | undefined;
        return ui?.entrypoints?.some((entry) => entry.type === 'global');
      });
      expect(sidebar.map((tool) => tool.name)).toEqual(['open_workbench']);
      expect(sidebar[0]?._meta?.ui).toMatchObject({ resourceUri: WORKBENCH_RESOURCE_URI });
      for (const tool of tools.filter((tool) => tool.name.startsWith('app_'))) {
        expect(tool._meta?.ui).toMatchObject({ visibility: ['app'] });
      }
      const call = (name: string, args: Record<string, unknown>, meta: Record<string, string> = model, client = codex) =>
        client.callTool({ name, arguments: args, _meta: meta });
      const boot = (result: Awaited<ReturnType<typeof call>>) => {
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        expect(result.structuredContent).toBeUndefined();
        expect(JSON.stringify(result.content)).not.toMatch(/launchTicket|waitToken|\.extra-agent/);
        const data = (result._meta as Record<string, unknown>)['extra.hagency/bootstrap'] as {
          launchTicket: string; sessionId: string;
        };
        expect(data.launchTicket).toBeTruthy();
        return data;
      };
      await expect(codex.readResource({ uri: WORKBENCH_RESOURCE_URI, _meta: model })).rejects.toThrow(/AUTH_DENIED/);
      const nonce = async (uri: string) => {
        const resource = (await codex.readResource({ uri, _meta: { progressToken: 1 } })).contents[0]!;
        const html = String(resource.text);
        expect(html).toContain('data-host="codex"');
        return /name="extra-view-boot" content="([^"]+)"/.exec(html)![1]!;
      };
      const activate = (bootNonce: string, launchTicket: string, meta: Record<string, string> = app) =>
        call('app_activate_view', { [VIEW_AUTH_ARG_KEY]: { bootNonce, launchTicket, hostSurfaceCaps: {} } }, meta);
      expect((await call('inspect', { action: 'agents' }, { conversationId: threadId })).isError).toBe(true);
      expect((await call('open_workbench', {}, { ...model, threadId: otherId })).isError).toBe(true);
      const run = boot(await call('run', { agent: 'codex', cwd, prompt: 'private task', keepOpen: true, waitMs: 5000 }));
      const { sessionId } = run;
      expect(sessionId).toBeTruthy();
      for (const [client, meta] of [
        [codex, { threadId: otherId }], [codex, { ...model, threadId: otherId }],
        [agy, { conversationId: threadId }], [agy, { conversationId: ownerId }],
      ] as const) {
        const foreign = await call('wait', { sessionId, waitMs: 0 }, meta, client);
        expect(foreign.isError).toBe(true);
        expect(JSON.stringify(foreign)).not.toContain('private task');
      }
      const card = await activate(await nonce(CARD_RESOURCE_URI), run.launchTicket);
      expect(card.structuredContent).toMatchObject({ leaseScope: 'card_scoped', boundSessionId: sessionId });
      const viewer = boot(await call('view_transcript', { sessionId }));
      const viewerNonce = await nonce(VIEWER_RESOURCE_URI);
      expect((await activate(viewerNonce, viewer.launchTicket)).structuredContent).toMatchObject({ leaseScope: 'session_scoped' });
      const foreignViewer = boot(await call('view_transcript', { sessionId }, { threadId: otherId }));
      expect((await activate(viewerNonce, foreignViewer.launchTicket, { threadId: otherId })).isError).toBe(true);

      const wbNonce = await nonce(WORKBENCH_RESOURCE_URI);
      // A sidebar launch has no arguments and runs in its own desktop thread.
      const sidebarThread = { threadId: otherId, progressToken: 'desktop-sidebar' };
      const sidebarBoot = boot(await call('open_workbench', {}, sidebarThread));
      const sidebarView = await activate(wbNonce, sidebarBoot.launchTicket, sidebarThread);
      expect(sidebarView.structuredContent).toMatchObject({ leaseScope: 'workbench' });
      const sidebarAuth = { [VIEW_AUTH_ARG_KEY]: { leaseToken: sidebarView.structuredContent?.leaseToken } };
      expect((await call('app_get_workbench_state', sidebarAuth, sidebarThread)).isError).not.toBe(true);
      expect(sidebarView.structuredContent?.snapshot).not.toHaveProperty('mainContextPreview');
      expect((await activate(wbNonce, sidebarBoot.launchTicket, app)).isError).toBe(true);
      for (const [name, title] of [['open_side_chat', 'Extra Side Chat'], ['open_files', 'Extra Files']] as const) {
        const ui = tools.find(t => t.name === name)!._meta!.ui as { resourceUri: string };
        expect((await call(name, {}, model)).isError).toBe(true);
        expect((await call(name, { cwd: dir }, app)).isError).toBe(true);
        const start = boot(await call(name, {}, app));
        expect(start).not.toHaveProperty('sidebar');
        if (name === 'open_files') expect(start).toHaveProperty('initialView', 'files');
        else expect(start).not.toHaveProperty('initialView');
        const resource = (await codex.readResource({ uri: ui.resourceUri, _meta: app })).contents[0]!;
        expect(String(resource.text).includes('<title>' + title + '</title>')).toBe(true);
        expect(String(resource.text).includes('data-thread-panel="true"')).toBe(true);
        const panelNonce = await nonce(ui.resourceUri);
        expect((await activate(panelNonce, start.launchTicket, sidebarThread)).isError).toBe(true);
        const tab = await activate(panelNonce, start.launchTicket);
        expect(tab.structuredContent).toMatchObject({
          entrypoint: 'aux_pane', snapshot: { defaultWorkspaceCwd: cwd, mainContextPreview: { ownerConversationId: ownerId } },
        });
        expect(tab.structuredContent).not.toHaveProperty('environments');
      }
      const alternate = boot(await call('open_workbench', { cwd: dir }));
      const altView = await activate(wbNonce, alternate.launchTicket);
      expect(altView.structuredContent).toMatchObject({ snapshot: { defaultWorkspaceCwd: dir } });
      expect(altView.structuredContent?.snapshot).not.toHaveProperty('mainContextPreview');
      const wb = boot(await call('open_workbench', { initialView: 'files' }));
      expect(wb).toMatchObject({ initialView: 'files' });
      expect((await activate(wbNonce, wb.launchTicket, model)).isError).toBe(true);
      expect((await activate(wbNonce, wb.launchTicket, { threadId: otherId })).isError).toBe(true);
      const activated = await activate(wbNonce, wb.launchTicket);
      expect(activated.structuredContent).toMatchObject({
        leaseScope: 'workbench', entrypoint: 'aux_pane',
        snapshot: { defaultWorkspaceCwd: cwd, mainContextPreview: { ownerConversationId: ownerId, messageCount: 2 } },
      });
      expect(JSON.stringify(activated)).not.toContain('Expected question');
      const { leaseToken, snapshot } = activated.structuredContent as {
        leaseToken: string; snapshot: { mainContextPreview: Record<string, unknown> };
      };
      const auth = { [VIEW_AUTH_ARG_KEY]: { leaseToken } };
      expect((await call('app_get_workbench_state', auth, { threadId: otherId })).isError).toBe(true);
      hook('PreToolUse', { transcript_path: null });
      const stale = await call('app_send_session_message', {
        ...auth, cwd, role: 'side_chat', message: 'stale seed', mode: 'send',
        contextSeed: { ...snapshot.mainContextPreview, mode: 'main_chat' },
      }, app);
      expect(stale.structuredContent).toMatchObject({ errorCode: 'STALE_CONTEXT_SEED' });
      const shared = await daemon.getWorkbenchState({ entrypoint: 'global' }, {
        principal: { kind: 'mcp_app', appScope: 'workbench', verifiedOwnerConversationId: threadId },
      });
      expect(JSON.stringify(shared.workspaceGroups)).toContain(sessionId);

      const slow = boot(await call('run', { cwd, agent: 'codex', prompt: 'SLOW_WORK', waitMs: 0 }));
      hook('Stop');
      const wait = () => call('wait', { sessionId: slow.sessionId, waitMs: 100 });
      expect(JSON.stringify((await wait()).content)).toContain('status: running');
      hook('Interrupt');
      expect(JSON.stringify((await wait()).content)).toContain('status: settled');
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await daemon.shutdownDaemon(true).catch(() => {});
    }
  }, 45_000);
});

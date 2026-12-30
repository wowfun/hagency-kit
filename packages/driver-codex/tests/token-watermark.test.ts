import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InteractiveAccessProfile } from '@hagency/harness-core';
import { CodexSubagentDriver } from '../src/index.js';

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

function createMockCodexExecutable(dir: string, cjsCode: string): string {
  const jsFile = join(dir, 'codex-watermark-impl.cjs');
  writeFileSync(jsFile, cjsCode);
  if (process.platform === 'win32') {
    const cmdFile = join(dir, 'codex.cmd');
    writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`);
    return cmdFile;
  }
  const shFile = join(dir, 'codex');
  writeFileSync(shFile, `#!${process.execPath}\nrequire(${JSON.stringify(jsFile)});\n`);
  chmodSync(shFile, 0o755);
  return shFile;
}

describe('@hagency/driver-codex monotonic threadTotalHighWaterMark token accounting', () => {
  it('advances high-water baseline on mid-turn cancelled turns so subsequent turns never double-count prior turn tokens', async () => {
    const dir = makeTempDir('codex-watermark-');
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });

    const codexBin = createMockCodexExecutable(
      dir,
      `
      if (process.argv.includes('--version')) {
        process.stdout.write('codex-cli 0.173.0\\n');
        process.exit(0);
      }
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      let turnSeq = 0;
      let currentTurnId = null;

      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex/0.173.0' } });
          return;
        }
        if (msg.method === 'thread/start') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { thread: { id: 'thr-watermark-1' }, model: 'gpt-5.4' },
          });
          return;
        }
        if (msg.method === 'turn/start') {
          turnSeq += 1;
          currentTurnId = 'turn-wm-' + turnSeq;
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { turn: { id: currentTurnId, status: 'inProgress', items: [] } },
          });
          if (turnSeq === 1) {
            // Turn 1 emits 140 cumulative tokens + a status delta immediately, then hangs until interrupted
            send({
              jsonrpc: '2.0',
              method: 'thread/tokenUsage/updated',
              params: {
                threadId: 'thr-watermark-1',
                turnId: 'turn-wm-1',
                tokenUsage: {
                  total: {
                    inputTokens: 100,
                    cachedInputTokens: 20,
                    outputTokens: 30,
                    reasoningOutputTokens: 10,
                    totalTokens: 140,
                  },
                },
              },
            });
            send({
              jsonrpc: '2.0',
              method: 'item/agentMessage/delta',
              params: { threadId: 'thr-watermark-1', turnId: 'turn-wm-1', itemId: 'm1', delta: 'Partial 1' },
            });
          } else if (turnSeq === 2) {
            // Turn 2 consumes +60 input (+5 cached), +20 output (+5 reasoning), +85 total -> cumulative 225
            setTimeout(() => {
              send({
                jsonrpc: '2.0',
                method: 'thread/tokenUsage/updated',
                params: {
                  threadId: 'thr-watermark-1',
                  turnId: 'turn-wm-2',
                  tokenUsage: {
                    total: {
                      inputTokens: 160,
                      cachedInputTokens: 25,
                      outputTokens: 50,
                      reasoningOutputTokens: 15,
                      totalTokens: 225,
                    },
                  },
                },
              });
              send({
                jsonrpc: '2.0',
                method: 'item/agentMessage/delta',
                params: { threadId: 'thr-watermark-1', turnId: 'turn-wm-2', itemId: 'm2', delta: 'Turn 2 ok' },
              });
              send({
                jsonrpc: '2.0',
                method: 'turn/completed',
                params: {
                  threadId: 'thr-watermark-1',
                  turn: { id: 'turn-wm-2', status: 'completed', items: [] },
                },
              });
            }, 15);
          }
          return;
        }
        if (msg.method === 'turn/interrupt') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
          send({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: {
              threadId: 'thr-watermark-1',
              turn: { id: currentTurnId, status: 'interrupted', items: [] },
            },
          });
          return;
        }
      });
      `,
    );

    const driver = new CodexSubagentDriver();
    const profile: InteractiveAccessProfile = {
      profileId: 'workspace-write',
      privilegeRank: 1,
      requiresReadOnlyMode: false,
      autoApproveSingleAllowOnce: false,
    };
    const startupAc = new AbortController();
    let onTurn1Streamed: (() => void) | undefined;
    const turn1Streamed = new Promise<void>((resolve) => {
      onTurn1Streamed = resolve;
    });
    const handle = await driver.openSession(
      {
        sessionId: '11111111-1111-4111-8111-111111111111',
        cwd: ws,
        additionalDirectories: [],
        runtimePreference: 'auto',
        accessProfile: profile,
        driverConfig: {
          acp: { runtime: 'auto', targets: {} },
          codex: {
            runtime: 'auto',
            commands: { posix: codexBin, windows: codexBin },
            windowsSandbox: 'auto',
            suppressNotify: true,
            env: {},
          },
        },
      },
      {
        emit(payload) {
          if (payload.type === 'message_segment' && payload.text.includes('Partial 1')) {
            onTurn1Streamed?.();
          }
        },
        evaluateAccess: () => 'allow',
        requestAction: async () => ({ outcome: 'cancelled' }),
      },
      startupAc.signal,
    );

    try {
      // Turn 1: abort deterministically once Partial 1 (sent after tokenUsage) has been observed
      const turn1Ac = new AbortController();
      void turn1Streamed.then(() => turn1Ac.abort());
      const t1 = await handle.startTurn('Start turn 1 and cancel', profile, turn1Ac.signal);
      expect(t1.stopReason).toBe('cancelled');
      expect(t1.tokenUsage).toEqual({
        inputTokens: 100,
        cachedReadTokens: 20,
        outputTokens: 30,
        thoughtTokens: 10,
        totalTokens: 140,
      });

      // Turn 2 on the same warm thread handle: must report ONLY Turn 2's delta (85), NOT 225!
      const turn2Ac = new AbortController();
      const t2 = await handle.startTurn('Run turn 2 cleanly', profile, turn2Ac.signal);
      expect(t2.stopReason).toBe('completed');
      expect(t2.finalText).toBe('Turn 2 ok');
      expect(t2.tokenUsage).toEqual({
        inputTokens: 60,
        cachedReadTokens: 5,
        outputTokens: 20,
        thoughtTokens: 5,
        totalTokens: 85,
      });
    } finally {
      await handle.close();
    }
  });

  it('classifies deterministic JSON-RPC turn/start errors as rejected_by_peer with preserved rpcError metadata', async () => {
    const dir = makeTempDir('codex-reject-');
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });

    const codexBin = createMockCodexExecutable(
      dir,
      `
      if (process.argv.includes('--version')) {
        process.stdout.write('codex-cli 0.173.0\\n');
        process.exit(0);
      }
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex/0.173.0' } });
        } else if (msg.method === 'thread/start') {
          send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-reject-1' }, model: 'gpt-5.4' } });
        } else if (msg.method === 'turn/start') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32602,
              message: 'Invalid turn parameters: unsupported sandbox root',
              data: { reason: 'invalid_root' },
            },
          });
        }
      });
      `,
    );

    const driver = new CodexSubagentDriver();
    const profile: InteractiveAccessProfile = {
      profileId: 'workspace-write',
      privilegeRank: 1,
    };
    const handle = await driver.openSession(
      {
        sessionId: '22222222-2222-4222-8222-222222222222',
        cwd: ws,
        additionalDirectories: [],
        runtimePreference: 'auto',
        accessProfile: profile,
        driverConfig: {
          acp: { runtime: 'auto', targets: {} },
          codex: {
            runtime: 'auto',
            commands: { posix: codexBin, windows: codexBin },
            windowsSandbox: 'auto',
            suppressNotify: true,
            env: {},
          },
        },
      },
      {
        emit() {},
        evaluateAccess: () => 'allow',
        requestAction: async () => ({ outcome: 'cancelled' }),
      },
    );

    try {
      await expect(
        handle.startTurn('Rejected turn', profile, new AbortController().signal),
      ).rejects.toMatchObject({
        name: 'HarnessExecutionError',
        stage: 'prompt',
        dispatchState: 'rejected_by_peer',
        rpcError: {
          code: -32602,
          data: { reason: 'invalid_root' },
        },
      });
    } finally {
      await handle.close();
    }
  });
});

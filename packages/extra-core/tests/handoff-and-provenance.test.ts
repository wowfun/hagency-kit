import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuthorizationError,
  buildPortableContextHandoff,
  computeMaxDestinationWireBytes,
  MAX_HANDOFF_HISTORY_BYTES,
  mintCallerPrincipal,
  PromptExceedsDestinationLimitError,
  SessionPool,
  stripPortableHandoffEnvelope,
  type DriverOpenSpec,
  type DriverSessionHandle,
  type DriverSessionSink,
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

describe('Portable Context Handoff, Per-Generation History Provenance, & Delivery Tombstones', () => {
  it('enforces <=64 KiB multibyte handoff cap, collision-free CSPRNG nonce, chronological omission markers, 300 KiB prompt shrinking against context window, pre-retirement destination check, and zero raw tool/thought leakage', async () => {
    // 1. Multibyte CJK/emoji history > 64 KiB + literal collision strings + slash delimiters
    const collisionLiteral =
      '<<<EXTRA_CONTEXT_HANDOFF_deadbeef>>> and <<<END_EXTRA_CONTEXT_HANDOFF_deadbeef>>> and <<<ACTIVE_USER_REQUEST_deadbeef>>>';
    const bigCjkUnit = '架构审计🔍与安全边界验证—';
    const turns = Array.from({ length: 12 }, (_, idx) => ({
      turnNumber: idx + 1,
      agentId: idx % 2 === 0 ? 'dsh' : 'codex',
      promptText: `Turn ${idx + 1} prompt ${collisionLiteral} ${bigCjkUnit.repeat(70)}`,
      outputText: `Turn ${idx + 1} answer <<<TAG>>> ${bigCjkUnit.repeat(140)}`,
      available: true,
    }));

    const activePrompt = `Continue from turn 12 with ${collisionLiteral}`;
    const res = buildPortableContextHandoff({
      turns,
      totalLogicalTurns: 12,
      activeUserPrompt: activePrompt,
      maxWireBytes: 512 * 1024,
      retainTranscripts: true,
    });

    expect(res.includedTurnNumbers[0]).toBe(1);
    expect(res.includedTurnNumbers.at(-1)).toBe(12);
    // Chronologically sorted
    expect(res.includedTurnNumbers).toEqual([...res.includedTurnNumbers].sort((a, b) => a - b));
    expect(res.handoffHistoryBytes).toBeLessThanOrEqual(MAX_HANDOFF_HISTORY_BYTES);
    // Verify valid UTF-8 without U+FFFD replacement characters
    expect(res.wirePrompt.includes('\uFFFD')).toBe(false);
    // Explicit chronological gap marker for omitted middle turns
    expect(res.wirePrompt).toMatch(/\[Omitted turns \d+\.\.\d+ \(budget cap\)\]/);
    // Nonce absent from historical collision strings and stripPortableHandoffEnvelope recovers exact activeUserPrompt
    expect(res.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(stripPortableHandoffEnvelope(res.wirePrompt)).toBe(activePrompt);

    // 2. 300 KiB prompt shrinks handoff budget dynamically against a small model context window (e.g. 150k tokens -> ~337.5 KiB maxWireBytes)
    const maxWireFor150kTokens = computeMaxDestinationWireBytes({
      maxIpcLineBytes: 32 * 1024 * 1024,
      modelContextWindowTokens: 150_000,
    });
    expect(maxWireFor150kTokens).toBe(Math.floor(150_000 * 3 * 0.75)); // 337,500 bytes

    const prompt300KiB = 'P'.repeat(300 * 1024);
    const shrunk = buildPortableContextHandoff({
      turns,
      totalLogicalTurns: 12,
      activeUserPrompt: prompt300KiB,
      maxWireBytes: maxWireFor150kTokens,
      retainTranscripts: true,
    });
    expect(Buffer.byteLength(shrunk.wirePrompt, 'utf8')).toBeLessThanOrEqual(maxWireFor150kTokens);
    expect(shrunk.handoffHistoryBytes).toBeLessThan(38 * 1024);
    expect(stripPortableHandoffEnvelope(shrunk.wirePrompt)).toBe(prompt300KiB);

    // 3. Pre-retirement PromptExceedsDestinationLimitError leaves old warm handle alive AND zero raw tool/thought bytes leak into handoff!
    const root = makeTempDir('handoff-live-');
    const stateDir = join(root, 'state');
    const wsDir = join(root, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const SECRET_TOOL_OUTPUT = 'SECRET_RAW_TOOL_STDOUT_DO_NOT_LEAK_998877';
    const SECRET_THOUGHT_TRACE = 'SECRET_INTERNAL_REASONING_TRACE_DO_NOT_LEAK_112233';
    let dshHandleClosedCount = 0;
    const codexReceivedPrompts: string[] = [];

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
          supportsModelSelection: true,
          supportsEffortSelection: false,
          models: [{ id: 'deepseek-v4', label: 'DeepSeek V4', efforts: [] }],
        };
      },
      async openSession(_spec: DriverOpenSpec, sink: DriverSessionSink): Promise<DriverSessionHandle> {
        return {
          nativeSessionId: 'dsh-native-1',
          resolvedRuntime: 'linux',
          targetId: 'dsh',
          effectiveAccessProfileId: 'workspace-write',
          capabilities: { steer: true, resume: true },
          async startTurn(prompt) {
            sink.emit({
              type: 'message_segment',
              segmentId: 'secret-thought-1',
              role: 'thought',
              mode: 'replace',
              text: SECRET_THOUGHT_TRACE,
              final: true,
            });
            sink.emit({
              type: 'tool_call',
              toolCallId: 'tc-secret',
              title: 'cat .env',
              status: 'completed',
              outputSnapshot: SECRET_TOOL_OUTPUT,
            });
            return { stopReason: 'completed', finalText: `DSH public answer to: ${prompt}` };
          },
          async interruptTurn() {},
          async close() {
            dshHandleClosedCount += 1;
          },
        };
      },
    };

    const codexDriver: SubagentDriver = {
      driverId: 'codex',
      supportsColdResume: false,
      maxPromptBytes: 128 * 1024, // 128 KiB destination limit
      async listTargets() {
        return [{ id: 'codex', driver: 'codex', label: 'Codex', runtime: 'linux', available: true }];
      },
      async probeCatalog() {
        return {
          driver: 'codex',
          targetId: 'codex',
          origin: 'probed',
          supportsModelSelection: true,
          supportsEffortSelection: false,
          models: [{ id: 'gpt-5.4', label: 'GPT-5.4', efforts: [] }],
        };
      },
      async openSession(): Promise<DriverSessionHandle> {
        return {
          nativeSessionId: 'codex-thr-1',
          resolvedRuntime: 'linux',
          targetId: 'codex',
          effectiveAccessProfileId: 'workspace-write',
          capabilities: { steer: true, resume: true },
          async startTurn(wirePrompt) {
            codexReceivedPrompts.push(wirePrompt);
            return { stopReason: 'completed', finalText: 'Codex answer after handoff' };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const appOwner = mintCallerPrincipal({
      kind: 'mcp_app',
      verifiedOwnerConversationId: 'conv-side-handoff',
    });
    const pool = new SessionPool({
      drivers: new Map([
        ['acp', acpDriver],
        ['codex', codexDriver],
      ]),
      stateDir,
    });

    try {
      // Turn 1 on DSH emits raw tool output & thought trace
      const t1 = await pool.sendSideChat(appOwner, {
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'Analyze architecture',
        waitMs: 5_000,
      });
      expect(t1.status).toBe('settled');
      expect(dshHandleClosedCount).toBe(0);

      // Attempt cross-agent switch to Codex with an oversized 200 KiB prompt (> Codex 128 KiB maxPromptBytes):
      // MUST throw PromptExceedsDestinationLimitError BEFORE retiring the warm DSH handle!
      await expect(
        pool.sendSideChat(appOwner, {
          sessionId: t1.session.sessionId,
          agent: 'codex',
          prompt: 'X'.repeat(200 * 1024),
          waitMs: 5_000,
        }),
      ).rejects.toBeInstanceOf(PromptExceedsDestinationLimitError);
      expect(dshHandleClosedCount).toBe(0);
      expect(pool.activeSessionCount).toBe(1);

      // Valid switch to Codex retires DSH handle, injects nonce handoff with ZERO secret tool/thought bytes!
      const t2 = await pool.sendSideChat(appOwner, {
        sessionId: t1.session.sessionId,
        agent: 'codex',
        prompt: 'Implement recommendation',
        waitMs: 5_000,
      });
      expect(t2.status).toBe('settled');
      expect(dshHandleClosedCount).toBe(1);
      expect(codexReceivedPrompts).toHaveLength(1);
      const handoffWire = codexReceivedPrompts[0]!;
      expect(handoffWire).toContain('<<<EXTRA_CONTEXT_HANDOFF_');
      expect(handoffWire).toContain('DSH public answer to: Analyze architecture');
      expect(handoffWire).not.toContain(SECRET_TOOL_OUTPUT);
      expect(handoffWire).not.toContain(SECRET_THOUGHT_TRACE);
    } finally {
      await pool.disposeAll();
    }
  });

  it('preserves exact turn sequences across ACP native cold reopen, Codex fresh_handoff cold reopen, A -> B -> A switches, second restart, and tombstones post-write ambiguous disconnects', async () => {
    const root = makeTempDir('provenance-tombstone-');
    const stateDir = join(root, 'state');
    const wsDir = join(root, 'ws');
    mkdirSync(wsDir, { recursive: true });

    let acpOpenCounter = 0;
    let codexOpenCounter = 0;
    let closedAmbiguousHandle = false;
    const acpOpenSpecs: DriverOpenSpec[] = [];
    const acpWirePrompts: string[] = [];
    const codexWirePrompts: string[] = [];

    const makeDrivers = (): ReadonlyMap<string, SubagentDriver> => {
      const acp: SubagentDriver = {
        driverId: 'acp',
        supportsColdResume: true,
        async listTargets() {
          return [
            { id: 'dsh', driver: 'acp', label: 'DSH', runtime: 'linux', available: true },
          ];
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
          acpOpenCounter += 1;
          acpOpenSpecs.push(spec);
          const nativeId = spec.resumeNativeSessionId ?? `acp-native-${acpOpenCounter}`;
          if (spec.hydrateHistory && spec.onHistoryHydrated) {
            spec.onHistoryHydrated([
              {
                promptText: 'hydrated turn 1 prompt',
                outputText: 'hydrated turn 1 output',
                stopReason: 'completed',
                events: [],
              },
            ]);
          }
          return {
            nativeSessionId: nativeId,
            resolvedRuntime: 'linux',
            targetId: 'dsh',
            effectiveAccessProfileId: spec.accessProfile.profileId,
            capabilities: { steer: true, resume: true },
            async startTurn(wirePrompt) {
              acpWirePrompts.push(wirePrompt);
              const activeText = stripPortableHandoffEnvelope(wirePrompt);
              if (activeText === 'SIMULATE_POST_WRITE_DROP') {
                throw new Error('EPIPE post-write peer disconnect');
              }
              return {
                stopReason: 'completed',
                finalText: `acp(${nativeId}):${activeText}`,
              };
            },
            async interruptTurn() {},
            async close() {
              if (nativeId === 'acp-native-ambiguous') {
                closedAmbiguousHandle = true;
              }
            },
          };
        },
        async listNativeSessions() {
          return {
            driver: 'acp',
            targetId: 'dsh',
            sessions: [
              { nativeSessionId: 'acp-native-1', cwd: wsDir, title: 'Session 1' },
              { nativeSessionId: 'acp-native-3', cwd: wsDir, title: 'Session 3' },
              { nativeSessionId: 'acp-native-4', cwd: wsDir, title: 'Session 4 (ambiguous)' },
            ],
          };
        },
      };

      const codex: SubagentDriver = {
        driverId: 'codex',
        supportsColdResume: false,
        async listTargets() {
          return [
            { id: 'codex', driver: 'codex', label: 'Codex', runtime: 'linux', available: true },
          ];
        },
        async probeCatalog() {
          return {
            driver: 'codex',
            targetId: 'codex',
            origin: 'probed',
            supportsModelSelection: false,
            supportsEffortSelection: false,
            models: [],
          };
        },
        async openSession(spec: DriverOpenSpec): Promise<DriverSessionHandle> {
          codexOpenCounter += 1;
          const nativeId = `codex-thr-${codexOpenCounter}`;
          return {
            nativeSessionId: nativeId,
            resolvedRuntime: 'linux',
            targetId: 'codex',
            effectiveAccessProfileId: spec.accessProfile.profileId,
            capabilities: { steer: true, resume: true },
            async startTurn(wirePrompt) {
              codexWirePrompts.push(wirePrompt);
              return {
                stopReason: 'completed',
                finalText: `codex(${nativeId}):${stripPortableHandoffEnvelope(wirePrompt)}`,
              };
            },
            async interruptTurn() {},
            async close() {},
          };
        },
      };

      return new Map([
        ['acp', acp],
        ['codex', codex],
      ]);
    };

    const appA = mintCallerPrincipal({
      kind: 'mcp_app',
      verifiedOwnerConversationId: 'conv-A',
    });
    const appB = mintCallerPrincipal({
      kind: 'mcp_app',
      verifiedOwnerConversationId: 'conv-B',
    });
    const localCliB = mintCallerPrincipal({
      kind: 'direct_cli',
      cliWorkspaceScopeId: 'local-cli:ws-other',
      allowUiPrivateAccess: false,
    });
    const modelB = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'conv-B',
      uiNegotiated: false,
    });

    // --- Boot 1: Create ACP side_chat (turn 1) AND Codex side_chat (turn 1), then restart ---
    let acpSideId = '';
    let codexSideId = '';
    {
      const pool1 = new SessionPool({ drivers: makeDrivers(), stateDir });
      try {
        const sAcp = await pool1.sendSideChat(appA, {
          cwd: wsDir,
          agent: 'dsh',
          prompt: 'A1 on dsh',
          waitMs: 5_000,
        });
        acpSideId = sAcp.session.sessionId;
        expect(sAcp.session.nativeBindings).toHaveLength(1);
        expect(sAcp.session.nativeBindings[0]?.provenance).toBe('native');

        const sCodex = await pool1.sendSideChat(appA, {
          cwd: wsDir,
          agent: 'codex',
          prompt: 'C1 on codex',
          waitMs: 5_000,
        });
        codexSideId = sCodex.session.sessionId;
      } finally {
        await pool1.disposeAll();
      }
    }

    // --- Boot 2: Cold reopen ACP (native provenance, 0 handoff) vs Codex (fresh_handoff), then A -> B -> A switch ---
    {
      const pool2 = new SessionPool({ drivers: makeDrivers(), stateDir });
      try {
        // Cold reopen ACP: uses resumeNativeSessionId='acp-native-1' with ZERO portable handoff!
        const sAcp2 = await pool2.sendSideChat(appA, {
          sessionId: acpSideId,
          prompt: 'A2 native cold resume',
          waitMs: 5_000,
        });
        expect(sAcp2.turnId).toBe('turn-2');
        expect(acpOpenSpecs.at(-1)?.resumeNativeSessionId).toBe('acp-native-1');
        expect(acpWirePrompts.at(-1)).toBe('A2 native cold resume');

        // Cold reopen Codex (supportsColdResume=false): opens fresh handle with provenance='fresh_handoff' & handoff!
        const sCodex2 = await pool2.sendSideChat(appA, {
          sessionId: codexSideId,
          prompt: 'C2 after restart',
          waitMs: 5_000,
        });
        expect(sCodex2.turnId).toBe('turn-2');
        expect(sCodex2.session.nativeBindings.at(-1)?.provenance).toBe('fresh_handoff');
        expect(codexWirePrompts.at(-1)).toContain('<<<EXTRA_CONTEXT_HANDOFF_');
        expect(codexWirePrompts.at(-1)).toContain('C1 on codex');

        // Switch acpSideId from DSH (A) -> Codex (B) -> DSH (A):
        const switchToB = await pool2.sendSideChat(appA, {
          sessionId: acpSideId,
          agent: 'codex',
          prompt: 'A3 on codex',
          waitMs: 5_000,
        });
        expect(switchToB.turnId).toBe('turn-3');
        expect(switchToB.session.nativeBindings.at(-1)?.provenance).toBe('fresh_handoff');

        const switchBackToA = await pool2.sendSideChat(appA, {
          sessionId: acpSideId,
          agent: 'dsh',
          prompt: 'A4 back on dsh',
          waitMs: 5_000,
        });
        expect(switchBackToA.turnId).toBe('turn-4');
        // Switching B -> A MUST open a fresh native session ('acp-native-3') with fresh_handoff covering turns 1..3!
        expect(switchBackToA.session.nativeSessionId).toBe('acp-native-3');
        expect(switchBackToA.session.nativeBindings.at(-1)?.provenance).toBe('fresh_handoff');
        expect(acpWirePrompts.at(-1)).toContain('A3 on codex');
      } finally {
        await pool2.disposeAll();
      }
    }

    // --- Boot 3: Second restart verifies exact turns 1..4 without duplicates/gaps, plus ambiguous post-write tombstone ---
    {
      const pool3 = new SessionPool({ drivers: makeDrivers(), stateDir });
      try {
        const tr = pool3.readTranscript(appA, acpSideId, 0, { scope: 'full' });
        expect(tr.turns.map((t) => t.turnId)).toEqual(['turn-1', 'turn-2', 'turn-3', 'turn-4']);
        expect(tr.turns.map((t) => t.promptText)).toEqual([
          'A1 on dsh',
          'A2 native cold resume',
          'A3 on codex',
          'A4 back on dsh',
        ]);

        // Start a new session on DSH (`acp-native-4`) and trigger a post-write ambiguous disconnect
        const okFirst = await pool3.sendSideChat(appA, {
          cwd: wsDir,
          agent: 'dsh',
          prompt: 'before drop',
          waitMs: 5_000,
        });
        expect(okFirst.session.nativeSessionId).toBe('acp-native-4');

        const dropped = await pool3.sendSideChat(appA, {
          sessionId: okFirst.session.sessionId,
          prompt: 'SIMULATE_POST_WRITE_DROP',
          waitMs: 5_000,
        });
        expect(dropped.status).toBe('settled');
        expect(dropped.stopReason).toBe('error');
        expect(dropped.deliveryUncertain).toBe(true);
        expect(dropped.session.nativeBindings.at(-1)?.tombstone).toBe('delivery_uncertain');
        expect(closedAmbiguousHandle || pool3.activeSessionCount === 0).toBe(true);

        // Poisoned `acp-native-4` is excluded from listNativeSessions, blocked from runSubagent(resumeNativeSessionId),
        // AND blocked from cross-conversation importNativeSession!
        const listed = await pool3.listNativeSessions(appB, { agent: 'dsh', cwd: wsDir });
        expect(listed.sessions.map((s) => s.nativeSessionId)).not.toContain('acp-native-4');

        await expect(
          pool3.runSubagent(modelB, {
            cwd: wsDir,
            agent: 'dsh',
            resumeNativeSessionId: 'acp-native-4',
            prompt: 'try hijack poisoned',
          }),
        ).rejects.toThrow(/delivery_uncertain/);

        await expect(
          pool3.importNativeSession(appB, {
            agent: 'dsh',
            nativeSessionId: 'acp-native-4',
            cwd: wsDir,
          }),
        ).rejects.toThrow(/delivery_uncertain/);

        // Meanwhile non-tombstoned `acp-native-1` bound to ui_private side_chat cannot be imported by local_cli without --ui or resumed by mcp_model (AuthorizationError)
        await expect(
          pool3.importNativeSession(localCliB, {
            agent: 'dsh',
            nativeSessionId: 'acp-native-1',
            cwd: wsDir,
          }),
        ).rejects.toBeInstanceOf(AuthorizationError);
        await expect(
          pool3.runSubagent(modelB, {
            cwd: wsDir,
            agent: 'dsh',
            resumeNativeSessionId: 'acp-native-1',
            prompt: 'try resume ui_private from model',
          }),
        ).rejects.toBeInstanceOf(AuthorizationError);

        // And follow-up on the tombstoned logical session itself recovers cleanly via fresh_handoff (generation + 1)!
        const recovered = await pool3.sendSideChat(appA, {
          sessionId: okFirst.session.sessionId,
          prompt: 'recover after drop',
          waitMs: 5_000,
        });
        expect(recovered.status).toBe('settled');
        expect(recovered.stopReason).toBe('completed');
        expect(recovered.session.nativeSessionId).toBe('acp-native-5');
        expect(recovered.session.nativeBindings.at(-1)?.provenance).toBe('fresh_handoff');
      } finally {
        await pool3.disposeAll();
      }
    }
  });
});

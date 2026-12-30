import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuthorizationError,
  isFilesystemRootPath,
  mintCallerPrincipal,
  NativePrivacyTombstoneStore,
  resolveDaemonPaths,
  SessionPool,
  sweepObsoleteDaemonVersionState,
  WorkspaceDiscoveryCache,
  type DriverOpenSpec,
  type DriverSessionHandle,
  type DriverSessionSink,
  type SessionCommandDescriptor,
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
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('v2 message_segment streaming, TranscriptBaseline, isolated long-poll, & authorized discovery', () => {
  it('maintains multi-segment (A -> tool -> B) consistency across live streaming, O(1) turnsOmitted, ring overflow, transcripts-s2 reload, 32 KiB CJK/Emoji pagination, peer context, and Codex commentary transitions', async () => {
    const base = makeTempDir('v2-segments-');
    const stateDir = join(base, 'state');
    const persistDir = join(base, 'persist');
    const wsDir = join(base, 'ws');
    mkdirSync(wsDir, { recursive: true });

    let seq = 0;
    const driver: SubagentDriver = {
      driverId: 'acp',
      async listTargets() {
        return [{ id: 'dsh', driver: 'acp', label: 'DSH', available: true, runtime: 'linux' }];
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
      async openSession(spec: DriverOpenSpec, sink: DriverSessionSink): Promise<DriverSessionHandle> {
        seq += 1;
        const nativeId = spec.resumeNativeSessionId ?? `nat-seg-${seq}`;
        if (spec.hydrateHistory && spec.onHistoryHydrated) {
          spec.onHistoryHydrated([
            {
              promptText: 'Imported prompt',
              outputText: 'Imported answer',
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
            if (wirePrompt.includes('MULTI_STEP_CJK_OVERFLOW')) {
              const segA = '你好🚀段落A_'.repeat(1_800); // ~30.6 KiB
              const segB = '段落B_结尾✨'.repeat(1_800); // ~32.4 KiB -> total > 62 KiB (> 32 KiB inline cap)
              sink.emit({
                type: 'message_segment',
                segmentId: 'seg-thought-1',
                role: 'thought',
                mode: 'append',
                text: 'Analyzing repository structure...',
                final: true,
              });
              sink.emit({
                type: 'message_segment',
                segmentId: 'seg-a',
                role: 'assistant',
                mode: 'append',
                text: segA,
                final: true,
              });
              // Emit 1,060 tool_call updates to overflow 1,024-event ring buffer mid-turn
              for (let i = 0; i < 1_060; i += 1) {
                sink.emit({
                  type: 'tool_call',
                  toolCallId: 'tc-1',
                  title: `Read chunk ${i}`,
                  status: i === 1_059 ? 'completed' : 'in_progress',
                  kind: 'read',
                });
              }
              sink.emit({
                type: 'message_segment',
                segmentId: 'seg-b',
                role: 'assistant',
                mode: 'append',
                text: segB,
                final: true,
              });
              return { stopReason: 'completed', finalText: '' };
            }

            if (wirePrompt.includes('CODEX_TENTATIVE_COMMENTARY')) {
              // Stream tentative assistant progress first, then transition in-place to commentary thought + shorter final_answer "OK"!
              sink.emit({
                type: 'message_segment',
                segmentId: 'item-1',
                role: 'assistant',
                mode: 'append',
                phase: 'progress',
                text: 'Long tentative progress that is actually commentary...',
              });
              sink.emit({
                type: 'message_segment',
                segmentId: 'item-1',
                role: 'thought',
                mode: 'replace',
                phase: 'commentary',
                text: 'Long tentative progress that is actually commentary...',
                final: true,
              });
              sink.emit({
                type: 'message_segment',
                segmentId: 'item-2',
                role: 'assistant',
                mode: 'replace',
                phase: 'final_answer',
                text: 'OK',
                final: true,
              });
              return { stopReason: 'completed', finalText: 'OK' };
            }

            if (wirePrompt.includes('TRANSITIONAL_PRE_TOOL_ONLY')) {
              sink.emit({
                type: 'message_segment',
                segmentId: 'seg-pre',
                role: 'assistant',
                mode: 'append',
                text: '我去检查一下配置',
                final: true,
              });
              sink.emit({
                type: 'tool_call',
                toolCallId: 'tc-fail',
                title: 'Read missing.json',
                status: 'failed',
                kind: 'read',
              });
              return { stopReason: 'completed', finalText: '' };
            }

            return { stopReason: 'completed', finalText: 'done' };
          },
          async steerTurn() {
            return { accepted: true };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
      async listNativeSessions(opts) {
        return {
          driver: 'acp',
          targetId: opts.targetId,
          cwd: opts.cwd,
          sessions: [{ nativeSessionId: 'nat-imp-1', cwd: wsDir, title: 'Imported Session' }],
        };
      },
    };

    const appOwner = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-seg',
    });

    const pool1 = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir,
      persistDir,
    });

    let sid = '';
    let turn1Id = '';
    try {
      // 1. Native ACP import MUST mark timingProvenance: 'unmeasured' (zero fake +1ms duration!)
      const imported = await pool1.importNativeSession(appOwner, {
        agent: 'dsh',
        nativeSessionId: 'nat-imp-1',
        cwd: wsDir,
      });
      const impTr = pool1.readTranscript(appOwner, imported.sessionId, 0, { scope: 'full' });
      expect(impTr.turns?.[0]?.timingProvenance).toBe('unmeasured');
      expect(impTr.turns?.[0]?.completedAt).toBeUndefined();

      // 2. Multi-step `A -> tool -> B` with >32 KiB CJK/Emoji & >1,024-event ring overflow
      const sent1 = await pool1.sendSideChat(appOwner, {
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'MULTI_STEP_CJK_OVERFLOW',
        waitMs: 5_000,
      });
      sid = sent1.session.sessionId;
      const fullSnap = pool1.readTranscript(appOwner, sid, 0, { scope: 'full' });
      expect(fullSnap.turnsOmitted).toBeFalsy();
      expect(fullSnap.turnsSnapshotSeq).toBe(fullSnap.cursor);
      // Full `afterSeq: 0` snapshot after >1,024-event ring overflow MUST preserve
      // structural events (turn_started, thought, tool_call) without synthetic gaps!
      expect(fullSnap.events.some((ev) => ev.payload.type === 'gap')).toBe(false);
      expect(fullSnap.events.some((ev) => ev.payload.type === 'turn_started')).toBe(true);
      expect(fullSnap.events.some((ev) => ev.payload.type === 'tool_call')).toBe(true);
      expect(
        fullSnap.events.some(
          (ev) => ev.payload.type === 'message_segment' && ev.payload.role === 'thought',
        ),
      ).toBe(true);
      const t1 = fullSnap.turns![0]!;
      turn1Id = t1.turnId;
      expect(t1.timingProvenance).toBe('measured');
      expect(t1.segments).toHaveLength(2);
      expect(t1.segments![0]).toMatchObject({
        segmentId: 'seg-a',
        afterTool: false,
        isClosing: false,
      });
      expect(t1.segments![1]).toMatchObject({
        segmentId: 'seg-b',
        afterTool: true,
        isClosing: true,
      });
      expect(t1.closingSegmentId).toBe('seg-b');
      expect(t1.outputTruncated).toBe(true);
      expect(t1.outputNextByteOffset).toBeGreaterThan(0);

      // Ring overflow (`afterSeq: 1`) MUST disable `turnsOmitted` even when `knownBaseline` matches!
      const gapSnap = pool1.readTranscript(appOwner, sid, 1, {
        scope: 'full',
        knownBaseline: fullSnap.baseline,
      });
      expect(gapSnap.gapBeforeSeq).toBeGreaterThan(1);
      expect(gapSnap.turnsOmitted).toBeFalsy();
      expect(gapSnap.turns).toHaveLength(1);
      expect(gapSnap.turnsSnapshotSeq).toBe(gapSnap.cursor);

      // No gap (`afterSeq: fullSnap.cursor`) + matching `knownBaseline` -> O(1) `turnsOmitted: true`!
      const omittedSnap = pool1.readTranscript(appOwner, sid, fullSnap.cursor, {
        scope: 'full',
        knownBaseline: fullSnap.baseline,
      });
      expect(omittedSnap.turnsOmitted).toBe(true);
      expect(omittedSnap.turns).toEqual([]);

      // Reassemble full >62 KiB CJK/Emoji output via `readTurnOutputBytes` pagination (0 U+FFFD!)
      let assembled = t1.outputText;
      let nextOffset = t1.outputNextByteOffset;
      while (nextOffset !== undefined) {
        const page = pool1.readTurnOutputBytes(appOwner, sid, turn1Id, nextOffset);
        expect(page.slice.includes('\uFFFD')).toBe(false);
        assembled += page.slice;
        nextOffset = page.truncated ? page.nextByteOffset : undefined;
      }
      const expectedFull = `${'你好🚀段落A_'.repeat(1_800)}\n\n${'段落B_结尾✨'.repeat(1_800)}`;
      expect(assembled).toBe(expectedFull);

      // Peer context seed includes multi-segment text cleanly
      const peerSeed = pool1.previewPeerSessionContext(appOwner, sid);
      expect(peerSeed.messageCount).toBe(2);
      expect(peerSeed.byteLength).toBeGreaterThan(100);

      // 3. Codex tentative progress -> commentary role transition + shorter final_answer "OK"
      await pool1.sendSideChat(appOwner, {
        sessionId: sid,
        prompt: 'CODEX_TENTATIVE_COMMENTARY',
        waitMs: 5_000,
      });
      const afterCodex = pool1.readTranscript(appOwner, sid, 0, { scope: 'full' });
      const t2 = afterCodex.turns![1]!;
      expect(t2.outputText).toBe('OK');
      expect(t2.closingSegmentId).toBe('item-2');
      expect(t2.segments).toHaveLength(1);
      expect(t2.segments![0]!.segmentId).toBe('item-2');

      // 4. Pre-tool transitional reply followed by failed tool and NO post-tool reply -> isClosing: false!
      await pool1.sendSideChat(appOwner, {
        sessionId: sid,
        prompt: 'TRANSITIONAL_PRE_TOOL_ONLY',
        waitMs: 5_000,
      });
      const afterPreTool = pool1.readTranscript(appOwner, sid, 0, { scope: 'full' });
      const t3 = afterPreTool.turns![2]!;
      expect(t3.outputText).toBe('我去检查一下配置');
      expect(t3.closingSegmentId).toBeUndefined();
      expect(t3.segments?.[0]?.isClosing).toBe(false);

      await pool1.cancel(appOwner, sid, 'session');
    } finally {
      await pool1.disposeAll();
    }

    // 5. Retained `transcripts-s2` disk reload preserves segments, byte pagination, closing flags, and omits assistant message_segment events on disk!
    const rawLog = readFileSync(join(persistDir, 'transcripts-s2', sid, 'log.jsonl'), 'utf8');
    const diskRecords = rawLog
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            kind: string;
            events?: ReadonlyArray<{ payload: { type: string; role?: string } }>;
          },
      );
    const persistedEvents = diskRecords.flatMap((r) =>
      r.kind === 'events' && Array.isArray(r.events) ? r.events : [],
    );
    expect(
      persistedEvents.some(
        (ev) => ev.payload.type === 'message_segment' && ev.payload.role === 'assistant',
      ),
    ).toBe(false);
    expect(
      persistedEvents.some(
        (ev) => ev.payload.type === 'message_segment' && ev.payload.role === 'thought',
      ),
    ).toBe(true);

    const pool2 = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir,
      persistDir,
    });
    try {
      const reloaded = pool2.readTranscript(appOwner, sid, 0, { scope: 'full' });
      expect(reloaded.status).toBe('retained');
      expect(reloaded.turns).toHaveLength(3);
      expect(reloaded.turns![0]!.segments).toHaveLength(2);
      expect(reloaded.turns![0]!.closingSegmentId).toBe('seg-b');
      expect(reloaded.turns![1]!.outputText).toBe('OK');
      expect(reloaded.turns![2]!.closingSegmentId).toBeUndefined();

      let reloadedAssembled = reloaded.turns![0]!.outputText;
      let nextOff = reloaded.turns![0]!.outputNextByteOffset;
      while (nextOff !== undefined) {
        const p = pool2.readTurnOutputBytes(appOwner, sid, turn1Id, nextOff);
        reloadedAssembled += p.slice;
        nextOff = p.truncated ? p.nextByteOffset : undefined;
      }
      expect(reloadedAssembled).toBe(
        `${'你好🚀段落A_'.repeat(1_800)}\n\n${'段落B_结尾✨'.repeat(1_800)}`,
      );
    } finally {
      await pool2.disposeAll();
    }
  });

  it('isolates transcriptReadWaiters from subagent detachedWakeTurnId across 0/1/2 UI readers, cleans up AbortSignal waiters, and harvests transcripts-s1 privacy tombstones', async () => {
    const base = makeTempDir('v2-waiters-');
    const stateDir = join(base, 'state');
    const persistDir = join(base, 'persist');
    const wsDir = join(base, 'ws');
    mkdirSync(wsDir, { recursive: true });

    // 1. Pre-populate an obsolete `transcripts-s1` private UI side_chat before sweeping:
    // `sweepObsoleteDaemonVersionState` MUST harvest its native binding into NativePrivacyTombstoneStore before rmSync!
    const legacySid = '99999999-9999-4999-8999-999999999999';
    const legacySessionDir = join(stateDir, 'transcripts-s1', legacySid);
    mkdirSync(legacySessionDir, { recursive: true });
    writeFileSync(
      join(legacySessionDir, 'session.json'),
      JSON.stringify({
        sessionId: legacySid,
        role: 'side_chat',
        sideChatAccess: 'ui_private',
        nativeSessionId: 'nat-s1-secret-chat',
        pinnedChoices: { driver: 'acp', targetId: 'dsh' },
        nativeBindings: [
          { driver: 'acp', targetId: 'dsh', nativeSessionId: 'nat-s1-secret-chat', generation: 1 },
        ],
      }),
    );
    const paths = resolveDaemonPaths(stateDir);
    sweepObsoleteDaemonVersionState(paths);
    expect(existsSync(join(stateDir, 'transcripts-s1'))).toBe(false);
    const tombstones = new NativePrivacyTombstoneStore(stateDir);
    expect(tombstones.get('acp', 'dsh', 'nat-s1-secret-chat')?.kind).toBe('evicted_retained');

    // 2. Subagent detached wake parity across 0, 1, and 2 active `readTranscriptWithWait` UI readers!
    let finishTurnRef: (() => void) | undefined;
    let emitDeltaRef: ((text: string) => void) | undefined;
    const driver: SubagentDriver = {
      driverId: 'acp',
      async listTargets() {
        return [{ id: 'dsh', driver: 'acp', label: 'DSH', available: true, runtime: 'linux' }];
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
      async openSession(spec: DriverOpenSpec, sink: DriverSessionSink): Promise<DriverSessionHandle> {
        return {
          nativeSessionId: `nat-wake-${Math.random().toString(36).slice(2, 8)}`,
          resolvedRuntime: 'linux',
          targetId: 'dsh',
          effectiveAccessProfileId: spec.accessProfile.profileId,
          capabilities: { steer: true, resume: true },
          async startTurn() {
            emitDeltaRef = (text: string) => {
              sink.emit({
                type: 'message_segment',
                segmentId: 'seg-live',
                role: 'assistant',
                mode: 'append',
                text,
              });
            };
            await new Promise<void>((resolve) => {
              finishTurnRef = resolve;
            });
            return { stopReason: 'completed', finalText: 'subagent-done' };
          },
          async steerTurn() {
            return { accepted: true };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    const modelOwner = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'conv-wake',
      uiNegotiated: true,
    });
    const uiOwner = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-wake',
    });

    const pool = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir,
      persistDir,
    });

    try {
      for (const uiReaderCount of [0, 1, 2]) {
        const started = await pool.runSubagent(modelOwner, {
          cwd: wsDir,
          agent: 'dsh',
          prompt: `WAKE_PARITY_${uiReaderCount}`,
          waitMs: 5,
        });
        expect(started.status).toBe('running');
        const subSid = started.session.sessionId;
        const initRead = pool.readTranscript(uiOwner, subSid, 0, { scope: 'full' });

        const uiReads = Array.from({ length: uiReaderCount }, () =>
          pool.readTranscriptWithWait(uiOwner, subSid, initRead.cursor, {
            scope: 'full',
            knownBaseline: initRead.baseline,
            waitMs: 2_000,
          }),
        );
        expect(pool.getTranscriptReadWaiterCounts(subSid).session).toBe(uiReaderCount);

        // Complete the subagent turn while UI long-pollers are parked:
        finishTurnRef?.();
        const resolvedReads = await Promise.all(uiReads);
        if (uiReaderCount === 0) {
          await new Promise((r) => setTimeout(r, 15));
        }
        for (const r of resolvedReads) {
          expect(r.waited).toBe(true);
          expect(r.needsConversationWake).toBe(true);
        }
        const postCheck = pool.readTranscript(uiOwner, subSid, initRead.cursor, { scope: 'full' });
        expect(postCheck.needsConversationWake).toBe(true);
        expect(pool.getTranscriptReadWaiterCounts().total).toBe(0);
      }

      // 3. AbortSignal cleanup & >8 per-session waiter cap + 24ms delta batching
      const running = await pool.sendSideChat(uiOwner, {
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'LONG_POLL_CLEANUP',
        waitMs: 5,
      });
      const sideSid = running.session.sessionId;
      const baseSnap = pool.readTranscript(uiOwner, sideSid, 0, { scope: 'full' });

      const abortCtrl = new AbortController();
      const abortedReadPromise = pool.readTranscriptWithWait(uiOwner, sideSid, baseSnap.cursor, {
        scope: 'full',
        knownBaseline: baseSnap.baseline,
        waitMs: 2_000,
        waitSignal: abortCtrl.signal,
      });
      expect(pool.getTranscriptReadWaiterCounts(sideSid).session).toBe(1);
      abortCtrl.abort();
      await expect(abortedReadPromise).rejects.toThrow(/cancelled by caller/i);
      expect(pool.getTranscriptReadWaiterCounts().total).toBe(0);

      // Park 8 waiters (max per session), verify 9th returns immediately without waiting!
      const parkedCtrl = new AbortController();
      const eightWaiters = Array.from({ length: 8 }, () =>
        pool.readTranscriptWithWait(uiOwner, sideSid, baseSnap.cursor, {
          scope: 'full',
          knownBaseline: baseSnap.baseline,
          waitMs: 2_000,
          waitSignal: parkedCtrl.signal,
        }),
      );
      expect(pool.getTranscriptReadWaiterCounts(sideSid).session).toBe(8);
      const ninthImmediate = await pool.readTranscriptWithWait(uiOwner, sideSid, baseSnap.cursor, {
        scope: 'full',
        knownBaseline: baseSnap.baseline,
        waitMs: 2_000,
      });
      expect(ninthImmediate.waited).toBeFalsy();

      // Emit a streaming delta -> wakes all 8 parked waiters via 24ms batch!
      emitDeltaRef?.('Hello streamed!');
      const woken = await Promise.all(eightWaiters);
      expect(woken[0]?.waited).toBe(true);
      expect(woken[0]?.turnsOmitted).toBe(true);
      expect(woken[0]?.events.some((e) => e.payload.type === 'message_segment')).toBe(true);
      expect(pool.getTranscriptReadWaiterCounts().total).toBe(0);

      finishTurnRef?.();
    } finally {
      await pool.disposeAll();
    }
  });

  it('enforces 4-lease discovery & command projection boundaries, rejects "/" and "C:\\" roots and out-of-root symlinks, respects .gitignore in deterministic Node BFS fallback, and re-verifies auth on cache hits', async () => {
    expect(isFilesystemRootPath('/')).toBe(true);
    expect(isFilesystemRootPath('C:\\')).toBe(true);
    expect(isFilesystemRootPath('d:/')).toBe(true);
    expect(isFilesystemRootPath('\\\\server\\share\\')).toBe(true);

    const base = makeTempDir('v2-discovery-');
    const stateDir = join(base, 'state');
    const persistDir = join(base, 'persist');
    const pluginDataDir = join(base, 'pdata');
    const fakeHome = join(base, 'home');
    const wsA = join(base, 'ws-a');
    const wsB = join(base, 'ws-b');
    const wsCliPrivate = join(base, 'ws-cli-private');
    const outsideSecretDir = join(base, 'outside-secret');

    for (const d of [
      pluginDataDir,
      join(fakeHome, '.agents', 'skills', 'home-global-skill'),
      join(wsA, 'src', 'dir with spaces'),
      join(wsA, 'ignored-dir'),
      join(wsA, 'node_modules', 'pkg'),
      join(wsA, '.agents', 'skills', 'audit-ui'),
      join(wsB, 'docs'),
      wsCliPrivate,
      join(outsideSecretDir, 'evil-skill'),
    ]) {
      mkdirSync(d, { recursive: true });
    }

    writeFileSync(join(wsA, '.gitignore'), 'ignored-dir/\n*.secret\n');
    writeFileSync(join(wsA, 'src', 'index.ts'), 'export const a = 1;\n');
    writeFileSync(join(wsA, 'src', 'dir with spaces', 'view.ts'), 'export const v = 2;\n');
    writeFileSync(join(wsA, 'ignored-dir', 'skip.ts'), 'ignored\n');
    writeFileSync(join(wsA, 'token.secret'), 'top-secret\n');
    writeFileSync(join(wsA, 'node_modules', 'pkg', 'index.js'), 'skip\n');
    writeFileSync(join(outsideSecretDir, 'leaked.txt'), 'secret\n');
    writeFileSync(
      join(outsideSecretDir, 'evil-skill', 'SKILL.md'),
      '---\nname: evil-escape\ndescription: Must be rejected\n---\n',
    );
    symlinkSync(join(outsideSecretDir, 'leaked.txt'), join(wsA, 'src', 'escape-file.ts'), 'file');
    symlinkSync(
      join(outsideSecretDir, 'evil-skill'),
      join(wsA, '.agents', 'skills', 'evil-escape'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    mkdirSync(join(wsA, '.agents', 'skills', 'secret-file-escape'), { recursive: true });
    symlinkSync(
      join(outsideSecretDir, 'leaked.txt'),
      join(wsA, '.agents', 'skills', 'secret-file-escape', 'SKILL.md'),
      'file',
    );
    writeFileSync(
      join(wsA, '.agents', 'skills', 'audit-ui', 'SKILL.md'),
      '---\nname: audit-ui\ndescription: Audit UI contrast and spacing\n---\nBody ignored beyond header\n',
    );
    writeFileSync(
      join(fakeHome, '.agents', 'skills', 'home-global-skill', 'SKILL.md'),
      '---\nname: home-global-skill\ndescription: User home skill\n---\n',
    );
    writeFileSync(join(wsB, 'docs', 'guide.md'), '# Guide\n');
    writeFileSync(join(wsCliPrivate, 'cli-only.ts'), 'private\n');

    const commandsByCwd: Record<string, readonly SessionCommandDescriptor[]> = {
      [wsA]: [{ name: 'deploy-a', description: 'Deploy workspace A' }],
      [wsB]: [{ name: 'deploy-b', description: 'Deploy workspace B' }],
      [wsCliPrivate]: [{ name: 'cli-secret-cmd', description: 'Private CLI command' }],
    };

    const driver: SubagentDriver = {
      driverId: 'acp',
      async listTargets() {
        return [{ id: 'dsh', driver: 'acp', label: 'DSH', available: true, runtime: 'linux' }];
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
      async openSession(spec: DriverOpenSpec, sink: DriverSessionSink): Promise<DriverSessionHandle> {
        const cmds = commandsByCwd[spec.cwd] ?? [];
        if (cmds.length > 0) {
          sink.onCommandsObserved?.(cmds);
        }
        return {
          nativeSessionId: `nat-disc-${Math.random().toString(36).slice(2, 8)}`,
          resolvedRuntime: 'linux',
          targetId: 'dsh',
          effectiveAccessProfileId: spec.accessProfile.profileId,
          capabilities: { steer: true, resume: true },
          async startTurn() {
            return { stopReason: 'completed', finalText: 'ok' };
          },
          async steerTurn() {
            return { accepted: true };
          },
          async interruptTurn() {},
          async close() {},
        };
      },
    };

    // Also verify default external CLI (`rg --no-require-git`) honors `.gitignore` outside git repos!
    const rgCache = new WorkspaceDiscoveryCache({ disableExternalCli: false });
    const rgIndexed = await rgCache.searchFiles(wsA, '', 24);
    expect(rgIndexed.items.some((i) => i.path.includes('ignored-dir'))).toBe(false);
    expect(rgIndexed.items.some((i) => i.path.includes('token.secret'))).toBe(false);

    const pool = new SessionPool({
      drivers: new Map([['acp', driver]]),
      stateDir,
      persistDir,
      disableExternalDiscoveryCli: true,
    });

    const workbenchPrincipal = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-disc',
    });
    const cliPrincipal = mintCallerPrincipal({
      kind: 'direct_cli',
      cliWorkspaceScopeId: 'cli-scope-1',
    });

    try {
      const sessA = (
        await pool.sendSideChat(workbenchPrincipal, {
          cwd: wsA,
          agent: 'dsh',
          prompt: 'hello A',
          pluginDataDir,
          callerEnv: { HOME: fakeHome },
          waitMs: 5_000,
        })
      ).session;

      const sessB = (
        await pool.sendSideChat(workbenchPrincipal, {
          cwd: wsB,
          agent: 'dsh',
          prompt: 'hello B',
          pluginDataDir,
          callerEnv: { HOME: fakeHome },
          waitMs: 5_000,
        })
      ).session;

      const sessCli = (
        await pool.sendSideChat(cliPrincipal, {
          cwd: wsCliPrivate,
          agent: 'dsh',
          sideChatAccess: 'local_cli',
          prompt: 'hello private CLI',
          waitMs: 5_000,
        })
      ).session;

      // 1. Native commands strictly scoped per `(sessionId, activeGeneration)` — never leak across directories or drafts!
      const trA = pool.readTranscript(workbenchPrincipal, sessA.sessionId, 0, { scope: 'full' });
      const trB = pool.readTranscript(workbenchPrincipal, sessB.sessionId, 0, { scope: 'full' });
      expect(trA.commands?.map((c) => c.name)).toEqual(['deploy-a']);
      expect(trB.commands?.map((c) => c.name)).toEqual(['deploy-b']);

      const slashDraftB = await pool.listSlashItems(workbenchPrincipal, {
        cwd: wsB,
        pluginDataDir,
        callerEnv: { HOME: fakeHome },
      });
      expect(slashDraftB.commands).toEqual([]);
      expect(slashDraftB.skills.map((s) => s.name)).toContain('home-global-skill');

      const slashSessA = await pool.listSlashItems(workbenchPrincipal, {
        sessionId: sessA.sessionId,
        pluginDataDir,
        callerEnv: { HOME: fakeHome },
      });
      expect(slashSessA.commands.map((c) => c.name)).toEqual(['deploy-a']);
      expect(slashSessA.skills.map((s) => s.name)).toContain('audit-ui');
      expect(slashSessA.skills.map((s) => s.name)).toContain('home-global-skill');
      // Trusted workbench discovers direct symlinked SKILL.md workspace skill directories (e.g. hagency-cli / skills.sh)
      expect(slashSessA.skills.map((s) => s.name)).toContain('evil-escape');
      // Non-SKILL.md file symlink escape (`SKILL.md -> leaked.txt`) MUST still be rejected!
      expect(slashSessA.skills.map((s) => s.name)).not.toContain('secret-file-escape');

      // 2. Deterministic Node BFS fallback (`disableExternalDiscoveryCli: true`) respects `.gitignore`, skips `node_modules`, and rejects symlink escape!
      const rootSearchA = await pool.searchWorkspaceFiles(workbenchPrincipal, {
        sessionId: sessA.sessionId,
        query: '',
        pluginDataDir,
      });
      const rootPathsA = rootSearchA.items.map((i) => i.path);
      expect(rootPathsA).toContain('src');
      expect(rootPathsA.some((p) => p.includes('ignored-dir'))).toBe(false);
      expect(rootPathsA.some((p) => p.includes('token.secret'))).toBe(false);
      expect(rootPathsA.some((p) => p.includes('node_modules'))).toBe(false);

      const srcDrilldown = await pool.searchWorkspaceFiles(workbenchPrincipal, {
        sessionId: sessA.sessionId,
        query: 'src/',
        pluginDataDir,
      });
      expect(srcDrilldown.items.map((i) => i.path)).toContain('src/dir with spaces');
      expect(srcDrilldown.items.map((i) => i.path)).toContain('src/index.ts');
      expect(srcDrilldown.items.map((i) => i.path)).not.toContain('src/escape-file.ts');

      // 3. Filesystem root `/` rejected with empty list!
      const slashRootRejected = await pool.searchWorkspaceFiles(workbenchPrincipal, {
        cwd: '/',
        pluginDataDir,
      });
      expect(slashRootRejected.items).toEqual([]);

      // 4. `local_cli` private workspace & session commands NEVER leak to `workbench`!
      await expect(
        pool.searchWorkspaceFiles(workbenchPrincipal, {
          cwd: wsCliPrivate,
          pluginDataDir,
        }),
      ).rejects.toBeInstanceOf(AuthorizationError);
      await expect(
        pool.listSlashItems(workbenchPrincipal, {
          sessionId: sessCli.sessionId,
          pluginDataDir,
        }),
      ).rejects.toBeInstanceOf(AuthorizationError);

      // 5. `session_scoped` applies strictly to same-owner subagent viewer (`ui_followup_send`):
      //    - rejects side_chat targets (`sessA`),
      //    - derives `cwd` on server from `subSess` (ignoring tampered `cwd: wsB`),
      //    - excludes user-home skills (`includeGlobalSkills: false`),
      //    - rejects cross-owner `session_scoped` even when `wsA` cache is warm!
      const invalidSideChatScoped = mintCallerPrincipal({
        kind: 'mcp_app',
        appScope: 'session_scoped',
        boundSessionId: sessA.sessionId,
        verifiedOwnerConversationId: 'conv-disc',
      });
      await expect(
        pool.searchWorkspaceFiles(invalidSideChatScoped, { sessionId: sessA.sessionId }),
      ).rejects.toBeInstanceOf(AuthorizationError);

      const modelPrincipal = mintCallerPrincipal({
        kind: 'mcp_model',
        ownerConversationId: 'conv-disc',
        uiNegotiated: true,
      });
      const subSess = (
        await pool.runSubagent(modelPrincipal, {
          cwd: wsA, // Note: wsA is ALREADY warm in `discoveryCache`!
          agent: 'dsh',
          prompt: 'subagent check',
          keepOpen: true,
          waitMs: 5_000,
        })
      ).session;

      const sameOwnerSessionScopedSub = mintCallerPrincipal({
        kind: 'mcp_app',
        appScope: 'session_scoped',
        boundSessionId: subSess.sessionId,
        verifiedOwnerConversationId: 'conv-disc',
      });
      const scopedFiles = await pool.searchWorkspaceFiles(sameOwnerSessionScopedSub, {
        sessionId: subSess.sessionId,
        cwd: wsB, // Tampered cwd MUST be ignored in favor of bound subSess.cwd (`wsA`)!
        query: 'src/',
      });
      expect(scopedFiles.items.map((i) => i.path)).toContain('src/index.ts');

      const scopedSlash = await pool.listSlashItems(sameOwnerSessionScopedSub, {
        sessionId: subSess.sessionId,
        callerEnv: { HOME: fakeHome },
      });
      expect(scopedSlash.commands.map((c) => c.name)).toEqual(['deploy-a']);
      expect(scopedSlash.skills.map((s) => s.name)).toEqual(['audit-ui']);

      // Cross-owner `session_scoped` lacks `ui_followup_send` -> discovery rejected even on warm cache!
      const crossOwnerSessionScopedSub = mintCallerPrincipal({
        kind: 'mcp_app',
        appScope: 'session_scoped',
        boundSessionId: subSess.sessionId,
        verifiedOwnerConversationId: 'conv-foreign',
      });
      await expect(
        pool.searchWorkspaceFiles(crossOwnerSessionScopedSub, { sessionId: subSess.sessionId }),
      ).rejects.toBeInstanceOf(AuthorizationError);

      // 6. `readonly_viewer` & `card_scoped`: `commands` stripped from `readTranscript` AND discovery rejected even on warm cache!
      const routingStub = JSON.parse(
        readFileSync(fileURLToPath(subSess.transcriptFileUri!), 'utf8'),
      ) as { viewToken: string };
      const readonlyViewer = mintCallerPrincipal({
        kind: 'file_token_readonly',
        boundSessionId: subSess.sessionId,
        viewToken: routingStub.viewToken,
      });
      const cardScoped = mintCallerPrincipal({
        kind: 'mcp_app',
        appScope: 'card_scoped',
        boundSessionId: subSess.sessionId,
        verifiedOwnerConversationId: 'conv-disc',
      });

      const viewerTr = pool.readTranscript(readonlyViewer, subSess.sessionId, 0, { scope: 'full' });
      expect(viewerTr.commands).toBeUndefined();
      const cardTr = pool.readTranscript(cardScoped, subSess.sessionId, 0, { scope: 'card' });
      expect(cardTr.commands).toBeUndefined();

      await expect(
        pool.searchWorkspaceFiles(readonlyViewer, { sessionId: subSess.sessionId }),
      ).rejects.toBeInstanceOf(AuthorizationError);
      await expect(
        pool.listSlashItems(cardScoped, { sessionId: subSess.sessionId }),
      ).rejects.toBeInstanceOf(AuthorizationError);
    } finally {
      await pool.disposeAll();
    }
  });
});

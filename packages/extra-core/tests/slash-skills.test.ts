import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyAgentSkillDispatch,
  extractSlashSkillTokens,
  formatInvokedSkillBlock,
  mintCallerPrincipal,
  rewriteSkillTokensSigil,
  SessionPool,
  stripSkillFrontmatter,
  WorkspaceDiscoveryCache,
  type DriverOpenSpec,
  type DriverSessionHandle,
  type DriverSessionSink,
  type DriverTurnOptions,
  type SubagentDriver,
} from '../src/index.js';

interface RecordedTurnCall {
  readonly agentId: string;
  readonly prompt: string;
  readonly options?: DriverTurnOptions;
}

function createRecordingDriver(
  driverId: 'codex' | 'acp',
  recordedCalls: RecordedTurnCall[],
  initialCommandsByAgent: Readonly<Record<string, readonly { name: string; description?: string }[]>> = {},
): SubagentDriver {
  return {
    driverId,
    async listTargets() {
      return driverId === 'codex'
        ? [{ id: 'codex', driver: 'codex', label: 'Codex', available: true, runtime: 'linux' }]
        : [
            {
              id: 'opencode',
              driver: 'acp',
              label: 'OpenCode (ACP)',
              available: true,
              runtime: 'linux',
            },
            {
              id: 'dsh',
              driver: 'acp',
              label: 'DeepSeek Harness (ACP)',
              available: true,
              runtime: 'linux',
            },
            {
              id: 'agy',
              driver: 'acp',
              label: 'Antigravity CLI (ACP)',
              available: true,
              runtime: 'linux',
            },
          ];
    },
    async probeCatalog(options) {
      const targetId = driverId === 'codex' ? 'codex' : (options.target ?? 'opencode');
      return {
        driver: driverId,
        targetId,
        origin: 'probed',
        supportsModelSelection: false,
        supportsEffortSelection: false,
        models: [],
      };
    },
    async openSession(spec: DriverOpenSpec, sink: DriverSessionSink): Promise<DriverSessionHandle> {
      const targetId = driverId === 'codex' ? 'codex' : (spec.target ?? 'opencode');
      const cmds = initialCommandsByAgent[targetId];
      if (cmds && cmds.length > 0) {
        sink.onCommandsObserved?.(cmds);
      }
      return {
        nativeSessionId: `${targetId}-native-${Math.random().toString(36).slice(2, 8)}`,
        resolvedRuntime: 'linux',
        targetId,
        effectiveAccessProfileId: spec.accessProfile.profileId,
        capabilities: { steer: true, resume: true },
        async startTurn(prompt, _profile, _signal, options) {
          recordedCalls.push({ agentId: targetId, prompt, options });
          sink.emit({ type: 'message_segment', segmentId: 'seg-1', text: 'ok', final: true });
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
}

describe('per-agent slash skills discovery and best-effort invocation', () => {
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

  it('extracts slash skill tokens cleanly while ignoring code spans, fences, paths, URLs, fractions, and HTTP routes', () => {
    expect(extractSlashSkillTokens('/tdd add tests')).toEqual([
      { sigil: '/', name: 'tdd', start: 0, end: 4 },
    ]);
    expect(extractSlashSkillTokens('$tdd /refactor clean up')).toEqual([
      { sigil: '$', name: 'tdd', start: 0, end: 4 },
      { sigil: '/', name: 'refactor', start: 5, end: 14 },
    ]);
    expect(extractSlashSkillTokens('请使用 /write 润色下面这段话')).toEqual([
      { sigil: '/', name: 'write', start: 4, end: 10 },
    ]);
    expect(extractSlashSkillTokens('请使用 $write 润色下面这段话')).toEqual([
      { sigil: '$', name: 'write', start: 4, end: 10 },
    ]);
    expect(extractSlashSkillTokens('/plugin:codebase-design review')).toEqual([
      { sigil: '/', name: 'plugin:codebase-design', start: 0, end: 23 },
    ]);

    const nonSkills = [
      'Check `/tdd` inside inline code',
      'Check `$tdd` inside inline code',
      '```\n/tdd inside fenced code\n```',
      'Inspect /usr/bin/env and /mnt/d/Projects/foo',
      'Open https://example.com/write for docs',
      'Fix POST /write and GET /tdd endpoints',
      'Score is 5/8 today',
      'Budget is $5 or $10k or $9.99',
    ];
    for (const sample of nonSkills) {
      expect(extractSlashSkillTokens(sample), `sample=${sample}`).toEqual([]);
    }
  });

  it('classifies dispatch modes per agent and rewrites Codex mentions safely', () => {
    expect(classifyAgentSkillDispatch('codex', { name: 'tdd', sourceSubpath: '.agents/skills' })).toBe(
      'codex_native',
    );
    expect(classifyAgentSkillDispatch('codex', { name: 'tdd', sourceSubpath: '.codex/skills' })).toBe(
      'codex_native',
    );
    expect(classifyAgentSkillDispatch('codex', { name: 'tdd', sourceSubpath: '.claude/skills' })).toBe(
      'inline',
    );
    expect(classifyAgentSkillDispatch('dsh', { name: 'tdd', sourceSubpath: '.dsh/skills' })).toBe(
      'dsh_native',
    );
    expect(classifyAgentSkillDispatch('dsh', { name: 'tdd', sourceSubpath: '.agents/skills' })).toBe(
      'dsh_native',
    );
    expect(
      classifyAgentSkillDispatch('dsh', { name: 'plugin:tdd', sourceSubpath: '.agents/skills' }),
    ).toBe('inline');
    expect(classifyAgentSkillDispatch('dsh', { name: 'tdd', sourceSubpath: '.opencode/skills' })).toBe(
      'inline',
    );
    expect(classifyAgentSkillDispatch('opencode', { name: 'tdd', sourceSubpath: '.agents/skills' })).toBe(
      'inline',
    );
    expect(classifyAgentSkillDispatch('agy', { name: 'tdd', sourceSubpath: '.agents/skills' })).toBe(
      'inline',
    );
    expect(classifyAgentSkillDispatch('gemini', { name: 'tdd', sourceSubpath: '.gemini/skills' })).toBe(
      'inline',
    );

    const prompt = '/tdd inspect `/tdd` and /refactor';
    const tokens = extractSlashSkillTokens(prompt);
    expect(rewriteSkillTokensSigil(prompt, tokens, new Set(['tdd']), '$')).toBe(
      '$tdd inspect `/tdd` and /refactor',
    );
  });

  it('strips frontmatter and formats bounded invoked_skill blocks with escaping and fallback', () => {
    const raw = '---\nname: tdd\ndescription: Test-first\n---\n\n# TDD\nFollow red-green-refactor.';
    expect(stripSkillFrontmatter(raw)).toBe('# TDD\nFollow red-green-refactor.');

    const block = formatInvokedSkillBlock({
      name: 'tdd',
      baseDir: '/skills/tdd',
      skillFilePath: '/skills/tdd/SKILL.md',
      body: 'Body with </invoked_skill> tag',
      maxBytes: 4096,
    });
    expect(block).toContain('<invoked_skill name="tdd" base_dir="/skills/tdd">');
    expect(block).toContain('&lt;/invoked_skill> tag');
    expect(block).toContain('</invoked_skill>');

    const tinyPointer = formatInvokedSkillBlock({
      name: 'tdd',
      baseDir: '/skills/tdd',
      skillFilePath: '/skills/tdd/SKILL.md',
      body: 'x'.repeat(20_000),
      maxBytes: 260,
    });
    expect(tinyPointer).toContain('/skills/tdd/SKILL.md');
    expect(Buffer.byteLength(tinyPointer, 'utf8')).toBeLessThanOrEqual(260);
  });

  it('discovers symlinked user-home and workspace skills for trusted callers while blocking non-SKILL.md escapes and untrusted scope symlinks', async () => {
    const root = makeTempDir('hagency-slash-discovery-');
    const ws = join(root, 'ws');
    const fakeHome = join(root, 'home');
    const externalStore = join(root, 'external-skills-store');

    mkdirSync(join(ws, '.agents', 'skills', 'engineering', 'nested-tdd'), { recursive: true });
    mkdirSync(join(ws, '.agents', 'skills', 'secret-file-escape'), { recursive: true });
    mkdirSync(join(ws, '.dsh', 'skills', 'shared-skill'), { recursive: true });
    mkdirSync(join(ws, '.opencode', 'skills', 'shared-skill'), { recursive: true });
    mkdirSync(join(ws, '.claude', 'skills', 'hidden-skill'), { recursive: true });
    mkdirSync(join(fakeHome, '.agents', 'skills'), { recursive: true });
    mkdirSync(join(fakeHome, '.config', 'opencode', 'skills', 'oc-user'), { recursive: true });
    mkdirSync(join(externalStore, 'tdd'), { recursive: true });
    mkdirSync(join(externalStore, 'linked-ws-skill'), { recursive: true });

    writeFileSync(
      join(ws, '.agents', 'skills', 'engineering', 'nested-tdd', 'SKILL.md'),
      '---\nname: nested-tdd\ndescription: Nested workspace skill\n---\nNested body',
    );
    writeFileSync(
      join(ws, '.dsh', 'skills', 'shared-skill', 'SKILL.md'),
      '---\nname: shared-skill\ndescription: |\n  DSH workspace variant\n---\nDSH body',
    );
    writeFileSync(
      join(ws, '.opencode', 'skills', 'shared-skill', 'SKILL.md'),
      '---\nname: shared-skill\ndescription: OpenCode workspace variant\n---\nOpenCode body',
    );
    writeFileSync(
      join(ws, '.claude', 'skills', 'hidden-skill', 'SKILL.md'),
      '---\nname: hidden-skill\ndescription: Hidden\nuser-invocable: false\n---\nHidden body',
    );
    writeFileSync(
      join(fakeHome, '.config', 'opencode', 'skills', 'oc-user', 'SKILL.md'),
      '---\nname: oc-user\ndescription: OpenCode user skill\n---\nOC user body',
    );
    writeFileSync(
      join(externalStore, 'tdd', 'SKILL.md'),
      '---\nname: tdd\ndescription: Symlinked user skill\n---\nRed green refactor',
    );
    writeFileSync(
      join(externalStore, 'linked-ws-skill', 'SKILL.md'),
      '---\nname: linked-ws-skill\ndescription: Symlinked workspace skill\n---\nLinked body',
    );
    writeFileSync(
      join(externalStore, 'leaked.txt'),
      '---\nname: secret-file-escape\ndescription: Must stay blocked\n---\nSecret',
    );

    // Trusted user-home symlink MUST be discovered
    symlinkSync(join(externalStore, 'tdd'), join(fakeHome, '.agents', 'skills', 'tdd'), 'dir');
    // Direct hagency-cli/skills.sh-style workspace skill symlink: discovered for trusted callers, blocked for strict session_scoped
    symlinkSync(
      join(externalStore, 'linked-ws-skill'),
      join(ws, '.agents', 'skills', 'linked-ws-skill'),
      'dir',
    );
    // Non-SKILL.md file symlink escape MUST stay blocked for ALL callers
    symlinkSync(
      join(externalStore, 'leaked.txt'),
      join(ws, '.agents', 'skills', 'secret-file-escape', 'SKILL.md'),
      'file',
    );

    const cache = new WorkspaceDiscoveryCache();
    const env = { HOME: fakeHome, USERPROFILE: fakeHome };

    const dshRes = await cache.listSkills({
      canonicalWorkspaceRoot: ws,
      includeUserSkills: true,
      allowExternalWorkspaceSkillSymlinks: true,
      agentId: 'dsh',
      callerEnv: env,
    });
    expect(dshRes.skills.map((s) => s.name)).toContain('tdd');
    expect(dshRes.skills.map((s) => s.name)).toContain('nested-tdd');
    expect(dshRes.skills.map((s) => s.name)).toContain('oc-user');
    expect(dshRes.skills.map((s) => s.name)).toContain('linked-ws-skill');
    expect(dshRes.skills.map((s) => s.name)).not.toContain('secret-file-escape');
    expect(dshRes.skills.map((s) => s.name)).not.toContain('hidden-skill');
    expect(dshRes.skills.find((s) => s.name === 'shared-skill')?.description).toBe(
      'DSH workspace variant',
    );

    // P1-13: includeUserSkills: true alone MUST NOT implicitly grant external workspace skill symlinks
    const userOnlyNoLinkRes = await cache.listSkills({
      canonicalWorkspaceRoot: ws,
      includeUserSkills: true,
      agentId: 'dsh',
      callerEnv: env,
    });
    expect(userOnlyNoLinkRes.skills.map((s) => s.name)).toContain('tdd');
    expect(userOnlyNoLinkRes.skills.map((s) => s.name)).not.toContain('linked-ws-skill');

    // Strict session-scoped callers (`includeUserSkills: false`) MUST keep strict workspace containment
    const strictRes = await cache.listSkills({
      canonicalWorkspaceRoot: ws,
      includeUserSkills: false,
      agentId: 'dsh',
      callerEnv: env,
    });
    expect(strictRes.skills.map((s) => s.name)).toContain('nested-tdd');
    expect(strictRes.skills.map((s) => s.name)).not.toContain('linked-ws-skill');
    expect(strictRes.skills.map((s) => s.name)).not.toContain('secret-file-escape');
    expect(strictRes.skills.map((s) => s.name)).not.toContain('tdd');

    const ocRes = await cache.listSkills({
      canonicalWorkspaceRoot: ws,
      includeUserSkills: true,
      agentId: 'opencode',
      callerEnv: env,
    });
    expect(ocRes.skills.find((s) => s.name === 'shared-skill')?.description).toBe(
      'OpenCode workspace variant',
    );
  });

  it('dispatches slash skills best-effort per agent (Codex native, DSH native/fallback, OpenCode inline, command collision guard, scope isolation)', async () => {
    const root = makeTempDir('hagency-slash-pool-');
    const ws = join(root, 'ws');
    const fakeHome = join(root, 'home');
    const externalStore = join(root, 'store');
    const stateDir = join(root, 'state');
    const persistDir = join(root, 'persist');
    const pluginDataDir = join(root, 'plugin-data');

    mkdirSync(join(ws, '.claude', 'skills', 'claude-only'), { recursive: true });
    mkdirSync(join(ws, '.agents', 'skills', 'ws-review'), { recursive: true });
    mkdirSync(join(ws, '.agents', 'skills', 'compact'), { recursive: true });
    mkdirSync(join(fakeHome, '.agents', 'skills'), { recursive: true });
    mkdirSync(join(externalStore, 'tdd'), { recursive: true });
    mkdirSync(join(externalStore, 'linked-ws'), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(persistDir, { recursive: true });
    mkdirSync(pluginDataDir, { recursive: true });

    writeFileSync(
      join(externalStore, 'tdd', 'SKILL.md'),
      '---\nname: tdd\ndescription: Test-first loop\n---\n# TDD Rules\nAlways write a failing test first.',
    );
    symlinkSync(join(externalStore, 'tdd'), join(fakeHome, '.agents', 'skills', 'tdd'), 'dir');

    writeFileSync(
      join(externalStore, 'linked-ws', 'SKILL.md'),
      '---\nname: linked-ws\ndescription: Symlinked workspace skill\n---\n# Linked WS\nUse linked workspace rules.',
    );
    symlinkSync(
      join(externalStore, 'linked-ws'),
      join(ws, '.agents', 'skills', 'linked-ws'),
      'dir',
    );

    writeFileSync(
      join(ws, '.claude', 'skills', 'claude-only', 'SKILL.md'),
      '---\nname: claude-only\ndescription: Claude root skill\n---\n# Claude Skill\nUse Claude checklist.',
    );
    writeFileSync(
      join(ws, '.agents', 'skills', 'ws-review', 'SKILL.md'),
      '---\nname: ws-review\ndescription: Workspace review skill\n---\n# WS Review\nCheck invariants.',
    );
    writeFileSync(
      join(ws, '.agents', 'skills', 'compact', 'SKILL.md'),
      '---\nname: compact\ndescription: Colliding skill\n---\nShould not hijack live command.',
    );

    const recordedCalls: RecordedTurnCall[] = [];
    const pool = new SessionPool({
      drivers: new Map<string, SubagentDriver>([
        ['codex', createRecordingDriver('codex', recordedCalls)],
        [
          'acp',
          createRecordingDriver('acp', recordedCalls, {
            opencode: [{ name: 'compact', description: 'Compact native session' }],
          }),
        ],
      ]),
      stateDir,
      persistDir,
      disableExternalDiscoveryCli: true,
    });

    const callerEnv = { HOME: fakeHome, USERPROFILE: fakeHome };
    const wbPrincipal = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-slash',
    });
    const modelPrincipal = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'conv-slash',
      uiNegotiated: true,
    });
    const cliPrincipal = mintCallerPrincipal({
      kind: 'direct_cli',
      cliWorkspaceScopeId: 'cli-slash-1',
    });

    try {
      // 1. Codex + symlinked ~/.agents/skills/tdd -> native UserInput skill + `$tdd` rewrite, clean transcript promptText
      const codexRes = await pool.sendSideChat(wbPrincipal, {
        cwd: ws,
        agent: 'codex',
        prompt: '/tdd add pool tests',
        pluginDataDir,
        callerEnv,
        waitMs: 5_000,
      });
      expect(recordedCalls.at(-1)?.agentId).toBe('codex');
      expect(recordedCalls.at(-1)?.prompt).toBe('$tdd add pool tests');
      expect(recordedCalls.at(-1)?.options?.skills).toHaveLength(1);
      expect(recordedCalls.at(-1)?.options?.skills?.[0]?.name).toBe('tdd');
      expect(recordedCalls.at(-1)?.options?.skills?.[0]?.path).toMatch(/tdd[/\\]SKILL\.md$/);

      const codexTranscript = pool.readTranscript(wbPrincipal, codexRes.session.sessionId, 0, {
        scope: 'full',
      });
      expect(codexTranscript.turns[0]?.promptText).toBe('/tdd add pool tests');

      // 2. Codex + cross-agent `.claude/skills/claude-only` -> best-effort inline `<invoked_skill>`
      await pool.sendSideChat(wbPrincipal, {
        sessionId: codexRes.session.sessionId,
        prompt: '/claude-only check diff',
        pluginDataDir,
        callerEnv,
        waitMs: 5_000,
      });
      expect(recordedCalls.at(-1)?.options?.skills).toBeUndefined();
      expect(recordedCalls.at(-1)?.prompt).toContain('/claude-only check diff');
      expect(recordedCalls.at(-1)?.prompt).toContain('<invoked_skill name="claude-only"');
      expect(recordedCalls.at(-1)?.prompt).toContain('Use Claude checklist.');

      // 3. DSH + `.agents/skills` -> native `/tdd` passthrough, and `$tdd` rewrites cleanly to `/tdd`!
      const dshRes = await pool.sendSideChat(wbPrincipal, {
        cwd: ws,
        agent: 'dsh',
        prompt: '$tdd fix race',
        pluginDataDir,
        callerEnv,
        waitMs: 5_000,
      });
      expect(recordedCalls.at(-1)?.agentId).toBe('dsh');
      expect(recordedCalls.at(-1)?.prompt).toBe('/tdd fix race');
      expect(recordedCalls.at(-1)?.options?.skills).toBeUndefined();

      // 4. DSH + `.claude/skills/claude-only` -> best-effort inline `<invoked_skill>`
      await pool.sendSideChat(wbPrincipal, {
        sessionId: dshRes.session.sessionId,
        prompt: '/claude-only audit',
        pluginDataDir,
        callerEnv,
        waitMs: 5_000,
      });
      expect(recordedCalls.at(-1)?.prompt).toContain('<invoked_skill name="claude-only"');

      // 5. OpenCode + symlinked user skill `/tdd` & symlinked workspace skill `/linked-ws` -> best-effort inline `<invoked_skill>`
      const ocRes = await pool.sendSideChat(wbPrincipal, {
        cwd: ws,
        agent: 'opencode',
        prompt: '/tdd write tests',
        pluginDataDir,
        callerEnv,
        waitMs: 5_000,
      });
      expect(recordedCalls.at(-1)?.agentId).toBe('opencode');
      expect(recordedCalls.at(-1)?.prompt).toContain('/tdd write tests');
      expect(recordedCalls.at(-1)?.prompt).toContain('<invoked_skill name="tdd"');
      expect(recordedCalls.at(-1)?.prompt).toContain('Always write a failing test first.');

      await pool.sendSideChat(wbPrincipal, {
        sessionId: ocRes.session.sessionId,
        prompt: '/linked-ws check layout',
        pluginDataDir,
        callerEnv,
        waitMs: 5_000,
      });
      expect(recordedCalls.at(-1)?.prompt).toContain('<invoked_skill name="linked-ws"');
      expect(recordedCalls.at(-1)?.prompt).toContain('Use linked workspace rules.');

      // 6. OpenCode + live native command `/compact` -> NOT hijacked by colliding skill!
      await pool.sendSideChat(wbPrincipal, {
        sessionId: ocRes.session.sessionId,
        prompt: '/compact',
        pluginDataDir,
        callerEnv,
        waitMs: 5_000,
      });
      expect(recordedCalls.at(-1)?.prompt).toBe('/compact');

      // 7. Subagent session_scoped follow-up excludes user skills (`/tdd`) but allows workspace skills (`/ws-review`)
      const subRun = await pool.runSubagent(modelPrincipal, {
        cwd: ws,
        agent: 'opencode',
        prompt: 'Initial task',
        keepOpen: true,
        callerEnv,
        waitMs: 5_000,
      });
      const scopedPrincipal = mintCallerPrincipal({
        kind: 'mcp_app',
        appScope: 'session_scoped',
        boundSessionId: subRun.session.sessionId,
        verifiedOwnerConversationId: 'conv-slash',
      });
      await pool.sendSubagent(scopedPrincipal, {
        sessionId: subRun.session.sessionId,
        prompt: '/tdd should not leak user skill',
        waitMs: 5_000,
      });
      expect(recordedCalls.at(-1)?.prompt).toBe('/tdd should not leak user skill');

      await pool.sendSubagent(scopedPrincipal, {
        sessionId: subRun.session.sessionId,
        prompt: '/linked-ws should not escape session_scoped',
        waitMs: 5_000,
      });
      expect(recordedCalls.at(-1)?.prompt).toBe('/linked-ws should not escape session_scoped');

      await pool.sendSubagent(scopedPrincipal, {
        sessionId: subRun.session.sessionId,
        prompt: '/ws-review check invariants',
        waitMs: 5_000,
      });
      expect(recordedCalls.at(-1)?.prompt).toContain('<invoked_skill name="ws-review"');
      expect(recordedCalls.at(-1)?.prompt).toContain('Check invariants.');

      // 8. mcp_model sendSubagent does NOT rewrite programmatic prompts
      await pool.sendSubagent(modelPrincipal, {
        sessionId: subRun.session.sessionId,
        prompt: '/ws-review raw model prompt',
        waitMs: 5_000,
      });
      expect(recordedCalls.at(-1)?.prompt).toBe('/ws-review raw model prompt');

      // 9. direct_cli listSlashItems returns symlinked user skills + symlinked workspace skills
      const listed = await pool.listSlashItems(cliPrincipal, {
        cwd: ws,
        agentId: 'opencode',
        defaultWorkspaceCwd: ws,
        pluginDataDir,
        callerEnv,
      });
      expect(listed.skills.map((s) => s.name)).toContain('tdd');
      expect(listed.skills.map((s) => s.name)).toContain('linked-ws');
      expect(listed.skills.map((s) => s.name)).toContain('ws-review');
    } finally {
      await pool.closeAll();
    }
  });

  it('guards against FIFO SKILL.md wedges (P0-1), pathological prompts (P0-3), and symlinked .agents/skills base directories (P1-13)', async () => {
    // P0-3: Pathological 176 KB prompt with 20,000 slash candidates stays linear & capped
    const hugePrompt = ' /abc def'.repeat(20_000);
    const t0 = performance.now();
    const tokens = extractSlashSkillTokens(hugePrompt);
    const elapsedMs = performance.now() - t0;
    expect(tokens.length).toBe(64);
    expect(elapsedMs).toBeLessThan(200);

    // P0-1 + P1-13: Crafted FIFO SKILL.md never blocks open(), and symlinked .agents/skills base works when opted in
    const root = makeTempDir('hagency-slash-hostile-');
    const ws = join(root, 'ws');
    const wsBaseLink = join(root, 'ws-base-link');
    const externalSkillsBase = join(root, 'external-skills-base');
    mkdirSync(join(ws, '.agents', 'skills', 'good-skill'), { recursive: true });
    mkdirSync(join(ws, '.agents', 'skills', 'fifo-trap'), { recursive: true });
    mkdirSync(join(wsBaseLink, '.agents'), { recursive: true });
    mkdirSync(join(externalSkillsBase, 'base-linked-skill'), { recursive: true });

    writeFileSync(
      join(ws, '.agents', 'skills', 'good-skill', 'SKILL.md'),
      '---\nname: good-skill\ndescription: Valid regular skill\n---\nDo good.\n',
    );
    writeFileSync(
      join(externalSkillsBase, 'base-linked-skill', 'SKILL.md'),
      '---\nname: base-linked-skill\ndescription: From symlinked skills base\n---\nBody.\n',
    );
    symlinkSync(externalSkillsBase, join(wsBaseLink, '.agents', 'skills'), 'dir');

    const fifoPath = join(ws, '.agents', 'skills', 'fifo-trap', 'SKILL.md');
    let createdFifo = false;
    if (process.platform !== 'win32') {
      try {
        execFileSync('mkfifo', [fifoPath]);
        createdFifo = true;
      } catch {
        createdFifo = false;
      }
    }

    const cache = new WorkspaceDiscoveryCache();
    const scanStart = performance.now();
    const res = await cache.listSkills({
      canonicalWorkspaceRoot: ws,
      includeUserSkills: false,
      allowExternalWorkspaceSkillSymlinks: true,
      agentId: 'opencode',
    });
    expect(performance.now() - scanStart).toBeLessThan(2_000);
    expect(res.skills.map((s) => s.name)).toContain('good-skill');
    if (createdFifo) {
      expect(res.skills.map((s) => s.name)).not.toContain('fifo-trap');
      const bodyRes = await cache.readSkillBodyForInvocation({
        skill: {
          name: 'fifo-trap',
          scope: 'workspace',
          skillFilePath: fifoPath,
          skillDirPath: join(ws, '.agents', 'skills', 'fifo-trap'),
          sourceSubpath: '.agents/skills',
        },
        canonicalWorkspaceRoot: ws,
        allowExternalWorkspaceSkillSymlinks: true,
      });
      expect(bodyRes).toBeNull();
    }

    // Symlinked `.agents/skills` base dir works when explicitly opted in, stays blocked when strict
    const strictBase = await cache.listSkills({
      canonicalWorkspaceRoot: wsBaseLink,
      includeUserSkills: false,
      allowExternalWorkspaceSkillSymlinks: false,
    });
    expect(strictBase.skills.map((s) => s.name)).not.toContain('base-linked-skill');
    const linkedBase = await cache.listSkills({
      canonicalWorkspaceRoot: wsBaseLink,
      includeUserSkills: false,
      allowExternalWorkspaceSkillSymlinks: true,
    });
    expect(linkedBase.skills.map((s) => s.name)).toContain('base-linked-skill');
  });

  it('rewrites pathless ACP-observed $skills without requiring a local disk path (#13)', async () => {
    const root = makeTempDir('hagency-slash-acp-pathless-');
    const ws = join(root, 'ws');
    const stateDir = join(root, 'state');
    const pluginDataDir = join(root, 'plugin-data');
    mkdirSync(ws, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(pluginDataDir, { recursive: true });

    const recordedPrompts: string[] = [];
    const acpDriver: SubagentDriver = {
      driverId: 'acp',
      async listTargets() {
        return [{ id: 'dsh', driver: 'acp', label: 'DeepSeek Harness', available: true, runtime: 'linux' }];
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
        sink.onSkillsObserved?.([
          {
            name: 'remote-review',
            description: 'Remote ACP dollar skill without local file path',
            invokeSigil: '$',
          },
        ]);
        return {
          nativeSessionId: 'dsh-pathless-1',
          resolvedRuntime: 'linux',
          targetId: spec.target ?? 'dsh',
          effectiveAccessProfileId: spec.accessProfile.profileId,
          capabilities: { steer: true, resume: true },
          async startTurn(prompt) {
            recordedPrompts.push(prompt);
            sink.emit({ type: 'message_segment', segmentId: 'seg-1', text: 'ok', final: true });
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

    const pool = new SessionPool({
      drivers: new Map([['acp', acpDriver]]),
      stateDir,
      persistSessions: false,
    });
    const wb = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-pathless',
    });

    try {
      const turn1 = await pool.sendSideChat(wb, {
        cwd: ws,
        agent: 'dsh',
        prompt: 'hello',
        pluginDataDir,
        waitMs: 5_000,
      });
      const turn2 = await pool.sendSideChat(wb, {
        sessionId: turn1.session.sessionId,
        prompt: '/remote-review check this diff',
        pluginDataDir,
        waitMs: 5_000,
      });
      expect(turn2.status).toBe('settled');
      expect(recordedPrompts.at(-1)).toBe('$remote-review check this diff');
    } finally {
      await pool.closeAll();
    }
  });
});

import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { searchWorkspaceText } from '../src/state/workspace-text-search.js';
import {
  AuthorizationError,
  atomicRenameWithRetry,
  buildRevealInFileManagerCommand,
  buildWindowsRecycleBinCommand,
  createWorkspaceDirectory,
  createWorkspaceFile,
  deleteWorkspaceEntry,
  formatInvokedSkillBlock,
  MAX_EDITABLE_FILE_BYTES,
  mintCallerPrincipal,
  PinnedFilesStore,
  renameWorkspaceEntry,
  revealWorkspaceEntryInFileManager,
  SessionPool,
  WorkspaceDiscoveryCache,
  WorkspaceFileError,
  listWorkspaceDirectory,
  readSearchBatch,
  readWorkspaceFile,
  writeWorkspaceFile,
  type SubagentDriver,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createNoopDriver(): SubagentDriver {
  return {
    driverId: 'acp',
    async listTargets() {
      return [
        {
          id: 'dsh',
          driver: 'acp',
          label: 'DeepSeek Harness',
          available: true,
          runtime: 'linux',
          isDefault: true,
        },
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
    async openSession(spec) {
      return {
        nativeSessionId: `native-${spec.sessionId}`,
        resolvedRuntime: 'linux',
        targetId: spec.target ?? 'dsh',
        effectiveAccessProfileId: spec.accessProfile.profileId,
        capabilities: { steer: true, resume: true },
        async startTurn(_prompt) {
          return { stopReason: 'completed', finalText: 'ok' };
        },
        async interruptTurn() {},
        async close() {},
      };
    },
  };
}

describe('Workspace files, profile-keyed search, unified authorization, and durable pins', () => {
  it('finds literal text by line within a folder, respects filters and bounds results', async () => {
    const cwd = makeTempDir('hagency-search-');
    const src = join(cwd, 'src');
    mkdirSync(join(src, 'nested'), { recursive: true });
    writeFileSync(join(cwd, '.gitignore'), 'ignored.md\n');
    writeFileSync(join(cwd, 'sibling.md'), 'a.b');
    writeFileSync(join(src, '.hidden'), 'a.b');
    writeFileSync(join(src, 'ignored.md'), 'a.b');
    writeFileSync(join(src, 'excluded.md'), 'a.b');
    writeFileSync(join(src, 'bytes'), 'a.b\0binary');
    writeFileSync(join(src, 'nested', 'note.md'), 'axb\r\n中文 A.b a.b\r\n' + 'x'.repeat(500) + 'a.b');
    const input = { cwd, relativePath: 'src', query: 'a.b', includeHidden: false, excludeRules: ['excluded.md'] };
    const result = await searchWorkspaceText(cwd, input);
    expect(result.truncated).toBe(false);
    expect(result.matches).toEqual([
      { relativePath: 'src/nested/note.md', hit: { line: 2, preview: '中文 A.b a.b', start: 3, end: 6 } },
      { relativePath: 'src/nested/note.md', hit: { line: 3, preview: 'x'.repeat(24) + 'a.b', start: 24, end: 27 } },
    ]);
    const all = await searchWorkspaceText(cwd, { ...input, respectGitignore: false, includeHidden: true });
    expect(all.matches).toHaveLength(4);
    const chinese = await searchWorkspaceText(cwd, { ...input, query: '中文' });
    expect(chinese.matches[0]?.hit).toMatchObject({ line: 2, start: 0, end: 2 });
    await expect(searchWorkspaceText(cwd, input, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    await expect(searchWorkspaceText(cwd, { ...input, relativePath: '../' })).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    await expect(searchWorkspaceText(cwd, { ...input, query: 'x'.repeat(257) })).rejects.toThrow();
    writeFileSync(join(src, 'many.txt'), 'a.b\n'.repeat(250));
    const capped = await searchWorkspaceText(cwd, input);
    expect(capped.matches).toHaveLength(200);
    expect(capped.truncated).toBe(true);
    expect(capped.partialReasons).toEqual(['lines']);
  });

  it('revalidates search batches against directory realPath and enforces the per-file read limit', async () => {
    const cwd = makeTempDir('hagency-search-batch-');
    const outside = makeTempDir('hagency-search-link-');
    const srcDir = join(cwd, 'src');
    mkdirSync(srcDir);
    for (const name of ['a', 'b']) writeFileSync(join(srcDir, name), 'abcdef');
    const srcReal = realpathSync(srcDir);
    const reads = await readSearchBatch(srcReal, ['a', 'b'], 3);
    for (const read of reads) {
      expect(read).toEqual({ status: 'fulfilled', value: { data: Buffer.from('abc'), partial: true } });
    }
    const [traversal] = await readSearchBatch(srcReal, ['../swapped/a'], 10);
    expect(traversal?.status).toBe('rejected');
    if (process.platform !== 'win32') {
      writeFileSync(join(outside, 'a'), 'not in scope');
      symlinkSync(join(outside, 'a'), join(srcDir, 'changed'));
      const [link] = await readSearchBatch(srcReal, ['changed'], 10);
      expect(link?.status).toBe('rejected');
    }
  });

  it('searches large UTF-8 prefixes, ignoring binary content while reporting non-UTF-8 files as unreadable', async () => {
    const cwd = makeTempDir('hagency-prefix-');
    const src = join(cwd, 'src');
    mkdirSync(src);
    const limit = 1024 * 1024;
    writeFileSync(join(src, 'large.txt'), 'needle\n'.padEnd(limit - 1, 'a') + '中\nneedle');
    writeFileSync(join(src, 'binary.bin'), Buffer.from([110, 101, 101, 100, 108, 101, 0, 255]));
    writeFileSync(join(src, 'latin1.txt'), Buffer.from([110, 101, 101, 100, 108, 101, 255]));
    writeFileSync(join(cwd, 'outside.txt'), 'needle');
    symlinkSync(cwd, join(src, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const input = { cwd, relativePath: 'src', query: 'needle' };
    const result = await searchWorkspaceText(cwd, input);
    expect(result.matches).toEqual([
      { relativePath: 'src/large.txt', hit: { line: 1, preview: 'needle', start: 0, end: 6 } },
    ]);
    expect(result.partialReasons).toEqual(['file', 'unreadable']);
    expect(result.truncated).toBe(true);

    // Pure NUL-byte binary alone does not mark results partial/unreadable.
    const binOnlyDir = join(cwd, 'bin-only');
    mkdirSync(binOnlyDir);
    writeFileSync(join(binOnlyDir, 'raw.bin'), Buffer.from([110, 101, 101, 100, 108, 101, 0, 255]));
    const binOnlyRes = await searchWorkspaceText(cwd, { cwd, relativePath: 'bin-only', query: 'needle' });
    expect(binOnlyRes).toEqual({ matches: [], truncated: false });
  });

  it('browses linked workbench directories by alias, rejects cycles and keeps external targets read-only', async () => {
    const root = makeTempDir('hagency-linked-');
    const cwd = join(root, 'workspace');
    const outside = join(root, 'outside');
    const pluginDataDir = join(root, 'data');
    const ctx = { cwd, pluginDataDir };
    const linkDir = (target: string, path: string) =>
      symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
    mkdirSync(join(cwd, '.references'), { recursive: true });
    mkdirSync(join(cwd, 'src'));
    mkdirSync(join(outside, 'docs'), { recursive: true });
    writeFileSync(join(outside, 'docs', 'README.md'), '# Linked');
    writeFileSync(join(outside, 'empty'), '');
    writeFileSync(join(cwd, 'src', 'note.txt'), 'inside');
    linkDir(outside, join(cwd, '.references', 'lib'));
    linkDir(outside, join(cwd, 'second'));
    linkDir(cwd, join(outside, 'back'));
    linkDir(join(cwd, 'src'), join(outside, 'back-to-src'));
    linkDir(join(cwd, 'src'), join(cwd, 'alias'));
    linkDir(join(root, 'missing'), join(cwd, 'dangling'));
    if (process.platform !== 'win32') {
      symlinkSync('../outside/docs/README.md', join(cwd, 'linked.md'));
      symlinkSync('loop', join(cwd, 'loop'));
      symlinkSync('/', join(cwd, 'root'));
      if (process.getuid?.() !== 0) {
        writeFileSync(join(outside, 'private'), 'private', { mode: 0 });
        symlinkSync('../outside/private', join(cwd, 'denied'));
      }
    }
    const pool = new SessionPool({
      drivers: new Map([['acp', createNoopDriver()]]),
      stateDir: makeTempDir('hagency-link-state-'),
      persistDir: makeTempDir('hagency-link-persist-'),
      disableExternalDiscoveryCli: true,
    });
    const wb = mintCallerPrincipal({
      kind: 'mcp_app', appScope: 'workbench', verifiedOwnerConversationId: 'conv-links',
    });
    const list = (relativePath: string) => pool.listWorkspaceDirectory(wb, { ...ctx, relativePath });
    const read = (relativePath: string) => pool.readWorkspaceFile(wb, { ...ctx, relativePath });
    try {
      pool.registerWorkspace(wb, { path: cwd, pluginDataDir });
      const findText = (relativePath: string, query: string) =>
        pool.searchWorkspaceText(wb, { ...ctx, relativePath, query });
      expect((await findText('', 'Linked')).matches).toEqual([]);
      expect((await findText('alias', 'inside')).matches[0]?.relativePath).toBe('alias/note.txt');
      await expect(findText('second', 'Linked')).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
      const rootList = await list('');
      const find = (name: string) => rootList.entries.find((entry) => entry.name === name);
      expect(find('second')).toMatchObject({ kind: 'directory', linkState: 'resolved', readOnly: true });
      expect(find('dangling')).toMatchObject({ kind: 'other', linkState: 'broken', canUnlink: true });
      if (process.platform !== 'win32') {
        expect(find('loop')?.linkState).toBe('cycle');
        expect(find('root')?.linkState).toBe('unavailable');
        if (process.getuid?.() !== 0) {
          expect(find('denied')).toMatchObject({ linkState: 'resolved', readOnly: true });
          await expect(read('denied')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
        }
        await expect(list('root/tmp')).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
        expect(await read('linked.md')).toMatchObject({
          relativePath: 'linked.md', content: '# Linked', readOnly: true, editable: false,
        });
      }
      expect((await list('alias')).entries[0]).toMatchObject({
        relativePath: 'alias/note.txt', canonicalRelativePath: 'src/note.txt',
      });
      expect(await read('alias/note.txt')).toMatchObject({
        relativePath: 'alias/note.txt', canonicalRelativePath: 'src/note.txt', editable: true,
      });
      const link = '.references/lib';
      expect((await list('.references')).entries[0]).toMatchObject({
        relativePath: link, kind: 'directory', linkState: 'resolved', readOnly: true, canUnlink: true,
      });
      const linked = await list(link);
      expect(linked.relativePath).toBe(link);
      expect(linked.entries.find((entry) => entry.name === 'back')).toMatchObject({
        kind: 'other', linkState: 'cycle', readOnly: true,
      });
      expect(linked.entries.find((entry) => entry.name === 'back')?.canUnlink).toBeFalsy();
      expect(linked.entries.find((entry) => entry.name === 'docs')).toMatchObject({
        relativePath: link + '/docs', kind: 'directory', readOnly: true,
      });
      await expect(list(link + '/back/src')).rejects.toThrow();
      await expect(list(link + '/../docs')).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
      await expect(list(outside)).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
      const relativePath = link + '/docs/README.md';
      const file = { ...ctx, relativePath };
      const first = await pool.readWorkspaceFile(wb, { ...file, maxBytes: 2 });
      expect(first).toMatchObject({ workspaceCwd: cwd, relativePath, content: '# ', editable: false, readOnly: true });
      expect(await pool.readWorkspaceFile(wb, {
        ...file, offset: first.nextOffset, expectedVersion: first.version,
      })).toMatchObject({ content: 'Linked', editable: false });
      expect(await pool.readWorkspaceFile(wb, { ...file, mode: 'bytes' })).toMatchObject({
        base64: Buffer.from('# Linked').toString('base64'), readOnly: true,
      });
      expect((await read('second/empty')).editable).toBe(false);
      expect((await read('second/back-to-src/note.txt')).editable).toBe(false);
      const search = await pool.searchWorkspaceFiles(wb, {
        ...ctx, query: 'README', includeHidden: true, respectGitignore: false,
      });
      expect(search.items.some((item) => item.path.endsWith('docs/README.md'))).toBe(false);
      for (const rel of [relativePath, 'second/back-to-src/note.txt']) {
        await expect(pool.writeWorkspaceFile(wb, { ...ctx, relativePath: rel, content: 'oops', force: true }))
          .rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
        await expect(pool.updatePinnedFile(wb, { workspaceCwd: cwd, relativePath: rel, pluginDataDir, pinned: true }))
          .rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
      }
      await expect(pool.deleteWorkspaceEntry(wb, { ...file, permanent: true }))
        .rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
      await expect(pool.deleteWorkspaceEntry(wb, { ...ctx, relativePath: 'src', permanent: true, linkOnly: true }))
        .rejects.toMatchObject({ code: 'CONFLICT_FILE_MODIFIED' });
      await pool.deleteWorkspaceEntry(wb, { ...ctx, relativePath: link, permanent: true, linkOnly: true });
      expect(existsSync(join(cwd, link))).toBe(false);
      expect(readFileSync(join(outside, 'docs', 'README.md'), 'utf8')).toBe('# Linked');
      expect(readFileSync(join(cwd, 'src', 'note.txt'), 'utf8')).toBe('inside');
    } finally {
      await pool.closeAll();
    }
  });

  it('server-sorts listWorkspaceDirectory directories-first naturally before 1,000 cutoff and reports escaping symlinks as kind=other', async () => {
    const ws = makeTempDir('hagency-ws-list-');
    const outside = makeTempDir('hagency-ws-outside-');
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    mkdirSync(join(ws, 'dir2'));
    mkdirSync(join(ws, 'dir10'));
    mkdirSync(join(ws, '.hidden-dir'));
    writeFileSync(join(ws, 'file10.ts'), 'export const a = 10;\n');
    writeFileSync(join(ws, 'file2.ts'), 'export const a = 2;\n');
    writeFileSync(join(ws, '.env'), 'KEY=1\n');
    symlinkSync(join(outside, 'secret.txt'), join(ws, 'escape-link.txt'));
    symlinkSync(join(ws, 'file2.ts'), join(ws, 'inside-link.ts'));

    const res = await listWorkspaceDirectory({ canonicalRoot: ws });
    expect(res.workspaceCwd).toBe(ws);
    expect(res.relativePath).toBe('');
    expect(res.truncated).toBe(false);

    // Directories first (natural numeric sort: .hidden-dir, dir2, dir10), then files/other
    const dirNames = res.entries.filter((e) => e.kind === 'directory').map((e) => e.name);
    expect(dirNames).toEqual(['.hidden-dir', 'dir2', 'dir10']);
    const fileNames = res.entries.filter((e) => e.kind === 'file').map((e) => e.name);
    expect(fileNames).toEqual(['.env', 'file2.ts', 'file10.ts', 'inside-link.ts']);
    expect(res.entries.find((e) => e.name === 'escape-link.txt')?.kind).toBe('other');
    expect(res.entries.find((e) => e.name === '.env')?.hidden).toBe(true);
    // Zero per-entry `size` property on WorkspaceDirectoryEntry (zero stat() on regular entries)
    expect('size' in res.entries[0]!).toBe(false);

    // Verify 1,000-entry truncation happens AFTER server-side sorting (so 'a-0000' is kept while 'z-1050' is dropped)
    const largeDir = join(ws, 'many');
    mkdirSync(largeDir);
    for (let i = 0; i < 1_025; i += 1) {
      const padded = String(i).padStart(4, '0');
      writeFileSync(join(largeDir, `item-${padded}.txt`), '');
    }
    mkdirSync(join(largeDir, 'zz-folder'));
    const manyRes = await listWorkspaceDirectory({
      canonicalRoot: ws,
      relativePath: 'many',
    });
    expect(manyRes.truncated).toBe(true);
    expect(manyRes.entries).toHaveLength(1_000);
    // Directory sorts first even though its name starts with 'zz'
    expect(manyRes.entries[0]?.name).toBe('zz-folder');
    expect(manyRes.entries[1]?.name).toBe('item-0000.txt');
  });

  it('readWorkspaceFile protects UTF-8 codepoints and CRLF seams, enforces expectedVersion, IS_DIRECTORY, NOT_TEXT, TOO_LARGE, and symlink containment', async () => {
    const ws = makeTempDir('hagency-ws-read-');
    const outside = makeTempDir('hagency-ws-read-outside-');
    mkdirSync(join(ws, 'subdir'));
    writeFileSync(join(outside, 'escape.txt'), 'nope');
    symlinkSync(join(outside, 'escape.txt'), join(ws, 'escape.txt'));

    // Multi-byte UTF-8 + CRLF file: "a中\r\nb"
    // Bytes: 0x61 ('a'), 0xE4 0xB8 0xAD ('中'), 0x0D ('\r'), 0x0A ('\n'), 0x62 ('b') = 7 bytes
    writeFileSync(join(ws, 'utf8-crlf.txt'), 'a中\r\nb', 'utf8');

    // Page 1 with maxBytes=3 cuts inside 3-byte '中' -> backs off to 1 byte ("a")
    const p1 = await readWorkspaceFile({
      canonicalRoot: ws,
      relativePath: 'utf8-crlf.txt',
      offset: 0,
      maxBytes: 3,
    });
    expect(p1.content).toBe('a');
    expect(p1.nextOffset).toBe(1);
    expect(p1.eof).toBe(false);
    expect(p1.contentSha256).toBeUndefined();

    // Page 2 from offset=1 with maxBytes=4 would end on '\r' before '\n' -> backs off to 3 bytes ("中")
    const p2 = await readWorkspaceFile({
      canonicalRoot: ws,
      relativePath: 'utf8-crlf.txt',
      offset: p1.nextOffset,
      maxBytes: 4,
      expectedVersion: p1.version,
    });
    expect(p2.content).toBe('中');
    expect(p2.nextOffset).toBe(4);
    expect(p2.eof).toBe(false);

    // Page 3 gets "\r\nb" cleanly to EOF
    const p3 = await readWorkspaceFile({
      canonicalRoot: ws,
      relativePath: 'utf8-crlf.txt',
      offset: p2.nextOffset,
      maxBytes: 8,
      expectedVersion: p1.version,
    });
    expect(p3.content).toBe('\r\nb');
    expect(p3.eof).toBe(true);
    expect(p1.content! + p2.content! + p3.content!).toBe('a中\r\nb');

    // Whole-file read returns contentSha256 & editable=true
    const whole = await readWorkspaceFile({
      canonicalRoot: ws,
      relativePath: 'utf8-crlf.txt',
    });
    expect(whole.eof).toBe(true);
    expect(whole.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(whole.editable).toBe(true);

    // expectedVersion mismatch -> CONFLICT_FILE_MODIFIED
    await expect(
      readWorkspaceFile({
        canonicalRoot: ws,
        relativePath: 'utf8-crlf.txt',
        offset: 1,
        expectedVersion: '0:0',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT_FILE_MODIFIED' });

    // Directory read -> IS_DIRECTORY
    await expect(
      readWorkspaceFile({
        canonicalRoot: ws,
        relativePath: 'subdir',
      }),
    ).rejects.toMatchObject({ code: 'IS_DIRECTORY' });

    // Symlink escape -> OUTSIDE_WORKSPACE
    await expect(
      readWorkspaceFile({
        canonicalRoot: ws,
        relativePath: 'escape.txt',
      }),
    ).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });

    // Binary file -> NOT_TEXT in text mode, succeeds in bytes mode
    writeFileSync(join(ws, 'sample.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    await expect(
      readWorkspaceFile({
        canonicalRoot: ws,
        relativePath: 'sample.png',
        mode: 'text',
      }),
    ).rejects.toMatchObject({ code: 'NOT_TEXT' });

    const img = await readWorkspaceFile({
      canonicalRoot: ws,
      relativePath: 'sample.png',
      mode: 'bytes',
    });
    expect(img.mode).toBe('bytes');
    expect(img.mimeType).toBe('image/png');
    expect(Buffer.from(img.base64!, 'base64')).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
    );
  });

  it('isolates profile-keyed WorkspaceDiscoveryCache across includeHidden / respectGitignore / custom excludeRules without poisoning default @ autocomplete', async () => {
    const ws = makeTempDir('hagency-ws-search-');
    writeFileSync(join(ws, '.gitignore'), 'ignored.log\nsecret-build/\n');
    writeFileSync(join(ws, '.env'), 'SECRET=1\n');
    writeFileSync(join(ws, 'ignored.log'), 'log\n');
    mkdirSync(join(ws, 'secret-build'));
    writeFileSync(join(ws, 'secret-build', 'out.txt'), 'out\n');
    mkdirSync(join(ws, 'custom-skip'));
    writeFileSync(join(ws, 'custom-skip', 'skip.ts'), 'export {};\n');
    writeFileSync(join(ws, 'main.ts'), 'export {};\n');

    for (const disableExternalCli of [true, false]) {
      const cache = new WorkspaceDiscoveryCache({ disableExternalCli });

      // Default profile (@ composer): respects .gitignore, includes dotfiles
      const def = await cache.searchFiles(ws, '', 48);
      const defPaths = def.items.map((i) => i.path);
      expect(defPaths).toContain('main.ts');
      expect(defPaths).toContain('.env');
      expect(defPaths).not.toContain('ignored.log');
      expect(defPaths).toContain('custom-skip/skip.ts');

      // File-tree custom profile: respectGitignore=false, includeHidden=false, custom excludeRules
      const custom = await cache.searchFiles(ws, '', 100, {
        includeHidden: false,
        respectGitignore: false,
        excludeRules: ['custom-skip'],
        maxLimit: 200,
      });
      const customPaths = custom.items.map((i) => i.path);
      expect(customPaths).toContain('ignored.log');
      expect(customPaths).toContain('secret-build/out.txt');
      expect(customPaths).not.toContain('.env');
      expect(customPaths).not.toContain('custom-skip/skip.ts');

      // Default profile remains unpoisoned!
      const defAgain = await cache.searchFiles(ws, '', 48);
      expect(defAgain.items.map((i) => i.path)).not.toContain('ignored.log');

      // Glob metacharacters in excludeRules rejected
      await expect(
        cache.searchFiles(ws, '', 24, { excludeRules: ['*.log'] }),
      ).rejects.toThrow(/glob metacharacters/i);
    }
  });

  it('enforces unified authorization (hook workspaces, hideWorkspace, pin workspace anchor, unpaginated pinnedSessions + pinnedFiles, and strict RBAC)', async () => {
    const stateDir = makeTempDir('hagency-pool-state-');
    const persistDir = makeTempDir('hagency-pool-persist-');
    const pluginDataDir = makeTempDir('hagency-pool-data-');
    const wsHook = makeTempDir('hagency-ws-hook-');
    const wsUnauth = makeTempDir('hagency-ws-unauth-');
    const wsSessions = makeTempDir('hagency-ws-sessions-');

    writeFileSync(join(wsHook, 'README.md'), '# Hook Workspace\n');
    writeFileSync(join(wsUnauth, 'secret.txt'), 'secret\n');
    writeFileSync(join(wsSessions, 'notes.md'), '# Notes\n');

    // Seed a recent hook-discovered workspace record
    mkdirSync(join(pluginDataDir, 'workspaces'), { recursive: true });
    writeFileSync(
      join(pluginDataDir, 'workspaces', 'conv-hook.json'),
      JSON.stringify({ cwd: wsHook, updatedAt: Date.now() }),
    );

    const pool = new SessionPool({
      drivers: new Map([['acp', createNoopDriver()]]),
      stateDir,
      persistDir,
      disableExternalDiscoveryCli: true,
    });

    const wb = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-wb',
    });
    const modelPrincipal = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'conv-wb',
      uiNegotiated: true,
    });
    const cliPrincipal = mintCallerPrincipal({
      kind: 'direct_cli',
      cliWorkspaceScopeId: 'cli-1',
    });

    try {
      // 1. Hook-discovered workspace IS authorized for list/read/pin; unregistered arbitrary cwd fails closed
      const hookDir = await pool.listWorkspaceDirectory(wb, {
        cwd: wsHook,
        pluginDataDir,
      });
      expect(hookDir.entries.map((e) => e.name)).toContain('README.md');

      await expect(
        pool.listWorkspaceDirectory(wb, { cwd: wsUnauth, pluginDataDir }),
      ).rejects.toThrow(AuthorizationError);

      // 2. Pinning a file in wsHook durably anchors wsHook in WorkspaceRegistryStore
      const pinRes = await pool.updatePinnedFile(wb, {
        workspaceCwd: wsHook,
        relativePath: 'README.md',
        pinned: true,
        pluginDataDir,
      });
      expect(pinRes.pinned).toBe(true);
      expect(pinRes.pinnedFiles).toHaveLength(1);
      expect(pinRes.pinnedFiles[0]?.relativePath).toBe('README.md');

      // Remove hook file to simulate 7d expiry -> pinned workspace still authorized via registry anchor!
      rmSync(join(pluginDataDir, 'workspaces', 'conv-hook.json'), { force: true });
      const readAfterHookGone = await pool.readWorkspaceFile(wb, {
        cwd: wsHook,
        relativePath: 'README.md',
        pluginDataDir,
      });
      expect(readAfterHookGone.content).toBe('# Hook Workspace\n');

      // 3. "Hide from list" removes wsHook + its pinnedFiles from projections & denies reads, while unpinFile stays callable
      pool.hideWorkspace(wb, { path: wsHook, pluginDataDir });
      const afterHide = pool.queryWorkbenchSessions(wb, { pluginDataDir });
      expect(afterHide.pinnedFiles).toEqual([]);
      await expect(
        pool.readWorkspaceFile(wb, {
          cwd: wsHook,
          relativePath: 'README.md',
          pluginDataDir,
        }),
      ).rejects.toThrow(AuthorizationError);

      // Unpin still succeeds even while workspace is hidden!
      const unpinRes = await pool.updatePinnedFile(wb, {
        workspaceCwd: wsHook,
        relativePath: 'README.md',
        pinned: false,
        pluginDataDir,
      });
      expect(unpinRes.pinned).toBe(false);
      expect(unpinRes.pinnedFiles).toEqual([]);

      // 4. Create 7 pinned sessions in wsSessions -> perGroupLimit=5 paginates workspaceGroups,
      //    while pinnedSessions projects ALL 7 unpaginated on BOTH queryWorkbenchSessions & getWorkbenchState!
      pool.registerWorkspace(wb, { path: wsSessions, pluginDataDir });
      await pool.updatePinnedFile(wb, {
        workspaceCwd: wsSessions,
        relativePath: 'notes.md',
        pinned: true,
        pluginDataDir,
      });
      for (let i = 1; i <= 7; i += 1) {
        const sent = await pool.sendSideChat(wb, {
          cwd: wsSessions,
          agent: 'dsh',
          prompt: `Pinned session ${i}`,
          pluginDataDir,
          waitMs: 5_000,
        });
        pool.updateSessionMetadata(wb, sent.session.sessionId, { pinned: true });
      }
      const queried = pool.queryWorkbenchSessions(wb, { pluginDataDir, limit: 5 });
      const grp = queried.workspaceGroups.find((g) => g.cwd === wsSessions)!;
      expect(grp.sessions).toHaveLength(5);
      expect(grp.hasMore).toBe(true);
      expect(queried.pinnedSessions).toHaveLength(7);
      expect(queried.pinnedFiles).toHaveLength(1);

      const snapshot = await pool.getWorkbenchState(wb, { pluginDataDir });
      expect(snapshot.pinnedSessions).toHaveLength(7);
      expect(snapshot.pinnedFiles).toHaveLength(1);

      // 5. Negative RBAC: mcp_model, direct_cli, card_scoped, session_scoped, file_token_readonly all denied
      const firstId = queried.pinnedSessions![0]!.sessionId;
      const cardPrincipal = mintCallerPrincipal({
        kind: 'mcp_app',
        appScope: 'card_scoped',
        boundSessionId: firstId,
      });
      const sessionScoped = mintCallerPrincipal({
        kind: 'mcp_app',
        appScope: 'session_scoped',
        boundSessionId: firstId,
      });
      const readonlyViewer = mintCallerPrincipal({
        kind: 'file_token_readonly',
        boundSessionId: firstId,
        viewToken: 'vt',
      });

      for (const bad of [modelPrincipal, cliPrincipal, cardPrincipal, sessionScoped, readonlyViewer]) {
        await expect(
          pool.searchWorkspaceText(bad, { cwd: wsSessions, relativePath: '', query: 'notes', pluginDataDir }),
        ).rejects.toThrow(AuthorizationError);
        await expect(
          pool.listWorkspaceDirectory(bad, { cwd: wsSessions, pluginDataDir }),
        ).rejects.toThrow(AuthorizationError);
        await expect(
          pool.readWorkspaceFile(bad, {
            cwd: wsSessions,
            relativePath: 'notes.md',
            pluginDataDir,
          }),
        ).rejects.toThrow(AuthorizationError);
        await expect(
          pool.updatePinnedFile(bad, {
            workspaceCwd: wsSessions,
            relativePath: 'notes.md',
            pinned: true,
            pluginDataDir,
          }),
        ).rejects.toThrow(AuthorizationError);
      }

      // session_scoped (bound to an owned subagent session) rejected on custom search filter overrides, while limit clamps silently to <= 48
      const subRun = await pool.runSubagent(modelPrincipal, {
        cwd: wsSessions,
        agent: 'dsh',
        prompt: 'Inspect notes',
        waitMs: 5_000,
      });
      const sessionScopedOwner = mintCallerPrincipal({
        kind: 'mcp_app',
        appScope: 'session_scoped',
        boundSessionId: subRun.session.sessionId,
        verifiedOwnerConversationId: 'conv-wb',
      });
      await expect(
        pool.searchWorkspaceFiles(sessionScopedOwner, {
          sessionId: subRun.session.sessionId,
          query: 'notes',
          respectGitignore: false,
          pluginDataDir,
        }),
      ).rejects.toThrow(AuthorizationError);
      const clampedRes = await pool.searchWorkspaceFiles(sessionScopedOwner, {
        sessionId: subRun.session.sessionId,
        query: 'notes',
        limit: 100,
        pluginDataDir,
      });
      expect(clampedRes.items.length).toBeLessThanOrEqual(48);
      expect(clampedRes.items.some((i) => i.path === 'notes.md')).toBe(true);

      // Negative RBAC for writeWorkspaceFile
      for (const bad of [modelPrincipal, cliPrincipal, cardPrincipal, sessionScoped, readonlyViewer]) {
        await expect(
          pool.writeWorkspaceFile(bad, {
            cwd: wsSessions,
            relativePath: 'notes.md',
            content: 'hijack',
            force: true,
            pluginDataDir,
          }),
        ).rejects.toThrow(AuthorizationError);
      }

      // Per-path async mutex serializes concurrent writes with same expectedSha256
      const readNotes = await pool.readWorkspaceFile(wb, {
        cwd: wsSessions,
        relativePath: 'notes.md',
        pluginDataDir,
      });
      const [w1, w2] = await Promise.allSettled([
        pool.writeWorkspaceFile(wb, {
          cwd: wsSessions,
          relativePath: 'notes.md',
          content: 'first writer\n',
          expectedSha256: readNotes.contentSha256,
          pluginDataDir,
        }),
        pool.writeWorkspaceFile(wb, {
          cwd: wsSessions,
          relativePath: 'notes.md',
          content: 'second writer\n',
          expectedSha256: readNotes.contentSha256,
          pluginDataDir,
        }),
      ]);
      const fulfilled = [w1, w2].filter((r) => r.status === 'fulfilled');
      const rejected = [w1, w2].filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(WorkspaceFileError);
      expect(((rejected[0] as PromiseRejectedResult).reason as WorkspaceFileError).code).toBe(
        'CONFLICT_FILE_MODIFIED',
      );
      expect(readdirSync(wsSessions).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    } finally {
      await pool.closeAll();
    }
  });

  it('writes an editable file alias through to its contained target and keeps the link', async () => {
    const ws = makeTempDir('hagency-file-link-');
    mkdirSync(join(ws, 'docs'));
    const target = join(ws, 'docs', 'note.md');
    const link = join(ws, 'linked.md');
    writeFileSync(target, 'original');
    symlinkSync(target, link, 'file');
    const path = { canonicalRoot: ws, relativePath: 'linked.md' };
    const page = await readWorkspaceFile({ ...path, followWorkspaceLinks: true });
    expect(page).toMatchObject({
      editable: true, relativePath: 'linked.md', canonicalRelativePath: 'docs/note.md',
    });
    const save = () => writeWorkspaceFile({
      ...path, content: 'edited', expectedSha256: page.contentSha256,
    });
    expect(await save()).toMatchObject({ relativePath: 'docs/note.md' });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('edited');
    await expect(save()).rejects.toMatchObject({ code: 'CONFLICT_FILE_MODIFIED' });
    await deleteWorkspaceEntry({ ...path, permanent: true, linkOnly: true });
    expect(readFileSync(target, 'utf8')).toBe('edited');
  });

  it('rejects mutation paths that traverse an ancestor cycle without touching the target', async () => {
    const ws = makeTempDir('hagency-cycle-');
    const path = { canonicalRoot: ws, relativePath: 'back/note.txt' };
    writeFileSync(join(ws, 'note.txt'), 'keep');
    symlinkSync(ws, join(ws, 'back'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(createWorkspaceDirectory({ ...path, relativePath: 'back/folder' }))
      .rejects.toMatchObject({ code: 'IO_ERROR' });
    await expect(renameWorkspaceEntry({
      canonicalRoot: ws, oldRelativePath: path.relativePath, newRelativePath: 'moved.txt',
    })).rejects.toMatchObject({ code: 'IO_ERROR' });
    await expect(deleteWorkspaceEntry({ ...path, permanent: true }))
      .rejects.toMatchObject({ code: 'IO_ERROR' });
    expect(readFileSync(join(ws, 'note.txt'), 'utf8')).toBe('keep');
    expect(existsSync(join(ws, 'folder'))).toBe(false);
    await deleteWorkspaceEntry({ ...path, relativePath: 'back', linkOnly: true, permanent: true });
    expect(existsSync(join(ws, 'back'))).toBe(false);
  });

  it('returns the created target paths under a directory alias', async () => {
    const ws = makeTempDir('hagency-create-alias-');
    mkdirSync(join(ws, 'src'));
    symlinkSync(join(ws, 'src'), join(ws, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(await createWorkspaceDirectory({ canonicalRoot: ws, relativePath: 'alias/foo' }))
      .toMatchObject({ relativePath: 'src/foo' });
    expect(await createWorkspaceFile({ canonicalRoot: ws, relativePath: 'alias/foo/note.txt' }))
      .toMatchObject({ relativePath: 'src/foo/note.txt' });
  });

  it('writeWorkspaceFile enforces SHA-256 conflict detection (same size & mtime), mode preservation, hardlink/symlink/1MiB caps, and DrvFs rename retry', async () => {
    const ws = makeTempDir('ws-write-');
    const outside = makeTempDir('ws-write-out-');
    const targetPath = join(ws, 'script.sh');
    writeFileSync(targetPath, '#!/bin/sh\necho AAAA\n', 'utf8');
    if (process.platform !== 'win32') {
      chmodSync(targetPath, 0o755);
    }

    const initial = await readWorkspaceFile({
      canonicalRoot: ws,
      relativePath: 'script.sh',
    });
    expect(initial.contentSha256).toBeTruthy();

    // Mutate file in-place with SAME byte length AND SAME mtime -> SHA-256 MUST still detect conflict!
    const origStat = statSync(targetPath);
    writeFileSync(targetPath, '#!/bin/sh\necho BBBB\n', 'utf8');
    utimesSync(targetPath, origStat.atime, origStat.mtime);

    await expect(
      writeWorkspaceFile({
        canonicalRoot: ws,
        relativePath: 'script.sh',
        content: '#!/bin/sh\necho CCCC\n',
        expectedSha256: initial.contentSha256,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT_FILE_MODIFIED' });

    // Force overwrite succeeds and preserves 0o755 mode bypassing umask
    const saved = await writeWorkspaceFile({
      canonicalRoot: ws,
      relativePath: 'script.sh',
      content: '\uFEFF#!/bin/sh\r\necho DDDD\r\n',
      force: true,
    });
    expect(readFileSync(targetPath, 'utf8')).toBe('\uFEFF#!/bin/sh\r\necho DDDD\r\n');
    if (process.platform !== 'win32') {
      expect(statSync(targetPath).mode & 0o777).toBe(0o755);
    }

    // Subsequent save with returned contentSha256 succeeds
    const saved2 = await writeWorkspaceFile({
      canonicalRoot: ws,
      relativePath: 'script.sh',
      content: '#!/bin/sh\necho EEEE\n',
      expectedSha256: saved.contentSha256,
    });
    expect(saved2.contentSha256).not.toBe(saved.contentSha256);

    // > 1 MiB rejected with TOO_LARGE
    await expect(
      writeWorkspaceFile({
        canonicalRoot: ws,
        relativePath: 'script.sh',
        content: 'x'.repeat(MAX_EDITABLE_FILE_BYTES + 1),
        force: true,
      }),
    ).rejects.toMatchObject({ code: 'TOO_LARGE' });

    // Symlink target refused directly
    const outsideFile = join(outside, 'secret.txt');
    writeFileSync(outsideFile, 'nope', 'utf8');
    symlinkSync(outsideFile, join(ws, 'escape.txt'));
    await expect(
      writeWorkspaceFile({
        canonicalRoot: ws,
        relativePath: 'escape.txt',
        content: 'pwned',
        force: true,
      }),
    ).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });

    // Hardlink (nlink > 1) refused with UNSUPPORTED_HARDLINK
    const hardA = join(ws, 'hard-a.txt');
    const hardB = join(ws, 'hard-b.txt');
    writeFileSync(hardA, 'linked', 'utf8');
    linkSync(hardA, hardB);
    await expect(
      writeWorkspaceFile({
        canonicalRoot: ws,
        relativePath: 'hard-a.txt',
        content: 'updated',
        force: true,
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_HARDLINK' });

    // DrvFs transient rename retry succeeds on attempt 3 and cleans up on fatal error
    let attempts = 0;
    await atomicRenameWithRetry(
      'a',
      'b',
      async () => {
        attempts += 1;
        if (attempts < 3) {
          const e = new Error('busy') as NodeJS.ErrnoException;
          e.code = attempts === 1 ? 'EPERM' : 'EBUSY';
          throw e;
        }
      },
      [0, 0, 0],
    );
    expect(attempts).toBe(3);

    // Exhausted retries inside writeWorkspaceFile clean up sibling .tmp file
    await expect(
      writeWorkspaceFile({
        canonicalRoot: ws,
        relativePath: 'script.sh',
        content: 'fails rename',
        force: true,
        renameImpl: async () => {
          const e = new Error('locked') as NodeJS.ErrnoException;
          e.code = 'EPERM';
          throw e;
        },
        renameRetryDelaysMs: [0, 0],
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(readdirSync(ws).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('marks non-UTF-8 and mixed-line-ending files read-only, rejects overwriting >1 MiB targets, and maps ELOOP to IO_ERROR', async () => {
    const ws = makeTempDir('hagency-ws-safety-');

    // Non-UTF-8 Latin-1 ("café\n" in ISO-8859-1 -> 0xE9 is invalid UTF-8)
    writeFileSync(join(ws, 'latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    const latin1 = await readWorkspaceFile({
      canonicalRoot: ws,
      relativePath: 'latin1.txt',
    });
    expect(latin1.editable).toBe(false);
    expect(latin1.notEditableReason).toMatch(/UTF-8/i);

    // Mixed CRLF + LF line endings
    writeFileSync(join(ws, 'mixed-eol.txt'), 'line1\r\nline2\nline3\r\n', 'utf8');
    const mixed = await readWorkspaceFile({
      canonicalRoot: ws,
      relativePath: 'mixed-eol.txt',
    });
    expect(mixed.editable).toBe(false);
    expect(mixed.notEditableReason).toMatch(/mixed line endings/i);

    // Existing > 1 MiB target cannot be overwritten even with a 5-byte payload
    writeFileSync(join(ws, 'huge.txt'), 'A'.repeat(MAX_EDITABLE_FILE_BYTES + 16), 'utf8');
    await expect(
      writeWorkspaceFile({
        canonicalRoot: ws,
        relativePath: 'huge.txt',
        content: 'short',
        force: true,
      }),
    ).rejects.toMatchObject({ code: 'TOO_LARGE' });

    // Symlink loop -> IO_ERROR with errno=ELOOP (never misleading NOT_FOUND)
    if (process.platform !== 'win32') {
      symlinkSync('loop-b', join(ws, 'loop-a'));
      symlinkSync('loop-a', join(ws, 'loop-b'));
      await expect(
        readWorkspaceFile({
          canonicalRoot: ws,
          relativePath: 'loop-a',
        }),
      ).rejects.toMatchObject({
        code: 'IO_ERROR',
        details: { errno: 'ELOOP' },
      });
    }
  });

  it('excludes target/ and build/ directories by default without dropping regular files named build, and counts drilldown dir budget after filtering', async () => {
    const ws = makeTempDir('hagency-ws-search-rules-');
    mkdirSync(join(ws, 'target', 'debug'), { recursive: true });
    writeFileSync(join(ws, 'target', 'debug', 'app.rs'), 'fn main() {}\n');
    mkdirSync(join(ws, 'build'), { recursive: true });
    writeFileSync(join(ws, 'build', 'out.js'), 'console.log(1);\n');
    mkdirSync(join(ws, 'src'), { recursive: true });
    writeFileSync(join(ws, 'src', 'build'), '#!/bin/sh\necho ok\n');

    // Drilldown folder with 150 gitignored dirs + 150 regular files ahead of 5 empty visible dirs
    writeFileSync(join(ws, '.gitignore'), 'ignored-dir-*\n');
    mkdirSync(join(ws, 'sub'), { recursive: true });
    for (let i = 0; i < 150; i += 1) {
      const idx = String(i).padStart(3, '0');
      mkdirSync(join(ws, 'sub', `ignored-dir-${idx}`));
      writeFileSync(join(ws, 'sub', `file-${idx}.txt`), 'x\n');
    }
    for (let i = 1; i <= 5; i += 1) {
      mkdirSync(join(ws, 'sub', `zz-empty-visible-${i}`));
    }

    for (const disableExternalCli of [true, false]) {
      const cache = new WorkspaceDiscoveryCache({ disableExternalCli });
      const res = await cache.searchFiles(ws, '', 48);
      const paths = res.items.map((item) => item.path);
      expect(paths).not.toContain('target/debug/app.rs');
      expect(paths).not.toContain('build/out.js');
      expect(paths).toContain('src/build');

      const drill = await cache.searchFiles(ws, 'sub/', 200, { maxLimit: 200 });
      const drillDirs = drill.items
        .filter((item) => item.kind === 'directory')
        .map((item) => item.path);
      for (let i = 1; i <= 5; i += 1) {
        expect(drillDirs).toContain(`sub/zz-empty-visible-${i}`);
      }
      expect(drillDirs.some((d) => d.includes('ignored-dir-'))).toBe(false);
    }
  });

  it('does not un-hide or rewrite workspaces-registry.json when pinning files, and rejects the 129th pin with PIN_LIMIT_REACHED', async () => {
    const stateDir = makeTempDir('hagency-pin-limit-state-');
    const persistDir = makeTempDir('hagency-pin-limit-persist-');
    const pluginDataDir = makeTempDir('hagency-pin-limit-data-');
    const wsA = makeTempDir('hagency-pin-ws-a-');
    const wsHidden = makeTempDir('hagency-pin-ws-hidden-');
    writeFileSync(join(wsA, 'keep.txt'), 'a\n');
    writeFileSync(join(wsHidden, 'secret.txt'), 'h\n');

    let releaseRunningTurn!: () => void;
    const blockingDriver: SubagentDriver = {
      ...createNoopDriver(),
      async openSession(spec) {
        const base = await createNoopDriver().openSession(spec);
        return {
          ...base,
          async startTurn() {
            await new Promise<void>((r) => {
              releaseRunningTurn = r;
            });
            return { stopReason: 'completed', finalText: 'done' };
          },
        };
      },
    };

    const pool = new SessionPool({
      drivers: new Map([['acp', blockingDriver]]),
      stateDir,
      persistDir,
      disableExternalDiscoveryCli: true,
    });
    const wb = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-pin-limit',
    });

    try {
      pool.registerWorkspace(wb, { path: wsA, pluginDataDir });
      pool.registerWorkspace(wb, { path: wsHidden, pluginDataDir });
      // Keep wsHidden authorized via an actively running session, then hide it in the registry
      await pool.sendSideChat(wb, {
        cwd: wsHidden,
        agent: 'dsh',
        prompt: 'keep wsHidden actively running',
        pluginDataDir,
        waitMs: 50,
      });
      pool.hideWorkspace(wb, { path: wsHidden, pluginDataDir });

      const registryFile = join(pluginDataDir, 'workspaces-registry.json');
      const registryBefore = readFileSync(registryFile, 'utf8');

      // Pinning inside wsHidden (authorized via running session) must NOT rewrite or un-hide workspaces-registry.json
      await pool.updatePinnedFile(wb, {
        workspaceCwd: wsHidden,
        relativePath: 'secret.txt',
        pinned: true,
        pluginDataDir,
      });
      expect(readFileSync(registryFile, 'utf8')).toBe(registryBefore);
      releaseRunningTurn?.();

      // Pinning inside wsA must also leave workspaces-registry.json untouched
      await pool.updatePinnedFile(wb, {
        workspaceCwd: wsA,
        relativePath: 'keep.txt',
        pinned: true,
        pluginDataDir,
      });
      expect(readFileSync(registryFile, 'utf8')).toBe(registryBefore);

      // Reach 128 pins total (2 already pinned above -> add 126 more)
      for (let i = 0; i < 126; i += 1) {
        const rel = `f-${i}.txt`;
        writeFileSync(join(wsA, rel), `${i}\n`);
        await pool.updatePinnedFile(wb, {
          workspaceCwd: wsA,
          relativePath: rel,
          pinned: true,
          pluginDataDir,
        });
      }

      // 129th pin fails with PIN_LIMIT_REACHED without evicting earlier pins
      writeFileSync(join(wsA, 'overflow.txt'), 'overflow\n');
      await expect(
        pool.updatePinnedFile(wb, {
          workspaceCwd: wsA,
          relativePath: 'overflow.txt',
          pinned: true,
          pluginDataDir,
        }),
      ).rejects.toMatchObject({ code: 'PIN_LIMIT_REACHED' });

      const snap = await pool.getWorkbenchState(wb, { pluginDataDir });
      expect(snap.pinnedFiles.some((pf) => pf.relativePath === 'keep.txt')).toBe(true);
      expect(snap.pinnedFiles.some((pf) => pf.relativePath === 'overflow.txt')).toBe(false);
    } finally {
      await pool.closeAll();
    }
  });

  it('creates files/folders, renames & moves entries with pinned-file migration, enforces containment/conflicts/RBAC, and builds cross-platform file manager reveal commands', async () => {
    const ws = makeTempDir('ws-mutate-');
    const outside = makeTempDir('ws-mutate-out-');
    const stateDir = makeTempDir('ws-mutate-state-');
    const persistDir = makeTempDir('ws-mutate-persist-');
    const pluginDataDir = makeTempDir('ws-mutate-data-');

    // 1. Direct FS createWorkspaceFile & createWorkspaceDirectory (including nested creation, conflict, and symlink escape)
    const createdDir = await createWorkspaceDirectory({
      canonicalRoot: ws,
      relativePath: 'docs/guides',
    });
    expect(createdDir).toMatchObject({
      workspaceCwd: ws,
      relativePath: 'docs/guides',
      kind: 'directory',
      name: 'guides',
    });
    await expect(
      createWorkspaceDirectory({ canonicalRoot: ws, relativePath: 'docs/guides' }),
    ).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });

    const createdFile = await createWorkspaceFile({
      canonicalRoot: ws,
      relativePath: 'docs/guides/intro.md',
      content: '# Intro\n',
    });
    expect(createdFile).toMatchObject({
      workspaceCwd: ws,
      relativePath: 'docs/guides/intro.md',
      kind: 'file',
      name: 'intro.md',
    });
    expect(readFileSync(join(ws, 'docs', 'guides', 'intro.md'), 'utf8')).toBe('# Intro\n');
    await expect(
      createWorkspaceFile({ canonicalRoot: ws, relativePath: 'docs/guides/intro.md' }),
    ).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });

    // Symlink escape rejected
    symlinkSync(outside, join(ws, 'link-out'));
    await expect(
      createWorkspaceFile({ canonicalRoot: ws, relativePath: 'link-out/pwn.txt' }),
    ).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    await expect(
      createWorkspaceDirectory({ canonicalRoot: ws, relativePath: 'link-out/sub' }),
    ).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });

    // 2. renameWorkspaceEntry: rename file, move file across directories, reject conflict & folder-into-self
    const renamedFile = await renameWorkspaceEntry({
      canonicalRoot: ws,
      oldRelativePath: 'docs/guides/intro.md',
      newRelativePath: 'docs/guides/welcome.md',
    });
    expect(renamedFile).toMatchObject({
      oldRelativePath: 'docs/guides/intro.md',
      newRelativePath: 'docs/guides/welcome.md',
      kind: 'file',
      name: 'welcome.md',
    });

    await createWorkspaceFile({ canonicalRoot: ws, relativePath: 'existing.md' });
    await expect(
      renameWorkspaceEntry({
        canonicalRoot: ws,
        oldRelativePath: 'docs/guides/welcome.md',
        newRelativePath: 'existing.md',
      }),
    ).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });

    await expect(
      renameWorkspaceEntry({
        canonicalRoot: ws,
        oldRelativePath: 'docs',
        newRelativePath: 'docs/guides/docs',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_NAME' });

    // 3. Cross-platform buildRevealInFileManagerCommand & injectable revealWorkspaceEntryInFileManager
    expect(
      buildRevealInFileManagerCommand(
        'D:\\Projects\\demo\\README.md',
        false,
        false,
        {
          platform: 'win32',
          isWsl: false,
          hostRuntime: 'windows',
          windowsMountRoot: '/mnt',
          windowsUserDirs: [],
        },
      ),
    ).toEqual({
      command: 'explorer.exe',
      args: ['/select,', 'D:\\Projects\\demo\\README.md'],
      displayPath: 'D:\\Projects\\demo\\README.md',
    });

    expect(
      buildRevealInFileManagerCommand(
        '/mnt/d/Projects/demo/README.md',
        false,
        false,
        {
          platform: 'linux',
          isWsl: true,
          wslDistroName: 'Ubuntu',
          hostRuntime: 'wsl',
          windowsMountRoot: '/mnt',
          windowsUserDirs: [],
        },
        (p) => p === '/mnt/c/Windows/explorer.exe',
      ),
    ).toEqual({
      command: '/mnt/c/Windows/explorer.exe',
      args: ['/select,', 'D:\\Projects\\demo\\README.md'],
      displayPath: 'D:\\Projects\\demo\\README.md',
    });

    expect(
      buildRevealInFileManagerCommand(
        '/home/dev/demo',
        true,
        true,
        {
          platform: 'linux',
          isWsl: true,
          wslDistroName: 'Ubuntu',
          hostRuntime: 'wsl',
          windowsMountRoot: '/mnt',
          windowsUserDirs: [],
        },
        () => false,
      ),
    ).toEqual({
      command: 'explorer.exe',
      args: ['\\\\wsl.localhost\\Ubuntu\\home\\dev\\demo'],
      displayPath: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\demo',
    });

    expect(
      buildRevealInFileManagerCommand('/Users/dev/demo/a.ts', false, false, {
        platform: 'darwin',
        isWsl: false,
        hostRuntime: 'darwin',
        windowsMountRoot: '/mnt',
        windowsUserDirs: [],
      }),
    ).toEqual({
      command: 'open',
      args: ['-R', '/Users/dev/demo/a.ts'],
      displayPath: '/Users/dev/demo/a.ts',
    });

    expect(
      buildRevealInFileManagerCommand('/home/dev/demo/src/a.ts', false, false, {
        platform: 'linux',
        isWsl: false,
        hostRuntime: 'linux',
        windowsMountRoot: '/mnt',
        windowsUserDirs: [],
      }),
    ).toEqual({
      command: 'xdg-open',
      args: ['/home/dev/demo/src'],
      displayPath: '/home/dev/demo/src',
    });

    const spawned: Array<{ command: string; args: readonly string[] }> = [];
    const revealed = await revealWorkspaceEntryInFileManager({
      canonicalRoot: ws,
      relativePath: 'docs/guides/welcome.md',
      hostEnv: {
        platform: 'darwin',
        isWsl: false,
        hostRuntime: 'darwin',
        windowsMountRoot: '/mnt',
        windowsUserDirs: [],
      },
      spawnImpl(command, args) {
        spawned.push({ command, args });
        return {
          once(event: string, listener: (...a: unknown[]) => void) {
            if (event === 'spawn') queueMicrotask(() => listener());
            return this as never;
          },
          unref() {
            return this as never;
          },
        };
      },
    });
    expect(revealed.relativePath).toBe('docs/guides/welcome.md');
    expect(spawned).toEqual([{ command: 'open', args: ['-R', join(ws, 'docs', 'guides', 'welcome.md')] }]);

    // 4. SessionPool integration: create, pin, move file + rename enclosing folder migrate pinnedFiles & invalidate search index; non-workbench principals denied
    const pool = new SessionPool({
      drivers: new Map([['acp', createNoopDriver()]]),
      stateDir,
      persistDir,
      disableExternalDiscoveryCli: true,
    });
    const wb = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-mutate',
    });
    const modelPrincipal = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'conv-mutate',
    });

    try {
      pool.registerWorkspace(wb, { path: ws, pluginDataDir });
      await pool.createWorkspaceDirectory(wb, {
        cwd: ws,
        relativePath: 'archive',
        pluginDataDir,
      });
      await pool.createWorkspaceFile(wb, {
        cwd: ws,
        relativePath: 'docs/guides/extra.ts',
        content: 'export const ok = true;\n',
        pluginDataDir,
      });
      await pool.updatePinnedFile(wb, {
        workspaceCwd: ws,
        relativePath: 'docs/guides/welcome.md',
        pinned: true,
        pluginDataDir,
      });

      // Rename enclosing directory docs -> knowledge updates pinned file path automatically!
      const dirRenameRes = await pool.renameWorkspaceEntry(wb, {
        cwd: ws,
        oldRelativePath: 'docs',
        newRelativePath: 'knowledge',
        pluginDataDir,
      });
      expect(dirRenameRes.kind).toBe('directory');
      expect(dirRenameRes.pinnedFiles?.map((p) => p.relativePath)).toContain(
        'knowledge/guides/welcome.md',
      );
      expect(typeof dirRenameRes.stateRevision).toBe('number');

      // Drag-move pinned file to archive/welcome.md updates pinnedFiles again!
      const moveRes = await pool.renameWorkspaceEntry(wb, {
        cwd: ws,
        oldRelativePath: 'knowledge/guides/welcome.md',
        newRelativePath: 'archive/welcome.md',
        pluginDataDir,
      });
      expect(moveRes.pinnedFiles?.map((p) => p.relativePath)).toContain('archive/welcome.md');
      expect(moveRes.pinnedFiles?.map((p) => p.relativePath)).not.toContain(
        'knowledge/guides/welcome.md',
      );

      // Search index reflects newly created & moved files immediately (cache invalidated)
      const searchAfter = await pool.searchWorkspaceFiles(wb, {
        cwd: ws,
        query: 'archive/welcome',
        pluginDataDir,
      });
      expect(searchAfter.items.map((i) => i.path)).toContain('archive/welcome.md');

      // Model principal denied on create, rename, and reveal
      await expect(
        pool.createWorkspaceFile(modelPrincipal, { cwd: ws, relativePath: 'bad.ts', pluginDataDir }),
      ).rejects.toThrow(AuthorizationError);
      await expect(
        pool.createWorkspaceDirectory(modelPrincipal, { cwd: ws, relativePath: 'bad-dir', pluginDataDir }),
      ).rejects.toThrow(AuthorizationError);
      await expect(
        pool.renameWorkspaceEntry(modelPrincipal, {
          cwd: ws,
          oldRelativePath: 'archive/welcome.md',
          newRelativePath: 'bad.md',
          pluginDataDir,
        }),
      ).rejects.toThrow(AuthorizationError);
      await expect(
        pool.revealWorkspaceEntryInFileManager(modelPrincipal, {
          cwd: ws,
          relativePath: 'archive/welcome.md',
          pluginDataDir,
        }),
      ).rejects.toThrow(AuthorizationError);
    } finally {
      await pool.closeAll();
    }
  });

  it('deletes files/folders permanently or via Windows Recycle Bin, unlinks symlinks safely, cleans up pinned entries, and blocks root/traversal/non-win32 trash', async () => {
    const ws = makeTempDir('ws-delete-');
    const outside = makeTempDir('ws-delete-out-');
    const stateDir = makeTempDir('ws-delete-state-');
    const persistDir = makeTempDir('ws-delete-persist-');
    const pluginDataDir = makeTempDir('ws-delete-data-');

    // 1. Windows Recycle Bin command builder uses env vars (safe against quotes, spaces, and $() subshells)
    const trickyPath = "C:\\Users\\Dev's\\$(whoami) folder\\note.md";
    const winFileCmd = buildWindowsRecycleBinCommand(trickyPath, 'file');
    expect(winFileCmd.command).toBe('powershell.exe');
    expect(winFileCmd.envOverrides.HAGENCY_TRASH_TARGET).toBe(trickyPath);
    expect(winFileCmd.envOverrides.HAGENCY_TRASH_KIND).toBe('file');
    expect(winFileCmd.args.join(' ')).not.toContain('$(whoami)');
    const winDirCmd = buildWindowsRecycleBinCommand('C:\\work\\sub', 'directory');
    expect(winDirCmd.envOverrides.HAGENCY_TRASH_KIND).toBe('directory');

    // 2. Direct FS deleteWorkspaceEntry: permanent file & folder delete, symlink unlink safety, root & traversal rejection, win32 trash vs WSL/Linux rejection
    mkdirSync(join(ws, 'nested', 'sub'), { recursive: true });
    writeFileSync(join(ws, 'nested', 'sub', 'a.txt'), 'hello\n');
    writeFileSync(join(ws, 'trash-me.txt'), 'recycle\n');
    writeFileSync(join(outside, 'secret.txt'), 'keep-me\n');
    symlinkSync(outside, join(ws, 'link-dir'));

    // Reject workspace root deletion
    await expect(
      deleteWorkspaceEntry({
        canonicalRoot: ws,
        relativePath: '',
        permanent: true,
        hostEnv: { platform: 'linux', isWsl: true },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_NAME' });

    // Reject path traversal
    await expect(
      deleteWorkspaceEntry({
        canonicalRoot: ws,
        relativePath: '../escape.txt',
        permanent: true,
        hostEnv: { platform: 'linux', isWsl: true },
      }),
    ).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });

    // Reject permanent: false on WSL/Linux (fail closed)
    await expect(
      deleteWorkspaceEntry({
        canonicalRoot: ws,
        relativePath: 'trash-me.txt',
        permanent: false,
        hostEnv: { platform: 'linux', isWsl: true },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_NAME' });

    // On win32, permanent: false delegates to trashImpl without permanent rm
    const trashed: Array<{ targetAbs: string; kind: 'file' | 'directory' }> = [];
    const trashRes = await deleteWorkspaceEntry({
      canonicalRoot: ws,
      relativePath: 'trash-me.txt',
      permanent: false,
      hostEnv: { platform: 'win32', isWsl: false },
      trashImpl: async (targetAbs, kind) => {
        trashed.push({ targetAbs, kind });
        rmSync(targetAbs, { force: true });
      },
    });
    expect(trashRes).toMatchObject({
      workspaceCwd: ws,
      relativePath: 'trash-me.txt',
      kind: 'file',
      permanent: false,
    });
    expect(trashed).toEqual([{ targetAbs: join(ws, 'trash-me.txt'), kind: 'file' }]);
    expect(existsSync(join(ws, 'trash-me.txt'))).toBe(false);

    // Deleting a symlink unlinks ONLY the link and leaves outside directory & secret.txt intact!
    const symDel = await deleteWorkspaceEntry({
      canonicalRoot: ws,
      relativePath: 'link-dir',
      permanent: true,
      hostEnv: { platform: 'linux', isWsl: false },
    });
    expect(symDel.relativePath).toBe('link-dir');
    expect(existsSync(join(ws, 'link-dir'))).toBe(false);
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('keep-me\n');

    // Permanent recursive directory delete
    const dirDel = await deleteWorkspaceEntry({
      canonicalRoot: ws,
      relativePath: 'nested',
      permanent: true,
      hostEnv: { platform: 'linux', isWsl: false },
    });
    expect(dirDel).toMatchObject({
      workspaceCwd: ws,
      relativePath: 'nested',
      kind: 'directory',
      permanent: true,
    });
    expect(existsSync(join(ws, 'nested'))).toBe(false);

    // 3. SessionPool integration: removes matching & descendant pinned files, invalidates search cache, exposes supportsRecycleBin & conversationWorkspaceCwd, denies model principal
    mkdirSync(join(ws, 'docs', 'guides'), { recursive: true });
    writeFileSync(join(ws, 'docs', 'guides', 'a.md'), '# A\n');
    writeFileSync(join(ws, 'docs', 'b.md'), '# B\n');
    writeFileSync(join(ws, 'keep.md'), '# Keep\n');

    const pool = new SessionPool({
      drivers: new Map([['acp', createNoopDriver()]]),
      stateDir,
      persistDir,
      disableExternalDiscoveryCli: true,
    });
    const wb = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-delete',
    });
    const modelPrincipal = mintCallerPrincipal({
      kind: 'mcp_model',
      ownerConversationId: 'conv-delete',
    });

    try {
      pool.registerWorkspace(wb, { path: ws, pluginDataDir });
      await pool.updatePinnedFile(wb, {
        workspaceCwd: ws,
        relativePath: 'docs/guides/a.md',
        pinned: true,
        pluginDataDir,
      });
      await pool.updatePinnedFile(wb, {
        workspaceCwd: ws,
        relativePath: 'docs/b.md',
        pinned: true,
        pluginDataDir,
      });
      await pool.updatePinnedFile(wb, {
        workspaceCwd: ws,
        relativePath: 'keep.md',
        pinned: true,
        pluginDataDir,
      });

      const snapBefore = await pool.getWorkbenchState(wb, {
        defaultWorkspaceCwd: ws,
        conversationWorkspaceCwd: ws,
        pluginDataDir,
      });
      expect(snapBefore.supportsRecycleBin).toBe(process.platform === 'win32');
      expect(snapBefore.conversationWorkspaceCwd).toBe(ws);

      const delDirRes = await pool.deleteWorkspaceEntry(wb, {
        cwd: ws,
        relativePath: 'docs',
        permanent: true,
        pluginDataDir,
      });
      expect(delDirRes.kind).toBe('directory');
      expect(delDirRes.pinnedFiles?.map((p) => p.relativePath)).toEqual(['keep.md']);
      expect(typeof delDirRes.stateRevision).toBe('number');

      const searchAfter = await pool.searchWorkspaceFiles(wb, {
        cwd: ws,
        query: 'docs',
        pluginDataDir,
      });
      expect(searchAfter.items.some((i) => i.path.startsWith('docs/'))).toBe(false);

      await expect(
        pool.deleteWorkspaceEntry(modelPrincipal, {
          cwd: ws,
          relativePath: 'keep.md',
          permanent: true,
          pluginDataDir,
        }),
      ).rejects.toThrow(AuthorizationError);
    } finally {
      await pool.closeAll();
    }
  });

  it('allows ..foo paths (P1-8), prevents stale cache repopulation on invalidateRoot and SKILL.md edits (P1-9), and skips no-op pin/unpin revision bumps', async () => {
    const tmp = makeTempDir('hagency-review-p1-');
    const ws = join(tmp, 'ws');
    const stateDir = join(tmp, 'state');
    const pluginDataDir = join(tmp, 'plugin-data');
    mkdirSync(join(ws, '..foo'), { recursive: true });
    mkdirSync(join(ws, '.agents', 'skills', 'live-skill'), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(pluginDataDir, { recursive: true });
    writeFileSync(join(ws, '..foo', 'note.md'), 'dotdot-prefix\n', 'utf8');
    writeFileSync(
      join(ws, '.agents', 'skills', 'live-skill', 'SKILL.md'),
      '---\nname: live-skill\ndescription: Old description\n---\nBody\n',
      'utf8',
    );

    const pool = new SessionPool({
      drivers: new Map(),
      stateDir,
      persistSessions: false,
    });
    const wb = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      viewToken: 'vt-p1-reg',
    });

    try {
      pool.registerWorkspace(wb, { path: ws, pluginDataDir });

      // P1-8: `..foo/note.md` is a valid path inside workspace
      const readDotDot = await pool.readWorkspaceFile(wb, {
        cwd: ws,
        relativePath: '..foo/note.md',
        pluginDataDir,
      });
      expect(readDotDot.content).toBe('dotdot-prefix\n');
      const writeDotDot = await pool.writeWorkspaceFile(wb, {
        cwd: ws,
        relativePath: '..foo/note.md',
        content: 'updated-dotdot\n',
        expectedSha256: readDotDot.contentSha256,
        pluginDataDir,
      });
      expect(writeDotDot.relativePath).toBe('..foo/note.md');

      // P1-9: Editing SKILL.md invalidates skill discovery cache immediately
      const beforeSkill = await pool.listSlashItems(wb, {
        cwd: ws,
        agentId: 'opencode',
        pluginDataDir,
      });
      expect(beforeSkill.skills.find((s) => s.name === 'live-skill')?.description).toBe(
        'Old description',
      );
      const skillFile = await pool.readWorkspaceFile(wb, {
        cwd: ws,
        relativePath: '.agents/skills/live-skill/SKILL.md',
        pluginDataDir,
      });
      await pool.writeWorkspaceFile(wb, {
        cwd: ws,
        relativePath: '.agents/skills/live-skill/SKILL.md',
        content: '---\nname: live-skill\ndescription: Fresh description\n---\nBody\n',
        expectedSha256: skillFile.contentSha256,
        pluginDataDir,
      });
      const afterSkill = await pool.listSlashItems(wb, {
        cwd: ws,
        agentId: 'opencode',
        pluginDataDir,
      });
      expect(afterSkill.skills.find((s) => s.name === 'live-skill')?.description).toBe(
        'Fresh description',
      );

      // Persistence audit: Re-pinning an already-pinned file & unpinning an absent file do not bump stateRevision
      const pin1 = await pool.updatePinnedFile(wb, {
        workspaceCwd: ws,
        relativePath: '..foo/note.md',
        pinned: true,
        pluginDataDir,
      });
      const pin2 = await pool.updatePinnedFile(wb, {
        workspaceCwd: ws,
        relativePath: '..foo/note.md',
        pinned: true,
        pluginDataDir,
      });
      expect(pin2.stateRevision).toBe(pin1.stateRevision);

      const unpinMissing = await pool.updatePinnedFile(wb, {
        workspaceCwd: ws,
        relativePath: '..foo/does-not-exist.md',
        pinned: false,
        pluginDataDir,
      });
      expect(unpinMissing.stateRevision).toBe(pin2.stateRevision);
    } finally {
      await pool.closeAll();
    }
  });

  it('preserves workspace lock mutual exclusion on waiter timeout/abort (#1), keeps PinnedFilesStore clean on write failure (#2), handles UTF-8/MIME/SHA edge cases (#4/#10/#35/#36/#39), and migrates pins across symlinked-dir aliases (#7)', async () => {
    const tmp = makeTempDir('hagency-review-sec-');
    const ws = join(tmp, 'ws');
    const stateDir = join(tmp, 'state');
    const pluginDataDir = join(tmp, 'plugin-data');
    mkdirSync(join(ws, 'realdir'), { recursive: true });
    mkdirSync(join(ws, '.agents', 'skills', 'utf8-skill'), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(pluginDataDir, { recursive: true });

    // #4 & #39: UTF-8 boundary lookahead/rejection + binary unknown extension MIME
    writeFileSync(join(ws, 'utf8.txt'), '你好世界', 'utf8');
    const firstChar = await readWorkspaceFile({
      canonicalRoot: ws,
      relativePath: 'utf8.txt',
      offset: 0,
      maxBytes: 1,
    });
    expect(firstChar.content).toBe('你');
    expect(firstChar.content).not.toContain('\uFFFD');
    expect(firstChar.nextOffset).toBe(3);

    await expect(
      readWorkspaceFile({
        canonicalRoot: ws,
        relativePath: 'utf8.txt',
        offset: 1,
        maxBytes: 6,
      }),
    ).rejects.toThrow(WorkspaceFileError);

    writeFileSync(join(ws, 'raw.unknownbin'), Buffer.from([0x01, 0x02, 0x03, 0x04]));
    const rawRead = await readWorkspaceFile({
      canonicalRoot: ws,
      relativePath: 'raw.unknownbin',
      mode: 'bytes',
    });
    expect(rawRead.mimeType).toBe('application/octet-stream');

    // #10: writeWorkspaceFile detects same-size/same-mtime external overwrite when expectedSha256 is given
    const sameFile = join(ws, 'same.txt');
    writeFileSync(sameFile, 'aaaa', 'utf8');
    const stBefore = statSync(sameFile);
    const readBefore = await readWorkspaceFile({ canonicalRoot: ws, relativePath: 'same.txt' });
    writeFileSync(sameFile, 'bbbb', 'utf8');
    utimesSync(sameFile, stBefore.atime, stBefore.mtime);
    await expect(
      writeWorkspaceFile({
        canonicalRoot: ws,
        relativePath: 'same.txt',
        content: 'cccc',
        expectedSha256: readBefore.contentSha256,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT_FILE_MODIFIED' });

    // #35 & #36: formatInvokedSkillBlock obeys exact maxBytes & UTF-8 body truncation never emits U+FFFD
    const boundedBlock = formatInvokedSkillBlock({
      name: 'strict-bound',
      baseDir: ws,
      skillFilePath: join(ws, 'SKILL.md'),
      body: 'x'.repeat(2_000),
      maxBytes: 700,
    });
    expect(boundedBlock.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(boundedBlock, 'utf8')).toBeLessThanOrEqual(700);

    const utf8SkillPath = join(ws, '.agents', 'skills', 'utf8-skill', 'SKILL.md');
    writeFileSync(utf8SkillPath, '你'.repeat(50), 'utf8');
    const discCache = new WorkspaceDiscoveryCache();
    const skillBody = await discCache.readSkillBodyForInvocation({
      skill: {
        name: 'utf8-skill',
        scope: 'workspace',
        skillFilePath: utf8SkillPath,
        skillDirPath: join(ws, '.agents', 'skills', 'utf8-skill'),
        sourceSubpath: '.agents/skills',
      },
      canonicalWorkspaceRoot: ws,
      maxBytes: 10,
    });
    expect(skillBody).not.toBeNull();
    expect(skillBody!.body).not.toContain('\uFFFD');
    expect(Buffer.byteLength(skillBody!.body, 'utf8')).toBeLessThanOrEqual(10);

    // #2: PinnedFilesStore does NOT poison in-memory cache when disk flush fails
    const badPluginDir = join(tmp, 'bad-plugin-data');
    mkdirSync(join(badPluginDir, 'pinned-files.json', 'blocker'), { recursive: true });
    writeFileSync(join(ws, 'pin-target.txt'), 'hi\n', 'utf8');
    const pinStore = new PinnedFilesStore();
    await expect(
      pinStore.pinFile(badPluginDir, {
        canonicalWorkspaceCwd: ws,
        relativePath: 'pin-target.txt',
      }),
    ).rejects.toThrow();
    expect(pinStore.listRecords(badPluginDir)).toEqual([]);

    // #1: Lock waiter timeout/abort never breaks mutual exclusion while holder is still active
    const pool = new SessionPool({
      drivers: new Map([['acp', createNoopDriver()]]),
      stateDir,
      persistSessions: false,
    });
    const wb = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-review-sec',
    });

    try {
      const order: string[] = [];
      let releaseHolder!: () => void;
      const holderReady = new Promise<void>((r) => {
        releaseHolder = r;
      });
      let holderEntered!: () => void;
      const enteredPromise = new Promise<void>((r) => {
        holderEntered = r;
      });
      const withLock = (
        pool as unknown as {
          withWorkspaceFileLocks<T>(
            canonicalRoot: string,
            relativePaths: readonly string[],
            fn: () => Promise<T>,
            options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
          ): Promise<T>;
        }
      ).withWorkspaceFileLocks.bind(pool);

      const holderPromise = withLock(ws, ['lock-file.txt'], async () => {
        order.push('holder-start');
        holderEntered();
        await holderReady;
        order.push('holder-end');
      });
      await enteredPromise;

      // Timed-out waiter
      await expect(
        withLock(
          ws,
          ['lock-file.txt'],
          async () => {
            order.push('timeout-should-not-run');
          },
          { timeoutMs: 20 },
        ),
      ).rejects.toThrow(/Timed out waiting for workspace file lock/);

      // Aborted waiter
      const ac = new AbortController();
      const abortWaiter = withLock(
        ws,
        ['lock-file.txt'],
        async () => {
          order.push('abort-should-not-run');
        },
        { signal: ac.signal },
      );
      ac.abort();
      await expect(abortWaiter).rejects.toThrow(/cancelled/);

      // Subsequent waiter MUST still wait until holder completes!
      const waiterD = withLock(ws, ['lock-file.txt'], async () => {
        order.push('d-start');
        order.push('d-end');
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(order).toEqual(['holder-start']);
      releaseHolder();
      await Promise.all([holderPromise, waiterD]);
      expect(order).toEqual(['holder-start', 'holder-end', 'd-start', 'd-end']);

      // #7: Renaming & deleting through a symlinked directory migrates/removes canonical pins
      if (process.platform !== 'win32') {
        pool.registerWorkspace(wb, { path: ws, pluginDataDir });
        writeFileSync(join(ws, 'realdir', 'doc.md'), '# Doc\n', 'utf8');
        writeFileSync(join(ws, 'realdir', 'del.md'), '# Del\n', 'utf8');
        symlinkSync(join(ws, 'realdir'), join(ws, 'linkdir'), 'dir');

        await pool.updatePinnedFile(wb, {
          workspaceCwd: ws,
          relativePath: 'realdir/doc.md',
          pinned: true,
          pluginDataDir,
        });
        await pool.updatePinnedFile(wb, {
          workspaceCwd: ws,
          relativePath: 'realdir/del.md',
          pinned: true,
          pluginDataDir,
        });

        const ren = await pool.renameWorkspaceEntry(wb, {
          cwd: ws,
          oldRelativePath: 'linkdir/doc.md',
          newRelativePath: 'realdir/renamed.md',
          pluginDataDir,
        });
        expect(ren.oldRelativePath).toBe('realdir/doc.md');
        expect(ren.pinnedFiles?.map((p) => p.relativePath).sort()).toEqual([
          'realdir/del.md',
          'realdir/renamed.md',
        ]);

        const del = await pool.deleteWorkspaceEntry(wb, {
          cwd: ws,
          relativePath: 'linkdir/del.md',
          permanent: true,
          pluginDataDir,
        });
        expect(del.relativePath).toBe('realdir/del.md');
        expect(del.pinnedFiles?.map((p) => p.relativePath)).toEqual(['realdir/renamed.md']);
      }

      // #6: pinnedSessions derives from the exact same visible filtered buckets (cwd filter + hidden/focus exceptions)
      const wsA = join(tmp, 'ws-a');
      const wsB = join(tmp, 'ws-b');
      mkdirSync(wsA, { recursive: true });
      mkdirSync(wsB, { recursive: true });
      pool.registerWorkspace(wb, { path: wsA, pluginDataDir });
      pool.registerWorkspace(wb, { path: wsB, pluginDataDir });

      const sessA = await pool.createSideChatSession(wb, { cwd: wsA, agent: 'dsh', pluginDataDir });
      const sessB = await pool.createSideChatSession(wb, { cwd: wsB, agent: 'dsh', pluginDataDir });
      pool.updateSessionMetadata(wb, sessA.sessionId, { title: 'AlphaPinned', pinned: true });
      pool.updateSessionMetadata(wb, sessB.sessionId, { title: 'SecretHiddenPinned', pinned: true });

      const scopedToA = pool.queryWorkbenchSessions(wb, {
        cwd: wsA,
        pluginDataDir,
      });
      expect(scopedToA.pinnedSessions.map((s) => s.sessionId)).toEqual([sessA.sessionId]);

      pool.hideWorkspace(wb, { path: wsB, pluginDataDir });
      const defaultAfterHide = pool.queryWorkbenchSessions(wb, {
        pluginDataDir,
      });
      expect(defaultAfterHide.workspaceGroups.some((g) => g.cwd === wsB)).toBe(false);
      expect(defaultAfterHide.pinnedSessions.some((s) => s.sessionId === sessB.sessionId)).toBe(false);

      const focusedHidden = pool.queryWorkbenchSessions(wb, {
        focusSessionId: sessB.sessionId,
        pluginDataDir,
      });
      expect(focusedHidden.workspaceGroups.some((g) => g.cwd === wsB)).toBe(true);
      expect(focusedHidden.pinnedSessions.some((s) => s.sessionId === sessB.sessionId)).toBe(true);
    } finally {
      await pool.closeAll();
    }
  });
});

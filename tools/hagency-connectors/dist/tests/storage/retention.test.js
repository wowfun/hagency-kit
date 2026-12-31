import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setup } from '../../src/app/index.js';
import { cleanupInstance } from '../../src/app/cleanup.js';
import { loadInstance } from '../../src/instance/index.js';
import { openTestInstance } from '../support/database.js';
async function fixture() { const root = await mkdtemp(join(tmpdir(), 'fdg-cleanup-')); await setup({ workspace: root }); const { config } = loadInstance({ workspace: root }); const store = openTestInstance(config); return { root, config, store, async dispose() { store.close(); await rm(root, { recursive: true, force: true }); } }; }
function seed(f, id, seen) {
    const item = { source: 'hackernews', id, stream: 'frontpage', channel: 'fixture', title: id, text: 'Evidence '.repeat(2000), url: 'https://example.test/' + id, publishedAt: seen, observedAt: seen, basis: 'published', metrics: {} };
    f.store.db.prepare('INSERT INTO items VALUES(?,?,?,?,?,?,?)').run(item.source, id, seen, seen, seen, JSON.stringify(item), 'hash-' + id);
    f.store.db.prepare('INSERT INTO feed_jobs VALUES(?,?,?,?,?,0,?,NULL)').run(item.source, id, 'cache-' + id, JSON.stringify({ item, firstSeen: seen }), 'pending', '');
    f.store.db.prepare('INSERT INTO feed_cache VALUES(?,?)').run('cache-' + id, 'copy');
    return item;
}
test('cleanup removes expired unpublished graphs, preserves publication/identity/number and does not resurrect planning', async () => {
    const f = await fixture();
    try {
        const old = '2020-01-01T00:00:00.000Z';
        const item = seed(f, 'old', old);
        seed(f, 'published', old);
        seed(f, 'recent', new Date().toISOString());
        f.store.recordPublications([['hackernews', 'published']]);
        f.store.db.prepare('INSERT INTO hgcn_search VALUES(?,?,?)').run('hackernews', 'old', 'old evidence');
        f.store.db.prepare('INSERT INTO hgcn_search_versions VALUES(?,?,?)').run('hackernews', 'old', 'hash-old');
        const number = f.store.itemNumber('hackernews', 'old', '2020-01-01');
        const result = await cleanupInstance(f.config, { store: f.store });
        assert.deepEqual(result.expired.map(x => x.id), ['old']);
        for (const table of ['items', 'feed_jobs', 'feed_planning', 'hgcn_search', 'hgcn_search_versions', 'hgcn_ingest'])
            assert.equal(f.store.db.prepare(`SELECT count(*) n FROM ${table} WHERE source='hackernews' AND id='old'`).get().n, 0, table);
        assert.equal(f.store.retention.expired('hackernews', 'old'), true);
        assert.equal(f.store.itemNumber('hackernews', 'old', '2020-01-01'), number);
        assert.equal(f.store.db.prepare('SELECT count(*) n FROM items').get().n, 2);
        assert.equal(f.store.inbox.save([item], new Date().toISOString())[0].state, 'expired');
        assert.equal((await cleanupInstance(f.config, { store: f.store, automatic: true })).skipped[0], 'daily interval');
        assert.deepEqual(f.store.quickCheck(), [{ quick_check: 'ok' }]);
    }
    finally {
        await f.dispose();
    }
});
test('dry-run leaves database bytes and config unchanged; independent switches disable deletion', async () => {
    const f = await fixture();
    try {
        seed(f, 'old', '2020-01-01T00:00:00.000Z');
        f.store.db.pragma('wal_checkpoint(TRUNCATE)');
        const before = await readFile(f.config.paths.database), config = await readFile(f.config.paths.configFile);
        const preview = await cleanupInstance(f.config, { dryRun: true });
        assert.equal(preview.items, 1);
        assert.deepEqual(await readFile(f.config.paths.database), before);
        assert.deepEqual(await readFile(f.config.paths.configFile), config);
        const disabled = { ...f.config, retention: { days: 0 } };
        await cleanupInstance(disabled, { store: f.store });
        assert.equal(f.store.db.prepare('SELECT count(*) n FROM items').get().n, 1);
    }
    finally {
        await f.dispose();
    }
});
test('incremental reclaim reduces free pages and a full vacuum is never needed for new stores', async () => {
    const f = await fixture();
    try {
        for (let i = 0; i < 50; i++)
            seed(f, 'old-' + i, '2020-01-01T00:00:00.000Z');
        const before = f.store.retention.inventory();
        assert.equal(before.autoVacuum, 2);
        const result = await cleanupInstance(f.config, { store: f.store });
        assert.ok(result.after.pageCount < before.pageCount);
        assert.equal(result.after.freePages, 0);
    }
    finally {
        await f.dispose();
    }
});
test('strict 15-day boundary and repeated first-seen identity preserve recent observations without renewing old items', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T00:00:00.000Z') });
    const f = await fixture();
    try {
        const old = seed(f, 'one-ms-old', '2026-10-31T23:59:59.999Z');
        seed(f, 'boundary', '2026-11-01T00:00:00.000Z');
        f.store.saveCollection('hackernews', 'frontpage', 'fixture', { items: [{ ...old, observedAt: new Date().toISOString() }], coverage: { status: 'complete', to: new Date().toISOString(), notes: [] } }, '');
        const result = await cleanupInstance(f.config, { store: f.store });
        assert.deepEqual(result.expired.map(i => i.id), ['one-ms-old']);
        assert.equal(f.store.db.prepare("SELECT first_seen FROM items WHERE id='boundary'").get().first_seen, '2026-11-01T00:00:00.000Z');
        const saved = f.store.saveCollection('hackernews', 'frontpage', 'fixture', { items: [{ ...old, observedAt: new Date().toISOString() }], coverage: { status: 'complete', to: new Date().toISOString(), notes: [] } }, '');
        assert.equal(saved.newItems, 0);
        assert.equal(f.store.db.prepare("SELECT count(*) n FROM items WHERE id='one-ms-old'").get().n, 0);
    }
    finally {
        await f.dispose();
    }
});
test('export recovery proves file identity and stale intents release only their own items', async () => {
    const f = await fixture();
    try {
        const old = '2020-01-01T00:00:00.000Z';
        for (const id of ['exported', 'replaced', 'waiting', 'unrelated'])
            seed(f, id, old);
        const output = join(f.root, 'output');
        await mkdir(output);
        f.store.retention.exportIntent(output, 'article.json', 'hackernews', 'exported');
        f.store.retention.exportIntent(output, 'reused.json', 'hackernews', 'replaced', old);
        f.store.retention.exportIntent(join(f.root, 'missing'), 'article.md', 'hackernews', 'waiting');
        const preview = await cleanupInstance(f.config, { dryRun: true });
        assert.deepEqual(preview.itemSample?.map(item => item.id), ['unrelated']);
        assert.equal(preview.pendingExports?.length, 3);
        await writeFile(join(output, 'article.json'), JSON.stringify({ item: { source: 'hackernews', id: 'exported' } }));
        await writeFile(join(output, 'reused.json'), JSON.stringify({ item: { source: 'hackernews', id: 'different' } }));
        const recovered = await cleanupInstance(f.config, { store: f.store });
        assert.deepEqual(recovered.expired.map(item => item.id), ['replaced', 'unrelated']);
        assert.deepEqual(recovered.blocked, []);
        assert.deepEqual(recovered.pendingExports?.map(row => row.id), ['waiting']);
        assert.deepEqual(f.store.db.prepare('SELECT id FROM feed_publications').all().map(row => row.id), ['exported']);
        await rm(output, { recursive: true });
        await cleanupInstance(f.config, { store: f.store });
        assert.ok(f.store.db.prepare("SELECT 1 FROM items WHERE id='exported'").get());
    }
    finally {
        await f.dispose();
    }
});
test('NONE-mode database is not converted by automatic cleanup and explicit compaction converts it', async () => {
    const f = await fixture();
    try {
        f.store.db.exec('PRAGMA auto_vacuum=NONE; VACUUM');
        assert.equal(f.store.retention.inventory().autoVacuum, 0);
        const automatic = await cleanupInstance(f.config, { store: f.store });
        assert.equal(automatic.after.autoVacuum, 0);
        assert.equal(automatic.after.needsCompact, true);
        const compact = await cleanupInstance(f.config, { compact: true });
        assert.deepEqual(compact.compact, { completed: true });
        assert.equal(f.store.retention.inventory().autoVacuum, 2);
    }
    finally {
        await f.dispose();
    }
});
test('workspace deletion receipts retry live owners and refuse unknown markers and outside paths', async () => {
    const f = await fixture();
    try {
        const fs = await import('node:fs/promises');
        const path = join(f.config.paths.agents, 'task-11111111-1111-4111-8111-111111111111');
        await fs.mkdir(path, { recursive: true });
        const marker = join(path, '.hgcn-workspace.json');
        await writeFile(marker, JSON.stringify({ version: 1, task: 'owned', pid: process.pid }));
        f.store.db.prepare('INSERT INTO hgcn_cleanup_files VALUES(?,?,?)').run(path, 'task', 'owned');
        await cleanupInstance(f.config, { store: f.store });
        assert.equal(f.store.retention.files().length, 1);
        assert.ok(await fs.stat(path));
        await writeFile(marker, JSON.stringify({ version: 1, task: 'owned', pid: 0 }));
        await cleanupInstance(f.config, { store: f.store });
        await assert.rejects(fs.stat(path), { code: 'ENOENT' });
        assert.equal(f.store.retention.files().length, 0);
        f.store.db.exec("DELETE FROM feed_meta WHERE key LIKE 'retention_%'");
        const outside = join(f.root, 'keep');
        await fs.mkdir(outside);
        await writeFile(join(outside, '.hgcn-workspace.json'), JSON.stringify({ version: 1, task: 'owned' }));
        f.store.db.prepare('INSERT INTO hgcn_cleanup_files VALUES(?,?,?)').run(outside, 'task', 'owned');
        await cleanupInstance(f.config, { store: f.store });
        assert.ok(await fs.stat(outside));
        assert.equal(f.store.retention.files().length, 1);
        assert.equal((await cleanupInstance(f.config, { store: f.store, automatic: true })).skipped[0], 'daily interval');
    }
    finally {
        await f.dispose();
    }
});
test('blocked adoption is throttled, remembers adopted roots and retries when a target appears', async (t) => {
    const f = await fixture();
    try {
        const fs = await import('node:fs/promises');
        const targetRoot = join(f.root, 'target'), coreDir = join(f.root, 'core-output');
        const config = { ...f.config, feed: { ...f.config.feed, directory: coreDir }, targets: [{ id: 'test', repository: 'https://example.test/repo.git', branch: 'main', format: 'json', managedPrefix: 'feed', auxiliaryFiles: [], worktree: targetRoot }] };
        let scans = 0;
        const hints = f.store.retention.publicationHints;
        t.mock.method(f.store.retention, 'publicationHints', () => { scans++; return hints(); });
        seed(f, 'unpublished', '2020-01-01T00:00:00.000Z');
        await fs.mkdir(coreDir, { recursive: true });
        const first = await cleanupInstance(config, { store: f.store, automatic: true });
        assert.equal(first.expired.length, 0);
        assert.match(first.blocked.join(' '), /Configured publication output unavailable/);
        assert.ok(f.store.meta('retention_checked'));
        assert.equal(f.store.meta('retention_last'), undefined);
        assert.equal((await cleanupInstance(config, { store: f.store, automatic: true })).skipped[0], 'daily interval');
        assert.equal(scans, 1);
        // A previously adopted output must not be reparsed just because another output was missing.
        await fs.mkdir(join(targetRoot, 'feed'), { recursive: true });
        await writeFile(join(targetRoot, 'feed', 'post.json'), JSON.stringify({ feed_source: 'hackernews', feed_source_id: 'unpublished' }));
        const recovered = await cleanupInstance(config, { store: f.store, automatic: true });
        assert.equal(recovered.kind, 'performed');
        assert.deepEqual(recovered.blocked, []);
        assert.equal(scans, 2, 'only the newly available target was adopted');
        assert.equal(recovered.expired.length, 0);
        assert.ok(f.store.db.prepare("SELECT 1 FROM feed_publications WHERE id='unpublished'").get());
        assert.ok(f.store.meta('retention_last'));
    }
    finally {
        await f.dispose();
    }
});
test('published identities do not create export intents or dirty the database', async () => {
    const f = await fixture();
    try {
        f.store.recordPublications([['hackernews', 'protected']]);
        const changes = () => f.store.db.prepare('SELECT total_changes() n').get().n;
        const before = changes();
        f.store.retention.exportIntent(f.root, 'post.md', 'hackernews', 'protected');
        assert.deepEqual(f.store.retention.exportIntents(), []);
        assert.equal(changes(), before);
        f.store.retention.exportIntent(f.root, 'new.md', 'hackernews', 'new');
        assert.equal(f.store.retention.exportIntents().length, 1);
    }
    finally {
        await f.dispose();
    }
});
test('an invalid publication output blocks expiration without failing every automatic write', async () => {
    const f = await fixture();
    try {
        const fs = await import('node:fs/promises'), worktree = join(f.root, 'target');
        await fs.mkdir(worktree);
        await writeFile(join(worktree, 'feed'), 'not a directory');
        seed(f, 'old', '2000-01-01T00:00:00Z');
        const config = { ...f.config, targets: [{ id: 'test', repository: 'https://example.test/repo.git', branch: 'main', format: 'json', managedPrefix: 'feed', auxiliaryFiles: [], worktree }] };
        const result = await cleanupInstance(config, { store: f.store, automatic: true });
        assert.equal(result.kind, 'performed');
        assert.match(result.blocked.join(' '), /not a directory/);
        assert.deepEqual(result.expired, []);
        assert.equal((await cleanupInstance(config, { store: f.store, automatic: true })).kind, 'skipped');
    }
    finally {
        await f.dispose();
    }
});
test('cache sweep parses batch references once and preserves every live reference across delete chunks', async () => {
    const f = await fixture();
    try {
        const at = new Date().toISOString(), cutoff = '2020-01-01T00:00:00.000Z';
        seed(f, 'job', at);
        f.store.db.prepare('INSERT INTO feed_summaries VALUES(?,?,?,?,?)').run('hackernews', 'summary', 'summary-cache', '{}', at);
        const cache = f.store.db.prepare('INSERT INTO feed_cache VALUES(?,?)');
        cache.run('summary-cache', 'copy');
        for (let i = 0; i < 1025; i++)
            cache.run('orphan-' + i, 'copy');
        const batch = f.store.db.prepare('INSERT INTO feed_batches VALUES(?,?,?,?,?,?,NULL)');
        for (let i = 0; i < 100; i++) {
            cache.run('batch-' + i, 'copy');
            batch.run('batch-' + i, '{}', JSON.stringify([{ key: 'batch-' + i }]), '', i % 2 ? 'prepared' : 'running', '2000-01-01');
        }
        cache.run('terminal-cache', 'copy');
        batch.run('terminal', '{}', JSON.stringify([{ key: 'terminal-cache' }, {}]), '', 'accepted', '2000-01-01');
        let keyReads = 0;
        f.store.db.connection.function('json_extract', { deterministic: true }, (raw, path) => {
            if (path === '$.key')
                keyReads++;
            return JSON.parse(String(raw))?.[String(path).slice(2)] ?? null;
        });
        const preview = await f.store.retention.previewSweep(cutoff, at);
        assert.equal(preview.feed_cache, 1025);
        assert.equal(keyReads, 102, 'preview enumerates batch jobs once');
        keyReads = 0;
        const result = await f.store.retention.sweep(cutoff, at);
        assert.equal(result.feed_cache, 1026, 'terminal batch references no longer retain caches');
        assert.equal(keyReads, 100, 'multiple delete chunks share one reference snapshot');
        assert.equal(f.store.db.prepare('SELECT count(*) n FROM feed_cache').get().n, 102);
        assert.ok(f.store.db.prepare("SELECT 1 FROM feed_cache WHERE key='cache-job'").get());
        assert.ok(f.store.db.prepare("SELECT 1 FROM feed_cache WHERE key='summary-cache'").get());
        assert.equal((await f.store.retention.sweep(cutoff, at)).feed_cache, 0, 'snapshot is released after each sweep');
        assert.deepEqual(f.store.quickCheck(), [{ quick_check: 'ok' }]);
    }
    finally {
        await f.dispose();
    }
});
test('queued URL refresh keeps its original first-save clock on admission', async () => {
    const f = await fixture();
    try {
        const now = new Date().toISOString(), first = new Date(Date.now() - 86400000).toISOString();
        const item = { source: 'web', id: 'queued', stream: 'explicit', channel: 'public-http', title: 'Queued', text: 'Evidence', url: 'https://example.test/queued', publishedAt: '2000-01-01T00:00:00Z', observedAt: first, basis: 'published', metrics: {} };
        f.store.inbox.save([item], first);
        f.store.inbox.save([{ ...item, observedAt: now }], now);
        f.store.inbox.accept();
        assert.equal(f.store.db.prepare("SELECT first_seen FROM items WHERE id='queued'").get().first_seen, first);
    }
    finally {
        await f.dispose();
    }
});
test('sweep preserves permanent before-cutoff discovery skips while removing old non-article skips, terminal runs and call logs', async () => {
    const f = await fixture();
    try {
        const old = '2020-01-01T00:00:00.000Z', at = new Date().toISOString(), cutoff = '2025-01-01T00:00:00.000Z';
        f.store.sources.skipDiscovery('anthropic', 'news', 'https://www.anthropic.com/news/old', 'before-cutoff', old);
        f.store.sources.skipDiscovery('anthropic', 'news', 'https://www.anthropic.com/news/cat', 'non-article', old);
        f.store.db.prepare('INSERT INTO hgcn_runs(id,command,state,scope,config_hash,created_at,token) VALUES(?,?,?,?,?,?,?)').run('done-run', 'sync', 'completed', '{}', 'cfg', old, 'tok');
        f.store.db.prepare('INSERT INTO hgcn_runs(id,command,state,scope,config_hash,created_at,token) VALUES(?,?,?,?,?,?,?)').run('live-run', 'sync', 'running', '{}', 'cfg', old, 'tok');
        f.store.db.prepare('INSERT INTO hgcn_run_tasks VALUES(?,?,?,?)').run('done-run', 'hackernews', '1', 'v1');
        f.store.db.prepare('INSERT INTO agent_calls(at,report_key,model,status) VALUES(?,?,?,?)').run(old, 'batch', '["opencode","default","m"]', 'succeeded');
        const swept = await f.store.retention.sweep(cutoff, at);
        assert.equal(swept.feed_discovery_skips, 1);
        assert.equal(swept.hgcn_runs, 1);
        assert.equal(swept.agent_calls, 1);
        assert.ok(f.store.sources.discoveryCheck('anthropic', 'news', 'https://www.anthropic.com/news/old'));
        assert.equal(f.store.sources.discoveryCheck('anthropic', 'news', 'https://www.anthropic.com/news/cat'), undefined);
        assert.equal(f.store.runs.find('done-run'), undefined);
        assert.ok(f.store.runs.find('live-run'));
        assert.equal(f.store.db.prepare('SELECT count(*) n FROM hgcn_run_tasks').get().n, 0);
    }
    finally {
        await f.dispose();
    }
});
test('changing publication output re-adopts existing exported identities before expiration', async () => {
    const f = await fixture();
    try {
        await cleanupInstance({ ...f.config, retention: { days: 0 } }, { store: f.store });
        seed(f, 'moved-export', '2020-01-01T00:00:00.000Z');
        const output = join(f.root, 'new-output');
        await import('node:fs/promises').then(fs => fs.mkdir(output));
        await writeFile(join(output, 'post.json'), JSON.stringify({ feed_source: 'hackernews', feed_source_id: 'moved-export' }));
        const result = await cleanupInstance({ ...f.config, feed: { ...f.config.feed, directory: output } }, { store: f.store, automatic: true });
        assert.equal(result.expired.length, 0);
        assert.ok(f.store.db.prepare("SELECT 1 FROM feed_publications WHERE id='moved-export'").get());
    }
    finally {
        await f.dispose();
    }
});
test('preview detects a newly available output before automatic adoption protects its identities', async () => {
    const f = await fixture();
    try {
        const coreDir = join(f.root, 'core-output');
        const config = { ...f.config, feed: { ...f.config.feed, directory: coreDir } };
        await cleanupInstance(config, { store: f.store });
        seed(f, 'newly-visible', '2020-01-01T00:00:00.000Z');
        await import('node:fs/promises').then(fs => fs.mkdir(coreDir, { recursive: true }));
        await writeFile(join(coreDir, 'post.json'), JSON.stringify({ feed_source: 'hackernews', feed_source_id: 'newly-visible' }));
        const preview = await cleanupInstance(config, { dryRun: true });
        assert.equal(preview.publicationAdoptionRequired, true);
        const result = await cleanupInstance(config, { store: f.store, automatic: true });
        assert.equal(result.kind, 'performed');
        assert.deepEqual(result.expired, []);
        assert.ok(f.store.db.prepare("SELECT 1 FROM feed_publications WHERE id='newly-visible'").get());
        assert.equal((await cleanupInstance(config, { dryRun: true })).publicationAdoptionRequired, false);
    }
    finally {
        await f.dispose();
    }
});
//# sourceMappingURL=retention.test.js.map
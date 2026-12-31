import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fixedTask, pruneWorkspaces, resolveAgent, taskKey } from '../../src/agent/index.js';
import { candidatePairs, corePublications, publications, recommendationManifest, relate, relationRevision, transcriptChunks, transcriptStep, writeSite } from '../../src/content/index.js';
import { validateTask } from '../../src/contracts/tasks.mjs';
import { ArtifactError } from '../../src/contracts/topics.mjs';
test('malformed relation input fails with an artifact error before use', () => {
    for (const input of [null, {}, { articles: {}, pairs: [] }, { articles: [], pairs: {} },
        { articles: [null], pairs: [] }, { articles: [{ id: 'a', text: 1 }], pairs: [] },
        { articles: [], pairs: [null] }]) {
        assert.throws(() => validateTask('relations', { pairs: [] }, input), ArtifactError);
    }
});
import { agentRuntime, configuration } from '../../src/instance/index.js';
import { hash } from '../../src/platform/hash.js';
import { Http } from '../../src/platform/http/client.js';
import { enrichPodcast, parsePodcastFeed, transcriptText } from '../../src/sources/index.js';
import { initializeInstance } from '../../src/storage/index.js';
import { testContext } from '../support/context.js';
import { TestDatabase as Store } from '../support/database.js';
import { snapshotPublications } from '../support/fixtures/core-publications.js';
const at = '2026-10-15T12:00:00.000Z';
const context = { source: 'podcast', stream: 'show', channel: 'rss', observedAt: at };
const rss = '<rss xmlns:itunes="urn:itunes" xmlns:podcast="urn:podcast"><channel><item><title>Episode</title><itunes:title>Other title</itunes:title><guid>one</guid><description>Notes</description><pubDate>Thu, 15 Oct 2026 08:00:00 GMT</pubDate><enclosure url="https://example.test/one.mp3" type="audio/mpeg"/><podcast:transcript url="https://example.test/one.vtt" type="text/vtt"/></item></channel></rss>';
test('podcast namespaces, missing episode links, media and namespaced identities', () => {
    const [item] = parsePodcastFeed(rss, context, 'Show');
    assert.equal(item?.title, 'Episode');
    assert.equal(item?.url, 'https://example.test/one.mp3');
    assert.equal(item?.id, 'show:one');
    assert.equal(item?.media?.[0]?.type, 'audio');
    assert.equal(item?.metadata?.transcriptUrl, 'https://example.test/one.vtt');
    assert.notEqual(parsePodcastFeed(rss, { ...context, stream: 'another' }, 'Other')[0]?.id, item?.id);
    assert.throws(() => parsePodcastFeed('<!DOCTYPE rss>' + rss, context, 'Show'));
    assert.throws(() => parsePodcastFeed(rss.replace(/<title>.*?<\/title>/, '').replace(/<itunes:title>.*?<\/itunes:title>/, ''), context, 'Show'));
});
test('transcript parsing and Unicode chunks retain the complete beginning, middle and end', () => {
    const boundary = transcriptChunks('abcd\nxyz', 4);
    assert.equal(boundary.map(part => part.text).join(''), 'abcd\nxyz');
    assert.ok(boundary.every(part => part.text.length <= 4));
    assert.equal(transcriptText('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n<v Ada>Hello\n\n00:00:01.000 --> 00:00:02.000\nTail', true), 'Ada: Hello\n\nTail');
    const text = 'HEAD ' + '🙂 evidence.\n'.repeat(5000) + ' TAIL';
    const chunks = transcriptChunks(text, 12000);
    assert.equal(chunks.map(c => c.text).join(''), text);
    assert.equal(chunks[0].start, 0);
    assert.equal(chunks.at(-1).end, text.length);
    chunks.forEach((c, i) => { if (i)
        assert.equal(c.start, chunks[i - 1].end); assert.ok(c.text.length <= 12000); });
});
test('minimum encoded transcript budgets terminate and retain escaped UTF-16 evidence', () => {
    // A single UTF-16 code unit always fits the accepted minimum JSON budget.
    for (let unit = 0; unit <= 0xffff; unit++)
        assert.ok(JSON.stringify(String.fromCharCode(unit)).length <= 8);
    const body = '\u0000"\\\ud800X🙂尾\n'.repeat(12);
    const chunks = transcriptChunks(body, 2, 8);
    assert.equal(chunks.map(chunk => chunk.text).join(''), body);
    assert.ok(chunks.every(chunk => chunk.end > chunk.start && JSON.stringify(chunk.text).length <= 8));
    assert.throws(() => transcriptChunks(body, 2, 7), /Invalid transcript chunk budget/);
});
async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-new-'));
    const rawConfig = testContext({ relations: { enabled: true }, version: 3, instanceId: '00000000-0000-4000-8000-000000000001', storage: { dataDir: root }, feed: { directory: join(root, 'content') }, agent: { model: 'deepseek/deepseek-flash' }, sources: [{ id: 'podcast', name: 'Podcasts', intervalHours: 6, streams: [{ id: 'show', routes: [{ id: 'rss', kind: 'podcast-rss', podcastName: 'Show', url: 'https://example.test/feed' }] }] }] });
    const config = rawConfig;
    config.feed.topics = join(root, 'topics.json');
    await writeFile(config.feed.topics, JSON.stringify({ version: 1, topics: [] }));
    const store = new Store(config.paths.database);
    initializeInstance(store, config);
    return { config, store, root, cleanup: async () => { store.close(); await rm(root, { recursive: true, force: true }); } };
}
test('orphan workspace cleanup prunes dead-process non-running tasks immediately while preserving active recoverable and live-PID workspaces', async () => {
    const f = await fixture();
    try {
        const rows = [];
        for (const state of ['accepted', 'failed', 'pending', 'running', 'live', 'unowned']) {
            const key = state, workspace = join(f.config.paths.agents, 'task-' + randomUUID());
            const pid = state === 'live' ? process.pid : 0;
            await mkdir(workspace, { recursive: true });
            await writeFile(join(workspace, '.hgcn-workspace.json'), JSON.stringify({ version: 1, pid, task: state === 'unowned' ? 'different-owner' : key }));
            await writeFile(join(workspace, 'audit.json'), 'Retained evidence');
            const input = JSON.stringify({ fixed: key });
            const dbState = state === 'unowned' || state === 'live' ? 'failed' : state;
            f.store.db.prepare('INSERT INTO feed_tasks(key,kind,input,output,workspace,state,attempts,error,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
                .run(key, 'transcript', input, state === 'accepted' ? '{"facts":"Retained result"}' : null, workspace, dbState, dbState === 'failed' ? 5 : 1, 'retained diagnostic', '2026-10-01T00:00:00Z');
            rows.push({ key, workspace, state, input, pid });
        }
        await pruneWorkspaces(agentRuntime(f.config), f.store);
        for (const row of rows) {
            const record = f.store.db.prepare('SELECT workspace,input,error,state,attempts FROM feed_tasks WHERE key=?').get(row.key);
            if (['accepted', 'failed', 'pending'].includes(row.state)) {
                await assert.rejects(stat(row.workspace), { code: 'ENOENT' });
                assert.equal(record.workspace, '');
            }
            else if (row.state === 'unowned') {
                await assert.rejects(stat(row.workspace), { code: 'ENOENT' });
                assert.equal(record.workspace, row.workspace);
            }
            else {
                assert.equal(await readFile(join(row.workspace, 'audit.json'), 'utf8'), 'Retained evidence');
                assert.equal(record.workspace, row.workspace);
            }
            assert.equal(record.input, row.input);
            assert.equal(record.error, 'retained diagnostic');
        }
    }
    finally {
        await f.cleanup();
    }
});
test('core relation evidence includes only recent archived posts and skips binary files', async () => {
    const f = await fixture();
    try {
        f.store.statement('INSERT INTO feed_archive_files VALUES(?,?)').run('a.md', Buffer.from(`---\npublish: true\ncontent_type: post\ntitle: One\ndate: ${at}\n---\nEvidence`));
        f.store.statement('INSERT INTO feed_archive_files VALUES(?,?)').run('large.bin', Buffer.alloc(1024 * 1024));
        assert.deepEqual(corePublications(f.config, f.store, at).map(post => post.path), ['a.md']);
        assert.deepEqual(corePublications(f.config, f.store, '2026-10-20T00:00:00Z'), []);
        assert.deepEqual([...f.store.projections.archiveMarkdown()].map(row => row.path), ['a.md']);
    }
    finally {
        await f.cleanup();
    }
});
test('relation-only changes atomically update the manifest without replacing pages', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(at) });
    const f = await fixture();
    try {
        await mkdir(f.config.feed.directory, { recursive: true });
        for (const name of ['a', 'b'])
            await writeFile(join(f.config.feed.directory, name + '.md'), `---\npublish: true\ncontent_type: post\ntitle: ${name}\ndate: ${at}\nsource_url: https://example.test/${name}\n---\nEvidence`);
        await snapshotPublications(f.config, f.store);
        await writeSite(f.config, f.store);
        const page = join(f.config.feed.directory, 'a.md'), old = new Date('2020-01-01');
        await utimes(page, old, old);
        const posts = await publications(f.config.feed.directory, at);
        f.store.setMeta('relation_policy', 'fixture');
        f.store.replaceRelations([{ key: 'pair', leftPath: 'a.md', rightPath: 'b.md', leftHash: posts[0].hash, rightHash: posts[1].hash, output: JSON.stringify({ verdict: 'same-event', policy: 'fixture' }), expiresAt: '2026-10-18T12:00:00Z' }]);
        assert.equal(await writeSite(f.config, f.store), false);
        assert.equal((await stat(page)).mtimeMs, old.getTime());
        assert.equal(JSON.parse(await readFile(join(f.config.feed.directory, '_recommendations.json'), 'utf8')).items['a.md'][0].path, 'b.md');
        const manifestPath = join(f.config.feed.directory, '_recommendations.json');
        const savedManifest = await readFile(manifestPath, 'utf8');
        await utimes(manifestPath, old, old);
        f.config.relations.enabled = false;
        assert.equal(await writeSite(f.config, f.store), false);
        assert.equal(await readFile(manifestPath, 'utf8'), savedManifest);
        assert.equal((await stat(manifestPath)).mtimeMs, old.getTime(), 'disabling analysis does not rewrite existing recommendations');
        assert.equal((await stat(page)).mtimeMs, old.getTime());
        assert.equal(f.store.projections.relationKeys(at).length, 1, 'disabling keeps valid judgments');
        f.config.relations.enabled = true;
        assert.equal(await writeSite(f.config, f.store), false);
        assert.equal(JSON.parse(await readFile(join(f.config.feed.directory, '_recommendations.json'), 'utf8')).items['a.md'][0].path, 'b.md');
        t.mock.timers.tick(73 * 3600_000);
        const beforeCleanup = relationRevision(f.store);
        await f.store.retention.sweep('2000-01-01T00:00:00Z', new Date().toISOString());
        assert.notEqual(relationRevision(f.store), beforeCleanup);
        assert.equal(await writeSite(f.config, f.store), false);
        assert.deepEqual(JSON.parse(await readFile(join(f.config.feed.directory, '_recommendations.json'), 'utf8')).items, {});
        assert.equal((await stat(page)).mtimeMs, old.getTime());
    }
    finally {
        await f.cleanup();
    }
});
test('retrying a pruned failed auxiliary task creates a new owned workspace and retention age', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(at) });
    const f = await fixture();
    try {
        const input = { taskId: 'pruned', parts: [{ id: 'part', text: 'Evidence' }], maxChars: 1500 };
        const key = await taskKey(agentRuntime(f.config), 'transcript', input), created = '2026-10-01T00:00:00Z';
        f.store.db.prepare("INSERT INTO feed_tasks(key,kind,input,workspace,state,attempts,error,created_at) VALUES (?,?,?,'','failed',5,?,?)")
            .run(key, 'transcript', JSON.stringify(input), 'Original failure', created);
        const stopped = await fixedTask(f.store, agentRuntime(f.config), 'transcript', input, { generator: async () => { throw new Error('Retry flag is required'); } });
        assert.equal(stopped.state, 'failed');
        assert.equal(stopped.performed, false);
        const result = await fixedTask(f.store, agentRuntime(f.config), 'transcript', input, { retryFailed: true, generator: async (_a, _k, value, _r, directory) => {
                assert.ok(directory, 'a pruned task must not write into the current working directory');
                assert.equal(dirname(directory), resolve(f.config.paths.agents));
                assert.deepEqual(JSON.parse(await readFile(join(directory, '.hgcn-workspace.json'), 'utf8')), { version: 1, pid: process.pid, task: key });
                assert.deepEqual(value, input);
                return { output: { taskId: input.taskId, inputIds: ['part'], facts: 'Evidence' }, directory: directory, usage: [], events: [] };
            } });
        assert.equal(result.state, 'accepted');
        const row = f.store.db.prepare('SELECT workspace,input,created_at FROM feed_tasks WHERE key=?').get(key);
        assert.equal(row.workspace, '');
        assert.equal(row.input, '{}');
        assert.equal(row.created_at, at);
        await pruneWorkspaces(agentRuntime(f.config), f.store);
        const calls = f.store.db.prepare('SELECT count(*) n FROM agent_calls').get().n;
        const recovered = await fixedTask(f.store, agentRuntime(f.config), 'transcript', input, { generator: async () => { throw new Error('Accepted result must be reused'); } });
        assert.equal(recovered.state, 'accepted');
        assert.equal(f.store.db.prepare('SELECT count(*) n FROM agent_calls').get().n, calls);
    }
    finally {
        await f.cleanup();
    }
});
test('a transcript above its explicit chunk budget is retained without spending a model attempt', async () => {
    const f = await fixture();
    try {
        Object.assign(f.config.agent, { maxTranscriptChunks: 2 });
        const body = 'All spoken facts including the ending.\n'.repeat(1500), item = parsePodcastFeed(rss, context, 'Show')[0];
        f.store.db.prepare('INSERT INTO podcast_transcripts VALUES (?,?,?,?,?,?)').run('podcast', item.id, body, hash(body), 'https://example.test/transcript', at);
        item.metadata = { ...item.metadata, transcriptHash: hash(body) };
        let calls = 0;
        const step = await transcriptStep(item, f.store, agentRuntime(f.config), true, undefined, false, async () => { calls++; throw new Error('Budget must be checked first'); });
        assert.equal(calls, 0);
        assert.equal(step.failed, true);
        assert.match(step.error, /maxTranscriptChunks/);
        assert.equal(f.store.db.prepare('SELECT body FROM podcast_transcripts').get().body, body);
        assert.equal(f.store.db.prepare('SELECT count(*) n FROM agent_calls').get().n, 0);
    }
    finally {
        await f.cleanup();
    }
});
test('escaped transcripts fit a small JSON input budget and their reduction converges', async () => {
    const f = await fixture();
    try {
        f.config.agent.maxInputChars = 4000;
        const body = '\u0000'.repeat(4500) + ' END', item = parsePodcastFeed(rss, context, 'Show')[0];
        f.store.db.prepare('INSERT INTO podcast_transcripts VALUES (?,?,?,?,?,?)').run('podcast', item.id, body, hash(body), 'https://example.test/transcript', at);
        item.metadata = { ...item.metadata, transcriptHash: hash(body) };
        let ready = false, calls = 0;
        const generator = async (_a, _k, value, _r, directory) => {
            assert.ok(JSON.stringify(value).length <= 4000);
            const input = value;
            calls++;
            return { output: { taskId: input.taskId, inputIds: input.parts.map(p => p.id), facts: '\u0000'.repeat(input.maxChars) }, directory: directory, usage: [], events: [] };
        };
        for (let i = 0; i < 40; i++) {
            const step = await transcriptStep(item, f.store, agentRuntime(f.config), true, undefined, false, generator);
            if (step.ready) {
                ready = true;
                break;
            }
        }
        assert.ok(ready, 'every reduction level must shrink even for heavily escaped facts');
        assert.ok(calls > 1 && calls < 40);
    }
    finally {
        await f.cleanup();
    }
});
test('follow-builders transcripts are parsed once per collector while every episode is matched by show and GUID', async (t) => {
    const f = await fixture();
    try {
        const body = JSON.stringify({ podcasts: [{ name: 'Show', guid: 'one', transcript: 'First complete transcript' }, { name: 'Show', guid: 'two', transcript: 'Second complete transcript' }] });
        let requests = 0, parses = 0;
        const parse = JSON.parse;
        t.mock.method(JSON, 'parse', (text, ...rest) => { if (text === body)
            parses++; return Reflect.apply(parse, JSON, [text, ...rest]); });
        const http = new Http(f.store, async () => { requests++; return new Response(body); });
        const first = parsePodcastFeed(rss, context, 'Show')[0];
        delete first.metadata.transcriptUrl;
        const second = { ...first, id: 'show:two', metadata: { ...first.metadata, podcastGuid: 'two' } };
        const a = await enrichPodcast(first, f.store, http), b = await enrichPodcast(second, f.store, http);
        assert.equal(requests, 1);
        assert.equal(parses, 1);
        assert.notEqual(a.metadata?.transcriptHash, b.metadata?.transcriptHash);
    }
    finally {
        t.mock.restoreAll();
        await f.cleanup();
    }
});
test('full transcript reduction resumes accepted nodes and invalidates on tail changes', async () => {
    const f = await fixture();
    try {
        const body = 'HEAD ' + 'Speech with specific facts.\n'.repeat(1800) + ' TAIL';
        let calls = 0;
        const supplied = [];
        const generator = async (_agent, _kind, value, _repair, directory) => {
            const input = value;
            calls++;
            supplied.push(...input.parts.map(p => p.text));
            return { output: { taskId: input.taskId, inputIds: input.parts.map(p => p.id), facts: 'HEAD and TAIL; factual notes covering all supplied parts.' }, directory: directory, usage: [], events: [] };
        };
        const item = parsePodcastFeed(rss, context, 'Show')[0];
        f.store.db.prepare('INSERT INTO podcast_transcripts VALUES (?,?,?,?,?,?)').run('podcast', item.id, body, hash(body), 'https://example.test/transcript', at);
        item.metadata = { ...item.metadata, transcriptHash: hash(body) };
        let ready = false;
        for (let i = 0; i < 30; i++) {
            const step = await transcriptStep(item, f.store, agentRuntime(f.config), true, undefined, false, generator);
            if (step.ready) {
                ready = true;
                assert.match(step.item.text, /complete transcript/);
                break;
            }
        }
        assert.ok(ready);
        assert.ok(calls > 2);
        assert.equal(supplied.filter(text => text.includes('Speech with')).join(''), body);
        const before = calls;
        assert.ok((await transcriptStep(item, f.store, agentRuntime(f.config), false)).ready);
        assert.equal(calls, before);
        const changed = body + ' New ending';
        f.store.db.prepare('UPDATE podcast_transcripts SET body=?,hash=?').run(changed, hash(changed));
        assert.equal((await transcriptStep({ ...item, metadata: { ...item.metadata, transcriptHash: hash(changed) } }, f.store, agentRuntime(f.config), false)).ready, false);
    }
    finally {
        await f.cleanup();
    }
});
test('fixed task recovery and global quota do not pay again for a saved artifact, and acceptance cleans the workspace', async () => {
    const f = await fixture();
    try {
        const input = { taskId: 'one', parts: [{ id: 'part', text: 'Evidence' }], maxChars: 1500 };
        const generator = async (_a, _k, _i, _r, directory) => ({ output: { taskId: 'one', inputIds: ['part'], facts: 'Evidence' }, directory: directory, usage: [], events: [] });
        f.store.db.exec("CREATE TRIGGER fail_task_accept BEFORE UPDATE ON feed_tasks WHEN NEW.state='accepted' BEGIN SELECT RAISE(FAIL,'crash before accept'); END;");
        await assert.rejects(fixedTask(f.store, agentRuntime(f.config), 'transcript', input, { generator }), /crash before accept/);
        f.store.db.exec('DROP TRIGGER fail_task_accept');
        const key = await taskKey(agentRuntime(f.config), 'transcript', input);
        const pendingWorkspace = f.store.db.prepare('SELECT workspace FROM feed_tasks WHERE key=?').get(key).workspace;
        assert.ok((await stat(join(pendingWorkspace, 'result.json'))).isFile());
        const recovered = await fixedTask(f.store, { ...agentRuntime(f.config), maxDailyCalls: 1 }, 'transcript', input, { generator: async () => { throw new Error('must not call'); } });
        assert.equal(recovered.state, 'accepted');
        assert.equal(recovered.performed, false);
        await assert.rejects(stat(pendingWorkspace), { code: 'ENOENT' });
        const before = f.store.db.prepare('SELECT total_changes() n').get();
        await fixedTask(f.store, agentRuntime(f.config), 'transcript', input, { generator });
        assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(), before, 'an accepted cache hit must not rewrite the task');
        const deferred = await fixedTask(f.store, { ...agentRuntime(f.config), maxDailyCalls: 1 }, 'transcript', { ...input, taskId: 'two' }, { generator });
        assert.equal(deferred.state, 'deferred');
        assert.equal(f.store.db.prepare('SELECT count(*) n FROM agent_calls').get().n, 1);
    }
    finally {
        await f.cleanup();
    }
});
test('corrupt accepted task output recovers a valid uncommitted workspace artifact before quota or attempts', async () => {
    const f = await fixture();
    try {
        const input = { taskId: 'recovery', parts: [{ id: 'part', text: 'Evidence' }], maxChars: 1500 };
        const output = { taskId: input.taskId, inputIds: ['part'], facts: 'Evidence' };
        f.store.db.exec("CREATE TRIGGER fail_task_accept BEFORE UPDATE ON feed_tasks WHEN NEW.state='accepted' BEGIN SELECT RAISE(FAIL,'crash before accept'); END;");
        await assert.rejects(fixedTask(f.store, agentRuntime(f.config), 'transcript', input, { generator: async (_a, _k, _i, _r, directory) => ({ output, directory: directory, usage: [], events: [] }) }), /crash before accept/);
        f.store.db.exec('DROP TRIGGER fail_task_accept');
        const key = await taskKey(agentRuntime(f.config), 'transcript', input);
        const savedRow = f.store.db.prepare('SELECT workspace FROM feed_tasks WHERE key=?').get(key);
        const savedAttempt = f.store.db.prepare('SELECT id FROM hgcn_attempts WHERE task=?').get(key);
        const savedResult = await readFile(join(savedRow.workspace, 'result.json'));
        const savedAttemptJson = await readFile(join(savedRow.workspace, 'attempt.json'));
        const savedMarker = await readFile(join(savedRow.workspace, '.hgcn-workspace.json'));
        f.config.agent.maxDailyCalls = 1;
        for (const broken of ['{broken', JSON.stringify({ ...output, inputIds: ['wrong'] })]) {
            await mkdir(savedRow.workspace, { recursive: true });
            await writeFile(join(savedRow.workspace, 'result.json'), savedResult);
            await writeFile(join(savedRow.workspace, 'attempt.json'), savedAttemptJson);
            await writeFile(join(savedRow.workspace, '.hgcn-workspace.json'), savedMarker);
            f.store.db.prepare("UPDATE hgcn_attempts SET workspace=? WHERE id=?").run(savedRow.workspace, savedAttempt.id);
            f.store.db.prepare("UPDATE feed_tasks SET output=?,workspace=?,attempts=5 WHERE key=?").run(broken, savedRow.workspace, key);
            const recovered = await fixedTask(f.store, agentRuntime(f.config), 'transcript', input, { generator: async () => { throw new Error('Saved artifact must recover without a model call'); } });
            assert.deepEqual(recovered.output, output);
            assert.equal(recovered.performed, false);
            assert.deepEqual(f.store.db.prepare('SELECT state,attempts,error,workspace FROM feed_tasks WHERE key=?').get(key), { state: 'accepted', attempts: 5, error: null, workspace: '' });
            await assert.rejects(stat(savedRow.workspace), { code: 'ENOENT' });
        }
        assert.equal(f.store.db.prepare('SELECT count(*) n FROM agent_calls').get().n, 1);
    }
    finally {
        await f.cleanup();
    }
});
test('rejected task caches defer under quota and regenerate within the paid attempt limit', async () => {
    const f = await fixture();
    try {
        const input = { taskId: 'regenerate', parts: [{ id: 'part', text: 'Evidence' }], maxChars: 1500 };
        let calls = 0;
        const generator = async (_a, _k, _i, _r, directory) => {
            calls++;
            return { output: { taskId: input.taskId, inputIds: ['part'], facts: 'Evidence' }, directory: directory, usage: [], events: [] };
        };
        const task = await fixedTask(f.store, agentRuntime(f.config), 'transcript', input, { generator });
        f.store.db.prepare('UPDATE feed_tasks SET output=? WHERE key=?').run('{broken', task.key);
        f.config.agent.maxDailyCalls = 1;
        const deferred = await fixedTask(f.store, agentRuntime(f.config), 'transcript', input, { generator });
        assert.equal(deferred.state, 'deferred');
        assert.equal(calls, 1);
        assert.deepEqual(f.store.db.prepare('SELECT output,state,attempts FROM feed_tasks WHERE key=?').get(task.key), { output: null, state: 'pending', attempts: 1 });
        f.config.agent.maxDailyCalls = 2;
        assert.equal((await fixedTask(f.store, agentRuntime(f.config), 'transcript', input, { generator })).state, 'accepted');
        assert.equal(calls, 2);
        f.store.db.prepare("UPDATE feed_tasks SET output=?,attempts=5,state='accepted' WHERE key=?").run('{broken', task.key);
        f.config.agent.maxDailyCalls = 3;
        assert.equal((await fixedTask(f.store, agentRuntime(f.config), 'transcript', input, { generator })).state, 'failed');
        assert.equal(calls, 2);
        assert.equal((await fixedTask(f.store, agentRuntime(f.config), 'transcript', input, { generator, retryFailed: true })).state, 'accepted');
        assert.equal(calls, 3);
    }
    finally {
        await f.cleanup();
    }
});
test('transcript planning treats rejected accepted nodes as misses and execution repairs them', async () => {
    const f = await fixture();
    try {
        const body = 'Complete spoken evidence', item = parsePodcastFeed(rss, context, 'Show')[0];
        item.metadata = { ...item.metadata, transcriptHash: hash(body) };
        f.store.db.prepare('INSERT INTO podcast_transcripts VALUES (?,?,?,?,?,?)').run('podcast', item.id, body, hash(body), item.url, at);
        let calls = 0;
        const generator = async (_a, _k, value, _r, directory) => {
            const input = value;
            calls++;
            return { output: { taskId: input.taskId, inputIds: input.parts.map(p => p.id), facts: body }, directory: directory, usage: [], events: [] };
        };
        await transcriptStep(item, f.store, agentRuntime(f.config), true, undefined, false, generator);
        const row = f.store.db.prepare('SELECT key,workspace,output FROM feed_tasks').get();
        assert.equal(row.workspace, '');
        f.store.db.prepare('UPDATE feed_tasks SET output=? WHERE key=?').run(JSON.stringify({ ...JSON.parse(row.output), inputIds: ['wrong'] }), row.key);
        const planned = await transcriptStep(item, f.store, agentRuntime(f.config), false);
        assert.equal(planned.ready, false);
        assert.equal(calls, 1);
        assert.equal((await transcriptStep(item, f.store, agentRuntime(f.config), true, undefined, false, generator)).performed, true);
        assert.equal((await transcriptStep(item, f.store, agentRuntime(f.config), false)).ready, true);
        assert.equal(calls, 2);
    }
    finally {
        await f.cleanup();
    }
});
test('relate CLI preserves cached verdicts and publishes the recommendation manifest without another model call', async () => {
    const f = await fixture();
    try {
        // The CLI may probe defaults, but quota and the offline peer prevent model calls.
        f.config.agent.maxDailyCalls = 1;
        f.config.agent.command = resolve('tests/support/fixtures/acp-peer.mjs');
        const agent = await resolveAgent(agentRuntime(f.config));
        const now = new Date().toISOString(), evidence = 'Atlas released Model One with open weights.';
        await mkdir(f.config.feed.directory);
        for (const name of ['a', 'b']) {
            const markdown = `---\npublish: true\ncontent_type: post\ntitle: Atlas release ${name}\ndate: ${now}\nsource_url: https://example.test/${name}\n---\n${evidence}\n`;
            await writeFile(join(f.config.feed.directory, name + '.md'), markdown);
            f.store.db.prepare('INSERT OR REPLACE INTO feed_archive_files VALUES (?,?)').run(name + '.md', markdown);
        }
        await snapshotPublications(f.config, f.store);
        const seeded = await relate({ ...f.config, agent }, f.store, { at: now, generator: async (_a, _k, value, _r, directory) => {
                const input = value;
                return { output: { pairs: input.pairs.map(pair => ({ id: pair.id, verdict: 'same-event', reason: 'Same release', evidence: [evidence, evidence] })) }, directory: directory, usage: [], events: [] };
            } });
        assert.equal(seeded.judged, 1);
        const configPath = join(f.root, 'config.json');
        await writeFile(configPath, JSON.stringify(configuration(f.config)));
        const output = await promisify(execFile)(process.execPath, ['--import', 'tsx', resolve('src/cli.ts'), 'relate', '--config', configPath], { timeout: 90_000, windowsHide: true });
        assert.match(output.stdout, /"judged":0/);
        const manifest = JSON.parse(await readFile(join(f.config.feed.directory, '_recommendations.json'), 'utf8'));
        assert.equal(manifest.items['a.md'][0].path, 'b.md');
        assert.equal(manifest.items['b.md'][0].path, 'a.md');
        assert.equal(f.store.db.prepare('SELECT count(*) n FROM agent_calls').get().n, 1);
    }
    finally {
        await f.cleanup();
    }
});
test('cancelled fixed tasks preserve call accounting and resume immediately without failure backoff', async () => {
    const f = await fixture();
    try {
        const input = { taskId: 'cancelled', parts: [{ id: 'part', text: 'Evidence' }], maxChars: 1500 };
        const cancellation = new AbortController();
        await assert.rejects(fixedTask(f.store, agentRuntime(f.config), 'transcript', input, { signal: cancellation.signal, generator: async (_a, _k, _i, _r, directory) => {
                cancellation.abort();
                return { output: { taskId: input.taskId, inputIds: ['part'], facts: 'Evidence' }, directory: directory, usage: [], events: [] };
            } }), { name: 'AbortError' });
        const row = f.store.db.prepare('SELECT attempts,next_at,error FROM feed_tasks').get();
        assert.equal(row.attempts, 1);
        assert.equal(row.next_at, '');
        assert.equal(row.error, null);
        let calls = 0;
        const recovered = await fixedTask(f.store, agentRuntime(f.config), 'transcript', input, { generator: async (_a, _k, _i, _r, directory) => {
                calls++;
                return { output: { taskId: input.taskId, inputIds: ['part'], facts: 'Evidence' }, directory: directory, usage: [], events: [] };
            } });
        assert.equal(recovered.state, 'accepted');
        assert.equal(calls, 0);
        assert.equal(f.store.db.prepare('SELECT count(*) n FROM agent_calls').get().n, 1);
    }
    finally {
        await f.cleanup();
    }
});
test('fixed tasks propagate lease takeover before acceptance or retry mutation', async () => {
    for (const transportFailure of [false, true]) {
        const f = await fixture();
        try {
            const input = { taskId: 'lease', parts: [{ id: 'part', text: 'Evidence' }], maxChars: 1500 };
            f.store.acquireLease('runner');
            await assert.rejects(fixedTask(f.store, agentRuntime(f.config), 'transcript', input, { generator: async (_a, _k, _i, _r, directory) => {
                    f.store.db.prepare("UPDATE job_lease SET owner='replacement'").run();
                    if (transportFailure)
                        throw new Error('Transport interrupted during takeover');
                    return { output: { taskId: input.taskId, inputIds: ['part'], facts: 'Evidence' }, directory: directory, usage: [], events: [] };
                } }), /Lost database job lease/);
            const row = f.store.db.prepare('SELECT attempts,next_at,error,output FROM feed_tasks').get();
            assert.deepEqual(row, { attempts: 1, next_at: '', error: null, output: null });
            assert.equal(f.store.db.prepare('SELECT count(*) n FROM agent_calls').get().n, 1);
        }
        finally {
            await f.cleanup();
        }
    }
});
test('relation recall discards incidental bigrams and retains specific release followups', () => {
    const post = (path, text) => ({ path, title: text, text, url: '', date: Date.parse(at), hash: hash(text) });
    assert.equal(candidatePairs([post('a.md', '甲乙丙丁戊己'), post('b.md', '甲乙庚辛壬癸')]).length, 0);
    const distinct = (start) => Array.from({ length: 500 }, (_, i) => String.fromCharCode(start + i)).join('');
    assert.equal(candidatePairs([post('a.md', '甲乙丙丁' + distinct(0x3400)), post('b.md', '甲乙丙丁' + distinct(0x5000))]).length, 0);
    const launch = post('launch.md', 'Atlas Model One launches with a new inference engine');
    const followup = post('followup.md', 'Atlas Model One inference engine benchmark results');
    assert.equal(candidatePairs([launch, followup]).length, 1);
});
test('mutual top-three is deterministic and caps both inbound and outbound degrees', () => {
    const posts = Array.from({ length: 20 }, (_, i) => ({ path: `p${i}.md`, title: 'Atlas Model One release', text: 'Atlas Model One release with open weights.', date: Date.parse(at) - i, url: 'https://example.test/' + i, hash: hash(i) }));
    const pairs = candidatePairs(posts), degrees = new Map();
    for (const pair of pairs)
        for (const post of [pair.left, pair.right])
            degrees.set(post.path, (degrees.get(post.path) ?? 0) + 1);
    assert.ok([...degrees.values()].every(n => n <= 3));
    assert.ok(pairs.length <= posts.length * 1.5);
    assert.deepEqual(candidatePairs(posts.toReversed()), pairs);
});
test('an unsatisfiable derived transcript note budget fails before model work', async () => {
    const f = await fixture();
    try {
        const body = 'Complete evidence', item = parsePodcastFeed(rss, context, 'Show')[0];
        item.metadata = { ...item.metadata, transcriptHash: hash(body) };
        f.store.db.prepare('INSERT INTO podcast_transcripts VALUES (?,?,?,?,?,?)').run('podcast', item.id, body, hash(body), 'https://example.test/transcript', at);
        await assert.rejects(transcriptStep(item, f.store, { ...agentRuntime(f.config), maxItemChars: 50 }, true), /prefix leaves no room/);
        assert.equal(f.store.db.prepare('SELECT count(*) n FROM agent_calls').get().n, 0);
    }
    finally {
        await f.cleanup();
    }
});
test('relations use the public archive, require paired evidence and expire on both ends', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(at) });
    const f = await fixture();
    try {
        await mkdir(f.config.feed.directory, { recursive: true });
        const article = (title, date, publish = true) => `---\npublish: ${publish}\ncontent_type: post\ntitle: ${title}\ndate: ${date}\nsource_url: https://example.test/${title}\n---\nAtlas released Model One. This article examines that specific release.`;
        await writeFile(join(f.config.feed.directory, 'a.md'), article('Atlas-launch', '2026-10-15T10:00:00Z'));
        await writeFile(join(f.config.feed.directory, 'b.md'), article('Atlas-review', '2026-10-13T13:00:00Z'));
        await writeFile(join(f.config.feed.directory, 'old.md'), article('Old', '2026-10-12T12:00:00Z'));
        await writeFile(join(f.config.feed.directory, 'private.md'), article('Private', at, false));
        const posts = await publications(f.config.feed.directory, at);
        assert.equal(posts.length, 2);
        assert.equal(candidatePairs(posts).length, 1);
        let calls = 0;
        const generator = async (_a, _k, value, _r, directory) => {
            calls++;
            const input = value;
            return { output: { pairs: input.pairs.map(p => ({ id: p.id, verdict: 'direct-followup', reason: 'Review of the specific release', evidence: ['Atlas released Model One.', 'Atlas released Model One.'] })) }, directory: directory, usage: [], events: [] };
        };
        await snapshotPublications(f.config, f.store);
        assert.equal((await relate(f.config, f.store, { at, generator })).judged, 1);
        const manifest = await recommendationManifest(f.config.feed.directory, f.store, at);
        assert.equal(manifest.items['a.md']?.[0]?.path, 'b.md');
        assert.equal(manifest.items['a.md']?.[0]?.expires_at, '2026-10-16T13:00:00.000Z');
        const revision = relationRevision(f.store);
        f.store.db.exec("UPDATE feed_relation_pairs SET output=json_set(output,'$.reason','A revised private explanation')");
        assert.equal(relationRevision(f.store), revision, 'private prose does not change published cards');
        f.store.db.exec("UPDATE feed_relation_pairs SET output=json_set(output,'$.verdict','unrelated')");
        assert.notEqual(relationRevision(f.store), revision);
        assert.deepEqual((await recommendationManifest(posts, f.store, at)).items, {});
        f.store.db.exec("UPDATE feed_relation_pairs SET output=json_set(output,'$.verdict','direct-followup')");
        assert.deepEqual(await recommendationManifest(posts, f.store, at), manifest);
        // Existing private archive bytes participate alongside newly rendered posts.
        for (const path of ['a.md', 'b.md', 'old.md', 'private.md'])
            f.store.db.prepare('INSERT OR REPLACE INTO feed_archive_files VALUES (?,?)').run(path, await readFile(join(f.config.feed.directory, path)));
        f.store.db.prepare('INSERT OR REPLACE INTO feed_archive_files VALUES (?,?)').run('_drafts/hidden.md', article('Hidden', at));
        await writeSite(f.config, f.store);
        assert.deepEqual(JSON.parse(await readFile(join(f.config.feed.directory, '_recommendations.json'), 'utf8')), manifest);
        assert.deepEqual(await recommendationManifest(f.config.feed.directory, f.store, at), manifest);
        await snapshotPublications(f.config, f.store);
        await relate(f.config, f.store, { at, generator });
        assert.equal(calls, 1);
        const currentRevision = relationRevision(f.store);
        t.mock.timers.tick(72 * 3600_000);
        assert.equal(relationRevision(f.store), currentRevision, 'time alone must not invalidate the rendered tree');
        assert.equal(await writeSite(f.config, f.store), false, 'expired cards are hidden by the client without a new publication');
        f.store.db.exec("UPDATE feed_relation_pairs SET output=json_set(output,'$.verdict','unrelated')");
        assert.equal(await writeSite(f.config, f.store), false, 'a changed verdict updates the manifest without invalidating pages');
        assert.deepEqual((await recommendationManifest(f.config.feed.directory, f.store, '2026-10-16T13:00:00.000Z')).items, {});
        await writeFile(join(f.config.feed.directory, 'b.md'), article('Unrelated', '2026-10-13T13:00:00Z'));
        assert.deepEqual((await recommendationManifest(f.config.feed.directory, f.store, at)).items, {});
        assert.throws(() => validateTask('relations', { pairs: [{ id: 'one', verdict: 'same-event', reason: 'claim', evidence: ['invented', 'invented'] }] }, { articles: [{ id: 'a', text: 'left' }, { id: 'b', text: 'right' }], pairs: [{ id: 'one', left: 'a', right: 'b' }] }));
    }
    finally {
        await f.cleanup();
    }
});
test('a limited relation budget reaches strong coverage before newer weak matches', async () => {
    const f = await fixture();
    try {
        f.config.agent.maxBatchItems = 1;
        f.config.agent.maxDailyCalls = 1;
        await mkdir(f.config.feed.directory, { recursive: true });
        const article = (title, date, body) => `---\npublish: true\ncontent_type: post\ntitle: ${title}\ndate: ${date}\n---\n${body}`;
        const evidence = 'Atlas released Model One with open weights.';
        await writeFile(join(f.config.feed.directory, 'a.md'), article('Atlas launch', '2026-10-15T09:00:00Z', evidence));
        await writeFile(join(f.config.feed.directory, 'b.md'), article('Atlas launch review', '2026-10-15T10:00:00Z', evidence));
        await writeFile(join(f.config.feed.directory, 'new.md'), article('Atlas reference', '2026-10-15T11:00:00Z', evidence + ' Documentation API examples cover deployment.'));
        const generator = async (_a, _k, value, _r, directory) => {
            const input = value;
            assert.ok(input.articles.every(article => article.text.includes(evidence)));
            return { output: { pairs: input.pairs.map(p => ({ id: p.id, verdict: 'direct-followup', reason: 'Review of this release', evidence: [evidence, evidence] })) }, directory: directory, usage: [], events: [] };
        };
        await snapshotPublications(f.config, f.store);
        const result = await relate(f.config, f.store, { at, generator });
        assert.equal(result.judged, 1);
        assert.equal(result.deferred, true);
        assert.equal((await recommendationManifest(f.config.feed.directory, f.store, at)).items['a.md']?.[0]?.path, 'b.md');
    }
    finally {
        await f.cleanup();
    }
});
test('disabled relations skip discovery, routing and writes even with eligible articles', async () => {
    const f = await fixture();
    try {
        await mkdir(f.config.feed.directory);
        for (const name of ['a', 'b'])
            await writeFile(join(f.config.feed.directory, name + '.md'), `---\npublish: true\ncontent_type: post\ntitle: Atlas release\ndate: ${at}\n---\nAtlas released Model One.`);
        await snapshotPublications(f.config, f.store);
        const before = f.store.totalChanges();
        f.store.projections.acceptedPage = () => { throw new Error('Discovery must be skipped'); };
        const disabled = { ...f.config, relations: { enabled: false } };
        assert.deepEqual(await relate(disabled, f.store, { at, modelRoute: async () => { throw new Error('No route'); }, resolveAgent: async () => { throw new Error('No probe'); }, generator: async () => { throw new Error('No call'); } }), { candidates: 0, judged: 0, pending: 0, deferred: false, skipped: 'disabled' });
        assert.equal(f.store.totalChanges(), before);
    }
    finally {
        await f.cleanup();
    }
});
//# sourceMappingURL=podcasts-relations.test.js.map
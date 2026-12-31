import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { relate } from '../../src/content/index.js';
import { testContext } from '../support/context.js';
import { TestDatabase as Store } from '../support/database.js';
import { snapshotPublications } from '../support/fixtures/core-publications.js';
test('unchanged metadata does not write', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-schema-'));
    const path = join(root, 'data.sqlite'), writer = new Store(path);
    try {
        writer.setMeta('policy', 'same');
        const before = writer.db.prepare('SELECT total_changes() n').get();
        writer.setMeta('policy', 'same');
        assert.deepEqual(writer.db.prepare('SELECT total_changes() n').get(), before);
        writer.setMeta('policy', 'changed');
        assert.equal(writer.meta('policy'), 'changed');
    }
    finally {
        writer.close();
        await rm(root, { recursive: true, force: true });
    }
});
test('a current store opens beside an active writer after initialization', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-reader-'));
    const path = join(root, 'data.sqlite'), writer = new Store(path);
    try {
        writer.db.exec('BEGIN IMMEDIATE');
        let reader;
        try {
            reader = new Store(path);
            assert.equal(reader.meta('content_version'), '0');
        }
        finally {
            reader?.close();
            writer.db.exec('ROLLBACK');
        }
    }
    finally {
        writer.close();
        await rm(root, { recursive: true, force: true });
    }
});
test('flat v4 schema initializes atomically and failed constructors close their handles', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-upgrade-')), path = join(root, 'data.sqlite');
    try {
        const store = new Store(path);
        assert.equal(store.db.pragma('user_version', { simple: true }), 4);
        assert.deepEqual(store.db.prepare('SELECT * FROM feed_relation_pairs').all(), []);
        store.close();
        t.mock.method(Store.prototype, 'initialize', () => { throw new Error('Injected schema failure'); });
        assert.throws(() => new Store(path), /Injected schema failure/);
        // Windows refuses this removal if the failed constructor leaked its handle.
        await rm(root, { recursive: true, force: true });
    }
    finally {
        t.mock.restoreAll();
        await rm(root, { recursive: true, force: true });
    }
});
test('simultaneous expired-lease contenders yield one owner and an explicit lease rejection', { timeout: 20_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-contenders-')), path = join(root, 'data.sqlite');
    const seed = new Store(path);
    seed.db.prepare("INSERT INTO job_lease VALUES (1,'expired','1970-01-01T00:00:00.000Z')").run();
    seed.close();
    const script = join(root, 'contender.mjs'), barrier = join(root, 'read-complete');
    await writeFile(script, `import { TestDatabase as Store } from ${JSON.stringify(pathToFileURL(resolve('tests/support/database.ts')).href)};
import { existsSync } from 'node:fs';
const store = new Store(process.argv[2]), owner = process.argv[3], wait = new Int32Array(new SharedArrayBuffer(4));
// Hold any read-before-write implementation until both snapshots exist, making
// the former WAL upgrade race deterministic rather than relying on timing.
const prepare = store.db.prepare.bind(store.db);
store.db.prepare = sql => {
 const statement = prepare(sql);
 if (/^SELECT owner,expires FROM job_lease/.test(sql)) {
  const get = statement.get.bind(statement);
  statement.get = (...args) => {
   const value = get(...args); process.send({ snapshot: true });
   const deadline = Date.now() + 10000;
   while (!existsSync(process.argv[4]) && Date.now() < deadline) Atomics.wait(wait, 0, 0, 10);
   return value;
  };
 }
 return statement;
};
process.on('message', () => {
 let result;
 try { store.acquireLease(owner); result = { acquired: owner }; }
 catch (error) { result = { error: error.message, code: error.code }; }
 finally { store.close(); }
 process.send(result, () => process.disconnect());
});
process.send({ ready: true });
`);
    const children = [1, 2].map(id => spawn(process.execPath, ['--import', 'tsx', script, path, String(id), barrier], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }));
    try {
        let ready = 0, snapshots = 0;
        const results = await Promise.all(children.map(child => new Promise((done, reject) => {
            let outcome, stderr = '';
            child.stderr?.on('data', data => { stderr += String(data); });
            child.on('error', reject);
            child.on('message', value => {
                const message = value;
                if (message.ready && ++ready === children.length)
                    children.forEach(process => process.send('acquire'));
                else if (message.snapshot && ++snapshots === children.length)
                    writeFileSync(barrier, 'ready');
                else if (message.acquired || message.error)
                    outcome = message;
            });
            child.on('close', code => { if (code === 0 && outcome)
                done(outcome);
            else
                reject(new Error(stderr || 'Contender exited without an outcome')); });
        })));
        assert.equal(results.filter(result => result.acquired).length, 1);
        assert.deepEqual(results.filter(result => result.error).map(result => result.error), ['Another Feedgarden job holds the database lease']);
    }
    finally {
        children.forEach(child => child.kill());
        await rm(root, { recursive: true, force: true });
    }
});
test('relations that expire during an earlier model call are no longer pending', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-15T12:00:00Z') });
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-expiry-'));
    const store = new Store(join(root, 'data.sqlite'));
    try {
        const config = testContext({ relations: { enabled: true }, version: 3, instanceId: '00000000-0000-4000-8000-000000000001', storage: { dataDir: root }, feed: { directory: join(root, 'content') }, agent: { model: 'deepseek/deepseek-flash', maxBatchItems: 1 }, sources: [{ id: 'one', name: 'One', intervalHours: 1, streams: [{ id: 'main', routes: [{ id: 'feed', kind: 'feed' }] }] }] });
        await mkdir(config.feed.directory);
        for (const name of ['a', 'b', 'c'])
            await writeFile(join(config.feed.directory, name + '.md'), `---\npublish: true\ncontent_type: post\ntitle: Atlas release ${name}\ndate: 2026-10-12T12:01:00Z\n---\nAtlas released Model One.`);
        let calls = 0;
        await snapshotPublications(config, store);
        const result = await relate(config, store, { generator: async (_a, _k, value, _r, directory) => {
                calls++;
                t.mock.timers.tick(120_000);
                const input = value;
                return { output: { pairs: input.pairs.map(pair => ({ id: pair.id, verdict: 'same-event', reason: 'Same release', evidence: ['Atlas released Model One.', 'Atlas released Model One.'] })) }, directory: directory, usage: [], events: [] };
            } });
        assert.equal(calls, 1);
        assert.equal(result.candidates, 3);
        assert.equal(result.judged, 1);
        assert.equal(result.pending, 0);
        assert.equal(result.deferred, false);
    }
    finally {
        store.close();
        await rm(root, { recursive: true, force: true });
    }
});
//# sourceMappingURL=review-regressions.test.js.map
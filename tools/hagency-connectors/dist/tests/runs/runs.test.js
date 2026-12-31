import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { setup } from '../../src/app/index.js';
import { loadInstance } from '../../src/instance/index.js';
import { cancel, createRun, executeRun, status } from '../../src/runs/index.js';
import { openTestInstance as openInstance } from '../support/database.js';
import { acknowledgeWorker } from '../../src/storage/worker.js';
const done = async () => ({ state: 'completed', result: { ok: true }, issues: [] });
async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'fdg-runs-'));
    await setup({ workspace: root });
    const { config } = loadInstance({ workspace: root });
    return { root, config, cleanup: () => rm(root, { recursive: true, force: true }) };
}
test('runs retain their frozen scope, reject config drift and superseded processing, and respect queued cancellation', async () => {
    const f = await fixture();
    try {
        const first = await createRun(f.config, { source: 'hackernews' }, ['process']);
        const deferred = async (_config, ctx) => {
            ctx.saveCheckpoint('accepted', { complete: true, value: 7 });
            return { state: 'deferred', result: { pending: 1 }, issues: [] };
        };
        assert.equal((await executeRun(f.config, first.id, first.token, deferred)).state, 'deferred');
        const before = (await status(f.config, first.id)).runs[0].scope;
        assert.equal((await executeRun({ ...f.config, observedDays: 8 }, first.id, undefined, done, true)).issues[0].code, 'CONFIG_CHANGED');
        assert.deepEqual((await status(f.config, first.id)).runs[0].scope, before);
        const second = await createRun(f.config, { source: 'hackernews' }, ['process']);
        assert.equal((await executeRun(f.config, second.id, second.token, done)).state, 'completed');
        assert.equal((await executeRun(f.config, first.id, undefined, done, true)).issues[0].code, 'RUN_SUPERSEDED');
        const third = await createRun(f.config, {}, ['collect']);
        await cancel(f.config, third.id);
        assert.equal((await executeRun(f.config, third.id, third.token, async (_c, ctx) => {
            ctx.signal.throwIfAborted();
            return done(_c, ctx);
        })).state, 'interrupted');
        assert.equal((await status(f.config, third.id)).runs[0].runExitCode, 130);
    }
    finally {
        await f.cleanup();
    }
});
test('read-only status coexists with an active runner and detects a confirmed dead worker without mutation', async () => {
    const f = await fixture();
    try {
        const run = await createRun(f.config, {}, ['collect']), store = openInstance(f.config);
        store
            .statement("UPDATE hgcn_runs SET state='running',pid=NULL,heartbeat='2000-01-01T00:00:00Z' WHERE id=?")
            .run(run.id);
        store.close();
        const reported = (await status(f.config, run.id)).runs[0];
        assert.equal(reported.state, 'interrupted');
        const reader = openInstance(f.config, true);
        try {
            assert.equal(reader.statement('SELECT state FROM hgcn_runs WHERE id=?').get(run.id).state, 'running');
        }
        finally {
            reader.close();
        }
    }
    finally {
        await f.cleanup();
    }
});
test('a detached resume handshake exposes the new attempt before its worker claims the run', async () => {
    const f = await fixture();
    try {
        const run = await createRun(f.config, {}, ['relate']);
        await executeRun(f.config, run.id, run.token, async (_config, ctx) => {
            ctx.saveCheckpoint('free-models', { complete: true, revision: 'previous-day' });
            return { state: 'deferred', result: { retryAt: 'previous deadline' }, issues: [] };
        });
        const identity = { ...run, instanceId: f.config.instanceId, pid: process.pid, resume: true };
        acknowledgeWorker(f.config.paths.database, identity, () => true);
        const queued = (await status(f.config, run.id)).runs[0];
        assert.equal(queued.state, 'queued');
        assert.equal(queued.result, null);
        assert.equal(queued.runExitCode, null);
        assert.equal(queued.checkpoint['free-models'].revision, 'previous-day');
        assert.throws(() => acknowledgeWorker(f.config.paths.database, { ...identity, pid: process.pid + 1 }, () => true), /live worker/);
        assert.equal((await executeRun(f.config, run.id, undefined, done, true)).state, 'completed');
        acknowledgeWorker(f.config.paths.database, identity, () => true);
        assert.equal((await status(f.config, run.id)).runs[0].state, 'completed');
    }
    finally {
        await f.cleanup();
    }
});
for (const fault of ['lease', 'lock'])
    test(`${fault} loss aborts active work, records interruption and releases ownership`, async (t) => {
        const f = await fixture();
        const timeout = globalThis.setTimeout;
        if (fault === 'lock')
            t.mock.method(globalThis, 'setTimeout', ((fn, ms, ...args) => timeout(fn, ms === 10000 ? 20 : ms, ...args)));
        try {
            const run = await createRun(f.config, {}, ['collect']);
            let cancelled = false;
            const outcome = await executeRun(f.config, run.id, run.token, async (_config, ctx) => {
                const stopped = new Promise(resolve => ctx.signal.addEventListener('abort', () => { cancelled = true; resolve(); }, { once: true }));
                if (fault === 'lease')
                    ctx.store.renewLease = () => { throw new Error('Injected lease renewal failure'); };
                else
                    await rm(f.config.paths.runner + '.lock', { recursive: true });
                await stopped;
                ctx.saveCheckpoint('should-not-commit', {});
                throw new Error('Cancellation must reject checkpoint writes');
            });
            assert.equal(cancelled, true);
            assert.equal(outcome.state, 'interrupted');
            assert.match(JSON.stringify(outcome.issues), fault === 'lease' ? /Injected lease renewal failure/ : /ENOENT|compromised|Unable to update/i);
            const reader = openInstance(f.config, true);
            try {
                assert.deepEqual(reader.statement('SELECT * FROM job_lease').all(), []);
                assert.equal(reader.runs.find(run.id)?.checkpoint, '{}');
            }
            finally {
                reader.close();
            }
            assert.equal((await status(f.config, run.id)).runs[0].runExitCode, 130);
            await assert.rejects(stat(f.config.paths.runner + '.lock'), { code: 'ENOENT' });
        }
        finally {
            await f.cleanup();
        }
    });
test('detached package worker completes after its launcher exits and returns a stable usable status action', async () => {
    const f = await fixture();
    try {
        const file = join(f.root, 'connectors.jsonc'), raw = JSON.parse(await readFile(file, 'utf8'));
        raw.sources = [];
        await writeFile(file, JSON.stringify(raw));
        const child = await promisify(execFile)(process.execPath, [resolve('dist/src/cli.js'), '--workspace', f.root, 'process', '--detach'], { timeout: 180000, windowsHide: true });
        const envelope = JSON.parse(child.stdout);
        assert.equal(envelope.issues.length, 0);
        assert.ok(envelope.runId);
        assert.match(child.stderr, /runId:/);
        const next = envelope.nextActions[0];
        assert.equal(resolve(next.argv[0]), resolve('dist/src/cli.js'));
        assert.equal(existsSync(join(f.config.paths.dataDir, 'runtime')), false);
        const checked = JSON.parse((await promisify(execFile)(next.executable, [...next.argv, '--wait-seconds', '20'], {
            timeout: 30000,
            windowsHide: true,
        })).stdout);
        assert.equal(checked.result.runs[0].state, 'completed');
        assert.equal(checked.result.runs[0].runExitCode, 0);
        const workerLog = await readFile(checked.result.runs[0].logPath, 'utf8');
        const workerJsonLine = workerLog
            .trim()
            .split('\n')
            .reverse()
            .find((line) => line.startsWith('{'));
        assert.ok(workerJsonLine, 'expected final JSON envelope in worker log');
        const workerEnvelope = JSON.parse(workerJsonLine);
        assert.match(workerEnvelope.nextActions[0].argv[0], /[\\/]cli\.js$/);
    }
    finally {
        await f.cleanup();
    }
});
test('package-bound worker runtime resolves @hagency/* closure and agent tool resources without copying dataDir/runtime', async () => {
    const { saveItems } = await import('../../src/content/index.js');
    const f = await fixture();
    try {
        const file = join(f.root, 'connectors.jsonc');
        const raw = JSON.parse(await readFile(file, 'utf8'));
        raw.sources = [];
        raw.agent = {
            command: resolve('tests/support/fixtures/acp-peer.mjs'),
            model: 'fixture/other',
        };
        await writeFile(file, JSON.stringify(raw));
        const reloaded = loadInstance({ workspace: f.root });
        const now = new Date().toISOString();
        await saveItems(reloaded.config, [
            {
                source: 'web',
                id: 'durable-1',
                stream: 'explicit',
                channel: 'public-http',
                title: 'Durable worker ACP item',
                text: 'Summarized directly from package runtime.',
                url: 'https://example.invalid/durable-1',
                publishedAt: '2000-01-01T00:00:00.000Z',
                observedAt: now,
                basis: 'published',
                metrics: {},
            },
        ]);
        const child = await promisify(execFile)(process.execPath, [resolve('dist/src/cli.js'), '--workspace', f.root, 'process', '--no-free-models', '--detach'], { timeout: 180000, windowsHide: true });
        const envelope = JSON.parse(child.stdout);
        assert.equal(envelope.issues.length, 0);
        const next = envelope.nextActions[0];
        assert.equal(resolve(next.argv[0]), resolve('dist/src/cli.js'));
        assert.equal(existsSync(join(reloaded.config.paths.dataDir, 'runtime')), false);
        const packageRoot = resolve(dirname(next.argv[0]), '../..');
        for (const relPath of [
            'vendor/hagency/PROVENANCE.json',
            'vendor/hagency/harness-core/dist/index.js',
            'vendor/hagency/driver-acp/dist/index.js',
            'dist/src/agent/tools/artifacts.mjs',
            'dist/src/agent/tools/dsh-plugin.mjs',
            'dist/src/agent/tools/mcp-server.mjs',
            'dist/src/agent/tools/opencode-ready.mjs',
            'dist/src/agent/tools/tool-names.mjs',
        ]) {
            assert.ok((await stat(join(packageRoot, relPath))).isFile(), `missing package runtime resource: ${relPath}`);
        }
        const checked = JSON.parse((await promisify(execFile)(next.executable, [...next.argv, '--wait-seconds', '60'], {
            timeout: 90000,
            windowsHide: true,
        })).stdout);
        assert.equal(checked.result.runs[0].state, 'completed', JSON.stringify(checked.result.runs[0]));
        assert.equal(checked.result.runs[0].runExitCode, 0);
        const reader = openInstance(reloaded.config, true);
        try {
            assert.equal(reader.statement('SELECT count(*) n FROM agent_calls').get().n, 1);
            assert.equal(reader.statement('SELECT count(*) n FROM feed_summaries').get().n, 1);
            assert.equal(reader.runs.find(envelope.runId)?.checkpoint, '{}');
            assert.equal(reader.statement('SELECT count(*) n FROM feed_batches').get().n, 0);
        }
        finally {
            reader.close();
        }
        assert.deepEqual(await readdir(reloaded.config.paths.agents).catch(() => []), []);
        assert.equal(existsSync(join(reloaded.config.paths.dataDir, 'exports')), false);
    }
    finally {
        await f.cleanup();
    }
});
//# sourceMappingURL=runs.test.js.map
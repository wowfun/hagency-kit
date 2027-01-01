import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cleanupInstance } from '../../src/app/cleanup.js';
import { execute, setup } from '../../src/app/index.js';
import { serializeResult } from '../../src/app/output.js';
import { ConnectorError, issue } from '../../src/contracts/errors.js';
import type { Item } from '../../src/contracts/items.js';
import { loadInstance } from '../../src/instance/index.js';
import { markArtifact, completeArtifact } from '../../src/platform/retention.js';
import { createRun, executeRun } from '../../src/runs/index.js';
import { runStatus } from '../../src/runs/lifecycle.js';
import { indexItems, listItems } from '../../src/storage/index.js';
import { openTestInstance, TestDatabase } from '../support/database.js';

test('FTS5 search drives from hgcn_search without correlated per-row scans across 20K items', () => {
  const store = new TestDatabase(':memory:');
  try {
    const at = '2026-10-10T00:00:00.000Z';
    store.db.transaction(() => {
      const insertItem = store.db.prepare('INSERT INTO items VALUES(?,?,?,?,?,?,?)');
      const insertSearch = store.db.prepare('INSERT INTO hgcn_search(source,id,body) VALUES(?,?,?)');
      const insertVer = store.db.prepare('INSERT INTO hgcn_search_versions VALUES(?,?,?)');
      for (let i = 0; i < 20_000; i += 1) {
        const id = String(i);
        const isHit = i >= 19_700;
        const text = isHit ? `rareneedlequasar discovery ${i}` : `ordinary item text ${i}`;
        const data = JSON.stringify({
          source: 'hackernews',
          id,
          stream: 'main',
          channel: 'api',
          title: `Title ${i}`,
          text,
          url: `https://example.test/${i}`,
          publishedAt: at,
          observedAt: at,
          basis: 'published',
          metrics: {},
        });
        insertItem.run('hackernews', id, at, at, at, data, 'h' + id);
        insertSearch.run('hackernews', id, `title ${i} ${text}`);
        insertVer.run('hackernews', id, 'nfkc-segmenter-v1:h' + id);
      }
    })();

    const plan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT g.seq,i.source,i.id,i.data,j.state
        FROM hgcn_search f
        JOIN hgcn_ingest g ON g.source=f.source AND g.id=f.id
        JOIN items i ON i.source=g.source AND i.id=g.id
        LEFT JOIN feed_jobs j ON j.source=i.source AND j.id=i.id
        WHERE hgcn_search MATCH ? AND g.seq>? AND g.seq<=?
        ORDER BY g.seq,i.source,i.id LIMIT ?`,
      )
      .all('"rareneedlequasar"', 0, 20_000, 21)
      .map((r: Record<string, unknown>) => String(r.detail))
      .join(' | ');
    assert.match(plan, /VIRTUAL TABLE INDEX/);
    assert.doesNotMatch(plan, /CORRELATED/i);

    indexItems(store);
    const started = performance.now();
    const res = listItems(store, { query: 'rareneedlequasar', limit: 20 });
    const elapsedMs = performance.now() - started;
    assert.equal(res.items.length, 20);
    assert.equal(res.items[0]!.id, '19700');
    assert.ok(res.nextCursor);
    assert.ok(elapsedMs < 500, `Expected FTS5 search <500ms on 20K rows, took ${elapsedMs.toFixed(1)}ms`);
  } finally {
    store.close();
  }
});

test('retention sweeps 16-day-old run logs with their run rows, deletes orphan hgcn_attempts, prunes old backups, and backup includes topics.json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hgcn-retention-hardening-'));
  try {
    await setup({ workspace: root });
    const { config } = loadInstance({ workspace: root });
    const store = openTestInstance(config);
    try {
      const sixteenDaysAgo = new Date(Date.now() - 16 * 86400_000).toISOString();
      const fortyDaysAgo = new Date(Date.now() - 40 * 86400_000).toISOString();

      // 1. Owned 16-day-old terminal run + log file, plus unowned file
      const ownedRunId = randomUUID();
      const unownedId = randomUUID();
      const logsDir = join(config.paths.state, 'runs');
      await mkdir(logsDir, { recursive: true });
      const ownedLog = join(logsDir, ownedRunId + '.log');
      const unownedLog = join(logsDir, unownedId + '.log');
      await writeFile(ownedLog, 'owned log output');
      await writeFile(unownedLog, 'unowned log output');
      await utimes(ownedLog, new Date(sixteenDaysAgo), new Date(sixteenDaysAgo));
      await utimes(unownedLog, new Date(fortyDaysAgo), new Date(fortyDaysAgo));
      store.runs.create(ownedRunId, 'process', '{}', 'cfg', sixteenDaysAgo, 'tok-1');
      store.runs.complete('completed', '{}', 0, sixteenDaysAgo, ownedRunId);

      // 2. Orphaned old hgcn_attempts row
      store.models.recordAttempt('att-old', 'deleted-task', '{"model":"m"}', '', 'hash', 'failed', sixteenDaysAgo);
      store.models.recordAttempt('att-recent', 'deleted-task', '{"model":"m"}', '', 'hash', 'failed', new Date().toISOString());

      // 3. Run real backup command and verify topics.json is backed up and marked for retention
      const backupRun = await createRun(config, {}, ['backup']);
      const backupOutcome = await executeRun(config, backupRun.id, backupRun.token, execute);
      assert.equal(backupOutcome.state, 'completed');
      const latestBackupDir = join(config.paths.backups, 'instance-' + backupRun.id);
      assert.equal(existsSync(join(latestBackupDir, 'connectors.jsonc')), true);
      assert.equal(existsSync(join(latestBackupDir, 'topics.json')), true);

      // Seed 4 additional old completed backups so the oldest (>30d, beyond keep=3) gets pruned
      const oldBackupDirs: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const dir = join(config.paths.backups, `instance-old-${i}`);
        await mkdir(dir, { recursive: true });
        await markArtifact(dir, 'backups', config.instanceId);
        await completeArtifact(dir, true);
        const markerPath = join(dir, '.hgcn-retention.json');
        const marker = JSON.parse(await readFile(markerPath, 'utf8'));
        marker.createdAt = new Date(Date.parse(fortyDaysAgo) + i * 1000).toISOString();
        marker.pid = 0;
        await writeFile(markerPath, JSON.stringify(marker));
        oldBackupDirs.push(dir);
      }

      const cleaned = await cleanupInstance(config, { store });
      assert.equal(cleaned.kind, 'performed');
      assert.equal(existsSync(ownedLog), false, 'swept 16-day-old owned run log must be deleted');
      assert.equal(existsSync(unownedLog), true, 'unowned file in state/runs must remain untouched');
      assert.equal(store.runs.find(ownedRunId), undefined);
      assert.equal(store.db.prepare("SELECT count(*) n FROM hgcn_attempts WHERE id='att-old'").get().n, 0);
      assert.equal(store.db.prepare("SELECT count(*) n FROM hgcn_attempts WHERE id='att-recent'").get().n, 1);
      assert.equal(existsSync(latestBackupDir), true);
      assert.equal(existsSync(oldBackupDirs[0]!), false, 'oldest >30d backup beyond keep=3 must be pruned');
    } finally {
      store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pre-serialization redaction strips secrets with JSON-escaped characters and GITHUB_PAT without redacting PATH', () => {
  const prevPat = process.env.GITHUB_PAT;
  const prevQuoted = process.env.CUSTOM_API_SECRET;
  const samplePath = '/usr/local/bin/hgcn';
  try {
    process.env.GITHUB_PAT = 'ghp_superSecretPatToken12345';
    process.env.CUSTOM_API_SECRET = 'sec"ret\\with\nquote';

    const err = new ConnectorError('UPSTREAM_ERROR', 'Failed with ghp_superSecretPatToken12345', undefined, {
      header: 'Bearer sec"ret\\with\nquote',
      pat: 'ghp_superSecretPatToken12345',
      executablePath: samplePath,
    });
    const problem = issue(err);
    assert.doesNotMatch(problem.message, /ghp_superSecretPatToken12345/);
    assert.doesNotMatch(problem.evidence?.text ?? '', /ghp_superSecretPatToken12345/);
    assert.doesNotMatch(problem.evidence?.text ?? '', /sec\\?"ret/);
    assert.match(problem.evidence?.text ?? '', /\[REDACTED\]/);
    assert.match(problem.evidence?.text ?? '', /\/usr\/local\/bin\/hgcn/);

    const serialized = serializeResult({
      command: 'doctor',
      runId: null,
      state: 'failed',
      result: { raw: 'sec"ret\\with\nquote', path: samplePath },
      issues: [problem],
      nextActions: [],
    });
    assert.doesNotMatch(serialized, /ghp_superSecretPatToken12345/);
    assert.doesNotMatch(serialized, /sec\\?"ret/);
    assert.match(serialized, /\/usr\/local\/bin\/hgcn/);
  } finally {
    if (prevPat === undefined) delete process.env.GITHUB_PAT;
    else process.env.GITHUB_PAT = prevPat;
    if (prevQuoted === undefined) delete process.env.CUSTOM_API_SECRET;
    else process.env.CUSTOM_API_SECRET = prevQuoted;
  }
});

test('stale heartbeat marks running worker as interrupted under PID reuse and unchanged item poll skips UPDATE writes', () => {
  const store = new TestDatabase(':memory:');
  try {
    const staleAt = new Date(Date.now() - 150_000).toISOString();
    store.runs.create('reused-pid-run', 'sync', '{}', 'cfg', staleAt, 'tok');
    // Simulate OS PID reuse by setting pid to the currently alive process.pid with a >120s-stale heartbeat
    store.db
      .prepare("UPDATE hgcn_runs SET state='running', pid=?, heartbeat=? WHERE id=?")
      .run(process.pid, staleAt, 'reused-pid-run');
    const st = runStatus(store, 'reused-pid-run');
    assert.equal(st.state, 'interrupted');
    assert.equal(st.runExitCode, 130);

    const item: Item = {
      source: 'hackernews',
      id: '42',
      stream: 'main',
      channel: 'api',
      title: 'Unchanged Title',
      text: 'Unchanged Body',
      url: 'https://example.test/42',
      publishedAt: '2026-10-10T00:00:00.000Z',
      observedAt: '2026-10-10T01:00:00.000Z',
      basis: 'published',
      metrics: { score: 10 },
    };
    store.saveCollection('hackernews', 'main', 'api', {
      items: [item],
      coverage: { status: 'complete', to: '2026-10-10T01:00:00.000Z', notes: [] },
    }, '2026-10-10T02:00:00.000Z');
    const beforeItemHash = store.db.prepare("SELECT last_seen, content_hash FROM items WHERE id='42'").get() as {
      last_seen: string;
      content_hash: string;
    };
    // Re-poll with only a newer observedAt; items row must not be rewritten
    store.saveCollection('hackernews', 'main', 'api', {
      items: [{ ...item, observedAt: '2026-10-10T02:00:00.000Z' }],
      coverage: { status: 'complete', to: '2026-10-10T02:00:00.000Z', notes: [] },
    }, '2026-10-10T03:00:00.000Z');
    const afterUnchanged = store.db.prepare("SELECT last_seen, content_hash FROM items WHERE id='42'").get() as {
      last_seen: string;
      content_hash: string;
    };
    assert.equal(afterUnchanged.last_seen, beforeItemHash.last_seen, 'unchanged item poll must skip rewriting items row');

    // Now poll with updated score metric; items row must update
    store.saveCollection('hackernews', 'main', 'api', {
      items: [{ ...item, observedAt: '2026-10-10T03:00:00.000Z', metrics: { score: 99 } }],
      coverage: { status: 'complete', to: '2026-10-10T03:00:00.000Z', notes: [] },
    }, '2026-10-10T04:00:00.000Z');
    const afterMetricChange = JSON.parse(
      (store.db.prepare("SELECT data FROM items WHERE id='42'").get() as { data: string }).data,
    ) as Item;
    assert.equal(afterMetricChange.metrics.score, 99);
  } finally {
    store.close();
  }
});

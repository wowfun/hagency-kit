import { nowIso } from '../platform/time.js';
import { statements } from './statements.js';
/** Explicit retention writes: no FK cascades are assumed. Caller owns runner lock. */
export function retentionRepository(db, assertLease) {
    const statement = statements(db);
    const expiryCandidates = `FROM items i WHERE julianday(first_seen)<julianday(?)
    AND NOT EXISTS(SELECT 1 FROM feed_publications p WHERE p.source=i.source AND p.id=i.id)
    AND NOT EXISTS(SELECT 1 FROM hgcn_export_intents e WHERE e.source=i.source AND e.id=i.id)`;
    const identity = `(source,id) IN (SELECT json_extract(value,'$.source'),json_extract(value,'$.id') FROM json_each(?))`;
    const cacheReferences = `SELECT cache_key AS key FROM feed_jobs
    UNION SELECT cache_key FROM feed_summaries
    UNION SELECT json_extract(j.value,'$.key') FROM feed_batches b,json_each(b.jobs) j`;
    const inventory = () => ({
        expiredIdentities: Number(statement('SELECT count(*) n FROM hgcn_expired').get()?.n ?? 0),
        pathReservations: Number(statement('SELECT count(*) n FROM feed_item_paths').get()?.n ?? 0),
        pageCount: Number(db.pragma('page_count', { simple: true })),
        freePages: Number(db.pragma('freelist_count', { simple: true })),
        pageSize: Number(db.pragma('page_size', { simple: true })),
        autoVacuum: Number(db.pragma('auto_vacuum', { simple: true })),
    });
    async function sweep(cutoff, at, dryRun = false) {
        const rules = {
            enrichment_extractions: { where: 'julianday(last_used_at)<julianday(?)', args: [cutoff] },
            gaps: { where: 'julianday(at)<julianday(?)', args: [cutoff] },
            feed_discovery_skips: { where: "reason!='before-cutoff' AND julianday(checked_at)<julianday(?)", args: [cutoff] },
            feed_relation_pairs: { where: 'julianday(expires_at)<=julianday(?)', args: [at] },
            hgcn_inbox: {
                where: `julianday(saved_at)<julianday(?)
          AND NOT EXISTS(SELECT 1 FROM feed_publications p WHERE p.source=hgcn_inbox.source AND p.id=hgcn_inbox.id)
          AND NOT EXISTS(SELECT 1 FROM hgcn_export_intents e WHERE e.source=hgcn_inbox.source AND e.id=hgcn_inbox.id)`,
                args: [cutoff],
            },
            feed_tasks: {
                where: `(julianday(COALESCE((SELECT last_used_at FROM hgcn_task_usage u WHERE u.task=feed_tasks.key),created_at))<julianday(?) OR
          EXISTS(SELECT 1 FROM hgcn_task_items r JOIN hgcn_expired e USING(source,id) WHERE r.task=feed_tasks.key))`,
                args: [cutoff],
            },
            feed_batches: { where: "state NOT IN ('prepared','running') AND julianday(created_at)<julianday(?)", args: [cutoff] },
            hgcn_runs: { where: "state NOT IN ('queued','running') AND julianday(created_at)<julianday(?)", args: [cutoff] },
            agent_calls: { where: 'julianday(at)<julianday(?)', args: [cutoff] },
            feed_cache: { where: 'NOT EXISTS(SELECT 1 FROM temp.hgcn_retention_cache_keys r WHERE r.key=feed_cache.key)', args: [] },
            feed_cache_topics: { where: 'NOT EXISTS(SELECT 1 FROM feed_cache c WHERE c.key=feed_cache_topics.key)', args: [] },
        };
        const result = {};
        let cacheSnapshot = false;
        try {
            for (const [table, { where, args }] of Object.entries(rules)) {
                if (dryRun) {
                    // Read-only previews cannot create a temp table. This uncorrelated,
                    // materialized set also enumerates batch JSON only once per query.
                    const query = table === 'feed_cache'
                        ? `WITH retention_cache_keys AS MATERIALIZED (${cacheReferences})
              SELECT count(*) n FROM feed_cache WHERE key NOT IN (SELECT key FROM retention_cache_keys WHERE key IS NOT NULL)`
                        : `SELECT count(*) n FROM ${table} WHERE ${where}`;
                    result[table] = Number(statement(query).get(...args).n);
                    continue;
                }
                if (table === 'feed_cache') {
                    assertLease();
                    // Snapshot after terminal batches have been pruned. A primary key
                    // keeps every cache probe indexed across all 256-row delete batches.
                    db.exec('CREATE TEMP TABLE hgcn_retention_cache_keys(key TEXT PRIMARY KEY) WITHOUT ROWID');
                    cacheSnapshot = true;
                    db.exec(`WITH retention_cache_keys AS MATERIALIZED (${cacheReferences})
            INSERT INTO temp.hgcn_retention_cache_keys SELECT key FROM retention_cache_keys WHERE key IS NOT NULL`);
                }
                result[table] = 0;
                for (;;) {
                    const removed = db.transaction(() => {
                        assertLease();
                        const ids = statement(`SELECT rowid AS retention_id FROM ${table} WHERE ${where} LIMIT 256`)
                            .all(...args).map(row => row.retention_id);
                        if (!ids.length)
                            return 0;
                        const chosen = 'rowid IN (SELECT value FROM json_each(?))', json = JSON.stringify(ids);
                        if (table === 'feed_tasks' || table === 'feed_batches') {
                            const key = table === 'feed_tasks' ? 'key' : 'id', kind = table === 'feed_tasks' ? 'task' : 'batch';
                            statement(`INSERT OR IGNORE INTO hgcn_cleanup_files SELECT workspace,?,${key} FROM ${table} WHERE ${chosen} AND workspace!=''`).run(kind, json);
                            statement(`INSERT OR IGNORE INTO hgcn_cleanup_files SELECT workspace,?,task FROM hgcn_attempts WHERE task IN (SELECT ${key} FROM ${table} WHERE ${chosen}) AND workspace!=''`).run(kind, json);
                        }
                        if (table === 'hgcn_inbox') {
                            statement(`INSERT OR IGNORE INTO hgcn_expired SELECT source,id,saved_at,? FROM hgcn_inbox WHERE ${chosen}
                AND NOT EXISTS(SELECT 1 FROM items i WHERE i.source=hgcn_inbox.source AND i.id=hgcn_inbox.id)`).run(at, json);
                        }
                        return statement(`DELETE FROM ${table} WHERE ${chosen}`).run(json).changes;
                    })();
                    result[table] += removed;
                    if (!removed)
                        break;
                    await new Promise(done => setImmediate(done));
                }
            }
            if (!dryRun)
                db.transaction(() => {
                    assertLease();
                    db.exec('DELETE FROM hgcn_task_items WHERE task NOT IN (SELECT key FROM feed_tasks); DELETE FROM hgcn_task_usage WHERE task NOT IN (SELECT key FROM feed_tasks); DELETE FROM hgcn_run_tasks WHERE run_id NOT IN (SELECT id FROM hgcn_runs)');
                    statement("UPDATE hgcn_attempts SET workspace='' WHERE julianday(created_at)<julianday(?) AND NOT EXISTS(SELECT 1 FROM feed_tasks t WHERE t.key=hgcn_attempts.task) AND NOT EXISTS(SELECT 1 FROM feed_batches b WHERE b.id=hgcn_attempts.task)").run(cutoff);
                })();
            return result;
        }
        finally {
            if (cacheSnapshot)
                db.exec('DROP TABLE temp.hgcn_retention_cache_keys');
        }
    }
    return {
        inventory,
        exportIntent: (root, path, source, id, at = nowIso()) => statement(`
      INSERT INTO hgcn_export_intents(root,path,source,id,prepared_at) SELECT ?,?,?,?,?
      WHERE NOT EXISTS(SELECT 1 FROM feed_publications WHERE source=? AND id=?)
      ON CONFLICT(root,path) DO UPDATE SET source=excluded.source,id=excluded.id,prepared_at=excluded.prepared_at
        WHERE hgcn_export_intents.source!=excluded.source OR hgcn_export_intents.id!=excluded.id
    `).run(root, path, source, id, at, source, id),
        exportIntents: (root) => (root === undefined
            ? statement('SELECT * FROM hgcn_export_intents').all()
            : statement('SELECT * FROM hgcn_export_intents WHERE root=?').all(root)),
        exportDone: (root, path) => statement('DELETE FROM hgcn_export_intents WHERE root=? AND path=?').run(root, path),
        publicationHints: () => statement(`SELECT source,id,json_extract(accepted,'$.item.url') url,
      json_extract(accepted,'$.item.discussion.url') discussion_url FROM feed_summaries`).all().map(({ source, id, url, discussion_url }) => ({
            source, id, url: url ?? '', discussion: discussion_url ? { url: discussion_url } : undefined,
        })),
        expired: (source, id) => !!statement('SELECT 1 FROM hgcn_expired WHERE source=? AND id=?').get(source, id),
        expiredForRun: (run) => statement('SELECT t.source,t.id FROM hgcn_run_tasks t JOIN hgcn_expired e USING(source,id) WHERE run_id=?').all(run),
        linkTask: (task, items, at) => db.transaction(() => {
            assertLease();
            statement('INSERT INTO hgcn_task_usage VALUES(?,?) ON CONFLICT(task) DO UPDATE SET last_used_at=excluded.last_used_at WHERE substr(hgcn_task_usage.last_used_at,1,10)<substr(excluded.last_used_at,1,10)').run(task, at);
            for (const item of items)
                statement('INSERT OR IGNORE INTO hgcn_task_items VALUES(?,?,?)').run(task, item.source, item.id);
        })(),
        candidates: (cutoff, limit = 256) => statement(`SELECT source,id,first_seen ${expiryCandidates}
      ORDER BY julianday(first_seen),source,id LIMIT ?`)
            .all(cutoff, limit),
        countCandidates: (cutoff) => Number(statement(`SELECT count(*) n ${expiryCandidates}`).get(cutoff).n),
        removeItems: (keys, at) => db.transaction(() => {
            assertLease();
            const json = JSON.stringify(keys), counts = {};
            for (const key of keys)
                statement('INSERT OR IGNORE INTO hgcn_expired VALUES(?,?,?,?)').run(key.source, key.id, key.first_seen, at);
            // Invalidate entire mixed batches; their still-live jobs are rebatched normally.
            for (const batch of statement(`SELECT id,workspace FROM feed_batches b WHERE EXISTS(SELECT 1 FROM json_each(b.jobs) j JOIN json_each(?) k
        ON json_extract(j.value,'$.source')=json_extract(k.value,'$.source') AND json_extract(j.value,'$.id')=json_extract(k.value,'$.id'))`).all(json)) {
                if (batch.workspace)
                    statement("INSERT OR IGNORE INTO hgcn_cleanup_files VALUES(?,'batch',?)").run(batch.workspace, batch.id);
                statement("INSERT OR IGNORE INTO hgcn_cleanup_files SELECT workspace,'batch',task FROM hgcn_attempts WHERE task=? AND workspace!=''").run(batch.id);
                statement('DELETE FROM feed_batches WHERE id=?').run(batch.id);
            }
            for (const table of ['feed_jobs', 'feed_summaries', 'feed_archives', 'feed_rankings', 'feed_selection', 'hgcn_subscriptions', 'hgcn_admissions', 'hgcn_inbox', 'hgcn_search', 'hgcn_search_versions', 'hgcn_ingest', 'podcast_transcripts', 'items']) {
                counts[table] = statement(`DELETE FROM ${table} WHERE ${identity}`).run(json).changes;
            }
            counts.feed_planning = statement(`DELETE FROM feed_planning WHERE ${identity}`).run(json).changes;
            // Explicit expiration also invalidates planning for an un-summarized item.
            statement("UPDATE feed_meta SET value=CAST(value AS INTEGER)+1 WHERE key='content_version'").run();
            return counts;
        })(),
        sweep,
        previewSweep: (cutoff, at) => sweep(cutoff, at, true),
        files: () => statement('SELECT path,kind,owner FROM hgcn_cleanup_files').all(),
        fileDone: (path) => statement('DELETE FROM hgcn_cleanup_files WHERE path=?').run(path),
        reclaim: () => {
            const start = Date.now();
            assertLease();
            if (Number(db.pragma('auto_vacuum', { simple: true })) === 2) {
                while (Date.now() - start < 2000 && Number(db.pragma('freelist_count', { simple: true })) > 0) {
                    db.pragma('incremental_vacuum(256)');
                }
            }
            const checkpoint = db.pragma('wal_checkpoint(PASSIVE)');
            return { ...inventory(), checkpoint, needsCompact: Number(db.pragma('auto_vacuum', { simple: true })) !== 2 };
        },
    };
}
//# sourceMappingURL=retention.js.map
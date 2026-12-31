import { statements } from '../statements.js';
export function maintenanceRepository(db) {
    const statement = statements(db);
    return {
        modelCalls: () => statement("SELECT model,usage FROM agent_calls").iterate(),
        jobs: () => statement("SELECT * FROM feed_jobs").all(),
        copySummary: (key, previous) => statement("INSERT OR IGNORE INTO feed_cache SELECT ?,copy FROM feed_cache WHERE key=?").run(key, previous),
        copyTopics: (key, previous) => statement("INSERT OR IGNORE INTO feed_cache_topics SELECT ?,topics FROM feed_cache_topics WHERE key=?").run(key, previous),
        rekeyJob: (key, source, id) => statement("UPDATE feed_jobs SET cache_key=? WHERE source=? AND id=?").run(key, source, id),
        rekeySummary: (key, source, id, previous) => statement("UPDATE feed_summaries SET cache_key=? WHERE source=? AND id=? AND cache_key=?").run(key, source, id, previous),
        relations: () => statement("SELECT * FROM feed_relation_pairs").all(),
        preserveRelation: (key, leftPath, rightPath, leftHash, rightHash, output, expiresAt) => statement("INSERT OR IGNORE INTO feed_relation_pairs VALUES(?,?,?,?,?,?,?)").run(key, leftPath, rightPath, leftHash, rightHash, output, expiresAt),
        activeLease: (at) => statement("SELECT expires FROM job_lease WHERE expires>?").get(at),
        retries: (jobsAt, modelsAt) => statement("SELECT next_at retryAt FROM feed_jobs WHERE state='pending' AND next_at>? UNION SELECT retry_at FROM hgcn_model_cooldowns WHERE retry_at>?").all(jobsAt, modelsAt),
        scheduledRun: (key) => statement("SELECT id,state FROM hgcn_runs WHERE json_extract(scope,'$.options.scheduledKey')=? ORDER BY created_at DESC LIMIT 1").get(key),
        queuedPid: (pid, id) => statement("UPDATE hgcn_runs SET pid=? WHERE id=? AND state='queued' AND heartbeat IS NULL AND pid IS NULL").run(pid, id),
    };
}
//# sourceMappingURL=maintenance.js.map
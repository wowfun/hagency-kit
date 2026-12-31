import { statements } from '../statements.js';
export function jobsRepository(db) {
    const statement = statements(db);
    return {
        removePlanning: (source, id) => statement("DELETE FROM feed_planning WHERE source=? AND id=?").run(source, id),
        excluded: (source, id) => statement("SELECT 1 FROM feed_excluded WHERE source=? AND id=?").get(source, id),
        find: (source, id) => statement("SELECT * FROM feed_jobs WHERE source=? AND id=?").get(source, id),
        plan: (source, id, key, data) => statement("INSERT OR REPLACE INTO feed_jobs VALUES (?,?,?,?, 'pending',0,'',NULL)").run(source, id, key, data),
        updateEvidence: (data, source, id) => statement("UPDATE feed_jobs SET data=? WHERE source=? AND id=?").run(data, source, id),
        retry: (source, id) => statement("UPDATE feed_jobs SET state='pending',attempts=0,next_at='',error=NULL WHERE source=? AND id=?").run(source, id),
        accepted: (source, id) => statement("SELECT accepted FROM feed_summaries WHERE source=? AND id=?").get(source, id),
        onlyArchived: (source, id) => statement("SELECT 1 FROM feed_archives a WHERE source=? AND id=? AND NOT EXISTS(SELECT 1 FROM feed_summaries f WHERE f.source=a.source AND f.id=a.id)").get(source, id),
        attempts: (source, id) => statement("SELECT attempts FROM feed_jobs WHERE source=? AND id=?").get(source, id),
        updateAccepted: (accepted, source, id) => statement("UPDATE feed_summaries SET accepted=? WHERE source=? AND id=?").run(accepted, source, id),
        schedule: (dueAt, source, id) => statement("UPDATE feed_planning SET due_at=? WHERE source=? AND id=?").run(dueAt, source, id),
        cache: (key, copy) => statement("INSERT OR REPLACE INTO feed_cache VALUES (?,?)").run(key, copy),
        cacheTopics: (key, topics) => statement("INSERT OR REPLACE INTO feed_cache_topics VALUES (?,?)").run(key, topics),
        acceptState: (state, source, id, key) => statement("UPDATE feed_jobs SET state=?,error=NULL WHERE source=? AND id=? AND cache_key=?").run(state, source, id, key),
        acceptSummary: (source, id, key, accepted, updated) => statement("INSERT OR REPLACE INTO feed_summaries VALUES (?,?,?,?,?)").run(source, id, key, accepted, updated),
        exhaust: (sources) => statement("UPDATE feed_jobs SET state='failed',error=COALESCE(error,'Attempt limit reached after interruption') WHERE state='pending' AND attempts>=5 AND source IN (SELECT value FROM json_each(?))").run(sources),
        replanFailed: (source) => statement("INSERT OR REPLACE INTO feed_planning SELECT source,id,'' FROM feed_jobs WHERE source=? AND state='failed'").run(source),
        defer: (error, state, source, id) => statement("UPDATE feed_jobs SET error=?,state=? WHERE source=? AND id=?").run(error, state, source, id),
        replaceEvidence: (key, data, source, id) => statement("UPDATE feed_jobs SET cache_key=?,data=? WHERE source=? AND id=?").run(key, data, source, id),
        fail: (error, source, id) => statement("UPDATE feed_jobs SET state='failed',error=? WHERE source=? AND id=?").run(error, source, id),
        cachedCopy: (key) => statement("SELECT copy FROM feed_cache WHERE key=?").get(key),
        cachedTopics: (key) => statement("SELECT topics FROM feed_cache_topics WHERE key=?").get(key),
        removeCache: (key) => statement("DELETE FROM feed_cache WHERE key=?").run(key),
        removeCacheTopics: (key) => statement("DELETE FROM feed_cache_topics WHERE key=?").run(key),
        rejectArtifact: (error, source, id) => statement("UPDATE feed_jobs SET state=CASE WHEN attempts>=5 THEN 'failed' ELSE 'pending' END,error=? WHERE source=? AND id=?").run(error, source, id),
        countAttempt: (source, id) => statement("UPDATE feed_jobs SET attempts=attempts+1 WHERE source=? AND id=?").run(source, id),
        clearError: (source, id) => statement("UPDATE feed_jobs SET error=NULL WHERE source=? AND id=?").run(source, id),
        backoff: (state, nextAt, error, source, id) => statement("UPDATE feed_jobs SET state=?,next_at=?,error=? WHERE source=? AND id=?").run(state, nextAt, error, source, id),
    };
}
//# sourceMappingURL=jobs.js.map
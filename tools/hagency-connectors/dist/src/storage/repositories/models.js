import { statements } from '../statements.js';
export function modelsRepository(db) {
    const statement = statements(db);
    return {
        dailyUsage: (day) => statement("SELECT model,count(*) used FROM agent_calls WHERE at>=? GROUP BY model").all(day),
        usedBetween: (since, until) => statement('SELECT DISTINCT model FROM agent_calls WHERE at>=? AND at<?').all(since, until),
        freeModelFailed: (model, since, until) => !!statement("SELECT 1 FROM agent_calls WHERE model=? AND at>=? AND at<? AND status='failed' AND json_extract(usage,'$.freeModelFailure')=1 LIMIT 1").get(model, since, until),
        cooldown: (backend, account, model, now) => statement("SELECT retry_at FROM hgcn_model_cooldowns WHERE backend=? AND account=? AND (model=? OR model='*') AND retry_at>? ORDER BY retry_at DESC LIMIT 1").get(backend, account, model, now),
        recordAttempt: (id, task, model, workspace, inputHash, state, createdAt) => statement("INSERT INTO hgcn_attempts VALUES(?,?,?,?,?,?,?)").run(id, task, model, workspace, inputHash, state, createdAt),
        failAttempt: (id) => statement("UPDATE hgcn_attempts SET state='failed',workspace='' WHERE id=?").run(id),
        clearTaskWorkspaces: (task) => statement("UPDATE hgcn_attempts SET workspace='' WHERE task=?").run(task),
        setCooldown: (backend, account, model, retryAt) => statement("INSERT OR REPLACE INTO hgcn_model_cooldowns VALUES(?,?,?,?)").run(backend, account, model, retryAt),
        completeAttempt: (id) => statement("UPDATE hgcn_attempts SET state='succeeded' WHERE id=?").run(id),
        findAttempt: (id) => statement("SELECT * FROM hgcn_attempts WHERE id=?").get(id),
    };
}
//# sourceMappingURL=models.js.map
import { statements } from '../statements.js';
export function batchesRepository(db) {
    const statement = statements(db);
    return {
        owner: (id) => statement('SELECT workspace,state,created_at FROM feed_batches WHERE id=?').get(id),
        recoverable: () => statement("SELECT * FROM feed_batches WHERE state IN ('prepared','running') ORDER BY created_at,id").all(),
        create: (id, input, jobs, workspace, state, createdAt) => statement("INSERT INTO feed_batches VALUES (?,?,?,?,?,?,NULL)").run(id, input, jobs, workspace, state, createdAt),
        start: (workspace, id) => statement("UPDATE feed_batches SET state='running',workspace=? WHERE id=?").run(workspace, id),
        remove: (id) => statement('DELETE FROM feed_batches WHERE id=?').run(id),
    };
}
//# sourceMappingURL=batches.js.map
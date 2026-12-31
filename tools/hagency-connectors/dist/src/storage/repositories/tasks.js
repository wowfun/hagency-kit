import { statements } from '../statements.js';
export function tasksRepository(db) {
    const statement = statements(db);
    return {
        find: (key) => statement("SELECT * FROM feed_tasks WHERE key=?").get(key),
        create: (key, kind, input, workspace, createdAt) => statement("INSERT INTO feed_tasks(key,kind,input,workspace,state,created_at) VALUES (?,?,?,?,'pending',?)").run(key, kind, input, workspace, createdAt),
        accept: (output, key) => statement("UPDATE feed_tasks SET input='{}',output=?,workspace='',state='accepted',error=NULL WHERE key=?").run(output, key),
        invalidate: (state, nextAt, error, key) => statement("UPDATE feed_tasks SET output=NULL,workspace='',state=?,next_at=?,error=? WHERE key=?").run(state, nextAt, error, key),
        retry: (key) => statement("UPDATE feed_tasks SET attempts=0,next_at='',state='pending',error=NULL WHERE key=?").run(key),
        start: (attempts, workspace, createdAt, key) => statement("UPDATE feed_tasks SET attempts=?,workspace=?,created_at=?,state='running' WHERE key=?").run(attempts, workspace, createdAt, key),
        defer: (key) => statement("UPDATE feed_tasks SET state='pending',workspace='' WHERE key=?").run(key),
        fail: (state, nextAt, error, key) => statement("UPDATE feed_tasks SET state=?,next_at=?,error=?,workspace='' WHERE key=?").run(state, nextAt, error, key),
        accepted: (key) => statement("SELECT output FROM feed_tasks WHERE key=? AND state='accepted'").get(key),
        error: (key) => statement("SELECT error FROM feed_tasks WHERE key=?").get(key),
        clearWorkspace: (key, workspace) => statement("UPDATE feed_tasks SET workspace='' WHERE key=? AND workspace=?").run(key, workspace),
    };
}
//# sourceMappingURL=tasks.js.map
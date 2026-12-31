import { ConnectorError } from '../../contracts/errors.js';
import { statements } from '../statements.js';
export function runsRepository(db) {
    const statement = statements(db);
    return {
        listIds: (options) => statement("SELECT id FROM hgcn_runs " + (options.unfinished ? "WHERE state NOT IN ('completed') " : '') + 'ORDER BY created_at DESC LIMIT ?').all(options.latest ? 1 : 50),
        claim: (scope, row, id, pid, at, resume, acquireLease) => db.transaction(() => {
            for (const source of scope.sources) {
                const generation = statement('SELECT generation FROM hgcn_generations WHERE source=?').get(source)?.generation ?? 0;
                if (scope.generations[source] !== undefined && scope.generations[source] !== generation)
                    throw new ConnectorError('RUN_SUPERSEDED', 'A newer run advanced ' + source);
                if (scope.generations[source] === undefined) {
                    scope.generations[source] = generation + 1;
                    statement('INSERT OR REPLACE INTO hgcn_generations VALUES(?,?)').run(source, generation + 1);
                }
            }
            if (resume)
                statement('DELETE FROM job_lease WHERE owner=?').run(row.token);
            acquireLease(row.token);
            statement("UPDATE hgcn_runs SET state='running',pid=?,heartbeat=?,scope=?,cancel=? WHERE id=?").run(pid, at, JSON.stringify(scope), resume ? 0 : row.cancel, id);
        })(),
        find: (id) => statement("SELECT * FROM hgcn_runs WHERE id=?").get(id),
        token: (id) => statement("SELECT token FROM hgcn_runs WHERE id=?").get(id),
        updateScope: (scope, id) => statement("UPDATE hgcn_runs SET scope=? WHERE id=?").run(scope, id),
        create: (id, command, scope, configHash, createdAt, token) => statement("INSERT INTO hgcn_runs(id,command,state,scope,config_hash,created_at,token) VALUES(?,?,'queued',?,?,?,?)").run(id, command, scope, configHash, createdAt, token),
        cancel: (id) => statement("UPDATE hgcn_runs SET cancel=1 WHERE id=?").run(id),
        heartbeat: (at, id, token) => statement("UPDATE hgcn_runs SET heartbeat=? WHERE id=? AND token=?").run(at, id, token),
        cancellation: (id) => statement("SELECT cancel FROM hgcn_runs WHERE id=?").get(id),
        checkpoint: (checkpoint, id) => statement("UPDATE hgcn_runs SET checkpoint=? WHERE id=?").run(checkpoint, id),
        complete: (state, result, exitCode, at, id) => statement("UPDATE hgcn_runs SET state=?,result=?,exit_code=?,heartbeat=?,checkpoint=CASE WHEN ?='completed' THEN '{}' ELSE checkpoint END WHERE id=?").run(state, result, exitCode, at, state, id),
        fail: (state, result, exitCode, id) => statement("UPDATE hgcn_runs SET state=?,result=?,exit_code=? WHERE id=?").run(state, result, exitCode, id),
    };
}
//# sourceMappingURL=runs.js.map
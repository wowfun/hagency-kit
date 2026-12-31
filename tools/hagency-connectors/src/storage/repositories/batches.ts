import type { BatchRow } from '../rows.js';
import type Database from '../sqlite.js';
import { statements } from '../statements.js';
export function batchesRepository(db: Database) {
  const statement = statements(db);
  return {
    owner: (id: string): Pick<BatchRow, 'workspace' | 'state' | 'created_at'> | undefined => statement('SELECT workspace,state,created_at FROM feed_batches WHERE id=?').get(id) as Pick<BatchRow, 'workspace' | 'state' | 'created_at'> | undefined,
    recoverable: (): BatchRow[] => statement("SELECT * FROM feed_batches WHERE state IN ('prepared','running') ORDER BY created_at,id").all() as BatchRow[],
    create: (id: string, input: string, jobs: string, workspace: string, state: string, createdAt: string) => statement("INSERT INTO feed_batches VALUES (?,?,?,?,?,?,NULL)").run(id, input, jobs, workspace, state, createdAt),
    start: (workspace: string, id: string) => statement("UPDATE feed_batches SET state='running',workspace=? WHERE id=?").run(workspace, id),
    remove: (id: string) => statement('DELETE FROM feed_batches WHERE id=?').run(id),
  };
}
export type BatchesRepository = ReturnType<typeof batchesRepository>;

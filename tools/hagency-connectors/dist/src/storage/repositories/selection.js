import { statements } from '../statements.js';
export function selectionRepository(db) {
    const statement = statements(db);
    return {
        forgetPolicy: (key) => statement("DELETE FROM feed_meta WHERE key=?").run(key),
        selected: (source, day) => statement("SELECT id FROM feed_selection WHERE source=? AND day=? AND selected=1 ORDER BY id").all(source, day),
        policy: (source, day) => statement("SELECT policy FROM feed_selection_days WHERE source=? AND day=?").get(source, day),
        move: (day, source, id) => statement("UPDATE feed_selection SET day=?,selected=0 WHERE source=? AND id=?").run(day, source, id),
        snapshots: (source) => statement("SELECT stream,window,observed_at FROM feed_rank_snapshots WHERE source=?").all(source),
        day: (source, day) => statement("SELECT id,day,selected,score,method,scored_at FROM feed_selection WHERE source=? AND day=?").all(source, day),
        save: (source, id, day, selected, score, method, scoredAt) => statement("INSERT INTO feed_selection VALUES (?,?,?,?,?,?,?) ON CONFLICT(source,id) DO UPDATE SET day=excluded.day,selected=excluded.selected,score=excluded.score,method=excluded.method,scored_at=excluded.scored_at").run(source, id, day, selected, score, method, scoredAt),
        enqueue: (source, id) => statement("INSERT INTO feed_planning VALUES (?,?,'') ON CONFLICT(source,id) DO UPDATE SET due_at=''").run(source, id),
        remove: (source, id) => statement("DELETE FROM feed_selection WHERE source=? AND id=?").run(source, id),
        saveDay: (source, day, policy, updatedAt) => statement("INSERT INTO feed_selection_days VALUES (?,?,?,?) ON CONFLICT(source,day) DO UPDATE SET policy=excluded.policy,updated_at=excluded.updated_at").run(source, day, policy, updatedAt),
    };
}
//# sourceMappingURL=selection.js.map
/** Lazy preparation also permits read-only sessions to open older schemas for explicit migration. */
export function statements(db) { const cached = new Map(); return sql => { let statement = cached.get(sql); if (!statement) {
    statement = db.prepare(sql);
    cached.set(sql, statement);
} return statement; }; }
//# sourceMappingURL=statements.js.map
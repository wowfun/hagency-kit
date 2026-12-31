import { ConnectorError } from '../../contracts/errors.js';
import { statements } from '../statements.js';
export function inboxRepository(db, admit) {
    const statement = statements(db);
    return {
        save: (items, at) => db.transaction(() => items.map(original => {
            let item = original;
            if (statement('SELECT 1 FROM hgcn_expired WHERE source=? AND id=?').get(item.source, item.id))
                return { source: item.source, id: item.id, state: 'expired' };
            if (statement('SELECT 1 FROM feed_excluded WHERE source=? AND id=?').get(item.source, item.id))
                throw new ConnectorError('EXCLUDED_ITEM', 'Explicitly excluded item: ' + item.source + '/' + item.id);
            const prior = statement('SELECT data FROM items WHERE source=? AND id=?').get(item.source, item.id);
            if (prior) {
                const previous = JSON.parse(prior.data);
                item = { ...item, publishedAt: previous.publishedAt, basis: previous.basis };
            }
            statement("INSERT INTO hgcn_inbox(source,id,data,saved_at) VALUES(?,?,?,?) ON CONFLICT(source,id) DO UPDATE SET data=excluded.data,state='pending'").run(item.source, item.id, JSON.stringify(item), at);
            return { source: item.source, id: item.id, state: 'pending' };
        }))(),
        accept: (selected) => db.transaction(() => {
            let count = 0;
            for (const row of statement("SELECT * FROM hgcn_inbox WHERE state='pending' AND (? IS NULL OR source=?)").all(selected ?? null, selected ?? null)) {
                if (statement('SELECT 1 FROM feed_excluded WHERE source=? AND id=?').get(row.source, row.id))
                    continue;
                const item = JSON.parse(row.data);
                item.metadata = { ...item.metadata, hgcnExplicitAdmission: true };
                // First admission uses first save, not a later refresh of a queued URL.
                const existing = statement('SELECT 1 FROM items WHERE source=? AND id=?').get(item.source, item.id);
                admit(existing ? item : { ...item, observedAt: row.saved_at });
                statement('INSERT OR IGNORE INTO hgcn_admissions(source,id) VALUES(?,?)').run(item.source, item.id);
                statement("UPDATE hgcn_inbox SET state='accepted' WHERE source=? AND id=?").run(item.source, item.id);
                count++;
            }
            return count;
        })(),
    };
}
//# sourceMappingURL=inbox.js.map
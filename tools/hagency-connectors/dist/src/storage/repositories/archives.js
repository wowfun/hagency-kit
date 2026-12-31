import { statements } from '../statements.js';
export function archivesRepository(db) {
    const statement = statements(db);
    return {
        recordIssue: (source, stream, channel, at, details) => statement("INSERT INTO gaps(source,stream,channel,at,details) VALUES (?,?,?,?,?)").run(source, stream, channel, at, details),
        legacyMarker: () => statement("SELECT 1 FROM feed_meta WHERE key GLOB 'selection_archives:*' LIMIT 1").get(),
        reservedNumber: (source, id, day) => statement("SELECT number FROM feed_item_paths WHERE source=? AND id=? AND day=?").get(source, id, day),
        reservedId: (source, day, number) => statement("SELECT id FROM feed_item_paths WHERE source=? AND day=? AND number=?").get(source, day, number),
        reservedIdentity: (source, day, number) => statement("SELECT source,id FROM feed_item_paths WHERE source=? AND day=? AND number=?").get(source, day, number),
        reserve: (source, id, day, number) => statement("INSERT OR IGNORE INTO feed_item_paths VALUES (?,?,?,?)").run(source, id, day, number),
        preserveItem: (source, id, publishedAt, firstSeen, lastSeen, data, hash) => statement("INSERT OR IGNORE INTO items VALUES (?,?,?,?,?,?,?)").run(source, id, publishedAt, firstSeen, lastSeen, data, hash),
        generatedPath: (source, day, number) => statement("SELECT p.* FROM feed_item_paths p WHERE p.source=? AND p.day=? AND p.number=? AND EXISTS(SELECT 1 FROM feed_summaries f WHERE f.source=p.source AND f.id=p.id)").get(source, day, number),
        identity: (path) => statement("SELECT source,id,day,number FROM feed_archives WHERE path=?").get(path),
        hasFile: (path) => statement("SELECT 1 FROM feed_archive_files WHERE path=?").get(path),
        pathForIdentity: (source, id) => statement("SELECT path FROM feed_archives WHERE source=? AND id=?").get(source, id),
        reservations: (source, day, id, number) => statement("SELECT id,number FROM feed_item_paths WHERE source=? AND day=? AND (id=? OR number=?)").all(source, day, id, number),
        exclude: (source, id) => statement("INSERT OR IGNORE INTO feed_excluded VALUES (?,?)").run(source, id),
        removeFile: (path) => statement("DELETE FROM feed_archive_files WHERE path=?").run(path),
        removePlaceholder: (source, day, number, id) => statement("DELETE FROM feed_item_paths WHERE source=? AND day=? AND number=? AND id=?").run(source, day, number, id),
        updatePost: (path, source, id, day, number, item, en, zh) => statement("INSERT INTO feed_archives VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET en=excluded.en,zh=excluded.zh").run(path, source, id, day, number, item, en, zh),
        updateFile: (body, path) => statement("UPDATE feed_archive_files SET body=? WHERE path=?").run(body, path),
        post: (path) => statement("SELECT source,id,en,zh FROM feed_archives WHERE path=?").get(path),
        preservePost: (path, source, id, day, number, item, en, zh) => statement("INSERT OR IGNORE INTO feed_archives VALUES(?,?,?,?,?,?,?,?)").run(path, source, id, day, number, item, en, zh),
        file: (path) => statement("SELECT body FROM feed_archive_files WHERE path=?").get(path),
        preserveFile: (path, body) => statement("INSERT OR IGNORE INTO feed_archive_files VALUES(?,?)").run(path, body),
    };
}
//# sourceMappingURL=archives.js.map
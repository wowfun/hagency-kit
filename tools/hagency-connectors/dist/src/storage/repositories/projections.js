import { publicationClause, selectionClause } from '../selection-sql.js';
import { statements } from '../statements.js';
export function projectionsRepository(db) {
    const statement = statements(db);
    return {
        unpublished: () => statement(`SELECT f.source,f.id,json_extract(f.accepted,'$.item') item,json_extract(f.accepted,'$.firstSeen') first_seen FROM feed_summaries f
    WHERE NOT EXISTS(SELECT 1 FROM feed_publications p WHERE p.source=f.source AND p.id=f.id)
    AND NOT EXISTS(SELECT 1 FROM feed_excluded e WHERE e.source=f.source AND e.id=f.id) AND ${selectionClause('f', true)}
    UNION ALL SELECT a.source,a.id,a.item,i.first_seen FROM feed_archives a JOIN items i ON i.source=a.source AND i.id=a.id
    WHERE NOT EXISTS(SELECT 1 FROM feed_publications p WHERE p.source=a.source AND p.id=a.id)
    AND NOT EXISTS(SELECT 1 FROM feed_summaries f WHERE f.source=a.source AND f.id=a.id)
    AND NOT EXISTS(SELECT 1 FROM feed_excluded e WHERE e.source=a.source AND e.id=a.id) AND ${selectionClause('a', true)} ORDER BY source,id`).iterate(),
        archived: () => statement(`SELECT a.path,a.source,a.id,a.item,i.first_seen,a.en,a.zh,p.id IS NOT NULL AS published FROM feed_archives a JOIN items i ON i.source=a.source AND i.id=a.id LEFT JOIN feed_summaries f ON f.source=a.source AND f.id=a.id LEFT JOIN feed_excluded e ON e.source=a.source AND e.id=a.id LEFT JOIN feed_publications p ON p.source=a.source AND p.id=a.id WHERE f.id IS NULL AND e.id IS NULL AND ${publicationClause('a', 'p')} ORDER BY a.path`).iterate(),
        acceptedPage: (source, id) => statement(`SELECT f.source,f.id,f.accepted,p.id IS NOT NULL AS published FROM feed_summaries f LEFT JOIN feed_excluded e ON e.source=f.source AND e.id=f.id LEFT JOIN feed_publications p ON p.source=f.source AND p.id=f.id WHERE e.id IS NULL AND ${publicationClause('f', 'p')} AND (f.source,f.id)>(?,?) ORDER BY f.source,f.id LIMIT 128`).all(source, id),
        archiveFiles: () => statement("SELECT path,body FROM feed_archive_files").iterate(),
        archiveMarkdown: () => statement("SELECT path,body FROM feed_archive_files WHERE substr(path,-3)='.md'").iterate(),
        orderedFiles: () => statement("SELECT path,body FROM feed_archive_files ORDER BY path").iterate(),
        summaries: () => statement("SELECT source,id,cache_key,accepted FROM feed_summaries ORDER BY source,id").all(),
        nativePaths: () => statement("SELECT source,id,day,number FROM feed_item_paths WHERE id NOT LIKE 'archive:%'").all(),
        publish: (source, id) => statement("INSERT OR IGNORE INTO feed_publications VALUES (?,?)").run(source, id),
        removePublication: (source, id) => statement("DELETE FROM feed_publications WHERE source=? AND id=?").run(source, id),
        relationKeys: (at) => statement("SELECT key FROM feed_relation_pairs WHERE expires_at>?").all(at),
        saveRelation: (key, leftPath, rightPath, leftHash, rightHash, output, expiresAt) => statement("INSERT OR REPLACE INTO feed_relation_pairs VALUES (?,?,?,?,?,?,?)").run(key, leftPath, rightPath, leftHash, rightHash, output, expiresAt),
        relations: (at) => statement("SELECT key,left_path,right_path,left_hash,right_hash,expires_at,json_extract(output,'$.verdict') verdict,json_extract(output,'$.policy') policy FROM feed_relation_pairs WHERE expires_at>? ORDER BY key").all(at),
    };
}
//# sourceMappingURL=projections.js.map
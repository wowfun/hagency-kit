import { statements } from '../statements.js';
export function sourcesRepository(db) {
    const statement = statements(db);
    return {
        findItem: (source, id) => statement("SELECT data FROM items WHERE source=? AND id=?").get(source, id),
        hasItem: (source, id) => statement("SELECT 1 FROM items WHERE source=? AND id=?").get(source, id),
        discoveryCheck: (source, stream, url) => statement("SELECT reason,checked_at FROM feed_discovery_skips WHERE source=? AND stream=? AND url=?").get(source, stream, url),
        skipDiscovery: (source, stream, url, reason, at) => statement("INSERT OR REPLACE INTO feed_discovery_skips(source,stream,url,reason,checked_at) VALUES (?,?,?,?,?)").run(source, stream, url, reason, at),
        forgetDiscovery: (source, stream, url) => statement("DELETE FROM feed_discovery_skips WHERE source=? AND stream=? AND url=?").run(source, stream, url),
        // Node 24's TEXT result conversion stops at NUL. Reading UTF-8 bytes keeps
        // the complete evidence without changing its stored TEXT representation.
        transcript: (source, id) => {
            const row = statement('SELECT CAST(body AS BLOB) body,hash,url,updated_at FROM podcast_transcripts WHERE source=? AND id=?').get(source, id);
            return row && { ...row, body: row.body.toString('utf8') };
        },
        saveTranscript: (source, id, body, hash, url, updatedAt) => statement("INSERT OR REPLACE INTO podcast_transcripts VALUES (?,?,?,?,?,?)").run(source, id, body, hash, url, updatedAt),
        transcriptSize: (source, id) => statement("SELECT hash,length(CAST(body AS BLOB)) bytes FROM podcast_transcripts WHERE source=? AND id=?").get(source, id),
        transcriptBody: (source, id) => ({ body: statement('SELECT CAST(body AS BLOB) body FROM podcast_transcripts WHERE source=? AND id=?').get(source, id).body.toString('utf8') }),
        transcriptHash: (source, id) => statement("SELECT hash FROM podcast_transcripts WHERE source=? AND id=?").get(source, id),
        hasExplicitSource: (inboxSource, admittedSource) => statement("SELECT 1 FROM hgcn_inbox WHERE source=? UNION SELECT 1 FROM hgcn_admissions WHERE source=?").get(inboxSource, admittedSource),
        explicitSources: () => statement("SELECT source FROM hgcn_inbox UNION SELECT source FROM hgcn_admissions").all(),
        admittedSources: (filter, source) => statement("SELECT DISTINCT a.source FROM hgcn_admissions a WHERE (? IS NULL OR a.source=?)").all(filter, source),
        hasPendingAdmission: (source) => statement("SELECT 1 FROM hgcn_admissions WHERE source=? AND accepted_at IS NULL").get(source),
        completeAdmissions: (at) => statement("UPDATE hgcn_admissions SET accepted_at=? WHERE EXISTS(SELECT 1 FROM feed_jobs j WHERE j.source=hgcn_admissions.source AND j.id=hgcn_admissions.id AND j.state='ready')").run(at),
    };
}
//# sourceMappingURL=sources.js.map
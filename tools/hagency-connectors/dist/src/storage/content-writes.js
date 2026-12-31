export function acceptSummaries(store, batch, rows) {
    store.db.transaction(() => {
        store.assertLease();
        for (const row of rows) {
            store.jobs.cache(row.key, row.copy);
            store.jobs.cacheTopics(row.key, row.topics);
            store.jobs.acceptState(row.admitted ? 'ready' : 'cached', row.source, row.id, row.key);
            if (row.admitted)
                store.jobs.acceptSummary(row.source, row.id, row.key, row.accepted, row.at);
        }
        store.batches.remove(batch);
        store.models.clearTaskWorkspaces(batch);
    })();
}
export function rejectCachedSummaries(store, rows, error) {
    store.db.transaction(() => { for (const row of rows) {
        store.jobs.removeCache(row.key);
        store.jobs.removeCacheTopics(row.key);
        store.jobs.rejectArtifact(error, row.source, row.id);
    } })();
}
export function startSummaryAttempt(store, batch, workspace, rows) {
    store.db.transaction(() => { for (const row of rows)
        store.jobs.countAttempt(row.source, row.id); store.batches.start(workspace, batch); })();
}
export function failSummaryBatch(store, batch, error, rows) {
    store.db.transaction(() => {
        for (const row of rows)
            store.jobs.backoff(row.state, row.next, error, row.source, row.id);
        store.batches.remove(batch);
        store.models.clearTaskWorkspaces(batch);
    })();
}
export function recordPublications(store, identities, initialize = false, signal) {
    store.db.transaction(() => { store.assertLease(); signal?.throwIfAborted(); for (const [source, id] of identities)
        store.projections.publish(source, id); if (initialize)
        store.setMeta('publications_initialized', '1'); })();
}
export function commitSelection(store, source, day, policy, at, rows) {
    store.db.transaction(() => {
        store.assertLease();
        let changed = false;
        const oldRows = store.selection.day(source, day), old = new Map(oldRows.map(row => [row.id, row]));
        for (const row of rows) {
            if (JSON.stringify(row) !== JSON.stringify(old.get(row.id))) {
                store.selection.save(source, row.id, row.day, row.selected, row.score, row.method, row.scored_at);
                changed = true;
            }
            if (row.selected && old.get(row.id)?.selected !== 1)
                store.selection.enqueue(source, row.id);
            if (!row.selected)
                store.jobs.removePlanning(source, row.id);
        }
        const identities = new Set(rows.map(row => row.id));
        for (const row of oldRows)
            if (!identities.has(row.id)) {
                store.selection.remove(source, row.id);
                changed = true;
            }
        store.selection.saveDay(source, day, policy, at);
        if (changed)
            store.setMeta('content_version', String(Number(store.meta('content_version')) + 1));
    })();
}
export function moveSelections(store, source, rows) {
    store.db.transaction(() => { for (const row of rows) {
        store.selection.move(row.day, source, row.id);
        store.jobs.removePlanning(source, row.id);
        store.setMeta('content_version', String(Number(store.meta('content_version')) + 1));
    } })();
}
export function recordRankings(store, rows, snapshot, signal) {
    store.db.transaction(() => {
        store.assertLease();
        signal?.throwIfAborted();
        if (snapshot)
            store.saveRankSnapshot(snapshot.source, snapshot.stream, snapshot.window, snapshot.at);
        for (const row of rows) {
            if (row.inactive && row.fetchedAt)
                store.markRankingInactive(row.source, row.id, row.fetchedAt);
            else if (row.ranking)
                store.updateRankingItem(row.source, row.id, row.ranking, row.metrics);
        }
    })();
}
export function replaceRelations(store, rows) {
    store.db.transaction(() => { for (const row of rows)
        store.projections.saveRelation(row.key, row.leftPath, row.rightPath, row.leftHash, row.rightHash, row.output, row.expiresAt); })();
}
//# sourceMappingURL=content-writes.js.map
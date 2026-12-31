import { randomUUID } from 'node:crypto';
import { lstat, readdir, stat, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { agentRuntime } from '../instance/index.js';
import { adoptExportPublications, initializePublications, recoverContent, recoverExportPublications } from '../content/index.js';
import { previewWorkspaces, pruneWorkspaceReceipts, pruneWorkspaces } from '../agent/index.js';
import { openInstance } from '../storage/index.js';
import { runnerLock } from '../platform/lock.js';
import { hash } from '../platform/hash.js';
import { pruneInstanceArtifacts } from '../platform/retention.js';
import { run } from '../platform/process/execute.js';
import { pruneRunLogs } from '../runs/index.js';
import { targetWorktree } from '../publishing/index.js';
async function fileBytes(path) {
    const info = await lstat(path).catch(() => undefined);
    if (!info || info.isSymbolicLink())
        return 0;
    if (info.isFile())
        return info.size;
    if (!info.isDirectory())
        return 0;
    let bytes = 0;
    for (const entry of await readdir(path))
        bytes += await fileBytes(join(path, entry));
    return bytes;
}
async function outputState(path) {
    try {
        return (await stat(path)).isDirectory() ? 'present' : 'Publication output is not a directory: ' + path;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return 'absent';
        return 'Publication output unavailable: ' + String(error);
    }
}
async function compactionSpace(config) {
    try {
        const [database, wal, fs] = await Promise.all([
            stat(config.paths.database),
            stat(config.paths.database + '-wal').catch(error => {
                if (error.code === 'ENOENT')
                    return { size: 0 };
                throw error;
            }),
            statfs(dirname(config.paths.database)),
        ]);
        const required = 2 * database.size + wal.size + 64 * 1024 * 1024;
        const available = fs.bavail * fs.bsize;
        return { available, required, ...(available < required ? { deferred: 'insufficient space' } : {}) };
    }
    catch (error) {
        return { deferred: 'Could not determine compaction space: ' + String(error) };
    }
}
async function compactDatabase(config, signal) {
    const space = await compactionSpace(config);
    signal.throwIfAborted();
    if (space.deferred)
        return space;
    try {
        await run(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA busy_timeout=1000');
      if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) throw new Error('Active readers');
      db.exec('PRAGMA auto_vacuum=INCREMENTAL; VACUUM');
      if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) throw new Error('Checkpoint deferred by readers');
      db.close();
    `, config.paths.database], config.paths.dataDir, process.env, signal);
        return { completed: true };
    }
    catch (error) {
        signal.throwIfAborted();
        return { deferred: String(error) };
    }
}
export async function cleanupInstance(config, options = {}) {
    const manualOutput = join(config.paths.dataDir, 'exports', 'manual');
    const outputs = [...new Set([
            ...(config.feed.directory ? [config.feed.directory] : []),
            manualOutput,
            ...config.targets.map(target => join(targetWorktree(config, target), target.managedPrefix)),
        ])].sort();
    const adoptionKey = JSON.stringify(outputs), at = new Date().toISOString();
    const cutoff = new Date(Date.parse(at) - config.retention.days * 86400_000).toISOString();
    const own = !options.store, dryRun = !!options.dryRun;
    const cancellation = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, cancellation.signal]) : cancellation.signal;
    const release = own && !dryRun ? await runnerLock(config.paths.runner, cancellation) : undefined;
    let store = options.store, lease;
    const expired = [];
    const skipped = [], blocked = [], counts = {};
    const check = () => signal.throwIfAborted();
    try {
        check();
        if (dryRun) {
            const reader = openInstance(config, true);
            try {
                const artifactPaths = await pruneInstanceArtifacts(config, undefined, { now: Date.parse(at), dryRun: true });
                const workspacePaths = await previewWorkspaces(agentRuntime(config), reader);
                const logPaths = await pruneRunLogs(config, reader, Date.parse(at), true);
                const sizes = await Promise.all([...artifactPaths, ...workspacePaths, ...logPaths].map(fileBytes));
                const availability = await Promise.all(outputs.map(outputState));
                const publicationAdoptionRequired = reader.meta('retention_publications') !== adoptionKey || outputs.some((output, index) => reader.meta('retention_adopted:' + hash(output)) !== availability[index]);
                for (const [index, output] of outputs.entries()) {
                    const state = availability[index];
                    if (state !== 'present' && state !== 'absent')
                        blocked.push(state);
                    if (state === 'absent' && output !== config.feed.directory && output !== manualOutput)
                        blocked.push('Configured publication output unavailable: ' + output);
                }
                return {
                    kind: 'preview', dryRun: true, cutoff,
                    items: config.retention.days ? reader.retention.countCandidates(cutoff) : 0,
                    itemSample: config.retention.days ? reader.retention.candidates(cutoff) : [],
                    counts: config.retention.days ? await reader.retention.previewSweep(cutoff, at) : {},
                    inventory: reader.retention.inventory(), workspacePaths, logPaths,
                    fileEstimateBytes: sizes.reduce((sum, n) => sum + n, 0), artifactPaths,
                    pendingFiles: reader.retention.files(),
                    pendingExports: reader.retention.exportIntents(),
                    publicationAdoptionRequired,
                    compact: options.compact ? await compactionSpace(config) : undefined,
                    expired, skipped, blocked,
                };
            }
            finally {
                reader.close();
            }
        }
        store ??= openInstance(config);
        if (own) {
            lease = randomUUID();
            store.acquireLease(lease);
        }
        // Availability changes bypass the daily interval so a newly checked-out
        // target can be adopted immediately. Missing targets still protect content.
        const availability = await Promise.all(outputs.map(outputState));
        const policy = JSON.stringify({ retention: config.retention, outputs, availability });
        const previous = store.meta('retention_checked');
        if (options.automatic && previous && store.meta('retention_policy') === policy && Date.parse(at) - Date.parse(previous) < 86400_000) {
            return { kind: 'skipped', dryRun: false, expired, skipped: ['daily interval'], blocked };
        }
        const before = store.retention.inventory();
        let pendingExports = [];
        try {
            await recoverContent(config, store);
            await initializePublications(config, store, signal);
            ({ pending: pendingExports } = await recoverExportPublications(store, { cutoff: config.retention.days ? cutoff : undefined, signal }));
            // Record each completed adoption independently. A missing target must not
            // force successful content-tree and Git-history scans to repeat.
            for (const [index, output] of outputs.entries()) {
                check();
                const state = availability[index];
                if (state !== 'present' && state !== 'absent') {
                    blocked.push(state);
                    continue;
                }
                const present = state === 'present';
                const key = 'retention_adopted:' + hash(output);
                if (!present && output !== config.feed.directory && output !== manualOutput) {
                    blocked.push('Configured publication output unavailable: ' + output);
                    continue;
                }
                if (store.meta(key) === state)
                    continue;
                if (present)
                    await adoptExportPublications(store, output, signal);
                check();
                store.assertLease();
                store.setMeta(key, state);
            }
            if (!blocked.length)
                store.setMeta('retention_publications', adoptionKey);
        }
        catch (error) {
            check();
            store.assertLease();
            blocked.push('Publication adoption/recovery incomplete: ' + String(error));
        }
        if (config.retention.days && !blocked.length) {
            for (;;) {
                check();
                const batch = store.retention.candidates(cutoff);
                if (!batch.length)
                    break;
                const removed = store.retention.removeItems(batch, at);
                expired.push(...batch.map(({ source, id }) => ({ source, id })));
                for (const [key, n] of Object.entries(removed))
                    counts[key] = (counts[key] ?? 0) + n;
                await new Promise(done => setImmediate(done));
            }
            for (const [key, n] of Object.entries(await store.retention.sweep(cutoff, at)))
                counts[key] = (counts[key] ?? 0) + n;
        }
        const workspaces = agentRuntime(config);
        const { files, skipped: retained } = await pruneWorkspaceReceipts(workspaces, store, signal);
        skipped.push(...retained);
        check();
        files.push(...await pruneWorkspaces(workspaces, store));
        files.push(...await pruneRunLogs(config, store, Date.parse(at)));
        files.push(...await pruneInstanceArtifacts(config, undefined, { now: Date.parse(at), signal }));
        check();
        const after = store.retention.reclaim();
        store.assertLease();
        // A completed check is throttled even when expiration is blocked or an
        // unowned file is retained. Manual cleanup always bypasses this interval.
        store.setMeta('retention_checked', at);
        store.setMeta('retention_policy', policy);
        if (!blocked.length)
            store.setMeta('retention_last', at);
        let compact;
        if (options.compact && own) {
            store.releaseLease(lease);
            lease = undefined;
            store.close();
            store = undefined;
            compact = await compactDatabase(config, signal);
        }
        return { kind: 'performed', dryRun: false, at, expired, counts, files, skipped, blocked, pendingExports, before, after, compact };
    }
    finally {
        if (own && store) {
            if (lease)
                store.releaseLease(lease);
            store.close();
        }
        await release?.();
    }
}
//# sourceMappingURL=cleanup.js.map
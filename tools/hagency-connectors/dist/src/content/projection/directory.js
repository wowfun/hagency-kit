import { DateTime } from 'luxon';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { validateRegistry } from '../../contracts/topics.mjs';
import { atomicWrite } from '../../platform/files.js';
import { resource } from '../../platform/resources.js';
import { ensureSafe, treeFiles } from '../../platform/tree.js';
import { itemPath, iterateAcceptedItems } from '../processing/summaries.js';
import { activeRelations, publication, recommendationManifest } from '../relations.js';
import { isAuthoredPath } from '../authored.js';
import { loadTopics } from '../topics.js';
import { canonical, explicitItemIdentity, itemDocument, itemHistory, identifyItem, identityKey, numbered } from './history.js';
import { loadOptionalAllocation, mergeAllocationMonotonic } from './allocation.js';
import { renderItem } from './render.js';
import { indexPage, localeManifest } from './navigation.js';
/** Incremental export never replays archive snapshots or replaces a directory. */
export async function generateDirectory(config, store, output, format, topicsFile, options) {
    const { signal } = options;
    await mkdir(output, { recursive: true });
    const { pending } = await recoverExportPublications(store, { root: output, signal });
    const pendingPaths = new Map(pending.map(row => [row.path, identityKey(row.source, row.id)]));
    const records = [...iterateAcceptedItems(store)], identify = identifyItem(records.map(record => record.item));
    const history = records.length ? await itemHistory(output, signal) : undefined;
    const files = new Set(), liveIds = new Map();
    const posts = new Map();
    const locations = new Map(), occupants = new Map(), numbers = new Map();
    const previousAllocationRaw = options.allocationFile && existsSync(options.allocationFile)
        ? await readFile(options.allocationFile, { encoding: 'utf8', signal })
        : undefined;
    const previousAllocation = previousAllocationRaw
        ? await loadOptionalAllocation(options.allocationFile, signal)
        : undefined;
    function reserveNumber(path) {
        const match = numbered(path);
        if (match) {
            const key = match[1] + '/' + match[2], number = Number(match[3]);
            if (!Number.isSafeInteger(number))
                throw new Error('Invalid item number: ' + path);
            numbers.set(key, Math.max(number, numbers.get(key) ?? 0));
        }
    }
    function reserve(path, id) {
        const name = canonical(path), paths = locations.get(id) ?? new Set();
        paths.add(name);
        locations.set(id, paths);
        const ids = occupants.get(name) ?? new Set();
        ids.add(id);
        occupants.set(name, ids);
    }
    if (previousAllocation) {
        for (const [group, maxNum] of Object.entries(previousAllocation.maxItemNumbers)) {
            numbers.set(group, Math.max(numbers.get(group) ?? 0, maxNum));
        }
        for (const [idKey, paths] of Object.entries(previousAllocation.liveIdentities)) {
            for (const p of paths) {
                reserve(p, idKey);
                reserveNumber(p);
            }
        }
        for (const [idKey, paths] of Object.entries(previousAllocation.tombstoneIdentities)) {
            for (const p of paths) {
                reserve(p, idKey);
                reserveNumber(p);
            }
        }
        for (const p of previousAllocation.deletedPaths ?? [])
            reserveNumber(p);
        if (previousAllocation.legacyUrlClaims) {
            for (const record of records) {
                const idKey = identityKey(record.item.source, record.item.id);
                for (const u of [record.item.url, record.item.discussion?.url]) {
                    if (!u)
                        continue;
                    const claim = previousAllocation.legacyUrlClaims[identityKey(record.item.source, u)];
                    if (claim) {
                        for (const p of [...claim.live, ...claim.deleted]) {
                            reserve(p, idKey);
                            reserveNumber(p);
                        }
                    }
                }
            }
        }
    }
    function observe(path, text) {
        const doc = itemDocument(path, text);
        liveIds.delete(path);
        posts.delete(path);
        if (!doc)
            return;
        const id = identify(path, doc.fields);
        if (id) {
            reserve(path, id);
            liveIds.set(path, id);
        }
        if (format !== 'jekyll' || !doc.front)
            return;
        const post = publication(path, text, null, doc.front);
        if (!post)
            return;
        const topDir = path.includes('/') ? path.split('/')[0] : undefined;
        const sources = topDir && !isAuthoredPath(path) ? [topDir] : [];
        for (const tag of Array.isArray(doc.fields.tags) ? doc.fields.tags : [])
            if (typeof tag === 'string' && /^source\/[a-z0-9_-]+$/.test(tag) && tag !== 'source/clippings')
                sources.push(tag.slice(7));
        posts.set(path, { ...post, sources });
    }
    for await (const path of treeFiles(output)) {
        signal?.throwIfAborted();
        files.add(path);
        reserveNumber(path);
        if (!/\.(md|json)$/.test(path) || (!history && (format !== 'jekyll' || !path.endsWith('.md'))))
            continue;
        const bytes = await readFile(join(output, path), { signal });
        observe(path, bytes.toString());
        history?.observed(path, bytes);
    }
    if (history)
        for (const path of history.paths)
            reserveNumber(path);
    const missing = new Set(records.map(record => identityKey(record.item.source, record.item.id)).filter(key => !locations.has(key)));
    // Default export only needs proof that an item existed. Rebuild examines all
    // historical identities to detect ambiguous reuse of deleted paths.
    if (history && (options.rebuild || missing.size))
        for await (const [path, body] of history.items()) {
            const fields = itemDocument(path, body.toString())?.fields;
            const key = fields && identify(path, fields);
            if (key) {
                reserve(path, key);
                missing.delete(key);
            }
            if (!options.rebuild && !missing.size)
                break;
        }
    const incoming = await loadTopics(config.feed.topics);
    const previous = existsSync(topicsFile) ? await loadTopics(topicsFile) : { version: 1, topics: [] };
    const registry = validateRegistry({ version: 1, topics: [...previous.topics, ...incoming.topics.filter(topic => !previous.topics.some(old => old.id === topic.id))] });
    const topicIds = new Map(registry.topics.map(topic => [topic.id, topic.replacedBy ?? topic.id]));
    let written = 0;
    async function write(path, body, exclusive = false) {
        signal?.throwIfAborted();
        store.assertLease();
        const destination = await ensureSafe(output, path);
        if (files.has(path) && (await readFile(destination, { signal })).equals(Buffer.from(body)))
            return;
        if (exclusive) {
            await mkdir(dirname(destination), { recursive: true });
            // Another writer may have created this path since the initial scan.
            // Refuse that collision instead of replacing their bytes.
            await writeFile(destination, body, { flag: 'wx', signal });
        }
        else
            await atomicWrite(destination, body, signal);
        files.add(path);
        observe(path, body);
        written++;
    }
    for (const record of records) {
        signal?.throwIfAborted();
        const { source, id } = record.item, key = identityKey(source, id), known = [...(locations.get(key) ?? [])];
        const existing = known.filter(path => files.has(path) || files.has('_translations/zh-CN/' + path));
        // Multiple live paths for one identity cannot be chosen automatically.
        if (existing.length > 1)
            continue;
        // Existing or deleted history blocks regeneration unless explicitly requested.
        const resuming = existing.length === 1 && pendingPaths.get(existing[0]) === key;
        if (!options.rebuild && known.length && !resuming)
            continue;
        let path = existing[0] ?? known[0];
        // A deleted path used by different identities cannot safely be restored.
        if (path && !existing.length && occupants.get(path)?.size !== 1)
            continue;
        // Either language may now contain authored content or a different item.
        if (path && [path, '_translations/zh-CN/' + path].some(name => files.has(name) && liveIds.get(name) !== key))
            continue;
        if (!path) {
            const day = DateTime.fromISO(record.date).setZone(config.sources.find(s => s.id === source)?.timezone ?? config.timezone).toISODate();
            if (!day)
                throw new Error('Invalid item date: ' + source + '/' + id);
            const group = source + '/' + day.slice(0, 7) + '/' + day.slice(8), number = (numbers.get(group) ?? 0) + 1;
            path = itemPath(source, day, number).replace(/\.md$/, format === 'json' ? '.json' : '.md');
            numbers.set(group, number);
        }
        const topics = [...new Set(record.copy.topics.map(topic => {
                const resolved = topicIds.get(topic);
                if (!resolved)
                    throw new Error('Unknown stored topic: ' + topic);
                return resolved;
            }))];
        // A worktree may contain multiple formats. Rebuild keeps both the known
        // pathname and its representation; the target format selects new paths.
        const intent = store.retention.exportIntent(output, path, source, id).changes || pendingPaths.get(path) === key;
        const representations = path.endsWith('.json')
            ? [[path, JSON.stringify({ schemaVersion: 1, evidenceTrust: 'untrusted', ...record }, null, 2) + '\n']]
            : ['en', 'zh-CN'].map(locale => [
                locale === 'en' ? path : '_translations/zh-CN/' + path,
                renderItem(record, locale, topics),
            ]);
        for (const [index, [name, body]] of representations.entries()) {
            // An interrupted export only fills missing representations. A local edit
            // to a previously written file remains authoritative.
            if (!resuming || options.rebuild || !files.has(name))
                await write(name, body, !options.rebuild);
            if (intent && index === 0)
                store.recordPublications([[source, id]], false, signal);
        }
        if (intent)
            store.retention.exportDone(output, path);
    }
    signal?.throwIfAborted();
    store.assertLease();
    if (JSON.stringify(previous) !== JSON.stringify(registry) || !existsSync(topicsFile))
        await atomicWrite(topicsFile, JSON.stringify(registry, null, 2) + '\n', signal);
    if (options.allocationFile) {
        const nextAllocation = mergeAllocationMonotonic(previousAllocation, numbers, files, liveIds);
        const nextAllocationRaw = JSON.stringify(nextAllocation, null, 2) + '\n';
        if (previousAllocationRaw !== nextAllocationRaw) {
            await atomicWrite(options.allocationFile, nextAllocationRaw, signal);
        }
    }
    if (format === 'jekyll') {
        const at = new Date().toISOString(), sources = new Set();
        for (const post of posts.values())
            for (const source of post.sources)
                sources.add(source);
        for (const locale of ['en', 'zh-CN']) {
            const prefix = locale === 'en' ? '' : '_translations/zh-CN/';
            const defaults = JSON.parse(await readFile(join(config.feed.locales ?? resource('locales'), locale + '.json'), 'utf8'));
            const localePath = prefix + '_locale.yml';
            const old = files.has(localePath) ? parse(await readFile(await ensureSafe(output, localePath), 'utf8')) : {};
            const manifest = localeManifest(defaults, old, [...sources].map(id => ({ id, name: config.sources.find(source => source.id === id)?.name })), registry, locale);
            await write(prefix + '_locale.yml', JSON.stringify(manifest, null, 2) + '\n');
            if (!files.has(prefix + 'index.md'))
                await write(prefix + 'index.md', indexPage(locale));
            for (const source of sources) {
                if (!files.has(prefix + source + '/index.md'))
                    await write(prefix + source + '/index.md', indexPage(locale, { id: source, name: manifest.tag_labels['source/' + source] }));
            }
        }
        const byHash = new Map();
        for (const post of posts.values())
            byHash.set(post.hash, [...(byHash.get(post.hash) ?? []), post.path]);
        const pathFor = (path, hash) => posts.get(path)?.hash === hash ? path : byHash.get(hash)?.length === 1 ? byHash.get(hash)[0] : path;
        const relations = activeRelations(store, at).map(row => ({ ...row, left_path: pathFor(row.left_path, row.left_hash), right_path: pathFor(row.right_path, row.right_hash) }));
        if (relations.length > 0 || store.meta('relation_policy') || !files.has('_recommendations.json')) {
            await write('_recommendations.json', JSON.stringify(await recommendationManifest(posts, store, at, relations), null, 2) + '\n');
        }
    }
    return { output, format, written, items: records.length };
}
/** Adopt identifiable current files and Git history before enabling age deletion. */
export async function adoptExportPublications(store, output, signal) {
    const identify = identifyItem(store.retention.publicationHints());
    const history = await itemHistory(output, signal);
    const found = new Set();
    const batch = [];
    function inspect(path, body) {
        signal?.throwIfAborted();
        const document = itemDocument(path, body.toString());
        const key = document && identify(path, document.fields);
        if (!key || found.has(key))
            return;
        found.add(key);
        batch.push(JSON.parse(key));
        if (batch.length === 256)
            store.recordPublications(batch.splice(0), false, signal);
    }
    for await (const path of treeFiles(output)) {
        signal?.throwIfAborted();
        if (!/\.(md|json)$/.test(path))
            continue;
        const body = await readFile(join(output, path), { signal });
        inspect(path, body);
        history.observed(path, body);
    }
    for await (const [path, body] of history.items())
        inspect(path, body);
    if (batch.length)
        store.recordPublications(batch, false, signal);
}
export async function recoverExportPublications(store, { root, cutoff, signal } = {}) {
    const intents = store.retention.exportIntents(root);
    const pending = [];
    for (const row of intents) {
        signal?.throwIfAborted();
        const paths = row.path.endsWith('.json') ? [row.path] : [row.path, '_translations/zh-CN/' + row.path];
        const key = identityKey(row.source, row.id);
        let matches;
        try {
            const output = await lstat(row.root).catch(error => {
                if (error.code !== 'ENOENT')
                    throw error;
            });
            if (output && !output.isDirectory())
                throw new Error('Export output is not a regular directory');
            matches = output ? await Promise.all(paths.map(async (path) => {
                try {
                    const destination = await ensureSafe(row.root, path);
                    if (!(await lstat(destination)).isFile())
                        return false;
                    const document = itemDocument(path, await readFile(destination, { encoding: 'utf8', signal }));
                    return !!document && explicitItemIdentity(document.fields) === key;
                }
                catch (error) {
                    if (error.code === 'ENOENT')
                        return false;
                    throw error;
                }
            })) : paths.map(() => false);
        }
        catch (error) {
            signal?.throwIfAborted();
            pending.push({ ...row, reason: 'Output could not be inspected: ' + String(error) });
            continue;
        }
        if (matches.some(Boolean))
            store.recordPublications([[row.source, row.id]], false, signal);
        if (matches.every(Boolean) || cutoff && row.prepared_at < cutoff) {
            store.assertLease();
            store.retention.exportDone(row.root, row.path);
        }
        else {
            pending.push({ ...row, reason: 'Expected export representations are missing or belong to another item' });
        }
    }
    return { pending };
}
//# sourceMappingURL=directory.js.map
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { configuration, createInstanceContext, instancePaths } from '../../instance/index.js';
import { backupDatabase } from '../../storage/index.js';
import { hnScore } from '../../contracts/scoring.js';
import { mapLimit } from '../../platform/concurrency.js';
import { errorText } from '../../platform/errors.js';
import { Http, HttpError } from '../../platform/http/client.js';
import { nowIso } from '../../platform/time.js';
import { array, parseFeedDocument, xml } from '../../sources/index.js';
import { openDatabase } from '../../storage/index.js';
import { importArchives } from '../archives.js';
import { candidatesFor, historicalWindow, reconcileSelection, selectionRange } from './select.js';
export async function rankItems(config, store, options = {}, http = new Http(store, undefined, options.signal)) {
    options.signal?.throwIfAborted();
    const sources = config.sources.filter(source => source.enabled && source.selection && (!options.source || source.id === options.source));
    if (options.source && !sources.length)
        throw new Error('Unknown, disabled or unranked source: ' + options.source);
    await importArchives(config, store, options.signal);
    const at = options.at ?? nowIso(), blocked = new Set(), errors = new Map();
    async function response(url, spacing, transport, ttl) {
        const key = 'ranking_retry:' + new URL(url).origin, retry = store.meta(key);
        if (retry) {
            const state = JSON.parse(retry);
            if (Date.parse(state.at) > Date.parse(at))
                throw new HttpError(state.message, state.status, state.at);
        }
        try {
            return await http.get(url, spacing, transport);
        }
        catch (error) {
            options.signal?.throwIfAborted();
            store.assertLease();
            if (error instanceof HttpError && (error.retryAt || error.status === 403)) {
                const retryAt = error.retryAt ?? new Date(Date.parse(at) + ttl).toISOString();
                store.setMeta(key, JSON.stringify({ at: retryAt, message: errorText(error), status: error.status }));
            }
            throw error;
        }
    }
    function block(key, error) { blocked.add(key); const notes = errors.get(key) ?? []; notes.push(errorText(error)); errors.set(key, notes); }
    for (const source of sources) {
        const range = selectionRange(source, at);
        const candidates = candidatesFor(store, source, options.history ? undefined : range).filter(candidate => options.history || candidate.day >= range.firstDay && candidate.day <= range.lastDay);
        if (source.selection.method === 'hn-engagement') {
            // Network requests remain outside SQLite transactions. Commit each bounded
            // batch's score and native metrics under one lease check.
            const due = candidates.filter(candidate => {
                const observedAt = candidate.inactive
                    ? (typeof candidate.item.metadata?.rankingInactiveAt === 'string' ? candidate.item.metadata.rankingInactiveAt : undefined)
                    : candidate.ranking?.observedAt;
                return !(observedAt && Date.parse(at) >= Date.parse(observedAt) && Date.parse(at) - Date.parse(observedAt) < 3600_000);
            });
            for (let offset = 0; offset < due.length; offset += 8) {
                const batch = due.slice(offset, offset + 8);
                const results = await mapLimit(batch, 8, async (candidate) => {
                    options.signal?.throwIfAborted();
                    try {
                        const { item } = candidate;
                        if (!/^\d+$/.test(item.id))
                            throw new Error('Invalid HN native ID');
                        const raw = await response('https://hacker-news.firebaseio.com/v0/item/' + item.id + '.json', 0, 'fetch', 3600_000);
                        const story = JSON.parse(raw.body);
                        if (story && String(story.id) === item.id && (story.dead || story.deleted))
                            return { candidate, fetchedAt: raw.fetchedAt, inactive: true };
                        if (!story || String(story.id) !== item.id || story.type !== 'story')
                            throw new Error('HN story unavailable: ' + item.id);
                        const score = hnScore(story.score, story.descendants);
                        if (score === undefined)
                            throw new Error('HN interaction metrics unavailable: ' + item.id);
                        const ranking = { method: 'hn-engagement', score, observedAt: raw.fetchedAt };
                        const metrics = { score: story.score, comments: story.descendants };
                        return { candidate, fetchedAt: raw.fetchedAt, ranking, metrics };
                    }
                    catch (error) {
                        options.signal?.throwIfAborted();
                        return { candidate, error };
                    }
                });
                try {
                    store.recordRankings(results.map(result => ({ source: source.id, id: result.candidate.item.id, stream: result.candidate.item.stream, fetchedAt: result.fetchedAt, inactive: result.inactive, ranking: result.ranking, metrics: result.metrics })), undefined, options.signal);
                    for (const result of results)
                        if ('error' in result)
                            block(source.id + '/' + result.candidate.day, result.error);
                }
                catch (error) {
                    options.signal?.throwIfAborted();
                    store.assertLease();
                    for (const result of results)
                        block(source.id + '/' + result.candidate.day, error);
                }
            }
        }
        else {
            const snapshots = new Map(store.selection.snapshots(source.id).map(row => [row.stream.toLowerCase() + '/' + row.window, row.observed_at]));
            const ttl = source.intervalHours * 3600_000;
            const requests = new Map();
            for (const candidate of candidates) {
                const window = options.history ? historicalWindow(candidate.day, at, source.timezone) : 'week';
                const key = candidate.item.stream + '/' + window, request = requests.get(key) ?? { stream: candidate.item.stream, window, days: new Set() };
                request.days.add(candidate.day);
                requests.set(key, request);
            }
            for (const request of requests.values()) {
                options.signal?.throwIfAborted();
                const matching = new Map(candidates.filter(candidate => candidate.item.stream.toLowerCase() === request.stream.toLowerCase() && (options.history ? historicalWindow(candidate.day, at, source.timezone) : 'week') === request.window).map(candidate => [candidate.item.id, candidate]));
                const snapshotAt = snapshots.get(request.stream.toLowerCase() + '/' + request.window);
                if (snapshotAt && Date.parse(at) >= Date.parse(snapshotAt) && Date.parse(at) - Date.parse(snapshotAt) < ttl
                    && ![...matching.values()].some(candidate => Date.parse(candidate.firstSeen) > Date.parse(snapshotAt)))
                    continue;
                const url = `https://www.reddit.com/r/${encodeURIComponent(request.stream)}/top.rss?t=${request.window}&limit=100`;
                try {
                    const channel = source.streams.find(stream => stream.id.toLowerCase() === request.stream.toLowerCase())?.routes.find(channel => channel.kind === 'feed' && channel.enabled);
                    const raw = await response(url, 60000, channel?.transport ?? 'curl', ttl);
                    store.assertLease();
                    options.signal?.throwIfAborted();
                    const notes = [];
                    const document = xml(raw.body), size = array(document.feed?.entry ?? document.rss?.channel?.item ?? document.RDF?.item).length;
                    const items = parseFeedDocument(document, { source: source.id, stream: request.stream, channel: 'rank-rss', observedAt: raw.fetchedAt, timezone: source.timezone }, notes, request.window);
                    store.assertLease();
                    options.signal?.throwIfAborted();
                    store.recordRankings(items.filter(row => row.ranking && matching.has(row.id)).map(row => ({ source: source.id, id: row.id, stream: row.stream, ranking: row.ranking, metrics: { rank: row.ranking.rank } })), { source: source.id, stream: request.stream, window: request.window, at: raw.fetchedAt });
                    if (size === 0)
                        for (const day of request.days) {
                            const key = source.id + '/' + day;
                            const messages = errors.get(key) ?? [];
                            messages.push(`The ${request.stream}/${request.window} RSS ranking is empty; unmatched candidates have unknown rank.`);
                            errors.set(key, messages);
                        }
                }
                catch (error) {
                    options.signal?.throwIfAborted();
                    store.assertLease();
                    for (const day of request.days)
                        block(source.id + '/' + day, error);
                }
            }
        }
    }
    const reports = reconcileSelection(config, store, { source: options.source, history: options.history, at, blocked, signal: options.signal });
    for (const report of reports)
        report.notes.push(...errors.get(report.source + '/' + report.day) ?? []);
    return reports;
}
// Preview uses an isolated database, including imported archive copies.
// It never initializes the real database or writes the content tree.
export async function previewRank(config, options = {}) {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-rank-preview-'));
    let store;
    try {
        const isolated = createInstanceContext({ ...configuration(config), storage: { dataDir: root } }, instancePaths({ workspace: root, dataDir: root }));
        const database = isolated.paths.database;
        await mkdir(dirname(database), { recursive: true, mode: 0o700 });
        if (existsSync(config.paths.database)) {
            await backupDatabase(config.paths.database, database);
        }
        store = openDatabase(database);
        return await rankItems(isolated, store, options);
    }
    finally {
        store?.close();
        if (dirname(resolve(root)) !== resolve(tmpdir()))
            throw new Error('Invalid temporary preview directory');
        await rm(root, { recursive: true, force: true });
    }
}
//# sourceMappingURL=rank.js.map
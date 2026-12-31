import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { configuredAgent, createAgentResolver, generateBatch, paidTask, pruneWorkspaces, recoverableAttempt, reportSkill, resolveAgent } from '../../agent/index.js';
import { ConnectorError } from '../../contracts/errors.js';
import { ArtifactError, validateArtifact, validateRegistry } from '../../contracts/topics.mjs';
import { inItemWindow, resolveItemWindow } from '../../contracts/window.js';
import { agentRuntime } from '../../instance/index.js';
import { errorText } from '../../platform/errors.js';
import { hash } from '../../platform/hash.js';
import { Http } from '../../platform/http/client.js';
import { nowIso } from '../../platform/time.js';
import { safeUrl } from '../../platform/url.js';
import { enrichItem, enrichmentInterval } from '../../sources/index.js';
import { importArchives } from '../archives.js';
import { admitsPublication, publicationScope } from '../publications.js';
import { reconcileSelection } from '../selection/select.js';
import { applyTopics, loadTopics } from '../topics.js';
import { loadOptionalAllocation } from '../projection/allocation.js';
import { transcriptStep } from './transcript.js';
export function summaryItem(item, maxChars) {
    const normalize = (value) => value.normalize('NFKC').replace(/\s+/g, ' ').trim();
    const comments = item.discussion?.comments.slice(0, 10).map(comment => ({ ...comment, text: normalize(comment.text).slice(0, 600), author: normalize(comment.author) }));
    return { source: item.source, id: item.id, title: normalize(item.title), text: normalize(item.text).slice(0, maxChars), ...(item.author ? { author: normalize(item.author) } : {}), ...(item.media?.length ? { media: item.media.slice(0, 6) } : {}), ...(item.articleQuote ? { articleQuote: item.articleQuote } : {}), ...(comments?.length ? { discussion: { comments } } : {}) };
}
export function summaryKey(item, agent, skillHash) {
    return hash({ ...summaryItem(item, agent.maxItemChars), ...(item.metadata?.transcriptRecipe ? { transcriptRecipe: item.metadata.transcriptRecipe } : {}), skillHash, contractVersion: 2, summaryRevision: 3 });
}
export function itemPath(source, day, number) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(source) || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isSafeInteger(number) || number < 1)
        throw new Error('Invalid item path components');
    return `${source}/${day.slice(0, 7)}/${day.slice(8)}/item-${number}.md`;
}
export function eligible(item, firstSeen, cutoff, source, window) {
    if (item.metadata?.hgcnExplicitAdmission === true)
        return true;
    // Source/date gate shared by the conservative probe scan and final planning
    // check. SQL date scans below must remain a superset of this predicate.
    if (!(window ? inItemWindow(item, firstSeen, window) : Date.parse(item.basis === 'observed' ? firstSeen : item.publishedAt) >= Date.parse(cutoff)))
        return false;
    if (item.source === 'x' && item.kind === 'repost')
        return false;
    if (item.source === 'arxiv' && source.includeKeywords.length) {
        const text = (item.title + ' ' + item.text).toLowerCase();
        return source.includeKeywords.some(word => text.includes(word.toLowerCase()));
    }
    return true;
}
export function* iterateAcceptedItems(store) {
    const scope = publicationScope(store);
    const query = store.projections.acceptedPage;
    let source = '', id = '';
    while (true) {
        const rows = query(source, id);
        if (!rows.length)
            return;
        for (const row of rows) {
            const record = JSON.parse(row.accepted);
            if (admitsPublication(record.item, record.firstSeen, row.published === 1, scope))
                yield { ...record, published: row.published === 1 };
        }
        ({ source, id } = rows.at(-1));
    }
}
export function acceptedItems(store) { return [...iterateAcceptedItems(store)]; }
export async function summarize(config, store, options = {}, generator = generateBatch, at = nowIso(), prepare = enrichItem) {
    options.signal?.throwIfAborted();
    const resolver = createAgentResolver(options.resolveAgent ?? (generator === generateBatch ? resolveAgent : configuredAgent));
    const agents = new Map();
    const sourceErrors = [];
    const window = resolveItemWindow(options, store.meta('cutoff'), at);
    const cutoff = window.since;
    const sources = config.sources.filter(source => source.enabled && (!options.source || source.id === options.source));
    const admissionsOnly = new Set(options.admissionsOnlySources ?? []);
    const allocatedIdentities = new Set();
    const allocatedUrls = new Set();
    if (!options.rebuild && !options.refresh) {
        const candidateAllocPaths = new Set();
        for (const target of config.targets) {
            if (target.auxiliaryFiles.includes('config/allocation.json') || target.format === 'jekyll') {
                const wt = resolve(target.worktree ?? join(config.paths.dataDir, 'repositories', target.id));
                candidateAllocPaths.add(join(wt, 'config', 'allocation.json'));
            }
        }
        if (config.feed.directory) {
            candidateAllocPaths.add(resolve(config.feed.directory, '..', 'config', 'allocation.json'));
        }
        for (const allocPath of candidateAllocPaths) {
            if (!existsSync(allocPath))
                continue;
            const alloc = await loadOptionalAllocation(allocPath, options.signal);
            if (!alloc)
                continue;
            for (const idKey of Object.keys(alloc.liveIdentities))
                allocatedIdentities.add(idKey);
            for (const idKey of Object.keys(alloc.tombstoneIdentities))
                allocatedIdentities.add(idKey);
            for (const uk of Object.keys(alloc.legacyUrlClaims ?? {}))
                allocatedUrls.add(uk);
        }
    }
    const alreadyAllocated = (item) => !options.rebuild &&
        !options.refresh &&
        item.metadata?.hgcnExplicitAdmission !== true &&
        (allocatedIdentities.has(JSON.stringify([item.source, item.id])) ||
            (!!item.url && allocatedUrls.has(JSON.stringify([item.source, item.url]))) ||
            (!!item.discussion?.url && allocatedUrls.has(JSON.stringify([item.source, item.discussion.url]))));
    const scopeEligible = (item, firstSeen, source) => !alreadyAllocated(item) &&
        (!admissionsOnly.has(source.id) || item.metadata?.hgcnExplicitAdmission === true) &&
        eligible(item, firstSeen, cutoff, source, window);
    const sourceById = new Map(sources.map(source => [source.id, source]));
    if (options.source && !sources.length)
        throw new Error('Unknown or disabled source: ' + options.source);
    await importArchives(config, store, options.signal);
    const windows = publicationScope(store) ?? {};
    for (const source of sources)
        windows[source.id] = window;
    store.setMeta('publication_windows', JSON.stringify(windows));
    reconcileSelection(config, store, { source: options.source, at, signal: options.signal });
    const skillHashes = new Map(await Promise.all(sources.map(async (source) => [source.id, hash(await reportSkill([source.id]))])));
    const http = new Http(store, undefined, options.signal);
    let registry = await loadTopics(config.feed.topics), generated = 0, deferred = false, runtimeFailures = 0;
    function checkRegistryBudget() {
        const chars = JSON.stringify({ contractVersion: 2, topics: registry, items: [] }).length;
        if (chars >= config.agent.maxInputChars)
            throw new Error(`Topic registry uses ${chars} characters, exceeding agent.maxInputChars=${config.agent.maxInputChars} before any item. Increase maxInputChars (up to 24000) or shorten topic descriptions through topics apply, preserving IDs and aliases.`);
        if (chars >= config.agent.maxInputChars * 0.8)
            console.warn(`Topic registry uses ${chars}/${config.agent.maxInputChars} input characters; shorten descriptions or increase agent.maxInputChars before item headroom runs out.`);
    }
    checkRegistryBudget();
    // Prepare the planning statements once per run, not once per item.
    const planning = {
        remove: store.jobs.removePlanning,
        excluded: store.jobs.excluded,
        job: store.jobs.find,
        insert: store.jobs.plan,
        update: store.jobs.updateEvidence,
        retry: store.jobs.retry,
        accepted: store.jobs.accepted,
        archived: store.jobs.onlyArchived,
        attempts: store.jobs.attempts,
        present: store.jobs.updateAccepted,
        schedule: store.jobs.schedule,
    };
    const admitted = (job) => {
        const source = sourceById.get(job.source);
        return !!source && !planning.excluded(job.source, job.id) && scopeEligible(job.item, job.firstSeen, source);
    };
    async function releaseBatch(id, workspace) {
        store.assertLease();
        store.batches.remove(id);
        store.models.clearTaskWorkspaces(id);
        if (workspace)
            await rm(workspace, { recursive: true, force: true });
    }
    // Recover a saved artifact before spending another ACP attempt.
    async function accept(batch, result, validated, extraWorkspace) {
        store.assertLease();
        options.signal?.throwIfAborted();
        const input = JSON.parse(batch.input);
        const { output, registry: validatedRegistry } = validated ?? validateArtifact(result, input);
        const jobs = JSON.parse(batch.jobs);
        const previous = await loadTopics(config.feed.topics);
        const admittedJobs = jobs.map(admitted), hasAdmitted = admittedJobs.some(Boolean);
        const usedTopics = new Set(output.items.filter((_copy, i) => admittedJobs[i]).flatMap(copy => copy.topics));
        const next = validateRegistry({ version: 1, topics: [...input.topics.topics, ...output.newTopics.filter(topic => usedTopics.has(topic.id))] });
        if (![input.topics, next, validatedRegistry].some(candidate => hash(previous) === hash(validateRegistry(candidate))))
            throw new ArtifactError('Topic registry changed while a task was running; regenerate with the current registry');
        store.assertLease();
        // A previous acceptance may have flushed topics before its DB commit.
        // Preserve those durable IDs when recovery now admits only part of the batch.
        if (hasAdmitted)
            await applyTopics(config.feed.topics, { version: 1, topics: [...previous.topics, ...next.topics.filter(topic => !previous.topics.some(old => old.id === topic.id))] }, hash(previous), options.signal);
        options.signal?.throwIfAborted();
        if (hasAdmitted)
            registry = await loadTopics(config.feed.topics);
        store.acceptSummaries(batch.id, jobs.map((job, i) => {
            const copy = output.items[i];
            const accepted = { item: job.item, copy, firstSeen: job.firstSeen, date: job.item.basis === 'observed' ? job.firstSeen : job.item.publishedAt, dateBasis: job.item.basis === 'observed' ? 'observed' : 'published', updated: at };
            return { source: job.source, id: job.id, key: job.key, copy: JSON.stringify(copy), topics: JSON.stringify(output.newTopics.filter(topic => copy.topics.includes(topic.id))), admitted: !!admittedJobs[i], accepted: JSON.stringify(accepted), at };
        }));
        for (const dir of new Set([batch.workspace, extraWorkspace].filter(Boolean))) {
            await rm(dir, { recursive: true, force: true });
        }
        generated += jobs.filter((job, i) => admittedJobs[i] && store.isSelected(job.source, job.id)).length;
    }
    const unfinished = store.batches.recoverable();
    for (const batch of unfinished) {
        if (!JSON.parse(batch.jobs).every(job => sources.some(source => source.id === job.source)))
            continue;
        let artifact;
        if (!batch.workspace || !await recoverableAttempt(store, batch.workspace, batch.id, JSON.parse(batch.input))) {
            await releaseBatch(batch.id, batch.workspace);
            continue;
        }
        try {
            artifact = JSON.parse(await readFile(join(batch.workspace, 'result.json'), 'utf8'));
        }
        catch (error) {
            if (error.code !== 'ENOENT' && !(error instanceof SyntaxError))
                throw error;
        }
        if (artifact) {
            try {
                await accept(batch, artifact);
            }
            catch (error) {
                if (!(error instanceof ArtifactError))
                    throw error;
                await releaseBatch(batch.id, batch.workspace);
            }
        }
        else
            await releaseBatch(batch.id, batch.workspace);
    }
    store.jobs.exhaust(JSON.stringify(sources.map(source => source.id)));
    await pruneWorkspaces(agentRuntime(config), store);
    // Probe only if potentially useful work exists. Keep selection/exclusion and
    // archived-without-summary rules aligned with the final per-row check below;
    // the policy INSERT intentionally also models refresh/unfinished-job state.
    const queue = store.summaryQueue({ window, subscription: options.subscription, admissionsOnlySources: options.admissionsOnlySources });
    let eligibleCandidates = options.since === undefined ? null : 0;
    function hasEligibleItems(source) {
        let found = false;
        for (const row of queue.potential(source.id, !!(options.rebuild || options.refresh))) {
            if (!scopeEligible(JSON.parse(row.data), row.first_seen, source))
                continue;
            if (eligibleCandidates === null)
                return true;
            eligibleCandidates++;
            found = true;
        }
        return found;
    }
    for (const source of sources) {
        // An inherited identity still has to be refreshed when eligible accepted
        // copies exist, since a changed model/effort/version can invalidate them.
        if (!hasEligibleItems(source))
            continue;
        const route = options.modelRoute ? await options.modelRoute(source.id) : { ...agentRuntime(config), ...source.agent };
        if (!route) {
            deferred = true;
            continue;
        }
        const skillHash = skillHashes.get(source.id);
        let agent;
        try {
            agent = await resolver(route, options.signal);
        }
        catch (error) {
            options.signal?.throwIfAborted();
            store.assertLease();
            if (error instanceof ConnectorError && ['CONFIG_CHANGED', 'RUN_SUPERSEDED'].includes(error.code))
                throw error;
            sourceErrors.push({ source: source.id, error: errorText(error) });
            continue;
        }
        options.signal?.throwIfAborted();
        store.assertLease();
        agents.set(source.id, agent);
        const policy = hash({ keywords: source.includeKeywords, maxItemChars: agent.maxItemChars, skillHash, summaryRevision: 3, planningRevision: 3, enrichmentRefreshDays: config.collection.enrichmentRefreshDays });
        const windowPolicy = hash({ cutoff: store.meta('cutoff'), since: options.since, until: options.until, observedDays: options.observedDays });
        const changedPolicy = options.rebuild || options.refresh || store.meta('planning_policy:' + source.id) !== policy;
        if (changedPolicy || store.meta('planning_window:' + source.id) !== windowPolicy) {
            // This is incremental scheduling, not the full eligibility predicate:
            // the probe above is conservative; queued rows are rechecked below.
            // Policy changes revisit recent items and unfinished copies. Historical accepted
            // items require changed source facts or an explicit refresh/rebuild.
            const refreshSince = new Date(Date.parse(at) - config.collection.enrichmentRefreshDays * 86400_000).toISOString();
            queue.plan(source.id, !!changedPolicy, !!(options.rebuild || options.refresh), refreshSince, policy, windowPolicy);
        }
        if (options.retryFailed)
            store.jobs.replanFailed(source.id);
        while (true) {
            options.signal?.throwIfAborted();
            const rows = queue.planning(source.id, at);
            if (!rows.length)
                break;
            for (const row of rows) {
                options.signal?.throwIfAborted();
                if (row.due_at && Date.parse(at) >= Date.parse(row.first_seen) + config.collection.enrichmentRefreshDays * 86400_000) {
                    planning.remove(source.id, row.id);
                    continue;
                }
                let item = JSON.parse(row.data);
                // Final gate for both new policy scans and trigger-enqueued facts. See
                // potential/hasEligibleItems above and the eligibility matrix regression.
                if (!store.isSelected(source.id, row.id) || planning.archived(source.id, row.id) && !options.refresh && !options.rebuild || planning.excluded(source.id, row.id) || !scopeEligible(item, row.first_seen, source)) {
                    planning.remove(source.id, row.id);
                    continue;
                }
                safeUrl(item.url);
                item = await prepare(item, store, http, !!(options.rebuild || options.refresh), at);
                if (item.source === 'podcast') {
                    if (options.rebuild)
                        store.setMeta('podcast_rebuild:' + JSON.stringify([item.source, item.id]), randomUUID());
                    item = (await transcriptStep(item, store, agent, false, options.signal)).item;
                }
                options.signal?.throwIfAborted();
                const key = summaryKey(item, agent, skillHash);
                const previous = planning.job(source.id, row.id);
                if (!previous || previous.cache_key !== key || options.rebuild)
                    planning.insert(source.id, row.id, key, JSON.stringify({ item, firstSeen: row.first_seen }));
                else {
                    const data = JSON.stringify({ item, firstSeen: row.first_seen });
                    if (data !== previous.data)
                        planning.update(data, source.id, row.id);
                    if (options.retryFailed && previous.state === 'failed')
                        planning.retry(source.id, row.id);
                    if (previous.state === 'ready') {
                        const old = planning.accepted(source.id, row.id);
                        const accepted = JSON.parse(old.accepted);
                        accepted.item = item; // Metrics/URL/date changes update presentation without another summary.
                        accepted.dateBasis = item.basis === 'observed' ? 'observed' : 'published';
                        accepted.date = accepted.dateBasis === 'observed' ? accepted.firstSeen : item.publishedAt;
                        const updated = JSON.stringify(accepted);
                        if (updated !== old.accepted)
                            planning.present(updated, source.id, row.id);
                    }
                }
                const interval = enrichmentInterval(item), nextRefresh = Date.parse(at) + interval;
                if (interval && nextRefresh < Date.parse(row.first_seen) + config.collection.enrichmentRefreshDays * 86400_000)
                    planning.schedule(new Date(nextRefresh).toISOString(), source.id, row.id);
                else
                    planning.remove(source.id, row.id);
            }
        }
    }
    let cursor = store.meta('round_robin') ?? '';
    const blockedJobs = new Set();
    const deferredRoutes = new Set();
    const routeKey = (agent) => hash({ backend: agent.backend, model: agent.model, effort: agent.effort, account: agent.account, maxDailyCalls: agent.maxDailyCalls, candidates: agent.candidates, fallback: agent.fallbackEnabled });
    let blockedCount = -1, blockedJson = '[]';
    // The due-time index requires sorting the entire pending queue per batch.
    // Walk the partial FIFO index instead; next_at still filters delayed retries.
    const eligibleJob = (job, source) => {
        const data = JSON.parse(job.data);
        return scopeEligible(data.item, data.firstSeen, source);
    };
    while (sources.length) {
        options.signal?.throwIfAborted();
        const start = (sources.findIndex(source => source.id === cursor) + 1) % sources.length;
        let chosen, jobs = [];
        if (blockedCount !== blockedJobs.size) {
            blockedJson = JSON.stringify([...blockedJobs]);
            blockedCount = blockedJobs.size;
        }
        const blocked = blockedJson;
        for (let offset = 0; offset < sources.length; offset++) {
            const source = sources[(start + offset) % sources.length];
            if (!agents.has(source.id))
                continue;
            // HN produces both article and discussion copy in two languages. Its output
            // can exceed the model's token limit even when a larger batch fits the input.
            const batchLimit = source.id === 'hackernews' ? Math.min(2, config.agent.maxBatchItems) : config.agent.maxBatchItems;
            const candidates = [];
            const routeDeferred = deferredRoutes.has(routeKey(agents.get(source.id)));
            for (const rows of [queue.cached(source.id, blocked), ...(routeDeferred && options.rebuild ? [] : [queue.pending(source.id, at, blocked, routeDeferred)])]) {
                for (const row of rows) {
                    if (eligibleJob(row, source))
                        candidates.push(row);
                    // Source rules are fixed for this run. Avoid decoding a rejected
                    // prefix for every batch; a later run reevaluates its current policy.
                    else
                        blockedJobs.add(row.source + '/' + row.id);
                    if (candidates.length === batchLimit)
                        break;
                }
                if (candidates.length === batchLimit)
                    break;
            }
            if (candidates.length) {
                chosen = source;
                jobs = candidates;
                break;
            }
        }
        if (!chosen)
            break;
        cursor = chosen.id;
        store.setMeta('round_robin', cursor);
        const agent = agents.get(chosen.id);
        const skillHash = skillHashes.get(chosen.id);
        if (chosen.id === 'podcast') {
            // Advance one episode node per visit, then rotate sources. Ready episodes
            // also stay single-item batches so their transcript dependencies stay fixed.
            jobs = jobs.slice(0, 1);
            const job = jobs[0], data = JSON.parse(job.data);
            const step = await transcriptStep(data.item, store, agent, true, options.signal, options.retryFailed);
            if (!step.ready) {
                if (step.error)
                    store.jobs.defer('Transcript: ' + step.error, step.failed ? 'failed' : 'pending', job.source, job.id);
                if (step.deferred) {
                    deferred = true;
                    deferredRoutes.add(routeKey(agent));
                }
                if (!step.performed)
                    blockedJobs.add(job.source + '/' + job.id);
                continue;
            }
            data.item = step.item;
            job.data = JSON.stringify(data);
            job.cache_key = summaryKey(step.item, agent, skillHash);
            store.jobs.replaceEvidence(job.cache_key, job.data, job.source, job.id);
        }
        checkRegistryBudget();
        const fixed = [], input = { contractVersion: 2, topics: registry, items: [] };
        let oversizedChars = 0;
        for (const job of jobs) {
            const data = JSON.parse(job.data);
            input.items.push(summaryItem(data.item, agent.maxItemChars));
            const chars = JSON.stringify(input).length;
            if (chars > agent.maxInputChars) {
                oversizedChars = chars;
                input.items.pop();
                break;
            }
            fixed.push({ source: job.source, id: job.id, key: job.cache_key, ...data });
        }
        if (!fixed.length) {
            store.jobs.fail(`Item and topic registry use ${oversizedChars} characters, exceeding agent.maxInputChars=${agent.maxInputChars}. Increase maxInputChars or lower maxItemChars, then use --retry-failed. No ACP attempt was spent.`, jobs[0].source, jobs[0].id);
            continue;
        }
        const cached = options.rebuild ? [] : fixed.map(job => store.jobs.cachedCopy(job.key)?.copy);
        const hasCached = cached.length === fixed.length && cached.every(Boolean);
        // A full cache can fail validation below. Quota deferral must also block
        // those rejected cached jobs rather than revisit the same batch this run.
        const blockUncached = () => fixed.forEach((job, index) => { if (!cached[index] || hasCached)
            blockedJobs.add(job.source + '/' + job.id); });
        const id = randomUUID();
        const batch = { id, input: JSON.stringify(input), jobs: JSON.stringify(fixed), workspace: '', state: 'prepared' };
        store.batches.create(id, batch.input, batch.jobs, '', 'prepared', at);
        if (!options.rebuild) {
            if (hasCached) {
                try {
                    const proposals = new Map();
                    for (const job of fixed) {
                        const row = store.jobs.cachedTopics(job.key);
                        for (const topic of JSON.parse(row?.topics ?? '[]'))
                            if (!registry.topics.some(current => current.id === topic.id))
                                proposals.set(topic.id, topic);
                    }
                    await accept(batch, { contractVersion: 2, items: cached.map(copy => JSON.parse(copy)), newTopics: [...proposals.values()] });
                    continue;
                }
                catch (error) {
                    if (!(error instanceof ArtifactError) && !(error instanceof SyntaxError))
                        throw error;
                    // Cached copy can outlive its topic assignments. A rejected cache is
                    // a miss; paid generation still owns the attempt and backoff budget.
                    store.rejectCachedSummaries(fixed, errorText(error));
                    if (fixed.some(job => planning.attempts(job.source, job.id).attempts >= 5)) {
                        await releaseBatch(id, batch.workspace);
                        continue;
                    }
                }
            }
        }
        // Persisted failures cross the queue boundary unchanged; the agent owns repair wording.
        let repair = jobs.find(job => job.error)?.error ?? undefined;
        let batchDeferred = false;
        if (deferredRoutes.has(routeKey(agent))) {
            await releaseBatch(id, batch.workspace);
            blockUncached();
            continue;
        }
        let paid;
        try {
            paid = await paidTask(store, agent, id, input, {
                signal: options.signal, resolver, owner: 'batch',
                beforeAttempt: () => {
                    if (!fixed.every(job => admitted(job) && store.isSelected(job.source, job.id)))
                        throw new ConnectorError('SELECTION_CHANGED', 'Selection changed before generation');
                },
                remaining: () => Math.min(...fixed.map(job => 5 - planning.attempts(job.source, job.id).attempts)),
                repair,
                begin: directory => { batch.workspace = directory; store.startSummaryAttempt(id, directory, fixed); },
                generate: (candidate, feedback, directory) => generator(candidate, input, feedback, directory, options.signal),
                validate: output => validateArtifact(output, input),
            });
        }
        catch (error) {
            if (!(error instanceof ConnectorError && error.code === 'SELECTION_CHANGED'))
                throw error;
            await releaseBatch(id, batch.workspace);
            fixed.forEach(job => blockedJobs.add(job.source + '/' + job.id));
            continue;
        }
        if (paid.result) {
            await accept(batch, paid.result.output, validateArtifact(paid.result.output, input), paid.workspace);
            runtimeFailures = 0;
            repair = undefined;
        }
        else if (paid.deferred) {
            deferred = true;
            batchDeferred = true;
            deferredRoutes.add(routeKey(agent));
        }
        else {
            repair = errorText(paid.error);
            runtimeFailures++;
        }
        if (batchDeferred) {
            // Quota/cooldown belongs to the execution route, not the content recipe.
            // A new run may choose another model without clearing content backoff.
            for (const job of fixed)
                store.jobs.clearError(job.source, job.id);
            await releaseBatch(id, paid.workspace ?? batch.workspace);
            blockUncached();
            continue;
        }
        if (repair) {
            store.failSummaryBatch(id, repair, fixed.map(job => {
                const row = planning.attempts(job.source, job.id);
                const next = new Date(Date.parse(at) + Math.min(6 * 3600_000, 900_000 * 2 ** (row.attempts - 1))).toISOString();
                return { source: job.source, id: job.id, state: row.attempts >= 5 ? 'failed' : 'pending', next };
            }));
            for (const dir of new Set([batch.workspace, paid.workspace].filter(Boolean))) {
                await rm(dir, { recursive: true, force: true });
            }
        }
        if (runtimeFailures >= 3)
            throw new Error('Three consecutive ACP runtime/transport failures; stopping this run');
    }
    if (options.runId)
        queue.recordTasks(options.runId, sources.map(source => source.id));
    let pending = 0, failed = 0;
    const jobErrors = [];
    for (const job of queue.unfinished(sources.map(source => source.id))) {
        if (!eligibleJob(job, sourceById.get(job.source)))
            continue;
        if (job.state === 'pending')
            pending++;
        else
            failed++;
        if (job.error)
            jobErrors.push({ source: job.source, id: job.id, error: job.error });
    }
    return { generated, pending, failed, deferred, window, eligibleCandidates, sourceErrors, jobErrors };
}
//# sourceMappingURL=summaries.js.map
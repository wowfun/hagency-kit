import { cleanupInstance } from './cleanup.js';
import { writeProjection, projectionTarget } from './projection.js';
import { cp, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertDshNodeEngineCompatibility, budgetReport, createAgentResolver, MANAGED_DSH_VERSION, REQUIRED_DSH_NODE_RANGE, resolveAgent, useFreeModels, } from '../agent/index.js';
import { applyTopics, collect, maintainArchive, previewRank, rankItems, recoverContent, relate } from '../content/index.js';
import { ConnectorError, issue } from '../contracts/errors.js';
import { withExecutionPolicy } from '../instance/index.js';
import { atomicWrite } from '../platform/files.js';
import { hash } from '../platform/hash.js';
import { exportTarget, publish, targetFor, targetWorktree } from '../publishing/index.js';
import { backup, indexItems } from '../storage/index.js';
import { checkpointStep } from './checkpoint.js';
import { freeModelRoute } from './free-model-route.js';
import { processContent } from './process-content.js';
export const execute = async (config, ctx) => {
    const { scope, store, signal, checkpoint, saveCheckpoint } = ctx, options = scope.options, command = scope.positionals[0];
    const text = (key) => (typeof options[key] === 'string' ? options[key] : undefined);
    let selected = config;
    const subscription = text('subscription')?.split('/').at(-1);
    if (subscription)
        selected = {
            ...config,
            sources: config.sources
                .map((source) => ({
                ...source,
                streams: source.streams.filter((stream) => stream.enabled && stream.id === subscription),
            }))
                .filter((source) => source.streams.length),
        };
    if (options.model || options.effort) {
        const override = {
            ...(options.model ? { model: text('model') } : {}),
            ...(options.effort ? { effort: text('effort') } : {}),
        };
        selected = {
            ...selected,
            agent: { ...selected.agent, ...override },
            sources: selected.sources.map((source) => ({ ...source, agent: { ...source.agent, ...override } })),
        };
    }
    selected = withExecutionPolicy(selected, { fallbackEnabled: !!options.fallback });
    const result = {}, issues = [], skipped = [];
    const resolver = createAgentResolver(async (requested, signal) => {
        const resolved = await resolveAgent(requested, signal), key = hash(requested), previous = scope.executions[key];
        if (previous && hash(previous) !== hash(resolved.execution))
            throw new ConnectorError('CONFIG_CHANGED', 'Resolved model execution changed; start a new run');
        if (!previous) {
            scope.executions[key] = resolved.execution;
            store.assertLease();
            store.runs.updateScope(JSON.stringify(scope), ctx.id);
        }
        return resolved;
    });
    if (!options['dry-run']) {
        try {
            const cleanup = await cleanupInstance(config, { store, signal, automatic: true });
            if (cleanup.kind === 'performed')
                result.cleanup = cleanup;
        }
        catch (error) {
            signal.throwIfAborted();
            store.assertLease();
            result.cleanup = { kind: 'failed', issue: issue(error) };
        }
    }
    const expired = store.retention.expiredForRun(ctx.id);
    if (result.cleanup?.kind === 'failed' || result.cleanup?.expired.length || expired.length) {
        delete checkpoint.process;
        delete checkpoint.relate;
        delete checkpoint.render;
    }
    if (expired.length)
        skipped.push(...expired.map(item => ({ ...item, reason: 'expired' })));
    let progress = 0, deferred = false;
    const step = checkpointStep(ctx);
    if (command !== 'publish' && !projectionTarget(selected))
        await recoverContent(selected, store);
    if (['collect', 'sync'].includes(command)) {
        result.collections = await step('collect', () => collect(selected, store, text('source'), !!options.due, undefined, scope.window?.since ?? text('since'), signal));
        progress += result.collections.reduce((n, row) => n + ('newItems' in row ? row.newItems ?? 0 : 0), 0);
        for (const row of result.collections) {
            if (row.status === 'unavailable')
                issues.push({
                    code: 'SOURCE_UNAVAILABLE',
                    message: 'Source returned no usable route',
                    evidence: { trust: 'untrusted', text: JSON.stringify(row) },
                });
            if (row.status === 'deferred')
                deferred = true;
        }
        indexItems(store);
    }
    const modelRoute = options['free-models'] ? freeModelRoute(selected, ctx, step, result, skipped) : undefined;
    if (['process', 'sync'].includes(command)) {
        const processed = await processContent(config, selected, ctx, resolver, step, modelRoute);
        selected = processed.selected;
        Object.assign(result, processed.result);
        issues.push(...processed.issues);
        skipped.push(...processed.skipped);
        progress += processed.progress;
        deferred ||= processed.deferred;
    }
    else if (command === 'rank')
        result.rank = await step('rank', () => options['dry-run']
            ? previewRank(selected, { source: text('source'), history: !!options.history })
            : rankItems(selected, store, { source: text('source'), history: !!options.history, signal }));
    else if (command === 'relate') {
        result.relations = await step('relate', () => relate(selected, store, { resolveAgent: resolver, modelRoute, signal, retryFailed: !!options['retry-failed'] }));
    }
    else if (command === 'export')
        result.export = await step('export', () => exportTarget(selected, store, options.target ? targetFor(selected, text('target')) : undefined, {
            output: text('output'),
            format: text('format'),
            rebuild: !!options.rebuild,
            signal,
        }));
    else if (command === 'topics') {
        const file = scope.positionals[2];
        if (!file)
            throw new ConnectorError('BAD_INPUT', 'topics apply requires a registry file');
        const registry = JSON.parse(await readFile(file, 'utf8'));
        await applyTopics(selected.feed.topics, registry, undefined, signal);
        result.topics = { applied: true };
        progress++;
    }
    else if (command === 'archives') {
        const path = scope.positionals[2];
        if (!path)
            throw new ConnectorError('BAD_INPUT', 'archives update/remove requires a content path');
        result.archiveBackup = await maintainArchive(selected, store, scope.positionals[1], path, signal);
        progress++;
    }
    else if (command === 'backup') {
        const paths = selected.paths, destination = join(paths.backups, 'instance-' + ctx.id);
        await mkdir(destination, { recursive: true });
        result.database = await backup(store, paths.backups);
        await cp(paths.configFile, join(destination, 'connectors.jsonc'));
        for (const name of ['workspaces', 'recovery', 'repositories']) {
            const from = join(paths.dataDir, name);
            await cp(from, join(destination, name), { recursive: true }).catch((e) => {
                if (e.code !== 'ENOENT')
                    throw e;
            });
        }
        result.pendingArtifacts = destination;
        progress++;
    }
    else if (command === 'backend') {
        assertDshNodeEngineCompatibility(process.versions.node, REQUIRED_DSH_NODE_RANGE);
        const { run } = await import('../platform/process/execute.js'), directory = join(selected.paths.dataDir, 'tools', 'dsh'), receipt = join(directory, 'receipt.json');
        let upgradedFrom;
        const priorRaw = await readFile(receipt, 'utf8').catch((err) => {
            if (err.code === 'ENOENT')
                return undefined;
            throw err;
        });
        if (priorRaw !== undefined) {
            try {
                const prior = JSON.parse(priorRaw);
                if (typeof prior.version === 'string' && prior.version !== MANAGED_DSH_VERSION) {
                    upgradedFrom = prior.version;
                }
            }
            catch {
                // Overwrite malformed receipt with clean verified installation
            }
        }
        await mkdir(directory, { recursive: true });
        await run('npm', ['install', '--prefix', directory, '--save-exact', `@deepseek-ai/dsh@${MANAGED_DSH_VERSION}`], directory, process.env, signal);
        const manifest = await readFile(join(directory, 'node_modules/@deepseek-ai/dsh/package.json'), 'utf8');
        const parsedManifest = JSON.parse(manifest);
        const enginesNode = parsedManifest.engines?.node ?? REQUIRED_DSH_NODE_RANGE;
        assertDshNodeEngineCompatibility(process.versions.node, enginesNode);
        await atomicWrite(receipt, JSON.stringify({
            package: '@deepseek-ai/dsh',
            version: MANAGED_DSH_VERSION,
            manifestHash: hash(manifest),
            installedAt: new Date().toISOString(),
        }));
        result.backend = {
            installed: true,
            directory,
            version: MANAGED_DSH_VERSION,
            receipt,
            enginesNode,
            ...(upgradedFrom ? { upgradedFrom } : {}),
        };
        progress++;
    }
    else if (command === 'channel') {
        const { setupTwitter } = await import('../sources/index.js');
        result.channel = await setupTwitter(selected, signal);
        progress++;
    }
    else if (command === 'ui') {
        const target = targetFor(selected, text('target')), content = join(targetWorktree(selected, target), target.managedPrefix);
        if (scope.positionals[1] === 'clippings') {
            const { fetchClippings } = await import('../ui/index.js');
            result.clippings = await fetchClippings({ ...selected, feed: { ...selected.feed, directory: content } }, {
                paths: scope.positionals.slice(3),
                all: !!options.all,
                maxBytes: Number(text('max-mib') ?? 32) * 1024 * 1024,
                runnerOwned: true,
                signal,
            });
            for (const row of result.clippings) {
                if (row.status === 'failed')
                    issues.push({
                        code: 'MEDIA_FETCH_FAILED',
                        message: 'Clipping media fetch failed',
                        evidence: { trust: 'untrusted', text: JSON.stringify(row) },
                    });
                else
                    progress++;
            }
        }
        else {
            const { buildTarget } = await import('../ui/index.js');
            result.site = await buildTarget(selected, target, content, signal);
            progress++;
        }
    }
    if (['rank', 'relate', 'topics', 'archives'].includes(command))
        await writeProjection(selected, store, signal);
    if (command === 'publish' || options.publish) {
        const targets = options.target ? [targetFor(selected, text('target'))] : selected.targets;
        if (!targets.length)
            throw new ConnectorError('BAD_INPUT', 'No publication targets configured');
        result.targets = [];
        for (const target of targets) {
            try {
                if (command !== 'publish')
                    await exportTarget(selected, store, target, { rebuild: !!options.rebuild, signal });
                // Git makes retries idempotent. Never replay a cached publication result
                // after a user edits files or resolves a merge conflict.
                const receipt = await publish(selected, target, { dryRun: !!options['dry-run'], signal });
                result.targets.push(receipt);
                if ('confirmed' in receipt && receipt.confirmed)
                    progress++;
            }
            catch (error) {
                signal.throwIfAborted();
                store.assertLease();
                issues.push(issue(error));
                result.targets.push({ targetId: target.id, state: 'failed' });
            }
        }
    }
    result.skipped = skipped;
    result.window = scope.window ?? null;
    result.requested = scope.requested ?? null;
    result.windowClipped = scope.windowClipped ?? false;
    result.budgets = budgetReport(result.freeModels?.models.length ? useFreeModels(selected, result.freeModels) : selected, store);
    if (result.rank?.some((row) => row.status === 'deferred'))
        deferred = true;
    if (result.relations) {
        progress += command === 'relate' ? result.relations.judged : 0;
        deferred ||= result.relations.pending > 0 || result.relations.deferred;
        if (result.relations.configurationError && !issues.some((i) => i.code === 'RELATIONS_FAILED'))
            issues.push({
                code: 'RELATIONS_FAILED',
                message: 'Relation configuration failed',
                evidence: { trust: 'untrusted', text: result.relations.configurationError },
            });
    }
    if (deferred) {
        const now = new Date(Date.now()).toISOString();
        const retries = [
            ...(result.freeModels ? [result.freeModels.until] : []),
            ...store.maintenance.retries(now, now).map(row => row.retryAt),
            ...(result.collections ?? []).flatMap(row => 'retryAt' in row && row.retryAt ? [row.retryAt] : []),
        ];
        const earliest = result.freeModels?.models.length === 0 ? result.freeModels.until : retries.sort()[0];
        result.retryAt = earliest ? (earliest < now ? now : earliest) : new Date(Date.now() + 86400000).toISOString().slice(0, 10) + 'T00:00:00.000Z';
    }
    const state = issues.length
        ? progress
            ? 'partial'
            : 'failed'
        : deferred
            ? progress
                ? 'partial'
                : 'deferred'
            : 'completed';
    return { state, result, issues };
};
//# sourceMappingURL=operations.js.map
import { DateTime } from 'luxon';
import { withExecutionPolicy } from '../instance/index.js';
import { ConnectorError } from '../contracts/errors.js';
import { openCodeModels } from './backends.js';
export function freeModelWindow(timezone, at) {
    const start = DateTime.fromISO(at).setZone(timezone).startOf('day');
    return { timezone, day: start.toISODate(), since: start.toUTC().toISO(), until: start.plus({ days: 1 }).toUTC().toISO() };
}
export async function discoverFreeModels(config, store, at, signal, list = openCodeModels) {
    if (config.agent.backend !== 'opencode')
        throw new ConnectorError('BAD_INPUT', '--free-models requires OpenCode');
    const window = freeModelWindow(config.timezone, at);
    const catalog = [...new Set((await list(config.agent, config.paths.agents, signal))
            .filter(model => /^[^\s/#]+\/[^\s#]*free$/.test(model)))];
    const used = new Set();
    for (const { model } of store.models.usedBetween(window.since, window.until)) {
        let identity;
        try {
            identity = JSON.parse(model);
        }
        catch {
            used.add(model);
            continue;
        }
        if (Array.isArray(identity) && identity[0] === 'opencode' && typeof identity[2] === 'string')
            used.add(identity[2]);
    }
    return { ...window,
        models: catalog.filter(model => !used.has(model)), skippedUsed: catalog.filter(model => used.has(model)) };
}
export function useFreeModels(config, selection) {
    if (!selection.models.length)
        throw new ConnectorError('FREE_MODELS_EXHAUSTED', 'No unused free models remain for this instance day', selection.until);
    const model = selection.models[0], candidates = selection.models.slice(1).map(model => ({
        model, account: config.agent.account, maxDailyCalls: config.agent.maxDailyCalls,
    }));
    // Selection overrides configured routing; native defaults must not carry an
    // effort or source-specific model into a newly discovered route.
    return withExecutionPolicy({ ...config,
        agent: { ...config.agent, model, effort: undefined, candidates },
        sources: config.sources.map(source => ({ ...source, agent: { model, candidates } })),
    }, { fallbackEnabled: true, freeModelRetrySince: selection.since, freeModelRetryUntil: selection.until });
}
//# sourceMappingURL=free-models.js.map
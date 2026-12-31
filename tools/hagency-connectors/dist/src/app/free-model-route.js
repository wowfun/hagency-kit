import { discoverFreeModels, freeModelWindow, useFreeModels } from '../agent/index.js';
import { agentRuntime } from '../instance/index.js';
export function freeModelRoute(config, { store, signal }, step, result, skipped) {
    let route;
    const reported = new Set();
    async function select() {
        const at = new Date(Date.now()).toISOString();
        const { day } = freeModelWindow(config.timezone, at);
        const selection = await step('free-models', () => discoverFreeModels(config, store, at, signal), day);
        result.freeModels = selection;
        if (!selection.models.length) {
            skipped.push({ reason: 'no_unused_free_models', retryAt: selection.until });
            return;
        }
        return agentRuntime(useFreeModels(config, selection));
    }
    function reportBypass(source) {
        if (reported.has(source))
            return;
        reported.add(source);
        const agent = source ? config.sources.find(row => row.id === source)?.agent : config.agent;
        if (agent && (agent.model || agent.effort || agent.candidates?.length))
            skipped.push({ reason: 'configured_routing_bypassed', scope: source ? 'source' : 'instance', source,
                model: agent.model, effort: agent.effort, candidates: agent.candidates?.map(candidate => candidate.model), override: '--no-free-models' });
    }
    return source => {
        reportBypass();
        if (source)
            reportBypass(source);
        return route ??= select();
    };
}
//# sourceMappingURL=free-model-route.js.map
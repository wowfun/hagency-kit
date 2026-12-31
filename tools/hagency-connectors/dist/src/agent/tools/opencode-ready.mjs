// @ts-check
import { readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { FIXED_TOOL_NAMES } from './tool-names.mjs';
/**
 * Match an OpenCode permission rule `action` pattern (`*`, prefix/glob `*`, or exact ID)
 * against a candidate action string.
 * @param {string} pattern
 * @param {string} candidate
 * @returns {boolean}
 */
function actionPatternMatches(pattern, candidate) {
    if (pattern === '*')
        return true;
    if (!pattern.includes('*'))
        return pattern === candidate;
    const escaped = pattern
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(candidate);
}
/**
 * Evaluate which tools in OpenCode's global `tool.list()` are exposed to the live
 * `feedgarden` agent under its merged runtime permission rules from `agent.list()`.
 *
 * OpenCode evaluates agent permission rules in order (last matching rule wins).
 * Fail-closed semantics:
 * - A tool starts `exposed = true` until unconditionally denied by `{ effect: 'deny', resource: '*' }`.
 * - Any subsequent matching rule with `effect !== 'deny'` (on any resource) marks it `exposed = true`.
 * - Any unexpected `feedgarden_*` tool is always reported in `exposedTools`.
 *
 * @param {readonly { id?: unknown, options?: { permission?: unknown, codemode?: unknown } }[]} registered
 * @param {unknown} liveAgent
 * @returns {{ exposedTools: string[], livePermissionsValid: boolean, diagnostic?: string }}
 */
function evaluateLiveHgcnExposure(registered, liveAgent) {
    const agentObj = liveAgent && typeof liveAgent === 'object' ? /** @type {Record<string, unknown>} */ (liveAgent) : undefined;
    if (!agentObj || agentObj.id !== 'hgcn') {
        return {
            exposedTools: [],
            livePermissionsValid: false,
            diagnostic: 'Live OpenCode agent registry does not contain the hgcn agent',
        };
    }
    const rules = agentObj.permissions;
    if (!Array.isArray(rules) || rules.length === 0) {
        return {
            exposedTools: [],
            livePermissionsValid: false,
            diagnostic: 'Live OpenCode hgcn agent has no permission rules',
        };
    }
    for (const rule of rules) {
        if (!rule ||
            typeof rule !== 'object' ||
            typeof rule.action !== 'string' ||
            typeof rule.resource !== 'string' ||
            typeof rule.effect !== 'string') {
            return {
                exposedTools: [],
                livePermissionsValid: false,
                diagnostic: 'Live OpenCode hgcn agent contains a malformed permission rule',
            };
        }
    }
    /** @type {string[]} */
    const exposedTools = [];
    for (const entry of registered) {
        if (!entry || typeof entry.id !== 'string') {
            exposedTools.push(String(entry?.id ?? '<invalid>'));
            continue;
        }
        const candidates = [
            entry.id,
            ...(typeof entry.options?.permission === 'string' ? [entry.options.permission] : []),
        ];
        let exposed = true;
        for (const rule of rules) {
            const matches = candidates.some((name) => actionPatternMatches(rule.action, name));
            if (!matches)
                continue;
            if (rule.effect === 'deny' && rule.resource === '*') {
                exposed = false;
            }
            else if (rule.effect !== 'deny') {
                exposed = true;
            }
        }
        if (exposed ||
            (entry.id.startsWith('hgcn_') &&
                !(FIXED_TOOL_NAMES).includes(entry.id))) {
            exposedTools.push(entry.id);
        }
    }
    exposedTools.sort();
    return { exposedTools, livePermissionsValid: true };
}
/**
 * Defense-in-depth check on the workspace `.opencode/opencode.json` file.
 * @param {string} configPath
 * @returns {Promise<{ guardVerified: boolean, diagnostic?: string }>}
 */
async function verifyOpenCodeGuardConfig(configPath) {
    try {
        const raw = await readFile(configPath, 'utf8');
        const parsed = JSON.parse(raw);
        const rules = parsed?.agents?.hgcn?.permissions;
        if (!Array.isArray(rules) || rules.length !== 1 + FIXED_TOOL_NAMES.length) {
            return {
                guardVerified: false,
                diagnostic: 'OpenCode hgcn permission rules must contain wildcard deny plus exact fixed allow rules',
            };
        }
        const first = rules[0];
        const hasWildcardDenyFirst = Boolean(first) &&
            typeof first === 'object' &&
            first.action === '*' &&
            first.resource === '*' &&
            first.effect === 'deny';
        if (!hasWildcardDenyFirst) {
            return {
                guardVerified: false,
                diagnostic: 'OpenCode hgcn permissions must begin with wildcard deny',
            };
        }
        const allowRules = rules.slice(1);
        const validAllowRules = allowRules.every((r) => Boolean(r) &&
            typeof r === 'object' &&
            r.effect === 'allow' &&
            r.resource === '*' &&
            typeof r.action === 'string');
        const allowedActions = validAllowRules ? allowRules.map((r) => r.action).sort() : [];
        const exactAllowedActions = allowedActions.length === FIXED_TOOL_NAMES.length &&
            allowedActions.every((action, idx) => action === FIXED_TOOL_NAMES[idx]);
        if (!exactAllowedActions) {
            return {
                guardVerified: false,
                diagnostic: 'OpenCode hgcn allow rules do not match the fixed tool pair',
            };
        }
        const servers = parsed?.mcp?.servers;
        const serverKeys = servers && typeof servers === 'object' && !Array.isArray(servers)
            ? Object.keys(servers)
            : [];
        if (serverKeys.length !== 1 || serverKeys[0] !== 'hgcn') {
            return {
                guardVerified: false,
                diagnostic: 'OpenCode mcp.servers must declare only the hgcn server',
            };
        }
        if (servers.hgcn?.codemode !== false) {
            return {
                guardVerified: false,
                diagnostic: 'OpenCode hgcn MCP server must set codemode=false',
            };
        }
        return { guardVerified: true };
    }
    catch (err) {
        return {
            guardVerified: false,
            diagnostic: `Failed reading OpenCode guard config: ${err instanceof Error ? err.message : String(err)}`,
        };
    }
}
/**
 * @param {unknown} raw
 * @returns {readonly Record<string, unknown>[]}
 */
function extractAgentItems(raw) {
    if (Array.isArray(raw))
        return raw;
    if (raw && typeof raw === 'object' && 'data' in raw && Array.isArray(raw.data)) {
        return raw.data;
    }
    return [];
}
// OpenCode starts configured MCP servers asynchronously. Inspect the full live
// tool registry (`tool.list()`) filtered through the live merged `feedgarden`
// agent permissions (`agent.list()`) before writing tools-ready.json.
export default {
    id: 'hgcn-acp-readiness',
    /**
     * @param {{
     *   tool: { list: () => Promise<readonly { id?: unknown, options?: { permission?: unknown, codemode?: unknown } }[]> },
     *   agent?: { list?: () => Promise<{ data?: readonly Record<string, unknown>[] } | readonly Record<string, unknown>[]> },
     *   options: { marker: string, token: string, configPath?: string },
     * }} ctx
     */
    setup({ tool, agent, options }) {
        const controller = new AbortController();
        const configPath = options.configPath ?? join(dirname(options.marker), '.opencode', 'opencode.json');
        let writeSeq = 0;
        let lastPublishedJson = '';
        let settledOnce = false;
        /**
         * @param {{
         *   token: string,
         *   exposedTools: readonly string[],
         *   guardVerified: boolean,
         *   diagnostic?: string,
         * }} payload
         */
        const writeMarkerAtomic = async (payload) => {
            const payloadJson = JSON.stringify(payload);
            if (payloadJson === lastPublishedJson)
                return;
            const pendingPath = `${options.marker}.pending-${process.pid}-${++writeSeq}`;
            await writeFile(pendingPath, payloadJson, { mode: 0o600 });
            await rename(pendingPath, options.marker);
            lastPublishedJson = payloadJson;
        };
        if (typeof tool?.list !== 'function' || typeof agent?.list !== 'function') {
            const missing = [
                typeof tool?.list !== 'function' ? 'ctx.tool.list' : '',
                typeof agent?.list !== 'function' ? 'ctx.agent.list' : '',
            ].filter(Boolean);
            const pendingMissing = writeMarkerAtomic({
                token: options.token,
                exposedTools: [],
                guardVerified: false,
                diagnostic: `Incompatible OpenCode plugin runtime: missing ${missing.join(', ')}`,
            }).catch(() => { });
            return async () => {
                await pendingMissing;
            };
        }
        const listAgentsFn = agent.list;
        /**
         * @param {readonly { id?: unknown, options?: { permission?: unknown, codemode?: unknown } }[]} registered
         * @param {unknown} liveHgcnAgent
         */
        const evaluateAndPublish = async (registered, liveHgcnAgent) => {
            const entries = Array.isArray(registered) ? registered : [];
            const liveEval = evaluateLiveHgcnExposure(entries, liveHgcnAgent);
            const exposedTools = liveEval.exposedTools;
            const exactFixedExposure = liveEval.livePermissionsValid &&
                exposedTools.length === FIXED_TOOL_NAMES.length &&
                exposedTools.every((id, idx) => id === FIXED_TOOL_NAMES[idx]);
            const fixedCodemodeOff = FIXED_TOOL_NAMES.every((fixedId) => {
                const matching = entries.filter((entry) => entry?.id === fixedId);
                return matching.length === 1 && matching[0]?.options?.codemode === false;
            });
            const configCheck = await verifyOpenCodeGuardConfig(configPath);
            const guardVerified = Boolean(exactFixedExposure && fixedCodemodeOff && configCheck.guardVerified);
            /** @type {string | undefined} */
            let diagnostic;
            if (!guardVerified) {
                if (!liveEval.livePermissionsValid) {
                    diagnostic = liveEval.diagnostic;
                }
                else if (!exactFixedExposure) {
                    diagnostic = 'Live OpenCode hgcn agent exposes unexpected or missing tools';
                }
                else if (!fixedCodemodeOff) {
                    diagnostic = 'OpenCode fixed Feedgarden tool does not enforce codemode=false';
                }
                else {
                    diagnostic =
                        configCheck.diagnostic ?? 'OpenCode permission guard config verification failed';
                }
            }
            await writeMarkerAtomic({
                token: options.token,
                exposedTools,
                guardVerified,
                ...(diagnostic ? { diagnostic } : {}),
            });
        };
        const pending = (async () => {
            while (!controller.signal.aborted) {
                const [initialTools, rawAgents] = await Promise.all([
                    tool.list(),
                    listAgentsFn.call(agent),
                ]);
                const agentItems = extractAgentItems(rawAgents);
                const liveHgcn = agentItems.find((a) => a?.id === 'hgcn');
                const hasFixedPair = Array.isArray(initialTools) &&
                    FIXED_TOOL_NAMES.every((id) => initialTools.some((entry) => entry?.id === id));
                if (hasFixedPair && liveHgcn) {
                    if (!settledOnce) {
                        settledOnce = true;
                        // Allow concurrent async tool registrations to settle before snapshotting.
                        await setTimeout(25, undefined, { signal: controller.signal });
                    }
                    const [currentTools, currentAgentsRaw] = await Promise.all([
                        tool.list(),
                        listAgentsFn.call(agent),
                    ]);
                    const currentAgents = extractAgentItems(currentAgentsRaw);
                    await evaluateAndPublish(currentTools, currentAgents.find((a) => a?.id === 'hgcn'));
                    await setTimeout(100, undefined, { signal: controller.signal });
                    continue;
                }
                await setTimeout(50, undefined, { signal: controller.signal });
            }
        })();
        // Parent timeout/cancellation owns the process tree; cleanup also drains the
        // observer when OpenCode disposes the plugin normally.
        pending.catch(() => { });
        return async () => {
            controller.abort();
            await pending.catch(() => { });
        };
    },
};
//# sourceMappingURL=opencode-ready.mjs.map
// @ts-check
import { rename, writeFile } from 'node:fs/promises';
import { fixedArtifactTools } from './artifacts.mjs';
import { FIXED_TOOL_NAMES } from './tool-names.mjs';
export const name = 'connectors-report';
export const inject = ['tools'];
const STATIC_PROBE_SIGNAL = new AbortController().signal;
const STATIC_PROBE_TOKEN = Symbol('hgcn-guard-self-test');
const FORBIDDEN_PROBE_TOOLS = ['bash', '__hgcn_forbidden_probe__'];
/**
 * @param {string} toolName
 */
function createGuardProbeExecution(toolName) {
    return {
        name: toolName,
        callId: 'hgcn-guard-self-test',
        rootCallId: 'hgcn-guard-self-test',
        token: STATIC_PROBE_TOKEN,
        arguments: {},
        signal: STATIC_PROBE_SIGNAL,
    };
}
// Paths come only from the trusted launch configuration, never from model arguments.
/**
 * @param {{
 *   tools: {
 *     guard: (callback: (execution: { name: string }) => string | undefined) => void,
 *     register: (tool: any) => void,
 *     getAll?: () => readonly { name?: unknown }[],
 *     checkGuards?: (execution: any) => { reason: string } | undefined,
 *   },
 *   provide: (name: string, value: unknown) => void,
 *   on?: (event: string, listener: () => void) => (() => void) | void,
 * }} ctx
 * @param {{
 *   directory: string,
 *   task?: import('../../contracts/agent.js').ReportTask,
 *   marker?: string,
 *   token?: string,
 * }} config
 */
export async function apply(ctx, config) {
    const fixed = await fixedArtifactTools(config);
    /** @type {ReadonlySet<string>} */
    const allowed = new Set(FIXED_TOOL_NAMES);
    ctx.tools.guard((exec) => allowed.has(exec.name)
        ? undefined
        : 'Feedgarden permits only its fixed input and output tools.');
    /** @type {{schema:object,render:(args:unknown,value:unknown)=>{type:string,text:string}[]}} */
    const output = {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
    };
    ctx.tools.register({
        name: 'hgcn_input',
        description: 'Read the trusted Feedgarden task skill and its fixed source data. Call this first.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output,
        execute: async () => fixed.input(),
    });
    ctx.tools.register({
        name: 'hgcn_result',
        description: 'Write the complete structured task artifact to the fixed result.json path. No other files can be written.',
        parameters: fixed.schema,
        output,
        execute: fixed.result,
    });
    if (config.marker && config.token) {
        const markerPath = config.marker;
        const expectedToken = config.token;
        let writeSeq = 0;
        let lastPublishedJson = '';
        let writeChain = Promise.resolve();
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
            const pendingPath = `${markerPath}.pending-${process.pid}-${++writeSeq}`;
            await writeFile(pendingPath, payloadJson, { mode: 0o600 });
            await rename(pendingPath, markerPath);
            lastPublishedJson = payloadJson;
        };
        const getAllFn = ctx.tools.getAll;
        const checkGuardsFn = ctx.tools.checkGuards;
        const onFn = ctx.on;
        if (typeof getAllFn !== 'function' ||
            typeof checkGuardsFn !== 'function' ||
            typeof onFn !== 'function') {
            const missing = [
                typeof getAllFn !== 'function' ? 'ctx.tools.getAll' : '',
                typeof checkGuardsFn !== 'function' ? 'ctx.tools.checkGuards' : '',
                typeof onFn !== 'function' ? 'ctx.on' : '',
            ].filter(Boolean);
            await writeMarkerAtomic({
                token: expectedToken,
                exposedTools: [],
                guardVerified: false,
                diagnostic: `Incompatible DSH plugin runtime: missing ${missing.join(', ')}`,
            });
        }
        else {
            const publishReadinessMarker = () => {
                writeChain = writeChain
                    .catch(() => { })
                    .then(async () => {
                    /** @type {readonly { name?: unknown }[]} */
                    let allTools;
                    try {
                        allTools = getAllFn.call(ctx.tools);
                    }
                    catch (err) {
                        if (err &&
                            typeof err === 'object' &&
                            'name' in err &&
                            err.name === 'ToolRegistryUnavailableError') {
                            // Root tool registry has not mounted yet; setRoot() will emit 'tools/change'.
                            return;
                        }
                        await writeMarkerAtomic({
                            token: expectedToken,
                            exposedTools: [],
                            guardVerified: false,
                            diagnostic: `DSH tool registry inspection failed: ${err instanceof Error ? err.message : String(err)}`,
                        });
                        return;
                    }
                    const entries = Array.isArray(allTools) ? allTools : [];
                    const allValidNames = entries.every((tool) => Boolean(tool && typeof tool.name === 'string'));
                    const exposedTools = entries
                        .map((tool) => typeof tool?.name === 'string' ? tool.name : String(tool?.name ?? '<invalid>'))
                        .sort();
                    const exactFixedCatalog = allValidNames &&
                        exposedTools.length === FIXED_TOOL_NAMES.length &&
                        exposedTools.every((toolName, idx) => toolName === FIXED_TOOL_NAMES[idx]);
                    const forbiddenDenied = FORBIDDEN_PROBE_TOOLS.every((toolName) => Boolean(checkGuardsFn.call(ctx.tools, createGuardProbeExecution(toolName))?.reason));
                    const fixedAllowed = FIXED_TOOL_NAMES.every((toolName) => checkGuardsFn.call(ctx.tools, createGuardProbeExecution(toolName)) === undefined);
                    const guardVerified = Boolean(exactFixedCatalog && forbiddenDenied && fixedAllowed);
                    /** @type {string | undefined} */
                    let diagnostic;
                    if (!guardVerified) {
                        if (!exactFixedCatalog) {
                            diagnostic = 'DSH tool catalog contains unexpected or missing tools';
                        }
                        else if (!forbiddenDenied) {
                            diagnostic = 'DSH tool guard did not deny forbidden probe tools';
                        }
                        else {
                            diagnostic = 'DSH tool guard denied fixed Feedgarden tools';
                        }
                    }
                    await writeMarkerAtomic({
                        token: expectedToken,
                        exposedTools,
                        guardVerified,
                        ...(diagnostic ? { diagnostic } : {}),
                    });
                });
                return writeChain;
            };
            // Subscribe before initial inspection so tool/root registrations racing startup are never missed.
            onFn.call(ctx, 'tools/change', () => {
                void publishReadinessMarker();
            });
            await publishReadinessMarker();
        }
    }
    ctx.provide('connectorsReport', { ready: true });
}
//# sourceMappingURL=dsh-plugin.mjs.map
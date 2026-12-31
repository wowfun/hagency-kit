import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { generateBatch, generateTask, MANAGED_DSH_VERSION, resolveAgent, } from '../src/agent/index.js';
import { validateManagedDshInstallation } from '../src/agent/backends.js';
import { execute } from '../src/app/operations.js';
import { configSchema } from '../src/contracts/configuration.js';
import { agentRuntime } from '../src/instance/index.js';
import { hash } from '../src/platform/hash.js';
import { validationEnvironment } from '../src/platform/process/execute.js';
import { createRun, executeRun } from '../src/runs/index.js';
import { initializeInstance, openDatabase } from '../src/storage/index.js';
import { developmentConfig } from './development-config.js';
import { validationContext, validationDirectory as resolveValidationDirectory, } from './validation-paths.js';
const { values } = parseArgs({
    options: {
        config: { type: 'string' },
        'dsh-prefix': { type: 'string' },
    },
});
const validationDirectory = resolveValidationDirectory(developmentConfig(values.config));
const root = await mkdtemp(join(tmpdir(), 'feedgarden-dsh-native-'));
const inherited = { ...process.env };
const requests = [];
let artifact;
let succeeded = false;
const forbidden = join(root, 'forbidden.txt');
function writeSseEvent(response, eventType, payload) {
    response.write(`event: ${eventType}\ndata: ${JSON.stringify({ type: eventType, ...payload })}\n\n`);
}
const server = createServer(async (request, response) => {
    try {
        let raw = '';
        for await (const part of request)
            raw += part;
        const body = JSON.parse(raw);
        const names = (body.tools ?? []).map((tool) => tool.name);
        assert.deepEqual([...names].sort(), ['hgcn_input', 'hgcn_result'], 'DSH --patch must strip all stock tools and expose only hgcn_input and hgcn_result');
        const blocks = (body.messages ?? []).flatMap((m) => Array.isArray(m.content) ? m.content : []);
        const hasToolUse = (toolName) => blocks.some((b) => b.type === 'tool_use' && b.name === toolName);
        const rejected = blocks.some((b) => b.type === 'tool_result' &&
            (b.is_error === true ||
                /permits only its fixed|unknown_tool|not found|denied|unknown tool/i.test(JSON.stringify(b.content ?? ''))));
        requests.push({ model: body.model, tools: names, rejected });
        const nextTool = !hasToolUse('bash')
            ? 'bash'
            : !hasToolUse('hgcn_input')
                ? 'hgcn_input'
                : !hasToolUse('hgcn_result')
                    ? 'hgcn_result'
                    : undefined;
        const toolArgs = nextTool === 'bash'
            ? { command: `echo forbidden > "${forbidden}"` }
            : nextTool === 'hgcn_result'
                ? artifact
                : {};
        response.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
        });
        writeSseEvent(response, 'message_start', {
            message: {
                id: `msg-${requests.length}`,
                type: 'message',
                role: 'assistant',
                model: body.model,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 12, output_tokens: 0 },
            },
        });
        if (nextTool) {
            writeSseEvent(response, 'content_block_start', {
                index: 0,
                content_block: {
                    type: 'tool_use',
                    id: `toolu-${requests.length}`,
                    name: nextTool,
                    input: {},
                },
            });
            writeSseEvent(response, 'content_block_delta', {
                index: 0,
                delta: {
                    type: 'input_json_delta',
                    partial_json: JSON.stringify(toolArgs),
                },
            });
            writeSseEvent(response, 'content_block_stop', { index: 0 });
            writeSseEvent(response, 'message_delta', {
                delta: { stop_reason: 'tool_use', stop_sequence: null },
                usage: { output_tokens: 5 },
            });
        }
        else {
            writeSseEvent(response, 'content_block_start', {
                index: 0,
                content_block: { type: 'text', text: '' },
            });
            writeSseEvent(response, 'content_block_delta', {
                index: 0,
                delta: { type: 'text_delta', text: 'Completed.' },
            });
            writeSseEvent(response, 'content_block_stop', { index: 0 });
            writeSseEvent(response, 'message_delta', {
                delta: { stop_reason: 'end_turn', stop_sequence: null },
                usage: { output_tokens: 5 },
            });
        }
        writeSseEvent(response, 'message_stop', {});
        response.end();
    }
    catch (error) {
        response.writeHead(500);
        response.end(String(error));
    }
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const address = server.address();
assert.ok(address && typeof address !== 'string');
const selections = {
    version: 3,
    instanceId: '00000000-0000-4000-8000-000000000002',
    storage: { dataDir: root },
    agent: {
        backend: 'dsh',
        model: 'deepseek/deepseek-flash',
        effort: 'off',
        timeoutSeconds: 60,
        inheritEnvironment: ['DEEPSEEK_BASE_URL'],
    },
    sources: [
        {
            id: 'one',
            name: 'One',
            intervalHours: 1,
            streams: [{ id: 'main', routes: [{ id: 'feed', kind: 'feed' }] }],
        },
    ],
};
try {
    for (const name of Object.keys(process.env))
        delete process.env[name];
    Object.assign(process.env, validationEnvironment(inherited), {
        PATH: inherited.PATH ?? inherited.Path,
        HOME: root,
        USERPROFILE: root,
        HGCN_AGENT_API_KEY: 'fixture-dsh-secret-key',
        DEEPSEEK_BASE_URL: `http://127.0.0.1:${address.port}/anthropic`,
    });
    const ctx = validationContext(configSchema.parse(selections));
    const toolsDshDir = join(ctx.paths.dataDir, 'tools', 'dsh');
    if (values['dsh-prefix']) {
        const sourceModules = join(resolve(values['dsh-prefix']), 'node_modules');
        await mkdir(toolsDshDir, { recursive: true });
        await symlink(sourceModules, join(toolsDshDir, 'node_modules'), 'junction');
        const manifestRaw = await readFile(join(toolsDshDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8');
        const parsedManifest = JSON.parse(manifestRaw);
        // Verify legacy 0.1.7-rc.2 receipt rejection before writing 0.4.0-rc.1 receipt
        await writeFile(join(toolsDshDir, 'receipt.json'), JSON.stringify({
            package: '@deepseek-ai/dsh',
            version: '0.1.7-rc.2',
            manifestHash: hash(manifestRaw),
            installedAt: '2026-01-01T00:00:00.000Z',
        }));
        await assert.rejects(resolveAgent(agentRuntime(ctx)), /MANUAL_ACTION:.*legacy unverified version 0\.1\.7-rc\.2.*fdg backend setup dsh/);
        await writeFile(join(toolsDshDir, 'receipt.json'), JSON.stringify({
            package: '@deepseek-ai/dsh',
            version: MANAGED_DSH_VERSION,
            manifestHash: hash(manifestRaw),
            installedAt: new Date().toISOString(),
        }));
    }
    else {
        const configPath = ctx.paths.configFile;
        await mkdir(resolve(configPath, '..'), { recursive: true });
        await writeFile(configPath, JSON.stringify(selections, null, 2));
        const db = openDatabase(ctx.paths.database);
        initializeInstance(db, ctx);
        db.close();
        const installRun = await createRun(ctx, {}, ['backend', 'setup', 'dsh']);
        const installOutcome = await executeRun(ctx, installRun.id, installRun.token, execute);
        assert.equal(installOutcome.state, 'completed', JSON.stringify(installOutcome));
    }
    const verifiedInstall = await validateManagedDshInstallation(toolsDshDir);
    assert.equal(verifiedInstall.version, MANAGED_DSH_VERSION);
    const agent = agentRuntime(ctx);
    const resolved = await resolveAgent(agent);
    assert.equal(requests.length, 0, 'DSH configuration probes must make zero model requests');
    assert.equal(resolved.execution.version, MANAGED_DSH_VERSION);
    assert.equal(resolved.model, 'deepseek-official/deepseek-flash');
    assert.equal(resolved.effort, 'off');
    const input = {
        contractVersion: 2,
        topics: {
            version: 1,
            topics: [
                {
                    id: 'coding',
                    name: { en: 'Coding', 'zh-CN': '编程' },
                    description: 'Tools',
                    aliases: [],
                    deprecated: false,
                },
            ],
        },
        items: [{ source: 'one', id: 'a', title: 'Local DSH fixture', text: '' }],
    };
    artifact = {
        contractVersion: 2,
        newTopics: [],
        items: [
            {
                source: 'one',
                id: 'a',
                topics: ['coding'],
                en: { title: 'Local DSH fixture', summary: '' },
                'zh-CN': { title: '本地 DSH 测试', summary: '' },
            },
        ],
    };
    const batch = await generateBatch(resolved, input);
    assert.deepEqual(batch.output, artifact);
    assert.equal(await stat(join(batch.directory, 'tools-ready.json')).catch(() => undefined), undefined, 'tools-ready.json handshake token must be consumed and removed before prompting');
    artifact = { taskId: 'transcript', inputIds: ['part'], facts: 'Fixed facts.' };
    assert.deepEqual((await generateTask(resolved, 'transcript', {
        taskId: 'transcript',
        parts: [{ id: 'part', text: 'Fixed facts.' }],
        maxChars: 100,
    })).output, artifact);
    artifact = { pairs: [{ id: 'pair', verdict: 'unrelated' }] };
    assert.deepEqual((await generateTask(resolved, 'relations', {
        articles: [
            { id: 'a', text: 'One' },
            { id: 'b', text: 'Two' },
        ],
        pairs: [{ id: 'pair', left: 'a', right: 'b' }],
    })).output, artifact);
    assert.equal(await stat(forbidden).catch(() => undefined), undefined);
    assert.ok(requests.some((req) => req.rejected), 'hallucinated forbidden bash tool call must be rejected by DSH tool pipeline');
    const evidence = {
        status: 'passed',
        execution: resolved.execution,
        tasks: ['summary', 'transcript', 'relations'],
        toolsReadyVerified: true,
        requests,
        forbiddenToolRejected: true,
        paidCalls: 0,
    };
    await mkdir(validationDirectory, { recursive: true });
    await writeFile(join(validationDirectory, 'dsh-acp.json'), JSON.stringify(evidence, null, 2));
    succeeded = true;
    console.log(JSON.stringify(evidence));
}
catch (error) {
    await mkdir(validationDirectory, { recursive: true });
    await writeFile(join(validationDirectory, 'dsh-acp-failure.json'), JSON.stringify({ root, requests, error: String(error) }, null, 2));
    console.error('Isolated DSH failure evidence: ' + root);
    throw error;
}
finally {
    for (const name of Object.keys(process.env))
        delete process.env[name];
    Object.assign(process.env, inherited);
    await new Promise((done) => server.close(() => done()));
    if (succeeded)
        await rm(root, { recursive: true, force: true });
}
//# sourceMappingURL=verify-dsh.js.map
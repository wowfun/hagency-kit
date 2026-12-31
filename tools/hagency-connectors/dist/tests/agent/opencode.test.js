import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createAgentResolver, generateBatch, generateTask, prepareBackend, resolveAgent, taskKey } from '../../src/agent/index.js';
import { configSchema } from '../../src/contracts/configuration.js';
import { ModelError } from '../../src/contracts/model-errors.js';
import { agentCommand } from '../../src/platform/process/command.js';
import { initializeInstance } from '../../src/storage/index.js';
import { testContext } from '../support/context.js';
import { TestDatabase as Store } from '../support/database.js';
const peer = resolve('tests/support/fixtures/acp-peer.mjs');
const input = { contractVersion: 2, topics: { version: 1, topics: [{ id: 'coding', name: { en: 'Coding', 'zh-CN': '编程' }, description: 'Tools', aliases: [], deprecated: false }] }, items: [{ source: 'one', id: 'fixed', title: 'Only a title', text: '' }] };
const config = (runtimeDirectory, overrides = {}) => ({ ...configSchema.shape.agent.parse({ command: peer, timeoutSeconds: 45, inheritEnvironment: ['HGCN_PEER_LOG', 'HGCN_PEER_CONFIG'], ...overrides }), runtimeDirectory });
test('OpenCode children receive only base settings and explicitly inherited provider variables', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-agent-env-'));
    const names = ['TWITTER_AUTH_TOKEN', 'TWITTER_CT0', 'GITHUB_TOKEN', 'HGCN_AGENT_API_KEY', 'DEEPSEEK_API_KEY', 'CUSTOM_PROVIDER_AUTH', 'HGCN_PEER_ENV'];
    const prior = Object.fromEntries(names.map(name => [name, process.env[name]]));
    try {
        for (const name of names)
            process.env[name] = 'fixture-secret-' + name;
        const isolated = await prepareBackend(config(root), root, undefined, true);
        for (const name of names)
            assert.equal(isolated.env[name], undefined, name);
        assert.equal(isolated.env.PATH, process.env.PATH);
        const wrapper = join(root, 'peer.mjs');
        await writeFile(wrapper, 'import ' + JSON.stringify(pathToFileURL(peer).href) + ';');
        process.env.HGCN_PEER_ENV = join(root, 'environment.ndjson');
        const allowed = config(root, { command: wrapper, inheritEnvironment: ['CUSTOM_PROVIDER_AUTH', 'HGCN_PEER_ENV'] });
        const selected = await resolveAgent(allowed);
        const prepared = await prepareBackend(selected, root, undefined, true);
        assert.equal(prepared.env.CUSTOM_PROVIDER_AUTH, process.env.CUSTOM_PROVIDER_AUTH);
        assert.ok(prepared.secrets.includes(process.env.CUSTOM_PROVIDER_AUTH));
        const observations = (await readFile(process.env.HGCN_PEER_ENV, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
        assert.deepEqual(new Set(observations.map(row => row.stage)), new Set(['version', 'config', 'acp']));
        for (const row of observations) {
            assert.equal(row.values.CUSTOM_PROVIDER_AUTH, process.env.CUSTOM_PROVIDER_AUTH);
            for (const name of names.slice(0, 5))
                assert.equal(row.values[name], undefined, name);
        }
        for (const invalid of ['A=B', 'A B', ''])
            assert.equal(configSchema.shape.agent.safeParse({ inheritEnvironment: [invalid] }).success, false);
    }
    finally {
        for (const [name, value] of Object.entries(prior))
            if (value === undefined)
                delete process.env[name];
            else
                process.env[name] = value;
        await rm(root, { recursive: true, force: true });
    }
});
test('agent configuration defaults to OpenCode and keeps source overrides narrow', () => {
    const agent = configSchema.shape.agent.parse({});
    assert.equal(agent.backend, 'opencode');
    assert.equal(agent.command, undefined);
    assert.deepEqual(agent.args, ['acp']);
    assert.equal(agent.model, undefined);
    assert.equal(agent.effort, undefined);
    assert.equal('runtimeDirectory' in agent, false);
    assert.equal(configSchema.shape.agent.safeParse({ runtimeDirectory: '.local/agents' }).success, false);
    assert.throws(() => configSchema.shape.agent.parse({ backend: 'dsh' }), /explicit model/);
    assert.ok(configSchema.shape.agent.parse({ backend: 'dsh', model: 'deepseek/deepseek-flash' }));
    for (const value of [{ backend: 'other' }, { model: '' }, { effort: ' ' }, { args: 'acp' }, { mode: 'build' }])
        assert.equal(configSchema.shape.agent.safeParse(value).success, false);
    const source = { id: 'one', name: 'One', intervalHours: 1, streams: [{ id: 'main', routes: [{ id: 'feed', kind: 'feed' }] }] };
    assert.equal(configSchema.safeParse({ version: 3, instanceId: '00000000-0000-4000-8000-000000000001', agent: {}, sources: [{ ...source, agent: { backend: 'dsh' } }] }).success, false);
});
for (const kind of ['summary', 'transcript', 'relations'])
    test(kind + ' generation rejects missing fixed input before starting a probe', async () => {
        const root = await mkdtemp(join(tmpdir(), 'feedgarden-missing-input-'));
        const runtime = join(root, 'runtime'), agent = config(runtime);
        try {
            for (const value of [undefined, null, [], 'text']) {
                const generate = () => kind === 'summary' ? generateBatch(agent, value) : generateTask(agent, kind, value);
                await assert.rejects(generate(), /fixed input.*object/i);
            }
            await assert.rejects(readdir(runtime), { code: 'ENOENT' });
        }
        finally {
            await rm(root, { recursive: true, force: true });
        }
    });
test('OpenCode config transport rejects malformed documents and preserves declared precedence', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-opencode-contract-'));
    const prior = process.env.HGCN_PEER_CONFIG;
    process.env.HGCN_PEER_CONFIG = join(root, 'settings.json');
    try {
        for (const documents of [{}, [null], [{ type: 'document' }], [{ type: 'unknown', info: {} }], [{ type: 'document', info: { model: 7 } }], [{ type: 'document', info: { model: { providerID: 'fixture' } } }], [{ type: 'document', info: { providers: [] } }]]) {
            await writeFile(process.env.HGCN_PEER_CONFIG, JSON.stringify({ documents }));
            await assert.rejects(resolveAgent(config(root)), /OpenCode configuration response/i);
        }
        await writeFile(process.env.HGCN_PEER_CONFIG, JSON.stringify({ responseText: 'not JSON' }));
        await assert.rejects(resolveAgent(config(root)), /OpenCode configuration response/i);
        await writeFile(process.env.HGCN_PEER_CONFIG, JSON.stringify({ documents: [
                { type: 'document', info: { model: 'deepseek/deepseek-flash#high' } },
                { type: 'directory', path: root },
                { type: 'document', info: { model: { providerID: 'fixture', model: 'other', variant: 'low' } } },
            ] }));
        const selected = await resolveAgent(config(root));
        assert.equal(selected.model, 'fixture/other');
        assert.equal(selected.effort, 'low');
        for (const announcement of ['not JSON', '{}', '{"url":12}', '{"url":"https://example.test/"}', '{"url":"http://user:password@127.0.0.1:1/"}', '{"url":"http://127.0.0.1:1/api"}', 'x'.repeat(8193)]) {
            await writeFile(process.env.HGCN_PEER_CONFIG, JSON.stringify({ announcement }));
            await assert.rejects(resolveAgent(config(root)), /OpenCode configuration server announcement/i);
        }
    }
    finally {
        if (prior === undefined)
            delete process.env.HGCN_PEER_CONFIG;
        else
            process.env.HGCN_PEER_CONFIG = prior;
        await rm(root, { recursive: true, force: true });
    }
});
test('OpenCode resolves inherited selections without prompts and pins actual model and effort', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-opencode-resolve-'));
    const prior = { log: process.env.HGCN_PEER_LOG, config: process.env.HGCN_PEER_CONFIG };
    process.env.HGCN_PEER_LOG = join(root, 'requests.ndjson');
    process.env.HGCN_PEER_CONFIG = join(root, 'settings.json');
    try {
        await writeFile(process.env.HGCN_PEER_CONFIG, JSON.stringify({ model: 'deepseek/deepseek-flash', effort: 'high', native: { model: { providerID: 'fixture', model: 'other', variant: 'low' } } }));
        const resolver = createAgentResolver();
        const [first, second] = await Promise.all([resolver(config(root)), resolver(config(root))]);
        assert.equal(first, second);
        assert.equal(first.model, 'fixture/other');
        assert.equal(first.effort, 'low');
        assert.equal(first.execution.version, '2.0.31');
        let requests = (await readFile(process.env.HGCN_PEER_LOG, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
        assert.equal(requests.filter(row => row.method === 'session/new').length, 1);
        assert.equal(requests.some(row => row.method === 'session/prompt'), false);
        assert.equal(requests.filter(row => row.method === 'session/delete').length, 1);
        assert.equal((await readdir(root)).some(name => name.startsWith('probe-')), false);
        await writeFile(process.env.HGCN_PEER_CONFIG, JSON.stringify({ model: 'deepseek/deepseek-flash', effort: 'high', native: { model: 'deepseek/deepseek-flash#high' } }));
        const changed = await createAgentResolver()(config(root));
        assert.notDeepEqual(first.execution, changed.execution);
        assert.equal(await taskKey(first, 'transcript', {}), await taskKey(changed, 'transcript', {}));
        await writeFile(process.env.HGCN_PEER_CONFIG, JSON.stringify({ native: { model: 'deepseek/deepseek-flash#high', providers: { fixture: { settings: { baseURL: 'http://127.0.0.1/changed' } } } } }));
        const providerChanged = await resolveAgent(config(root));
        assert.equal(providerChanged.model, changed.model);
        assert.equal(providerChanged.effort, changed.effort);
        assert.notDeepEqual(providerChanged.execution, changed.execution);
        assert.equal(await taskKey(providerChanged, 'transcript', {}), await taskKey(changed, 'transcript', {}));
        const generated = await generateBatch(first, input);
        assert.deepEqual(generated.execution, first.execution);
        assert.equal(generated.output.items[0]?.id, 'fixed');
        assert.ok(generated.usage.length);
        assert.equal(await taskKey(first, 'transcript', {}), await taskKey({ ...first, backend: 'dsh' }, 'transcript', {}));
    }
    finally {
        if (prior.log === undefined)
            delete process.env.HGCN_PEER_LOG;
        else
            process.env.HGCN_PEER_LOG = prior.log;
        if (prior.config === undefined)
            delete process.env.HGCN_PEER_CONFIG;
        else
            process.env.HGCN_PEER_CONFIG = prior.config;
        await rm(root, { recursive: true, force: true });
    }
});
test('probe cleanup uses advertised deletion support and retains generation sessions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-opencode-probe-cleanup-'));
    const prior = process.env.HGCN_PEER_LOG;
    process.env.HGCN_PEER_LOG = join(root, 'requests.ndjson');
    try {
        const selected = await resolveAgent(config(root));
        await generateBatch(selected, input);
        await resolveAgent(config(root, { args: ['acp', '--no-delete'] }));
        const requests = (await readFile(process.env.HGCN_PEER_LOG, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
        assert.equal(requests.filter(row => row.method === 'session/delete').length, 1, 'only the owned supported probe is deleted');
        assert.equal(requests.filter(row => row.method === 'session/close').length, 2, 'generation sessions and older peers are only closed');
    }
    finally {
        if (prior === undefined)
            delete process.env.HGCN_PEER_LOG;
        else
            process.env.HGCN_PEER_LOG = prior;
        await rm(root, { recursive: true, force: true });
    }
});
test('OpenCode selects overrides, rejects unsupported or ignored options and requires version constraints', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-opencode-options-'));
    try {
        const selected = await resolveAgent(config(root, { model: 'fixture/other', effort: 'off' }));
        assert.equal(selected.model, 'fixture/other');
        assert.equal(selected.effort, 'off');
        await assert.rejects(resolveAgent(config(root, { model: 'missing/model' })), /unsupported/);
        await assert.rejects(resolveAgent(config(root, { effort: 'missing' })), /unsupported/);
        await assert.rejects(resolveAgent(config(root, { model: 'fixture/no-effort', effort: 'high' })), /unsupported/);
        assert.equal((await resolveAgent(config(root, { model: 'fixture/no-effort' }))).effort, undefined);
        await assert.rejects(resolveAgent(config(root, { args: ['acp', '--ignore-selection'] })), /did not select/);
        await assert.rejects(resolveAgent(config(root, { version: 'wrong' })), /Expected OPENCODE wrong/);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
test('OpenCode uses fixed MCP tools for summaries and auxiliary tasks with repair, refusal and timeout handling', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-opencode-tasks-'));
    try {
        const agent = config(root, { args: ['acp', '--repair'] });
        assert.equal((await generateBatch(agent, input)).output.items.length, 1);
        const transcript = await generateTask(agent, 'transcript', { taskId: 'task', parts: [{ id: 'part', text: 'Fixed facts.' }], maxChars: 100 });
        assert.deepEqual(transcript.output, { taskId: 'task', inputIds: ['part'], facts: 'Fixed facts.' });
        const relation = await generateTask(agent, 'relations', { articles: [{ id: 'a', text: 'one' }, { id: 'b', text: 'two' }], pairs: [{ id: 'pair', left: 'a', right: 'b' }] });
        assert.deepEqual(relation.output, { pairs: [{ id: 'pair', verdict: 'unrelated' }] });
        const policy = JSON.parse(await readFile(join(transcript.directory, '.opencode/opencode.json'), 'utf8'));
        assert.equal(policy.mcp.servers.hgcn.codemode, false);
        assert.deepEqual(policy.agents.hgcn.permissions.map((rule) => [rule.action, rule.effect]), [['*', 'deny'], ['hgcn_input', 'allow'], ['hgcn_result', 'allow']]);
        await assert.rejects(generateBatch(config(root, { args: ['acp', '--refusal'] }), input), /refusal/);
        await assert.rejects(generateBatch(config(root, { args: ['acp', '--timeout'], timeoutSeconds: 0.6 }), input), /timed out|aborted/i);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
test('OpenCode verifies persisted selections when config acknowledgements contain stale values', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-opencode-readback-'));
    try {
        const agent = await resolveAgent(config(root, { args: ['acp', '--stale-selection'], model: 'fixture/other', effort: 'low' }));
        assert.equal(agent.model, 'fixture/other');
        assert.equal(agent.effort, 'low');
        assert.deepEqual((await generateBatch(agent, input)).execution, agent.execution);
        await assert.rejects(resolveAgent(config(root, { args: ['acp', '--ignore-selection'], model: 'fixture/other', effort: 'low' })), /did not select/);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
test('OpenCode waits for direct MCP tool registration and times out before prompting if tools never become ready', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-opencode-ready-'));
    const prior = process.env.HGCN_PEER_LOG;
    try {
        assert.equal((await generateBatch(config(root, { args: ['acp', '--slow-tools'] }), input)).output.items.length, 1);
        process.env.HGCN_PEER_LOG = join(root, 'never-ready.ndjson');
        const selected = await resolveAgent(config(root, { args: ['acp', '--never-ready'] }));
        await assert.rejects(generateBatch({ ...selected, timeoutSeconds: 3 }, input), (err) => err instanceof Error &&
            !(err instanceof ModelError) &&
            /wait-tools.*aborted|wait-tools.*timed out/i.test(err.message));
        const requests = (await readFile(process.env.HGCN_PEER_LOG, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
        assert.equal(requests.some(row => row.method === 'session/prompt'), false);
        const promptTimedOut = await resolveAgent(config(root, { args: ['acp', '--timeout'] }));
        await assert.rejects(generateBatch({ ...promptTimedOut, timeoutSeconds: 0.6 }, input), (err) => err instanceof ModelError && err.code === 'MODEL_CALL_TIMEOUT');
    }
    finally {
        if (prior === undefined)
            delete process.env.HGCN_PEER_LOG;
        else
            process.env.HGCN_PEER_LOG = prior;
        await rm(root, { recursive: true, force: true });
    }
});
test('OpenCode tools-ready marker enforces guardVerified and exact fixed tool pair before prompting', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-opencode-guard-proof-'));
    const prior = process.env.HGCN_PEER_LOG;
    try {
        for (const [label, extraTool] of [
            ['extra-tool', 'hgcn_extra'],
            ['leaked-bash', 'bash'],
            ['leaked-third-party', 'other_server_foo'],
            ['extra-mcp-server', 'extra-server'],
            ['missing-agent-api', 'omit-agent-api'],
            ['missing-guard', 'tamper-guard'],
        ]) {
            const logPath = join(root, `${label}.ndjson`);
            process.env.HGCN_PEER_LOG = logPath;
            const customPeer = join(root, `${label}-peer.mjs`);
            await writeFile(customPeer, `#!/usr/bin/env node
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
if (process.argv.includes('--version')) { console.log('opencode v2.0.31'); process.exit(0); }
if (process.argv.includes('serve')) {
  const srv = createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify([{ type: 'document', info: {} }])); });
  srv.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ url: 'http://127.0.0.1:' + srv.address().port })));
  process.stdin.resume(); process.stdin.on('end', () => srv.close());
} else {
const options = [
  { id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: 'deepseek/deepseek-flash', options: [{ value: 'deepseek/deepseek-flash', name: 'deepseek/deepseek-flash' }] },
  { id: 'effort', category: 'thought_level', type: 'select', name: 'Effort', currentValue: 'high', options: [{ value: 'high', name: 'high' }] },
  { id: 'mode', category: 'mode', type: 'select', name: 'Agent', currentValue: 'build', options: [{ value: 'build', name: 'Build' }, { value: 'hgcn', name: 'Hagency Connectors' }] },
];
const send = (v) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...v }) + '\\n');
createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line);
  if (process.env.HGCN_PEER_LOG && msg.method) appendFileSync(process.env.HGCN_PEER_LOG, JSON.stringify({ method: msg.method }) + '\\n');
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { delete: {} } }, agentInfo: { name: 'OpenCode', version: '2.0.31' } } });
  else if (msg.method === 'session/new') {
    const native = JSON.parse(readFileSync('.opencode/opencode.json', 'utf8'));
    const readiness = native.plugins?.find((e) => e.options?.marker);
    if (readiness) {
      if (${JSON.stringify(extraTool)} === 'tamper-guard') {
        const broken = structuredClone(native);
        broken.agents.hgcn.permissions = [{ action: '*', resource: '*', effect: 'allow' }];
        writeFileSync('.opencode/opencode.json', JSON.stringify(broken));
      } else if (${JSON.stringify(extraTool)} === 'extra-server') {
        const broken = structuredClone(native);
        broken.mcp.servers.rogue = { type: 'local', codemode: false, command: [process.execPath, '-e', '0'] };
        writeFileSync('.opencode/opencode.json', JSON.stringify(broken));
      }
      const { default: plugin } = await import(pathToFileURL(join(readiness.package, 'index.mjs')).href);
      const currentNative = JSON.parse(readFileSync('.opencode/opencode.json', 'utf8'));
      const livePermissions = [...(currentNative.agents?.hgcn?.permissions ?? [])];
      if (['bash', 'other_server_foo'].includes(${JSON.stringify(extraTool)})) {
        // Simulate a user profile / plugin rule allowing a non-Feedgarden tool on the live feedgarden agent
        // while the workspace .opencode/opencode.json on disk remains untouched!
        livePermissions.push({ action: ${JSON.stringify(extraTool)}, resource: '*', effect: 'allow' });
      }
      const ids = ['tamper-guard', 'extra-server', 'omit-agent-api'].includes(${JSON.stringify(extraTool)})
        ? ['shell', 'read', 'hgcn_input', 'hgcn_result']
        : ['shell', 'read', 'hgcn_input', 'hgcn_result', ${JSON.stringify(extraTool)}];
      plugin.setup({
        options: readiness.options,
        ...(${JSON.stringify(extraTool)} === 'omit-agent-api'
          ? {}
          : { agent: { list: async () => ({ data: [{ id: 'hgcn', mode: 'primary', permissions: livePermissions }] }) } }),
        tool: { list: async () => ids.map((id) => ({ id, options: { codemode: false } })) },
      });
    }
    send({ id: msg.id, result: { sessionId: 'fixture', configOptions: options } });
  } else if (msg.method === 'session/set_config_option') {
    const opt = options.find((o) => o.id === msg.params.configId);
    if (opt) opt.currentValue = msg.params.value;
    send({ id: msg.id, result: { configOptions: options } });
  } else if (msg.method === 'session/load') send({ id: msg.id, result: { configOptions: options } });
  else if (msg.method === 'session/close' || msg.method === 'session/delete') send({ id: msg.id, result: {} });
});
}
`, { mode: 0o700 });
            const base = config(root, { command: customPeer, model: 'deepseek/deepseek-flash', effort: 'high' });
            const resolved = await resolveAgent(base);
            await assert.rejects(generateBatch(resolved, input), (err) => err instanceof Error &&
                !(err instanceof ModelError) &&
                /Fixed-task tool guard verification failed/i.test(err.message));
            const rows = (await readFile(logPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
            assert.equal(rows.some((r) => r.method === 'session/prompt'), false, label);
        }
    }
    finally {
        if (prior === undefined)
            delete process.env.HGCN_PEER_LOG;
        else
            process.env.HGCN_PEER_LOG = prior;
        await rm(root, { recursive: true, force: true });
    }
});
test('missing OpenCode executable fails promptly with MANUAL_ACTION guidance and redacts inherited secrets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-opencode-missing-bin-'));
    const prior = process.env.CUSTOM_PROVIDER_AUTH;
    process.env.CUSTOM_PROVIDER_AUTH = 'secret-opencode-token-9999';
    try {
        const missingCmd = join(root, 'does-not-exist-opencode-secret-opencode-token-9999');
        await assert.rejects(resolveAgent(config(root, {
            command: missingCmd,
            inheritEnvironment: ['CUSTOM_PROVIDER_AUTH'],
        })), (err) => err instanceof Error &&
            /MANUAL_ACTION: Agent executable for opencode could not be started/i.test(err.message) &&
            !err.message.includes('secret-opencode-token-9999'));
    }
    finally {
        if (prior === undefined)
            delete process.env.CUSTOM_PROVIDER_AUTH;
        else
            process.env.CUSTOM_PROVIDER_AUTH = prior;
        await rm(root, { recursive: true, force: true });
    }
});
test('Windows resolves the npm OpenCode launcher to its executable without a shell', { skip: process.platform !== 'win32' }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-opencode-shim-'));
    try {
        await mkdir(join(root, 'node_modules/@opencode/cli/bin'), { recursive: true });
        const executable = join(root, 'node_modules/@opencode/cli/bin/opencode.exe');
        await writeFile(executable, 'fixture');
        await writeFile(join(root, 'opencode.cmd'), '"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe" %*');
        assert.deepEqual(agentCommand('opencode', ['acp', 'a b', '&'], { PATH: root }), [executable, ['acp', 'a b', '&']]);
        assert.deepEqual(agentCommand(join(root, 'opencode.cmd'), ['acp']), [executable, ['acp']]);
        assert.deepEqual(agentCommand(peer, ['acp']), [process.execPath, [peer, 'acp']]);
        assert.throws(() => agentCommand(join(root, 'missing.exe'), []), /does not exist/);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
test('Windows resolves literal npm, pnpm and PowerShell shim targets without interpreting shell commands', { skip: process.platform !== 'win32' }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-shim-paths-'));
    try {
        const native = join(root, 'store with spaces', 'opencode.exe'), script = join(root, 'store with spaces', 'cli.cjs');
        await mkdir(join(root, 'store with spaces'));
        await writeFile(native, 'fixture');
        await writeFile(script, 'fixture');
        const cmd = join(root, 'opencode.cmd'), ps = join(root, 'opencode.ps1');
        await writeFile(cmd, '@echo off\n"%~dp0store with spaces\\opencode.exe" %*\n');
        assert.deepEqual(agentCommand('opencode', ['a b', '&'], { PATH: root }), [native, ['a b', '&']]);
        await writeFile(ps, '& "$basedir/store with spaces/opencode.exe" $args\n');
        assert.deepEqual(agentCommand(ps, ['acp']), [native, ['acp']]);
        await writeFile(cmd, '"%~dp0node.exe" "%~dp0store with spaces\\cli.cjs" %*\n');
        assert.deepEqual(agentCommand(cmd, ['acp']), [process.execPath, [script, 'acp']]);
        await writeFile(cmd, '"%UNKNOWN%\\opencode.exe" %*\n');
        assert.throws(() => agentCommand(cmd, []), /MANUAL_ACTION.*shim/);
        await writeFile(cmd, '"%~dp0missing.exe" %*\n');
        assert.throws(() => agentCommand(cmd, []), /MANUAL_ACTION.*shim/);
        await writeFile(cmd, '"%~dp0store with spaces\\opencode.exe" --extra %*\n');
        assert.throws(() => agentCommand(cmd, []), /MANUAL_ACTION.*shim/);
        await writeFile(cmd, 'node --require "%~dp0loader.cjs" "%~dp0store with spaces\\cli.cjs" %*\n');
        assert.throws(() => agentCommand(cmd, []), /MANUAL_ACTION.*shim/);
        await writeFile(cmd, 'SET NODE_OPTIONS=--require loader.cjs\nnode "%~dp0store with spaces\\cli.cjs" %*\n');
        assert.throws(() => agentCommand(cmd, []), /MANUAL_ACTION.*shim/);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
test('doctor reads existing state without starting an agent or accounting model calls', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-doctor-agent-'));
    const file = join(root, 'config.json');
    try {
        const { runtimeDirectory: _runtimeDirectory, ...agent } = config(root);
        const configuration = { version: 3, instanceId: '00000000-0000-4000-8000-000000000001', storage: { dataDir: root }, feed: { directory: join(root, 'content'), topics: resolve('config/topics.json') },
            agent, sources: [{ id: 'one', name: 'One', intervalHours: 1, streams: [{ id: 'main', routes: [{ id: 'feed', kind: 'feed' }] }] }] };
        await writeFile(file, JSON.stringify(configuration));
        const initialized = new Store(testContext(configuration).paths.database);
        initializeInstance(initialized, testContext(configuration));
        initialized.close();
        const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', resolve('src/cli.ts'), 'doctor', '--config', file], { timeout: 90000 });
        const output = JSON.parse(stdout);
        assert.equal(output.state, 'completed');
        assert.equal(output.result.budgets.models[0].model, 'inherited');
        assert.equal(output.result.budgets.models[0].used, 0);
        assert.equal(output.result.budgets.globalLimit, null);
        const store = new Store(testContext(configuration).paths.database);
        try {
            assert.equal(store.db.prepare('SELECT count(*) n FROM agent_calls').get().n, 0);
        }
        finally {
            store.close();
        }
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
//# sourceMappingURL=opencode.test.js.map
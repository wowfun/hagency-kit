import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { generateBatch, generateTask } from '../../src/agent/index.js';
import { configSchema } from '../../src/contracts/configuration.js';
const dshPluginRunnerSnippet = `
async function runPatchedDshPlugin(extraTools = [], omitInspectionApis = false) {
  const idx = process.argv.indexOf('--patch');
  if (idx < 0 || !process.argv[idx + 1]) return;
  const patches = JSON.parse(readFileSync(process.argv[idx + 1], 'utf8'));
  const inserted = patches.find(p => Array.isArray(p.insert))?.insert?.find(e => e.id === 'connectors-report');
  if (!inserted?.config?.marker) return;
  const { apply } = await import(pathToFileURL(inserted.name).href);
  const guards = [], tools = [...extraTools];
  const listeners = [];
  const ctx = omitInspectionApis
    ? {
        tools: {
          guard: fn => guards.push(fn),
          register: t => tools.push(t),
        },
        provide: () => {},
      }
    : {
        tools: {
          guard: fn => guards.push(fn),
          register: t => { tools.push(t); for (const fn of listeners) fn(); },
          getAll: () => tools,
          checkGuards: exec => { for (const g of guards) { const d = g(exec); if (d !== undefined) return typeof d === 'string' ? { reason: d } : d; } },
        },
        on: (ev, fn) => { if (ev === 'tools/change') listeners.push(fn); return () => {}; },
        provide: () => {},
      };
  await apply(ctx, inserted.config);
}
`;
// Real stdio JSON-RPC exercises permission rejection and session cleanup without
// using a network or sending synthetic material to a paid model.
const peer = `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
if (process.argv.includes('--version')) { appendFileSync(process.argv[1]+'.versions','1\\n'); console.log('0.4.0-rc.1'); process.exit(0); }
const mode = basename(process.argv[1]).split('.')[0];
const options = [{ id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: '["deepseek-official","deepseek-flash"]', options: [{value:'["deepseek-official","deepseek-flash"]', name:'Flash'}] }, {id:'thinking', category:'thought_level', type:'select', name:'Thinking', currentValue:'off', options:[{value:'off',name:'Off'}]}];
const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
${dshPluginRunnerSnippet}
let pending;
createInterface({input:process.stdin}).on('line', async line => {
 const message=JSON.parse(line), {id,method}=message;
 if(id==='permission-probe' && message.result){
   if(message.result.outcome.outcome!=='cancelled') process.exit(8);
   const input=JSON.parse(readFileSync('input.json','utf8'));
   writeFileSync('result.json',JSON.stringify(input.parts ? {taskId:input.taskId,inputIds:input.parts.map(p=>p.id),facts:'Fixed facts.'} : input.pairs ? {pairs:input.pairs.map(p=>({id:p.id,verdict:'unrelated'}))} : {contractVersion:2,newTopics:[],items:input.items.map(item=>({source:item.source,id:item.id,topics:['coding'],en:{title:item.title,summary:''},'zh-CN':{title:'中文标题',summary:''}}))}));
   send({id:pending,result:{stopReason:mode==='refusal'?'refusal':'end_turn'}});return;
 }
 if(method==='initialize') send({id,result:{protocolVersion:1,agentCapabilities:{},agentInfo:{name:'deepseek-harness-acp',version:'0.0.1'}}});
 else if(method==='session/new') { await runPatchedDshPlugin(); send({id,result:{sessionId:'fixture',configOptions:options}}); }
 else if(method==='session/set_config_option') {const option=options.find(o=>o.id===message.params.configId);option.currentValue=message.params.value;send({id,result:{configOptions:options}});}
 else if(method==='session/prompt') {
  if(mode==='timeout') return;
  if(mode==='cancel') {writeFileSync('prompt-started','ready');return;}
  if(mode==='heldpipes') {
   const descendant=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore',process.stdout,process.stderr],windowsHide:true});
   writeFileSync('descendant-pid',String(descendant.pid));writeFileSync('prompt-started','ready');return;
  }
  if(mode==='flood') {
   for(let n=0;n<400;n++)send({method:'session/update',params:{sessionId:'fixture',update:{sessionUpdate:'tool_call',toolCallId:String(n),title:'Fixed tool',status:'in_progress',content:[{type:'content',content:{type:'text',text:'x'.repeat(n===0?70000:1024)}}]}}});
  }
  pending=id;
  send({id:'permission-probe',method:'session/request_permission',params:{sessionId:'fixture',toolCall:{toolCallId:'shell',title:'Forbidden shell',kind:'execute',status:'pending'},options:[{optionId:'allow',name:'Allow',kind:'allow_once'}]}});
 } else if(method==='session/close') send({id,result:{}});
});

`;
test('ACP rejects permissions, accepts fixed artifacts, rejects refusal and times out', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-acp-'));
    const previous = process.env.HGCN_AGENT_API_KEY;
    process.env.HGCN_AGENT_API_KEY = 'fixture-key';
    const item = { id: 'one', source: 'openai', stream: 'news', channel: 'rss', title: 'Title only', text: '', url: 'https://example.test', publishedAt: '2026-09-28T00:00:00Z', observedAt: '2026-09-29T00:00:00Z', basis: 'published', metrics: {} };
    try {
        for (const mode of ['success', 'refusal', 'timeout']) {
            const command = join(root, mode + '.mjs');
            await writeFile(command, peer, { mode: 0o700 });
            const config = { ...configSchema.shape.agent.parse({ backend: 'dsh', model: 'deepseek/deepseek-flash' }), command, runtimeDirectory: root, timeoutSeconds: mode === 'timeout' ? 0.6 : 15 };
            if (mode === 'success')
                assert.equal((await generateBatch(config, { contractVersion: 2, topics: { version: 1, topics: [{ id: 'coding', name: { en: 'Coding', 'zh-CN': '编程' }, description: 'Programming', aliases: [], deprecated: false }] }, items: [item] })).output.items[0]?.id, 'one');
            else
                await assert.rejects(generateBatch(config, { contractVersion: 2, topics: { version: 1, topics: [{ id: 'coding', name: { en: 'Coding', 'zh-CN': '编程' }, description: 'Programming', aliases: [], deprecated: false }] }, items: [item] }), mode === 'refusal' ? /refusal/ : /timed out|aborted/i);
        }
    }
    finally {
        if (previous === undefined)
            delete process.env.HGCN_AGENT_API_KEY;
        else
            process.env.HGCN_AGENT_API_KEY = previous;
        await rm(root, { recursive: true, force: true });
    }
});
test('ACP notification audit is bounded and exposes omitted counts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-acp-log-')), previous = process.env.HGCN_AGENT_API_KEY;
    process.env.HGCN_AGENT_API_KEY = 'fixture-key';
    try {
        const command = join(root, 'flood.mjs');
        await writeFile(command, peer, { mode: 0o700 });
        const config = { ...configSchema.shape.agent.parse({ backend: 'dsh', model: 'deepseek/deepseek-flash' }), command, runtimeDirectory: root };
        const result = await generateBatch(config, { contractVersion: 2, topics: { version: 1, topics: [] }, items: [] });
        assert.ok(result.events.length > 0 && result.events.length <= 128);
        assert.ok(Buffer.byteLength(JSON.stringify(result.events)) < 66000);
        assert.equal(result.events.length + result.omittedNotifications.events, 400);
    }
    finally {
        if (previous === undefined)
            delete process.env.HGCN_AGENT_API_KEY;
        else
            process.env.HGCN_AGENT_API_KEY = previous;
        await rm(root, { recursive: true, force: true });
    }
});
test('ACP probes each executable version once while checking every configured version', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-acp-version-')), previous = process.env.HGCN_AGENT_API_KEY;
    process.env.HGCN_AGENT_API_KEY = 'fixture-key';
    try {
        const command = join(root, 'success.mjs');
        await writeFile(command, peer, { mode: 0o700 });
        const config = { ...configSchema.shape.agent.parse({ backend: 'dsh', model: 'deepseek/deepseek-flash' }), command, runtimeDirectory: root };
        const input = { contractVersion: 2, topics: { version: 1, topics: [] }, items: [] };
        await generateBatch(config, input);
        await generateBatch(config, input);
        await assert.rejects(generateBatch({ ...config, version: 'wrong-version' }, input), /Expected DSH wrong-version/);
        assert.equal(await readFile(command + '.versions', 'utf8'), '1\n');
        const other = join(root, 'other.mjs');
        await writeFile(other, peer, { mode: 0o700 });
        await generateBatch({ ...config, command: other }, input);
        assert.equal(await readFile(other + '.versions', 'utf8'), '1\n');
    }
    finally {
        if (previous === undefined)
            delete process.env.HGCN_AGENT_API_KEY;
        else
            process.env.HGCN_AGENT_API_KEY = previous;
        await rm(root, { recursive: true, force: true });
    }
});
test('ACP runner cancellation stops an active prompt with the original lease failure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-acp-cancel-')), previous = process.env.HGCN_AGENT_API_KEY;
    process.env.HGCN_AGENT_API_KEY = 'fixture-key';
    try {
        const command = join(root, 'cancel.mjs');
        await writeFile(command, peer, { mode: 0o700 });
        const config = { ...configSchema.shape.agent.parse({ backend: 'dsh', model: 'deepseek/deepseek-flash' }), command, runtimeDirectory: root }, cancellation = new AbortController(), reason = new Error('Lost database job lease');
        const pending = generateBatch(config, { contractVersion: 2, topics: { version: 1, topics: [] }, items: [] }, undefined, root, cancellation.signal);
        const deadline = Date.now() + 15000;
        try {
            while (!(await stat(join(root, 'prompt-started')).catch(() => undefined))) {
                assert.ok(Date.now() < deadline, 'ACP peer must reach its active prompt');
                await new Promise(done => setTimeout(done, 10));
            }
            const rejected = assert.rejects(pending, error => error === reason);
            cancellation.abort(reason);
            await rejected;
        }
        finally {
            cancellation.abort(reason);
            await pending.catch(() => { });
        }
    }
    finally {
        if (previous === undefined)
            delete process.env.HGCN_AGENT_API_KEY;
        else
            process.env.HGCN_AGENT_API_KEY = previous;
        await rm(root, { recursive: true, force: true });
    }
});
test('ACP cancellation finishes even when a descendant keeps the stdio pipes open', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-acp-pipes-')), previous = process.env.HGCN_AGENT_API_KEY;
    process.env.HGCN_AGENT_API_KEY = 'fixture-key';
    let descendant, pending;
    const cancellation = new AbortController(), reason = new Error('Lost lease while pipes were held');
    try {
        const command = join(root, 'heldpipes.mjs');
        await writeFile(command, peer, { mode: 0o700 });
        const config = { ...configSchema.shape.agent.parse({ backend: 'dsh', model: 'deepseek/deepseek-flash' }), command, runtimeDirectory: root };
        pending = generateBatch(config, { contractVersion: 2, topics: { version: 1, topics: [] }, items: [] }, undefined, root, cancellation.signal).then(() => undefined, error => error);
        const deadline = Date.now() + 15000;
        while (!(await stat(join(root, 'prompt-started')).catch(() => undefined))) {
            assert.ok(Date.now() < deadline);
            await new Promise(done => setTimeout(done, 10));
        }
        descendant = Number(await import('node:fs/promises').then(fs => fs.readFile(join(root, 'descendant-pid'), 'utf8')));
        cancellation.abort(reason);
        let timer;
        try {
            assert.equal(await Promise.race([pending, new Promise(done => { timer = setTimeout(() => done('cleanup hung'), 4500); })]), reason);
        }
        finally {
            if (timer)
                clearTimeout(timer);
        }
    }
    finally {
        cancellation.abort(reason);
        if (descendant)
            try {
                process.kill(descendant, 'SIGKILL');
            }
            catch { }
        await pending;
        if (previous === undefined)
            delete process.env.HGCN_AGENT_API_KEY;
        else
            process.env.HGCN_AGENT_API_KEY = previous;
        await rm(root, { recursive: true, force: true });
    }
});
test('ACP cleanup has a deadline when the child never emits close', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-acp-no-close-')), previous = process.env.HGCN_AGENT_API_KEY;
    process.env.HGCN_AGENT_API_KEY = 'fixture-key';
    const emit = ChildProcess.prototype.emit, children = [];
    t.mock.method(ChildProcess.prototype, 'emit', function (event, ...args) {
        if (event === 'close' && this.spawnargs.includes('acp')) {
            children.push(this);
            return false;
        }
        return Reflect.apply(emit, this, [event, ...args]);
    });
    let pending;
    const cancellation = new AbortController(), reason = new Error('Missing close notification');
    try {
        const command = join(root, 'cancel.mjs');
        await writeFile(command, peer, { mode: 0o700 });
        const config = { ...configSchema.shape.agent.parse({ backend: 'dsh', model: 'deepseek/deepseek-flash' }), command, runtimeDirectory: root };
        pending = generateBatch(config, { contractVersion: 2, topics: { version: 1, topics: [] }, items: [] }, undefined, root, cancellation.signal).then(() => undefined, error => error);
        const deadline = Date.now() + 15000;
        while (!(await stat(join(root, 'prompt-started')).catch(() => undefined))) {
            assert.ok(Date.now() < deadline);
            await new Promise(done => setTimeout(done, 10));
        }
        cancellation.abort(reason);
        let timer;
        try {
            assert.equal(await Promise.race([pending, new Promise(done => { timer = setTimeout(() => done('cleanup hung'), 4500); })]), reason);
        }
        finally {
            if (timer)
                clearTimeout(timer);
        }
    }
    finally {
        cancellation.abort(reason);
        t.mock.restoreAll();
        for (const child of children)
            Reflect.apply(emit, child, ['close', 0, null]);
        await pending;
        if (previous === undefined)
            delete process.env.HGCN_AGENT_API_KEY;
        else
            process.env.HGCN_AGENT_API_KEY = previous;
        await rm(root, { recursive: true, force: true });
    }
});
test('DSH ACP validates transcript and relation artifacts through the shared task contract', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-dsh-tasks-'));
    const previous = process.env.HGCN_AGENT_API_KEY;
    process.env.HGCN_AGENT_API_KEY = 'fixture-key';
    try {
        const command = join(root, 'success.mjs');
        await writeFile(command, peer, { mode: 0o700 });
        const config = { ...configSchema.shape.agent.parse({ backend: 'dsh', command, model: 'deepseek/deepseek-flash', effort: 'off' }), runtimeDirectory: root };
        assert.deepEqual((await generateTask(config, 'transcript', { taskId: 'task', parts: [{ id: 'part', text: 'Fixed facts.' }], maxChars: 100 })).output, { taskId: 'task', inputIds: ['part'], facts: 'Fixed facts.' });
        assert.deepEqual((await generateTask(config, 'relations', { articles: [{ id: 'a', text: 'one' }, { id: 'b', text: 'two' }], pairs: [{ id: 'pair', left: 'a', right: 'b' }] })).output, { pairs: [{ id: 'pair', verdict: 'unrelated' }] });
    }
    finally {
        if (previous === undefined)
            delete process.env.HGCN_AGENT_API_KEY;
        else
            process.env.HGCN_AGENT_API_KEY = previous;
        await rm(root, { recursive: true, force: true });
    }
});
test('ACP protocol usage is metered per repair attempt without summing context occupancy, and 429 quotaScope separates model from account cooldowns', async () => {
    const { paidTask, resolveAgent } = await import('../../src/agent/index.js');
    const { TestDatabase: Store } = await import('../support/database.js');
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-acp-accounting-'));
    const store = new Store(':memory:');
    const previous = process.env.HGCN_AGENT_API_KEY;
    process.env.HGCN_AGENT_API_KEY = 'fixture-secret-key';
    const accountingPeer = `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
if (process.argv.includes('--version')) { console.log('0.4.0-rc.1'); process.exit(0); }
const stateFile = process.env.HGCN_ACCOUNTING_STATE;
const options = [
  { id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: '["deepseek-official","deepseek-flash"]', options: [
    { value: '["deepseek-official","deepseek-flash"]', name: 'Flash' },
    { value: '["deepseek-official","deepseek-chat"]', name: 'Chat' },
  ] },
  { id: 'thinking', category: 'thought_level', type: 'select', name: 'Thinking', currentValue: 'off', options: [{ value: 'off', name: 'Off' }] },
];
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
${dshPluginRunnerSnippet}
createInterface({ input: process.stdin }).on('line', async line => {
  const message = JSON.parse(line), { id, method } = message;
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'deepseek-harness-acp', version: '0.0.1' } } });
  else if (method === 'session/new') { await runPatchedDshPlugin(); send({ id, result: { sessionId: 'acct', configOptions: options } }); }
  else if (method === 'session/set_config_option') {
    const opt = options.find(o => o.id === message.params.configId);
    opt.currentValue = message.params.value;
    send({ id, result: { configOptions: options } });
  } else if (method === 'session/prompt') {
    const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { call: 0 };
    state.call += 1;
    writeFileSync(stateFile, JSON.stringify(state));
    if (state.rateLimitScope && state.call === 1) {
      send({ method: 'session/update', params: { sessionId: 'acct', update: { sessionUpdate: 'usage_update', used: 3200, size: 64000 } } });
      send({ id, error: { code: -32000, message: 'Rate limited', data: { status: 429, retryAt: '2099-01-01T00:00:00.000Z', quotaScope: state.rateLimitScope } } });
      return;
    }
    send({ method: 'session/update', params: { sessionId: 'acct', update: { sessionUpdate: 'usage_update', used: 5000, size: 64000 } } });
    const input = JSON.parse(readFileSync('input.json', 'utf8'));
    if (state.repairOnce && state.call === 1) {
      writeFileSync('result.json', JSON.stringify({ contractVersion: 2, newTopics: [], items: [] }));
      send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 11, outputTokens: 3, totalTokens: 14 } } });
      return;
    }
    writeFileSync('result.json', JSON.stringify({
      contractVersion: 2,
      newTopics: [],
      items: input.items.map(item => ({ source: item.source, id: item.id, topics: ['coding'], en: { title: item.title, summary: '' }, 'zh-CN': { title: '中文标题', summary: '' } })),
    }));
    send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 4, totalTokens: 19 } } });
  } else if (method === 'session/close') send({ id, result: {} });
});
`;
    const prevStateEnv = process.env.HGCN_ACCOUNTING_STATE;
    const statePath = join(root, 'acct-state.json');
    process.env.HGCN_ACCOUNTING_STATE = statePath;
    try {
        const command = join(root, 'acct.mjs');
        await writeFile(command, accountingPeer, { mode: 0o700 });
        const item = { id: 'one', source: 'openai', stream: 'news', channel: 'rss', title: 'Title', text: '', url: 'https://example.test', publishedAt: '2026-09-28T00:00:00Z', observedAt: '2026-09-29T00:00:00Z', basis: 'published', metrics: {} };
        const batchInput = { contractVersion: 2, topics: { version: 1, topics: [{ id: 'coding', name: { en: 'Coding', 'zh-CN': '编程' }, description: 'Programming', aliases: [], deprecated: false }] }, items: [item] };
        await writeFile(statePath, JSON.stringify({ call: 0, repairOnce: true }));
        const baseAgent = await resolveAgent({
            ...configSchema.shape.agent.parse({ backend: 'dsh', command, model: 'deepseek/deepseek-flash', effort: 'off', inheritEnvironment: ['HGCN_ACCOUNTING_STATE'] }),
            runtimeDirectory: root,
        });
        let attempts = 0;
        const repaired = await paidTask(store, baseAgent, 'repair-key', batchInput, {
            resolver: resolveAgent,
            remaining: () => 5 - attempts,
            begin: () => { attempts += 1; },
            generate: (selected, repair, workspace) => generateBatch(selected, batchInput, repair, workspace),
            validate: () => { },
        });
        assert.ok(repaired.result);
        assert.equal(attempts, 2);
        const records = store.modelCallRecords();
        assert.deepEqual(records.map(r => r.status), ['failed', 'succeeded']);
        assert.deepEqual(records.map(r => JSON.parse(r.usage).tokenUsage), [
            { inputTokens: 11, outputTokens: 3, totalTokens: 14 },
            { inputTokens: 15, outputTokens: 4, totalTokens: 19 },
        ]);
        // Model-scoped 429 allows fallback to sibling model on same provider/account
        await writeFile(statePath, JSON.stringify({ call: 0, rateLimitScope: 'model' }));
        const fallbackAgent = await resolveAgent({
            ...configSchema.shape.agent.parse({
                backend: 'dsh', command, model: 'deepseek-official/deepseek-flash', effort: 'off',
                inheritEnvironment: ['HGCN_ACCOUNTING_STATE'],
                candidates: [{ model: 'deepseek-official/deepseek-chat', effort: 'off' }],
            }),
            runtimeDirectory: root,
            fallbackEnabled: true,
        });
        let modelScopeAttempts = 0;
        const modelScoped = await paidTask(store, fallbackAgent, 'model-429', batchInput, {
            resolver: resolveAgent,
            remaining: () => 5 - modelScopeAttempts,
            begin: () => { modelScopeAttempts += 1; },
            generate: (selected, repair, workspace) => generateBatch(selected, batchInput, repair, workspace),
            validate: () => { },
        });
        assert.equal(modelScoped.agent?.model, 'deepseek-official/deepseek-chat');
        const afterModel429Records = store.modelCallRecords();
        const failed429Record = afterModel429Records[2];
        assert.equal(failed429Record.status, 'failed');
        assert.deepEqual(JSON.parse(failed429Record.usage).contextUpdates, [
            { sessionUpdate: 'usage_update', used: 3200, size: 64000 },
        ]);
        // Account-scoped 429 suppresses sibling model on same provider/account
        store.db.exec('DELETE FROM hgcn_model_cooldowns');
        await writeFile(statePath, JSON.stringify({ call: 0, rateLimitScope: 'account' }));
        let accountScopeAttempts = 0;
        const accountScoped = await paidTask(store, fallbackAgent, 'account-429', batchInput, {
            resolver: resolveAgent,
            remaining: () => 5 - accountScopeAttempts,
            begin: () => { accountScopeAttempts += 1; },
            generate: (selected, repair, workspace) => generateBatch(selected, batchInput, repair, workspace),
            validate: () => { },
        });
        assert.equal(accountScoped.deferred, true);
        assert.equal(accountScopeAttempts, 1);
    }
    finally {
        store.close();
        if (prevStateEnv === undefined)
            delete process.env.HGCN_ACCOUNTING_STATE;
        else
            process.env.HGCN_ACCOUNTING_STATE = prevStateEnv;
        if (previous === undefined)
            delete process.env.HGCN_AGENT_API_KEY;
        else
            process.env.HGCN_AGENT_API_KEY = previous;
        await rm(root, { recursive: true, force: true });
    }
});
test('Managed DSH enforces Node engines range, receipt/manifest integrity, legacy upgrade guidance, unsupported effort rejection, and DSH tools-ready guard self-proof', async () => {
    const { assertDshNodeEngineCompatibility, MANAGED_DSH_VERSION, REQUIRED_DSH_NODE_RANGE, resolveAgent, } = await import('../../src/agent/index.js');
    const { satisfiesNodeEngineRange, validateManagedDshInstallation, verifyToolsReadyMarker, } = await import('../../src/agent/backends.js');
    const { hash } = await import('../../src/platform/hash.js');
    const { mkdir } = await import('node:fs/promises');
    // Node engine range checks: lower-bound rejections, prerelease rejection, ^0.0.x, whitespace, and hyphen ranges
    assert.equal(satisfiesNodeEngineRange('24.12.0', REQUIRED_DSH_NODE_RANGE), false);
    assert.equal(satisfiesNodeEngineRange('24.22.2', REQUIRED_DSH_NODE_RANGE), false);
    assert.equal(satisfiesNodeEngineRange('24.22.3-rc.1', REQUIRED_DSH_NODE_RANGE), false);
    assert.equal(satisfiesNodeEngineRange('24.22.3', REQUIRED_DSH_NODE_RANGE), true);
    assert.equal(satisfiesNodeEngineRange('24.99.0', REQUIRED_DSH_NODE_RANGE), true);
    assert.equal(satisfiesNodeEngineRange('25.0.0', REQUIRED_DSH_NODE_RANGE), false);
    assert.equal(satisfiesNodeEngineRange('26.13.0', REQUIRED_DSH_NODE_RANGE), false);
    assert.equal(satisfiesNodeEngineRange('26.13.1-beta.1', REQUIRED_DSH_NODE_RANGE), false);
    assert.equal(satisfiesNodeEngineRange('26.13.1', REQUIRED_DSH_NODE_RANGE), true);
    assert.equal(satisfiesNodeEngineRange('26.14.0', '>= 26.13.1'), true);
    assert.equal(satisfiesNodeEngineRange('0.0.3', '^0.0.3'), true);
    assert.equal(satisfiesNodeEngineRange('0.0.4', '^0.0.3'), false);
    assert.equal(satisfiesNodeEngineRange('24.20.0', '24.12.0 - 24.99.0'), true);
    assert.throws(() => assertDshNodeEngineCompatibility('24.12.0', REQUIRED_DSH_NODE_RANGE), /MANUAL_ACTION: Managed DSH requires Node\.js \^24\.22\.3 \|\| >=26\.13\.1/);
    assert.throws(() => assertDshNodeEngineCompatibility('24.12.0', REQUIRED_DSH_NODE_RANGE, { managed: false }), /MANUAL_ACTION: DSH requires Node\.js \^24\.22\.3 \|\| >=26\.13\.1/);
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-dsh-receipt-'));
    const previous = process.env.HGCN_AGENT_API_KEY;
    process.env.HGCN_AGENT_API_KEY = 'fixture-key';
    try {
        const toolsDsh = join(root, 'tools', 'dsh');
        // 1. Missing managed installation
        await assert.rejects(validateManagedDshInstallation(toolsDsh, '26.14.0'), /MANUAL_ACTION: Managed DSH is not installed.*hgcn backend setup dsh/);
        // 2. Legacy 0.1.7-rc.2 receipt emits actionable upgrade guidance
        const pkgDir = join(toolsDsh, 'node_modules', '@deepseek-ai', 'dsh');
        await mkdir(join(pkgDir, 'lib'), { recursive: true });
        const binJs = join(pkgDir, 'lib', 'bin.js');
        await writeFile(binJs, peer, { mode: 0o700 });
        const manifestJson = JSON.stringify({
            name: '@deepseek-ai/dsh',
            version: MANAGED_DSH_VERSION,
            engines: { node: '^24.22.3 || >=26.13.1' },
        });
        await writeFile(join(pkgDir, 'package.json'), manifestJson);
        await assert.rejects(validateManagedDshInstallation(toolsDsh, '26.14.0'), /MANUAL_ACTION: Managed DSH installation.*missing receipt\.json/);
        await writeFile(join(toolsDsh, 'receipt.json'), JSON.stringify({
            package: '@deepseek-ai/dsh',
            version: '0.1.7-rc.2',
            manifestHash: hash(manifestJson),
            installedAt: '2026-01-01T00:00:00.000Z',
        }));
        await assert.rejects(validateManagedDshInstallation(toolsDsh, '26.14.0'), /MANUAL_ACTION:.*legacy unverified version 0\.1\.7-rc\.2.*hgcn backend setup dsh/);
        // 3. Tampered manifestHash or mismatched manifest.version fails closed
        await writeFile(join(toolsDsh, 'receipt.json'), JSON.stringify({
            package: '@deepseek-ai/dsh',
            version: MANAGED_DSH_VERSION,
            manifestHash: 'deadbeef',
            installedAt: '2026-01-01T00:00:00.000Z',
        }));
        await assert.rejects(validateManagedDshInstallation(toolsDsh, '26.14.0'), /MANUAL_ACTION: Managed DSH receipt integrity check failed/);
        const mismatchedManifest = JSON.stringify({
            name: '@deepseek-ai/dsh',
            version: '0.3.0-rc.4',
            engines: { node: '^24.22.3 || >=26.13.1' },
        });
        await writeFile(join(pkgDir, 'package.json'), mismatchedManifest);
        await writeFile(join(toolsDsh, 'receipt.json'), JSON.stringify({
            package: '@deepseek-ai/dsh',
            version: MANAGED_DSH_VERSION,
            manifestHash: hash(mismatchedManifest),
            installedAt: '2026-01-01T00:00:00.000Z',
        }));
        await assert.rejects(validateManagedDshInstallation(toolsDsh, '26.14.0'), /MANUAL_ACTION: Managed DSH receipt integrity check failed.*does not match receipt/);
        await writeFile(join(pkgDir, 'package.json'), manifestJson);
        // 4. Valid 0.4.0-rc.1 receipt passes on Node 26.14.0 and fails on Node 24.12.0
        await writeFile(join(toolsDsh, 'receipt.json'), JSON.stringify({
            package: '@deepseek-ai/dsh',
            version: '0.4.0-rc.1',
            manifestHash: hash(manifestJson),
            installedAt: '2026-01-01T00:00:00.000Z',
        }));
        const validated = await validateManagedDshInstallation(toolsDsh, '26.14.0');
        assert.equal(validated.version, '0.4.0-rc.1');
        assert.equal(validated.entrypoint, binJs);
        await assert.rejects(validateManagedDshInstallation(toolsDsh, '24.12.0'), /MANUAL_ACTION: Managed DSH requires Node\.js/);
        // 5. Malformed marker schema (non-string tool entry), unsupported effort, missing plugin APIs, and leaked stock tool all fail closed
        const badMarkerPath = join(root, 'malformed-tools-ready.json');
        await writeFile(badMarkerPath, JSON.stringify({
            token: 'tok-123',
            exposedTools: [0, 'hgcn_input', 'hgcn_result'],
            guardVerified: true,
        }));
        await assert.rejects(verifyToolsReadyMarker(badMarkerPath, 'tok-123', AbortSignal.timeout(1000)), /invalid tools-ready\.json schema/i);
        await assert.rejects(resolveAgent({
            ...configSchema.shape.agent.parse({
                backend: 'dsh',
                command: binJs,
                model: 'deepseek/deepseek-flash',
                effort: 'medium',
            }),
            runtimeDirectory: root,
        }), /Configured effort "medium" is unsupported by DSH/);
        for (const [peerCase, omitApis] of [
            ['leaky-stock-tool', false],
            ['missing-inspection-apis', true],
        ]) {
            const promptLog = join(root, `${peerCase}-prompts.log`);
            const casePeer = join(root, `${peerCase}.mjs`);
            await writeFile(casePeer, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
if (process.argv.includes('--version')) { console.log('0.4.0-rc.1'); process.exit(0); }
const options = [
  { id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: '["deepseek-official","deepseek-flash"]', options: [{ value: '["deepseek-official","deepseek-flash"]', name: 'Flash' }] },
  { id: 'thinking', category: 'thought_level', type: 'select', name: 'Thinking', currentValue: 'off', options: [{ value: 'off', name: 'Off' }] },
];
const send = v => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...v }) + '\\n');
${dshPluginRunnerSnippet}
createInterface({ input: process.stdin }).on('line', async line => {
  const msg = JSON.parse(line);
  if (msg.method) appendFileSync(${JSON.stringify(promptLog)}, msg.method + '\\n');
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'deepseek-harness-acp', version: '0.0.1' } } });
  else if (msg.method === 'session/new') {
    await runPatchedDshPlugin(${omitApis ? '[]' : "[{ name: 'bash' }]"}, ${omitApis});
    send({ id: msg.id, result: { sessionId: 'leaky', configOptions: options } });
  } else if (msg.method === 'session/set_config_option') {
    const opt = options.find(o => o.id === msg.params.configId);
    if (opt) opt.currentValue = msg.params.value;
    send({ id: msg.id, result: { configOptions: options } });
  } else if (msg.method === 'session/close') send({ id: msg.id, result: {} });
});
`, { mode: 0o700 });
            const resolvedCase = await resolveAgent({
                ...configSchema.shape.agent.parse({
                    backend: 'dsh',
                    command: casePeer,
                    model: 'deepseek/deepseek-flash',
                    effort: 'off',
                }),
                runtimeDirectory: root,
            });
            await assert.rejects(generateBatch(resolvedCase, { contractVersion: 2, topics: { version: 1, topics: [] }, items: [] }), omitApis
                ? /Incompatible DSH plugin runtime/
                : /Fixed-task tool guard verification failed/);
            const methodsSeen = (await readFile(promptLog, 'utf8')).trim().split('\n');
            assert.equal(methodsSeen.includes('session/prompt'), false, `${peerCase}: must abort before session/prompt`);
        }
    }
    finally {
        if (previous === undefined)
            delete process.env.HGCN_AGENT_API_KEY;
        else
            process.env.HGCN_AGENT_API_KEY = previous;
        await rm(root, { recursive: true, force: true });
    }
});
//# sourceMappingURL=acp.test.js.map
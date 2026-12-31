import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { configSchema } from '../src/contracts/configuration.js';
import { createInstanceContext, instancePaths, agentRuntime } from '../src/instance/index.js';
import { fixedTask, resolveAgent } from '../src/agent/index.js';
import { openDatabase } from '../src/storage/index.js';
// Explicit live command; the ordinary evaluation script is fully offline.
const model = process.argv.find(a => a.startsWith('--model='))?.slice(8);
if (!model)
    throw new Error('Supply --model=provider/model for the bounded live comparison');
const root = resolve(process.argv.find(a => a.startsWith('--output='))?.slice(9) ?? '.local/validation/relations-live');
await mkdir(root, { recursive: true });
const config = createInstanceContext(configSchema.parse({ version: 3, instanceId: '00000000-0000-4000-8000-000000000111', sources: [], agent: { model, maxDailyCalls: 24, timeoutSeconds: 90 }, retention: { days: 0, workspaceDays: 0 } }), instancePaths({ workspace: root }));
const store = openDatabase(join(root, 'live.sqlite'));
const cases = [
    { id: 'same-release', gold: 'same-event', left: 'Atlas released Model One with open weights and a public API.', right: 'Atlas released Model One with open weights and a public API. The official announcement provides access instructions.' },
    { id: 'different-version', gold: 'unrelated', left: 'Atlas released Model One with open weights.', right: 'Atlas released Model Two with open weights, replacing the earlier Model One release.' },
    { id: 'followup', gold: 'direct-followup', left: 'Atlas released Model One with open weights.', right: 'An independent evaluation of the Atlas Model One release measured its inference speed and accuracy.' },
];
const rows = [];
try {
    const agent = await resolveAgent(agentRuntime(config));
    for (const c of cases)
        for (const variant of ['baseline-evidence', 'compact']) {
            const text = (s) => variant === 'baseline-evidence' ? s + ' ' + ('This report describes the announcement and its context. '.repeat(45)) : s;
            const input = { articles: [{ id: 'a0', text: text(c.left) }, { id: 'a1', text: text(c.right) }], pairs: [{ id: 'p0', left: 'a0', right: 'a1' }] };
            const result = await fixedTask(store, agent, 'relations', input, { items: [] });
            rows.push({ caseId: c.id, gold: c.gold, variant, inputChars: JSON.stringify(input).length, state: result.state, output: result.output });
            await writeFile(join(root, 'results.json'), JSON.stringify({ model, execution: agent.execution, rows, calls: store.modelCallRecords() }, null, 2) + '\n');
            console.log(JSON.stringify(rows.at(-1)));
        }
}
finally {
    store.close();
}
//# sourceMappingURL=eval-relations-live.js.map
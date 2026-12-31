import { DateTime } from 'luxon';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { apply as plugin, reportSkill, reportTaskSkill } from '../../src/agent/index.js';
import { configSchema } from '../../src/contracts/configuration.js';
import { iso, isoDate } from '../../src/contracts/time.js';
import { validateArtifact } from '../../src/contracts/topics.mjs';
import { processCommand } from '../../src/platform/process/command.js';
import { run, validationEnvironment } from '../../src/platform/process/execute.js';
import { testContext } from '../support/context.js';
test('Windows npm entrypoints use the running Node even when the shim directory has no node.exe', { skip: process.platform !== 'win32' }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-npm-shim-'));
    try {
        await mkdir(join(root, 'node_modules/npm/bin'), { recursive: true });
        await writeFile(join(root, 'node_modules/npm/bin/npm-cli.js'), 'console.log(JSON.stringify(process.argv.slice(2)))');
        const [program, args] = processCommand('npm', ['a b', 'x&y'], { PATH: root });
        assert.equal(program, process.execPath);
        assert.deepEqual(JSON.parse(execFileSync(program, args, { encoding: 'utf8' })), ['a b', 'x&y']);
        assert.throws(() => processCommand('npm', [], { PATH: '' }), /PATH/);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
test('Windows pnpm Corepack shims preserve literal arguments without a shell', { skip: process.platform !== 'win32' }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-pnpm-shim-'));
    try {
        await mkdir(join(root, 'node_modules/corepack/dist'), { recursive: true });
        await writeFile(join(root, 'node_modules/corepack/dist/pnpm.js'), 'console.log(JSON.stringify(process.argv.slice(2)))');
        await writeFile(join(root, 'pnpm.cmd'), '@node "%~dp0\\node_modules\\corepack\\dist\\pnpm.js" %*\r\n');
        const [program, args] = processCommand('pnpm', ['a b', 'https://example.test/?x=1&y=%25^literal'], { PATH: root });
        assert.equal(program, process.execPath);
        assert.deepEqual(JSON.parse(execFileSync(program, args, { encoding: 'utf8' })), ['a b', 'https://example.test/?x=1&y=%25^literal']);
        assert.throws(() => processCommand('pnpm', [], { PATH: '' }), /PATH/);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
test('Windows npm-installed pnpm uses its CLI with literal arguments and no adjacent node.exe', { skip: process.platform !== 'win32' }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden pnpm npm shim '));
    try {
        const entry = join(root, 'node_modules/pnpm/bin/pnpm.mjs');
        await mkdir(join(root, 'node_modules/pnpm/bin'), { recursive: true });
        await writeFile(join(root, 'node_modules/pnpm/package.json'), JSON.stringify({ name: 'pnpm', bin: { pnpm: 'bin/pnpm.mjs' } }));
        await writeFile(entry, 'console.log(JSON.stringify(process.argv.slice(2)))');
        await writeFile(join(root, 'pnpm.cmd'), '@ECHO off\r\nSET "_prog=node"\r\n"%_prog%"  "%dp0%\\node_modules\\pnpm\\bin\\pnpm.mjs" %*\r\n');
        const literal = ['a b', 'https://example.test/?x=1&y=%25^literal'];
        const [program, args] = processCommand('pnpm', literal, { PATH: root });
        assert.equal(program, process.execPath);
        assert.equal(args[0], entry);
        assert.deepEqual(JSON.parse(execFileSync(program, args, { encoding: 'utf8' })), literal);
        await mkdir(join(root, 'node_modules/.bin'));
        await writeFile(join(root, 'node_modules/.bin/pnpm.cmd'), '"%_prog%" "%dp0%\\..\\pnpm\\bin\\pnpm.mjs" %*\r\n');
        assert.deepEqual(processCommand('pnpm', literal, { PATH: join(root, 'node_modules/.bin') }), [process.execPath, [entry, ...literal]]);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
test('Windows pnpm respects PATH order before an npm-installed fallback', { skip: process.platform !== 'win32' }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-pnpm-order-'));
    try {
        const first = join(root, 'first'), second = join(root, 'second');
        await mkdir(first);
        await mkdir(join(second, 'node_modules/pnpm/bin'), { recursive: true });
        await writeFile(join(first, 'pnpm.exe'), 'native fixture');
        await writeFile(join(second, 'pnpm.cmd'), '"%_prog%" "%dp0%\\node_modules\\pnpm\\bin\\pnpm.mjs" %*\r\n');
        await writeFile(join(second, 'node_modules/pnpm/package.json'), JSON.stringify({ name: 'pnpm', bin: { pnpm: 'bin/pnpm.mjs' } }));
        await writeFile(join(second, 'node_modules/pnpm/bin/pnpm.mjs'), 'fixture');
        const env = { PATH: [first, second].join(delimiter) };
        assert.deepEqual(processCommand('pnpm', ['--version'], env), [join(first, 'pnpm.exe'), ['--version']]);
        await rm(join(first, 'pnpm.exe'));
        await mkdir(join(first, 'node_modules/corepack/dist'), { recursive: true });
        const corepack = join(first, 'node_modules/corepack/dist/pnpm.js');
        await writeFile(corepack, 'fixture');
        await writeFile(join(first, 'pnpm.cmd'), '@node "%~dp0\\node_modules\\corepack\\dist\\pnpm.js" %*\r\n');
        assert.deepEqual(processCommand('pnpm', ['--version'], env), [process.execPath, [corepack, '--version']]);
        await mkdir(join(first, 'node_modules/pnpm/bin'), { recursive: true });
        await writeFile(join(first, 'node_modules/pnpm/package.json'), JSON.stringify({ name: 'pnpm', bin: { pnpm: 'bin/pnpm.mjs' } }));
        await writeFile(join(first, 'node_modules/pnpm/bin/pnpm.mjs'), 'co-located fixture');
        assert.deepEqual(processCommand('pnpm', ['--version'], env), [process.execPath, [corepack, '--version']]);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
test('Windows pnpm skips a malformed fallback manifest and retains actionable failure diagnostics', { skip: process.platform !== 'win32' }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-pnpm-manifest-'));
    try {
        const bin = join(root, 'node_modules/.bin'), entry = join(root, 'node_modules/pnpm/bin/pnpm.mjs');
        await mkdir(join(bin, 'node_modules/pnpm'), { recursive: true });
        await mkdir(join(root, 'node_modules/pnpm/bin'), { recursive: true });
        await writeFile(join(bin, 'pnpm.cmd'), '"%_prog%" "%dp0%\\..\\pnpm\\bin\\pnpm.mjs" %*\r\n');
        await writeFile(join(bin, 'node_modules/pnpm/package.json'), '{broken');
        await writeFile(join(root, 'node_modules/pnpm/package.json'), JSON.stringify({ name: 'pnpm', bin: { pnpm: 'bin/pnpm.mjs' } }));
        await writeFile(entry, 'console.log(JSON.stringify(process.argv.slice(2)))');
        assert.deepEqual(processCommand('pnpm', ['--version'], { PATH: bin }), [process.execPath, [entry, '--version']]);
        await writeFile(join(root, 'node_modules/pnpm/package.json'), 'null');
        assert.throws(() => processCommand('pnpm', [], { PATH: bin }), /MANUAL_ACTION.*entrypoint/);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
test('site validation children receive a fixed environment without provider, Git or proxy credentials', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-build-env-'));
    try {
        const env = validationEnvironment({ PATH: process.env.PATH, HOME: root, LANG: 'C.UTF-8', DEEPSEEK_API_KEY: 'fixture-secret', GITHUB_TOKEN: 'fixture-token', HTTPS_PROXY: 'https://user:password@example.test', NODE_OPTIONS: '--inspect', BUNDLE_GEMFILE: 'untrusted' });
        await run(process.execPath, ['-e', 'require("node:fs").writeFileSync("environment.json",JSON.stringify(process.env))'], root, env);
        const child = JSON.parse(await readFile(join(root, 'environment.json'), 'utf8'));
        assert.equal(child.HOME, root);
        assert.equal(child.PATH, process.env.PATH);
        assert.equal(child.GIT_TERMINAL_PROMPT, '0');
        for (const name of ['DEEPSEEK_API_KEY', 'GITHUB_TOKEN', 'HTTPS_PROXY', 'NODE_OPTIONS', 'BUNDLE_GEMFILE'])
            assert.equal(child[name], undefined, name);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
test('the DSH fixed tool and client agree on valid and invalid artifacts without overwriting accepted output', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-contract-parity-'));
    const input = { contractVersion: 2, topics: { version: 1, topics: [{ id: 'coding', name: { en: 'Coding', 'zh-CN': '编程' }, description: 'Tools', aliases: [], deprecated: false }] }, items: [{ source: 'one', id: 'a', title: 'Only a title', text: '' }] };
    const artifact = { contractVersion: 2, newTopics: [], items: [{ source: 'one', id: 'a', topics: ['coding'], en: { title: 'Only a title', summary: '' }, 'zh-CN': { title: '只有标题', summary: '' } }] };
    try {
        await writeFile(join(root, 'input.json'), JSON.stringify(input));
        await writeFile(join(root, 'SKILL.md'), 'Fixed skill');
        const tools = new Map();
        await plugin({ tools: { guard: () => () => { }, register: tool => { tools.set(tool.name, tool); return () => { tools.delete(tool.name); }; } }, provide: () => { } }, { directory: root });
        const result = tools.get('hgcn_result');
        assert.ok(result);
        validateArtifact(artifact, input);
        await result.execute(artifact, {});
        const accepted = await readFile(join(root, 'result.json'), 'utf8');
        const cases = [JSON.stringify(artifact), { ...artifact, path: '/outside' }, { ...artifact, items: [] }];
        for (const change of [{ id: 'wrong' }, { source: 'wrong' }, { topics: ['missing'] }, { topics: ['coding', 'coding'] }, { media: ['forged'] }, { en: { title: 'Only a title', summary: 'Unsupported body' } }])
            cases.push({ ...artifact, items: [{ ...artifact.items[0], ...change }] });
        for (const invalid of cases) {
            assert.throws(() => validateArtifact(invalid, input));
            await assert.rejects(result.execute(invalid, {}));
            assert.equal(await readFile(join(root, 'result.json'), 'utf8'), accepted);
        }
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
test('invalid date serialization fails at the boundary rather than producing null URLs or paths', () => {
    const invalid = DateTime.fromISO('not-a-date');
    assert.throws(() => iso(invalid, 'collection checkpoint'), /Invalid collection checkpoint/);
    assert.throws(() => isoDate(invalid, 'backup day'), /Invalid backup day/);
    assert.equal(iso(DateTime.fromISO('2026-10-11T00:00:00Z', { zone: 'utc' })), '2026-10-11T00:00:00.000Z');
});
test('trusted report skills do not depend on the caller working directory', async () => {
    const previous = process.cwd(), root = await mkdtemp(join(tmpdir(), 'feedgarden-skill-check-'));
    try {
        const trusted = await reportSkill(['one']);
        const transcript = await reportTaskSkill('transcript'), relations = await reportTaskSkill('relations');
        await mkdir(join(root, 'skills/connectors-report'), { recursive: true });
        await writeFile(join(root, 'skills/connectors-report/SKILL.md'), 'Untrusted working-directory replacement');
        process.chdir(root);
        assert.equal(await reportSkill(['one']), trusted);
        assert.equal(await reportTaskSkill('transcript'), transcript);
        assert.equal(await reportTaskSkill('relations'), relations);
        await assert.rejects(reportTaskSkill('../../other'), /Unknown fixed report task/);
        assert.match(execFileSync(process.execPath, ['--import', pathToFileURL(join(previous, 'node_modules/tsx/dist/loader.mjs')).href, join(previous, 'scripts/live-collect.ts'), '--help'], { encoding: 'utf8' }), /Usage:/);
    }
    finally {
        process.chdir(previous);
        await rm(root, { recursive: true, force: true });
    }
});
test('podcast channels require complete metadata and the built-in source identity', () => {
    const source = { id: 'podcast', name: 'Podcasts', intervalHours: 6, streams: [{ id: 'show', routes: [{ id: 'rss', kind: 'podcast-rss', url: 'https://example.test/feed', podcastName: 'Show' }] }] };
    const valid = { version: 3, instanceId: '00000000-0000-4000-8000-000000000001', agent: { model: 'deepseek/deepseek-flash' }, sources: [source] };
    assert.ok(configSchema.safeParse(valid).success);
    assert.throws(() => testContext({ ...valid, sources: [{ ...source, id: 'other' }] }), /built-in podcast source ID/);
    for (const field of ['url', 'podcastName']) {
        const invalid = structuredClone(valid);
        delete invalid.sources[0].streams[0].routes[0][field];
        assert.equal(configSchema.safeParse(invalid).success, false);
    }
    assert.equal(configSchema.safeParse({ ...valid, sources: [{ ...source, streams: [{ id: 'main', routes: [{ id: 'feed', kind: 'feed', podcastName: 'Show' }] }] }] }).success, false);
});
test('live collection rejects mistyped source IDs before creating an evidence directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedgarden-collect-args-'));
    try {
        await writeFile(join(root, 'connectors.jsonc'), JSON.stringify({ version: 3, instanceId: '00000000-0000-4000-8000-000000000001', agent: { model: 'deepseek/deepseek-flash' }, sources: [{ id: 'one', name: 'One', intervalHours: 1, streams: [{ id: 'main', routes: [{ id: 'rss', kind: 'feed' }] }] }] }));
        assert.throws(() => execFileSync(process.execPath, ['--import', pathToFileURL(join(process.cwd(), 'node_modules/tsx/dist/loader.mjs')).href, join(process.cwd(), 'scripts/live-collect.ts'), 'typo', '--config', join(root, 'connectors.jsonc')], { cwd: root, encoding: 'utf8', env: { ...process.env, FEEDGARDEN_VALIDATION_DIR: join(root, 'evidence') }, stdio: 'pipe' }), error => {
            assert.match(String(error.stderr), /Unknown or disabled source: typo/);
            return true;
        });
        await assert.rejects(stat(join(root, 'evidence')), { code: 'ENOENT' });
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
//# sourceMappingURL=runtime-contracts.test.js.map
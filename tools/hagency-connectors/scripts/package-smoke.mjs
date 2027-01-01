import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { startLocalRegistryServer } from '../../../scripts/with-local-registry.mjs';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  workspaceRoot = resolve(project, '../..'),
  activeCli = process.env.npm_execpath;
if (!activeCli || !basename(activeCli).startsWith('pnpm')) throw new Error('Run through pnpm run test:package');
const root = await mkdtemp(join(tmpdir(), 'hgcn-package-'));

const run = (program, args, cwd = root, env = process.env, { installation = false } = {}) =>
  new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(program, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (chunk) => outChunks.push(chunk));
    child.stderr.on('data', (chunk) => errChunks.push(chunk));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectPromise(new Error(`Timed out running ${program} ${args.join(' ')}`));
    }, 180_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.once('close', (status) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      try {
        assert.equal(status, 0, `${program} ${args.join(' ')}\n${stdout}\n${stderr}`);
        if (installation) {
          assert.doesNotMatch(
            stdout + '\n' + stderr,
            /\bWARN\b[^\r\n]*\bdeprecated\b/im,
            'Package installation must not emit deprecation warnings',
          );
        }
        resolvePromise(stdout);
      } catch (err) {
        rejectPromise(err);
      }
    });
  });

const pnpm = (args, cwd = root, env = process.env, options = {}) => {
  const [program, argv] = /\.[cm]?js$/i.test(activeCli) ? [process.execPath, [activeCli, ...args]] : [activeCli, args];
  return run(program, argv, cwd, env, options);
};

const result = (output) => {
  const envelopes = output.split(/\r?\n/).filter((line) => line.startsWith('{"schemaVersion":'));
  assert.equal(envelopes.length, 1, output);
  return JSON.parse(envelopes[0]);
};

let localRegistry;
try {
  const localPackagesDir = join(root, 'local-packages');
  await mkdir(localPackagesDir, { recursive: true });
  for (const depDir of ['packages/harness-core', 'packages/driver-acp']) {
    await pnpm(['pack', '--pack-destination', localPackagesDir], join(workspaceRoot, depDir));
  }
  const manifest = JSON.parse(await pnpm(['pack', '--json', '--pack-destination', localPackagesDir], project));
  const packed = Array.isArray(manifest) ? manifest[0] : manifest;
  assert.ok(packed.files.some((f) => f.path === 'dist/src/cli.js'));
  assert.ok(packed.files.every((f) => !/(^|\/)node_modules\/whatwg-encoding\//.test(f.path)));
  const skillFiles = (await readdir(join(project, 'skills'), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(project, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .sort();
  for (const file of skillFiles) assert.ok(packed.files.some((f) => f.path === file), file);
  assert.ok(packed.files.every((f) => !/^(content|tests|scripts|\.local|\.agents)\//.test(f.path)));
  localRegistry = await startLocalRegistryServer({ packagesDir: localPackagesDir });
  await checkConsumer(resolve(localPackagesDir, packed.filename), skillFiles, packed, localRegistry.registryUrl);
} finally {
  await localRegistry?.close?.().catch(() => {});
  const rel = relative(tmpdir(), root);
  assert.ok(rel && !rel.startsWith('..') && !resolve(root).endsWith('Temp'));
  await rm(root, { recursive: true, force: true });
}

async function checkConsumer(tarball, skillFiles, packed, registryOrigin) {
  const consumer = join(root, 'pnpm'),
    install = join(consumer, 'installed'),
    cache = join(consumer, 'cache');
  await mkdir(consumer);
  await mkdir(install);
  await writeFile(join(install, 'package.json'), '{"private":true}');
  const env = {
    ...process.env,
    HOME: join(consumer, 'home'),
    USERPROFILE: join(consumer, 'home'),
    APPDATA: join(consumer, 'Roaming'),
    LOCALAPPDATA: join(consumer, 'Local'),
    XDG_CONFIG_HOME: join(consumer, 'xdg/config'),
    XDG_DATA_HOME: join(consumer, 'xdg/data'),
    XDG_STATE_HOME: join(consumer, 'xdg/state'),
    XDG_CACHE_HOME: join(consumer, 'xdg/cache'),
    npm_config_cache: cache,
    npm_config_registry: registryOrigin,
    pnpm_config_registry: registryOrigin,
    PNPM_CONFIG_REGISTRY: registryOrigin,
  };
  await mkdir(env.HOME, { recursive: true });
  for (const key of Object.keys(env)) {
    if (/^npm_config_(allow_scripts|dangerously_allow_all_scripts)$|^NODE_PATH$/i.test(key)) delete env[key];
  }
  env.pnpm_config_store_dir = join(cache, 'pnpm-store');
  env.pnpm_config_cache_dir = join(cache, 'pnpm-cache');
  await writeFile(join(install, 'pnpm-workspace.yaml'), 'strictDepBuilds: true\nallowBuilds: {}\n');
  await pnpm(['--dir', install, 'add', '--save-exact', tarball], consumer, env, { installation: true });
  const entry = join(install, 'node_modules/@hagency/connectors/dist/src/cli.js');
  const cli = async (...args) => result(await run(process.execPath, [entry, ...args], consumer, env));
  const execCli = async (...args) => result(await pnpm(['--package', tarball, 'dlx', 'hgcn', ...args], consumer, env));
  assert.equal((await cli('version')).result.package, '@hagency/connectors');
  assert.equal((await cli('help', '--json')).schemaVersion, 1);
  // Exercise the public command through a fresh pnpm dlx installation.
  const setup = await execCli('setup');
  assert.equal(setup.state, 'completed');
  assert.equal(setup.result.configDir, join(env.XDG_CONFIG_HOME, 'hagency', 'connectors'));
  assert.equal(setup.result.dataDir, join(env.XDG_DATA_HOME, 'hagency', 'connectors'));
  const configFile = setup.result.configFile;
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  assert.deepEqual(config.relations, { enabled: false });
  config.sources = [];
  await writeFile(configFile, JSON.stringify(config));
  assert.equal((await cli('doctor')).state, 'completed');
  assert.equal((await cli('instance', 'cleanup', '--dry-run')).result.dryRun, true);
  assert.equal((await cli('instance', 'cleanup')).state, 'completed');
  const contract = await cli('help', '--json');
  assert.ok(!contract.commands.some((command) => command.path === 'targets adopt'));
  assert.ok(contract.commands.find((command) => command.path === 'targets add').options.includes('worktree'));
  assert.deepEqual(contract.commands.find((command) => command.path === 'topics apply').options, ['detach']);
  const remote = join(consumer, 'remote.git'),
    worktree = join(consumer, 'publication');
  await mkdir(remote);
  await mkdir(join(worktree, 'feed'), { recursive: true });
  await run('git', ['init', '--bare', '--initial-branch=main'], remote, env);
  await run('git', ['init', '--initial-branch=main'], worktree, env);
  await run('git', ['remote', 'add', 'origin', remote], worktree, env);
  await writeFile(join(worktree, 'feed/manual.md'), 'Authored content without a database identity\n');
  assert.equal((await cli('targets', 'add', 'installed', '--repository', remote, '--worktree', worktree)).state, 'completed');
  assert.equal((await cli('targets', 'inspect', 'installed')).result.worktree, worktree);
  assert.equal((await cli('export', '--target', 'installed')).result.export.output, join(worktree, 'feed'));
  assert.equal((await cli('publish', '--target', 'installed', '--dry-run')).result.targets[0].dryRun, true);
  assert.equal((await cli('publish', '--target', 'installed')).result.targets[0].confirmed, true);
  assert.equal((await run('git', ['show', 'main:feed/manual.md'], remote, env)).trim(), 'Authored content without a database identity');
  const detached = await cli('process', '--detach');
  assert.ok(detached.runId);
  const next = detached.nextActions[0],
    status = result(await run(next.executable, [...next.argv, '--wait-seconds', '20'], consumer, env));
  assert.equal(status.result.runs[0].state, 'completed');
  const skill = join(consumer, 'agent-skills/connectors');
  const installedSkill = await cli('skill', 'install', skill);
  assert.equal(installedSkill.state, 'completed');
  assert.equal((await cli('skill', 'status', skill)).result.verified, true);
  const runtimeRoot = resolve(dirname(installedSkill.result.receipt.argv[0]), '../..');
  for (const file of skillFiles) assert.equal(await readFile(join(runtimeRoot, file), 'utf8'), await readFile(join(project, file), 'utf8'));
  // The portable runtime must resolve parsers and their transitive dependencies
  // from its owned copy, even when installed through pnpm's linked layout.
  const parser = pathToFileURL(join(runtimeRoot, 'dist/src/sources/index.js')).href;
  await run(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import assert from 'node:assert/strict';
    import { parseFeed } from ${JSON.stringify(parser)};
    const context = {source:'rss',stream:'main',channel:'feed',observedAt:'2026-11-01T00:00:00.000Z'};
    const [rss] = parseFeed('<rss><channel><item><title>Fixture</title><link>https://example.test/a</link><description>&lt;p&gt;Portable evidence.&lt;/p&gt;</description></item></channel></rss>', context);
    assert.equal(rss.text, 'Portable evidence.');
    const [atom] = parseFeed('<feed xmlns="http://www.w3.org/2005/Atom"><entry><title type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">Portable <b>XHTML</b></div></title><link href="https://example.test/a"/><summary type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>First paragraph.</p><p>Second &lt;literal&gt;.</p></div></summary></entry></feed>', context);
    assert.equal(atom.title, 'Portable XHTML');
    assert.equal(atom.text, 'First paragraph. Second <literal>.');
  `,
    ],
    consumer,
    env,
  );
  // Public shims preserve package identity and literal URL metacharacters.
  const version = await execCli('version');
  assert.equal(version.result.packageVersion, packed.version);
  const url = 'https://example.invalid/feed?a=1&b=%25^literal';
  const response = await execCli('subscriptions', 'add', 'rss', 'literal', '--url', url);
  assert.equal(response.state, 'completed');
  const changed = JSON.parse(await readFile(configFile, 'utf8'));
  assert.equal(changed.sources[0].streams[0].routes[0].url, url);
  assert.ok((await readdir(env.pnpm_config_store_dir)).length, 'pnpm must populate its isolated content store');
  assert.ok((await readdir(env.pnpm_config_cache_dir)).length, 'pnpm must populate its isolated cache');
  console.log(
    JSON.stringify({
      node: process.version,
      package: packed.name,
      version: packed.version,
      packagedBy: 'pnpm',
      packageManager: 'pnpm',
      files: packed.files.length,
      strictDepBuilds: true,
      deprecationWarnings: false,
      detached: true,
      skill: true,
      pnpmDlx: true,
      portableParser: true,
      gitPublication: true,
      urlMetacharacters: true,
    }),
  );
}

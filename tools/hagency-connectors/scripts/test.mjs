import { mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rawArgs = process.argv.slice(2);
const packageSuite = rawArgs.includes('--suite=package');
const skipBuild = rawArgs.includes('--no-build');
const testArgs = rawArgs.filter((arg) => arg !== '--suite=package' && arg !== '--no-build');

if (!skipBuild) {
  const build = spawnSync(process.execPath, [resolve(root, 'scripts/build.mjs')], {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (build.error) throw build.error;
  if (build.status !== 0) process.exit(build.status ?? 1);
}

const packageModules = new Set(['agent', 'e2e', 'instance', 'platform', 'publishing', 'runs', 'storage']);
const files = readdirSync(join(root, 'tests'), { recursive: true })
  .map((file) => file.replaceAll('\\', '/'))
  .filter((file) => file.endsWith('.test.ts') && (!packageSuite || packageModules.has(file.split('/')[0])))
  .map((file) => 'tests/' + file)
  .sort();

const isolatedRoot = mkdtempSync(join(tmpdir(), 'hgcn-test-home-'));
const isolatedHome = join(isolatedRoot, 'home');
const isolatedXdg = join(isolatedRoot, 'xdg');
mkdirSync(isolatedHome, { recursive: true });
for (const sub of ['config', 'data', 'state', 'cache']) {
  mkdirSync(join(isolatedXdg, sub), { recursive: true });
}

const env = {
  ...process.env,
  HOME: isolatedHome,
  USERPROFILE: isolatedHome,
  APPDATA: join(isolatedRoot, 'Roaming'),
  LOCALAPPDATA: join(isolatedRoot, 'Local'),
  XDG_CONFIG_HOME: join(isolatedXdg, 'config'),
  XDG_DATA_HOME: join(isolatedXdg, 'data'),
  XDG_STATE_HOME: join(isolatedXdg, 'state'),
  XDG_CACHE_HOME: join(isolatedXdg, 'cache'),
};

try {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--test', '--test-concurrency=1', '--test-timeout=240000', ...testArgs, ...files],
    { cwd: root, env, stdio: 'inherit', windowsHide: true },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(isolatedRoot, { recursive: true, force: true });
}

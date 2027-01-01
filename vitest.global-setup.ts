import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup(): () => void {
  const savedKeys = [
    'HOME',
    'USERPROFILE',
    'XDG_CONFIG_HOME',
    'XDG_STATE_HOME',
    'XDG_DATA_HOME',
    'XDG_RUNTIME_DIR',
    'LOCALAPPDATA',
    'PLUGIN_DATA',
    'CODEX_HOME',
    'PLUGIN_ROOT',
    'CODEX_THREAD_ID',
    'TMPDIR',
    'TMP',
    'TEMP',
    'HAGENCY_DISABLE_IMPLICIT_SEARCH_DIRS',
    'MYSQL_ROOT_PASSWORD',
    'PGPASSWORD',
    'POSTGRES_PASSWORD',
    'MSSQL_SA_PASSWORD',
    'REDIS_PASSWORD',
  ] as const;
  const previous = new Map<string, string | undefined>();
  for (const key of savedKeys) {
    previous.set(key, process.env[key]);
  }

  const rawTmp = tmpdir();
  const sysTmp = (() => {
    try {
      return realpathSync.native(rawTmp);
    } catch {
      return rawTmp;
    }
  })();
  const nativeBase = process.platform === 'linux' && sysTmp.startsWith('/mnt/') ? '/tmp' : sysTmp;
  const isolatedRoot = mkdtempSync(join(nativeBase, 'hagency-vitest-env-'));
  const isolatedHome = join(isolatedRoot, 'home');
  const isolatedTmp = join(isolatedRoot, 'tmp');
  const isolatedXdgConfigHome = join(isolatedHome, '.config');
  const isolatedXdgStateHome = join(isolatedHome, '.local', 'state');
  const isolatedXdgDataHome = join(isolatedHome, '.local', 'share');
  const isolatedRuntimeDir = join(isolatedRoot, 'run');
  const isolatedLocalAppData = join(isolatedHome, 'AppData', 'Local');
  const isolatedPluginData = join(
    isolatedHome,
    '.gemini',
    'antigravity',
    'plugin_data',
    'agy-extra-harness',
  );

  for (const dir of [
    isolatedHome,
    isolatedTmp,
    isolatedXdgConfigHome,
    isolatedXdgStateHome,
    isolatedXdgDataHome,
    isolatedRuntimeDir,
    isolatedLocalAppData,
    isolatedPluginData,
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  process.env.HOME = isolatedHome;
  process.env.USERPROFILE = isolatedHome;
  process.env.XDG_CONFIG_HOME = isolatedXdgConfigHome;
  process.env.XDG_STATE_HOME = isolatedXdgStateHome;
  process.env.XDG_DATA_HOME = isolatedXdgDataHome;
  process.env.XDG_RUNTIME_DIR = isolatedRuntimeDir;
  process.env.LOCALAPPDATA = isolatedLocalAppData;
  process.env.PLUGIN_DATA = isolatedPluginData;
  process.env.CODEX_HOME = join(isolatedHome, '.codex');
  delete process.env.PLUGIN_ROOT;
  delete process.env.CODEX_THREAD_ID;
  delete process.env.MYSQL_ROOT_PASSWORD;
  delete process.env.PGPASSWORD;
  delete process.env.POSTGRES_PASSWORD;
  delete process.env.MSSQL_SA_PASSWORD;
  delete process.env.REDIS_PASSWORD;
  process.env.TMPDIR = isolatedTmp;
  process.env.TMP = isolatedTmp;
  process.env.TEMP = isolatedTmp;
  process.env.HAGENCY_DISABLE_IMPLICIT_SEARCH_DIRS = '1';

  return () => {
    for (const [key, val] of previous.entries()) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
    rmSync(isolatedRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
}

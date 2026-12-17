import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(__dirname, '..');
const plugins = ['agy-extra-harness'];

export function assertNoWrapperAgents(pluginDir, pluginName) {
  const agentsDir = join(pluginDir, 'agents');
  if (existsSync(agentsDir)) {
    throw new Error(
      `[validate-agy] ${pluginName} must not contain wrapper subagents (${agentsDir} exists).`,
    );
  }
}

export function assertValidPluginManifestsAndEntrypoints(pluginDir, pluginName) {
  const parseJsonFile = (relPath) => {
    const absPath = join(pluginDir, relPath);
    if (!existsSync(absPath)) {
      throw new Error(`[validate-agy] ${pluginName} is missing required manifest: ${absPath}`);
    }
    try {
      return JSON.parse(readFileSync(absPath, 'utf8'));
    } catch (err) {
      throw new Error(
        `[validate-agy] ${pluginName} manifest ${relPath} is invalid JSON: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };

  const pluginManifestRel = existsSync(join(pluginDir, 'plugin.json'))
    ? 'plugin.json'
    : '.antigravity-plugin/plugin.json';
  parseJsonFile(pluginManifestRel);
  const hooksJson = parseJsonFile('hooks.json');
  const mcpConfigJson = parseJsonFile('mcp_config.json');

  const scriptRefRe = /(?:\.\/)?(scripts\/[^\s"']+)/g;
  const collectRefs = (text) => {
    const refs = new Set();
    for (const match of text.matchAll(scriptRefRe)) {
      if (match[1]) refs.add(match[1]);
    }
    return [...refs];
  };

  const referencedScripts = new Set([
    ...collectRefs(JSON.stringify(hooksJson)),
    ...collectRefs(JSON.stringify(mcpConfigJson)),
  ]);
  for (const relScript of referencedScripts) {
    const absScript = join(pluginDir, relScript);
    if (!existsSync(absScript)) {
      throw new Error(
        `[validate-agy] ${pluginName} references missing entrypoint "${relScript}" (${absScript}).`,
      );
    }
  }
}

export function resolveAgyBin(env = process.env, platform = process.platform) {
  if (env.AGY_BIN) return env.AGY_BIN;
  const rawPath = env.PATH ?? env.Path ?? '';
  const pathSep = platform === 'win32' ? ';' : delimiter;
  const pathDirs = rawPath.split(pathSep).filter(Boolean);

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    const fixedDirs = [
      join(localAppData, 'Programs', 'Antigravity', 'bin'),
      join(homedir(), '.local', 'bin'),
    ];
    for (const dir of [...pathDirs, ...fixedDirs]) {
      for (const name of ['agy.cmd', 'agy.exe', 'agy.bat']) {
        const candidate = join(dir, name);
        if (existsSync(candidate)) return candidate;
      }
    }
    return 'agy.exe';
  }

  for (const dir of [...pathDirs, join(homedir(), '.local', 'bin')]) {
    const candidate = join(dir, 'agy');
    if (existsSync(candidate)) return candidate;
  }
  return 'agy';
}

const isDirectMain =
  typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  resolve(process.argv[1]).endsWith('validate-agy-plugins.mjs');

if (isDirectMain) {
  const agyBin = resolveAgyBin();
  for (const pluginName of plugins) {
    const pluginDir = join(workspaceRoot, 'plugins', pluginName);
    assertNoWrapperAgents(pluginDir, pluginName);
    assertValidPluginManifestsAndEntrypoints(pluginDir, pluginName);
    console.log(`[validate-agy] Validating ${pluginName} with ${agyBin} plugin validate --strict ...`);
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(agyBin)) {
      const cmdLine = `"${agyBin.replace(/"/g, '""')}" plugin validate --strict "${pluginDir.replace(/"/g, '""')}"`;
      execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${cmdLine}"`], {
        cwd: workspaceRoot,
        stdio: 'inherit',
        windowsVerbatimArguments: true,
      });
    } else {
      execFileSync(agyBin, ['plugin', 'validate', '--strict', pluginDir], {
        cwd: workspaceRoot,
        stdio: 'inherit',
      });
    }
  }
}

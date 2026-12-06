import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(__dirname, '..');
const plugins = ['agy-subagent-acp', 'agy-subagent-codex'];

export function assertNoWrapperAgents(pluginDir, pluginName) {
  const agentsDir = join(pluginDir, 'agents');
  if (existsSync(agentsDir)) {
    throw new Error(
      `[validate-agy] ${pluginName} must not contain wrapper subagents (${agentsDir} exists).`,
    );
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

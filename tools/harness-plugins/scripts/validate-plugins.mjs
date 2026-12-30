import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { harnessPluginsRoot, selectPlugins } from './plugins.mjs';

export function assertNoWrapperAgents(pluginDir, pluginName) {
  const agentsDir = join(pluginDir, 'agents');
  if (existsSync(agentsDir)) {
    throw new Error(
      `[validate] ${pluginName} must not contain wrapper subagents (${agentsDir} exists).`,
    );
  }
}

export function assertValidPluginManifestsAndEntrypoints(pluginDir, plugin) {
  const { name: pluginName } = plugin;
  const parseJsonFile = (relPath) => {
    const absPath = join(pluginDir, relPath);
    if (!existsSync(absPath)) {
      throw new Error(`[validate] ${pluginName} is missing required manifest: ${absPath}`);
    }
    try {
      return JSON.parse(readFileSync(absPath, 'utf8'));
    } catch (err) {
      throw new Error(
        `[validate] ${pluginName} manifest ${relPath} is invalid JSON: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };

  if (plugin.kind === 'dsh') {
    assertValidDshPlugin(pluginDir, plugin);
    return;
  }

  const manifest = parseJsonFile('plugin.json');
  const hooksJson = parseJsonFile(plugin.hooks);
  const config = parseJsonFile(plugin.mcp);
  const server = config.mcpServers?.[plugin.server];
  if (manifest.name !== pluginName || server?.command !== 'node' ||
      !server.args?.includes('${PLUGIN_ROOT}/scripts/mcp-entry.mjs') ||
      !server.args.includes('${PLUGIN_DATA}')) {
    throw new Error(`Invalid ${pluginName} manifest or MCP command`);
  }
  if (plugin.host === 'codex') {
    const schema = 'https://agent-plugins.org/schemas/1.0.0/';
    if (manifest.$schema !== schema + 'plugin.schema.json' ||
        config.$schema !== schema + 'mcp.schema.json' || server.type !== 'stdio' ||
        manifest.extensions?.['com.openai']?.hooks !== './' + plugin.hooks ||
        !['SessionStart', 'PreToolUse', 'Interrupt'].every((event) =>
          hooksJson.hooks?.[event]?.some((group) => group.hooks?.some((h) =>
            h.type === 'command' && h.command.includes('${PLUGIN_ROOT}/scripts/hook-stop.mjs'))))) {
      throw new Error('Invalid Codex manifest, hooks or stdio server');
    }
  }
  for (const path of [
    'scripts/host.mjs',
    'skills/extra-agents/SKILL.md',
    'scripts/delegation.md',
    'scripts/runtime/dist/mcp-server.js',
    'scripts/side-entry.mjs',
    'scripts/wait-entry.mjs',
  ]) {
    if (!existsSync(join(pluginDir, path))) {
      throw new Error(
        `Missing ${pluginName}/${path}. Run "pnpm run build" to compile and stage plugins before validating.`,
      );
    }
  }
  const hostConfig = readFileSync(join(pluginDir, 'scripts', 'host.mjs'), 'utf8');
  if (!hostConfig.includes(JSON.stringify(plugin.host))) throw new Error('Incorrect staged host');

  const scriptRefRe = /(?:\.\/)?(scripts\/[^\s"']+)/g;
  const collectRefs = (text) => {
    const refs = new Set();
    for (const match of text.matchAll(scriptRefRe)) {
      if (match[1]) refs.add(match[1]);
    }
    return [...refs];
  };

  const referencedScripts = new Set([
    ...collectRefs(JSON.stringify(hooksJson).replaceAll('\\"', '"')),
    ...collectRefs(JSON.stringify(config)),
  ]);
  for (const relScript of referencedScripts) {
    const absScript = join(pluginDir, relScript);
    if (!existsSync(absScript)) {
      throw new Error(
        `[validate] ${pluginName} references missing entrypoint "${relScript}" (${absScript}).`,
      );
    }
  }
}


function assertValidDshPlugin(pluginDir, plugin) {
  const readJson = (relPath) => {
    const absPath = join(pluginDir, relPath);
    if (!existsSync(absPath)) throw new Error(`[validate] ${plugin.name} is missing ${relPath}`);
    try {
      return JSON.parse(readFileSync(absPath, 'utf8'));
    } catch (error) {
      throw new Error(`[validate] ${plugin.name}/${relPath} is invalid JSON.`);
    }
  };
  const manifest = readJson('package.json');
  if (manifest.name !== plugin.name) throw new Error('[validate] DSH bundle name does not match its directory.');
  if (!manifest.dsh?.bundle?.patch || manifest.dsh.bundle.patch !== './cordis.patch.yml') {
    throw new Error('[validate] DSH bundle must declare dsh.bundle.patch ./cordis.patch.yml.');
  }
  if (!manifest.engines?.dsh) throw new Error('[validate] DSH bundle must declare engines.dsh.');
  if (manifest.exports?.['.'] !== './scripts/host.mjs' || manifest.exports?.['./client'] !== './scripts/client.js') {
    throw new Error('[validate] DSH bundle exports must expose host and client entrypoints.');
  }
  for (const requiredEntry of ['scripts', 'locale', 'icon.svg', 'cordis.patch.yml']) {
    if (!Array.isArray(manifest.files) || !manifest.files.includes(requiredEntry)) {
      throw new Error(`[validate] DSH bundle files must include ${requiredEntry}.`);
    }
  }
  const patch = readFileSync(join(pluginDir, 'cordis.patch.yml'), 'utf8');
  if (!patch.includes('id: extra-harness') || !patch.includes(`name: ${plugin.name}`)) {
    throw new Error('[validate] DSH bundle patch does not insert the Extra Harness row.');
  }
  const en = readJson('locale/en.json');
  const zh = readJson('locale/zh.json');
  for (const [locale, data] of [['en', en], ['zh', zh]]) {
    if (!data?.meta?.title || !data?.meta?.description) {
      throw new Error(`[validate] DSH bundle locale/${locale}.json is missing meta title or description.`);
    }
  }
  const iconPath = join(pluginDir, 'icon.svg');
  if (!existsSync(iconPath)) throw new Error('[validate] DSH bundle is missing icon.svg.');
  const icon = readFileSync(iconPath, 'utf8');
  if (!/<svg[\s>]/i.test(icon) || Buffer.byteLength(icon, 'utf8') > 256 * 1024) {
    throw new Error('[validate] DSH bundle icon is not a valid bounded SVG.');
  }
  for (const relPath of ['scripts/host.mjs', 'scripts/client.js', 'scripts/side-entry.mjs', 'scripts/runtime/dist/index.js', 'scripts/runtime/package.json']) {
    if (!existsSync(join(pluginDir, relPath))) {
      throw new Error(
        `Missing ${plugin.name}/${relPath}. Run "pnpm run build" to compile and stage plugins before validating.`,
      );
    }
  }
  const hostEntry = readFileSync(join(pluginDir, 'scripts/host.mjs'), 'utf8');
  if (!hostEntry.includes('./runtime/dist/index.js') || !hostEntry.includes('apply')) {
    throw new Error('[validate] DSH host entrypoint must export the installed runtime apply.');
  }
  const client = readFileSync(join(pluginDir, 'scripts/client.js'), 'utf8');
  if (!client.includes(`id: '${plugin.name}'`) || !client.includes('__ModuleLoader__.load')) {
    throw new Error('[validate] DSH client entrypoint is not a DSH client module.');
  }
  const required = [...client.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]);
  if (required.some((id) => id !== 'react')) {
    throw new Error(`[validate] DSH client bundle has unapproved runtime requires: ${[...new Set(required)].join(', ')}`);
  }
  const runtimeManifest = readJson('scripts/runtime/package.json');
  if (runtimeManifest.name !== plugin.rootPackage) {
    throw new Error(`[validate] DSH runtime is not staged from ${plugin.rootPackage}.`);
  }
  for (const requiredPkg of ['harness-core', 'extra-core', 'extra-host-mcp']) {
    if (!existsSync(join(pluginDir, 'scripts/runtime/node_modules/@hagency', requiredPkg, 'package.json'))) {
      throw new Error(`[validate] DSH runtime is missing @hagency/${requiredPkg}.`);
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
  resolve(process.argv[1]).endsWith('validate-plugins.mjs');

if (isDirectMain) {
  const outDirFlagIdx = process.argv.indexOf('--out-dir');
  const pluginsRoot =
    outDirFlagIdx >= 0 && process.argv[outDirFlagIdx + 1]
      ? resolve(process.argv[outDirFlagIdx + 1])
      : join(harnessPluginsRoot, 'plugins');
  let agyBin;
  for (const plugin of selectPlugins(process.argv.slice(2))) {
    const pluginName = plugin.name;
    const pluginDir = join(pluginsRoot, pluginName);
    assertNoWrapperAgents(pluginDir, pluginName);
    assertValidPluginManifestsAndEntrypoints(pluginDir, plugin);
    if (plugin.host === 'codex') {
      console.log('[validate] Codex manifests, hooks and entrypoints verified.');
      continue;
    }
    if (plugin.kind === 'dsh') {
      console.log('[validate] DSH bundle manifest, locales, icon, runtime and client verified.');
      continue;
    }
    agyBin ??= resolveAgyBin();
    console.log(`[validate] Validating ${pluginName} with ${agyBin} plugin validate --strict ...`);
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(agyBin)) {
      const cmdLine = `"${agyBin.replace(/"/g, '""')}" plugin validate --strict "${pluginDir.replace(/"/g, '""')}"`;
      execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${cmdLine}"`], {
        cwd: harnessPluginsRoot,
        stdio: 'inherit',
        windowsVerbatimArguments: true,
      });
    } else {
      execFileSync(agyBin, ['plugin', 'validate', '--strict', pluginDir], {
        cwd: harnessPluginsRoot,
        stdio: 'inherit',
      });
    }
  }
}

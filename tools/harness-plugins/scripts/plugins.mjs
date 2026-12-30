import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const harnessPluginsRoot = resolve(__dirname, '..');
export const repoRoot = resolve(harnessPluginsRoot, '..', '..');

export const plugins = [
  {
    host: 'agy',
    name: 'agy-extra-harness',
    rootPackage: '@hagency/extra-host-mcp',
    mcp: 'mcp_config.json',
    hooks: 'hooks.json',
    server: 'ext',
  },
  {
    host: 'codex',
    name: 'codex-extra-harness',
    rootPackage: '@hagency/extra-host-mcp',
    mcp: 'mcp.json',
    hooks: 'hooks/hooks.json',
    server: 'hagency_extra',
  },
  {
    host: 'dsh',
    name: 'dsh-extra-harness',
    kind: 'dsh',
    rootPackage: '@hagency/extra-host-dsh',
    clientBundle: 'packages/host-dsh/dist-client/client.js',
  },
];

export function selectPlugins(argv) {
  const index = argv.indexOf('--only');
  if (index < 0) return plugins;
  const name = argv[index + 1];
  const plugin = plugins.find((p) => p.name === name);
  if (!plugin) throw new Error(`Unknown plugin name for --only: "${name ?? ''}"`);
  return [plugin];
}

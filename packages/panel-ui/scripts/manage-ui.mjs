import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const panelUiRoot = resolve(__dirname, '..');
const config = JSON.parse(readFileSync(resolve(panelUiRoot, 'pretty-aui.json'), 'utf8'));
const components = Array.isArray(config.components) ? config.components : [];
if (components.length === 0) {
  throw new Error('pretty-aui.json must define a non-empty "components" array.');
}

const mode = process.argv[2] ?? 'check';
const cliBin = resolve(panelUiRoot, 'node_modules/pretty-aui/bin/pretty-aui.mjs');
const args =
  mode === 'sync'
    ? [cliBin, 'add', ...components, '--overwrite']
    : [cliBin, 'diff', ...components, '--check'];

execFileSync(process.execPath, args, {
  cwd: panelUiRoot,
  stdio: 'inherit',
});

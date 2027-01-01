import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const panelUiRoot = resolve(__dirname, '..');

const mode = process.argv[2] ?? 'check';
const cliBin = resolve(panelUiRoot, 'node_modules/@pretty-aui/cli/bin/pretty-aui.mjs');
const args = mode === 'sync' ? [cliBin, 'sync', '--overwrite'] : [cliBin, 'check'];

execFileSync(process.execPath, args, {
  cwd: panelUiRoot,
  stdio: 'inherit',
});

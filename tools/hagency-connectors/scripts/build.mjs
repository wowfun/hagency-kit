import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(root, 'dist');
if (relative(root, output) !== 'dist') throw new Error('Unexpected build output directory');

const architecture = spawnSync(process.execPath, [resolve(root, 'scripts/architecture.mjs')], {
  cwd: root,
  stdio: 'inherit',
  windowsHide: true,
});
if (architecture.error) throw architecture.error;
if (architecture.status !== 0) process.exit(architecture.status ?? 1);

const schema = spawnSync(process.execPath, ['--import', 'tsx', resolve(root, 'scripts/schema.ts'), '--check'], {
  cwd: root,
  stdio: 'inherit',
  windowsHide: true,
});
if (schema.error) throw schema.error;
if (schema.status !== 0) process.exit(schema.status ?? 1);

const suffix = `${process.pid}-${randomUUID()}`;
const staging = resolve(root, `dist.tmp-${suffix}`);
const previous = resolve(root, `dist.old-${suffix}`);

try {
  const result = spawnSync(
    process.execPath,
    [resolve(root, 'node_modules/typescript/bin/tsc'), '--outDir', resolve(staging, 'src')],
    { cwd: root, stdio: 'inherit', windowsHide: true },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
  } else {
    const hadExisting = existsSync(output);
    if (hadExisting) await rename(output, previous);
    try {
      await rename(staging, output);
    } catch (error) {
      if (hadExisting && !existsSync(output)) {
        await rename(previous, output).catch(() => {});
      }
      throw error;
    }
  }
} finally {
  await rm(staging, { recursive: true, force: true }).catch(() => {});
  await rm(previous, { recursive: true, force: true }).catch(() => {});
}

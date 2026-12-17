import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function writePrivateFileAtomicSync(targetPath: string, content: string | Buffer): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const suffix = randomBytes(4).toString('hex');
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${suffix}`;
  try {
    if (typeof content === 'string') {
      writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    } else {
      writeFileSync(tmpPath, content, { mode: 0o600 });
    }
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors on failed write/rename
    }
    throw err;
  }
}

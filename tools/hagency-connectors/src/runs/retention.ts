import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { InstanceContext } from '../instance/index.js';
import { processAlive } from '../platform/retention.js';
import type { Storage } from '../storage/index.js';

export async function pruneRunLogs(
  config: InstanceContext,
  store: {
    runs: Pick<Storage['runs'], 'find'>;
    retention?: Pick<Storage['retention'], 'files'> & Partial<Pick<Storage['retention'], 'fileDone'>>;
  },
  now = Date.now(),
  dryRun = false,
): Promise<string[]> {
  const removed = new Set<string>();
  const root = join(config.paths.state, 'runs'), info = await lstat(root).catch(() => undefined);
  const receipts = (store.retention?.files() ?? []).filter((entry) => entry.kind === 'run-log');
  if (info?.isDirectory() && !info.isSymbolicLink()) {
    for (const receipt of receipts) {
      if (!/^[a-f0-9-]{36}$/.test(receipt.owner)) continue;
      const path = join(root, receipt.owner + '.log');
      const current = await lstat(path).catch(() => undefined);
      if (!current) {
        if (!dryRun) store.retention?.fileDone?.(receipt.path);
        continue;
      }
      if (!current.isFile() || current.isSymbolicLink()) continue;
      if (dryRun) {
        removed.add(path);
      } else {
        try {
          await rm(path);
          removed.add(path);
          store.retention?.fileDone?.(receipt.path);
        } catch {
          /* Leave busy logs for the next pass. */
        }
      }
    }
    const maxAgeDays = config.retention.days > 0 ? config.retention.days : 30;
    for (const file of await readdir(root, { withFileTypes: true })) {
      if (!file.isFile() || !/^[a-f0-9-]{36}\.log$/.test(file.name)) continue;
      const path = join(root, file.name);
      if (removed.has(path)) continue;
      const row = store.runs.find(file.name.slice(0, -4));
      if (!row || ['queued', 'running'].includes(row.state) || processAlive(row.pid ?? 0)) continue;
      const current = await lstat(path).catch(() => undefined);
      if (!current?.isFile() || current.isSymbolicLink() || current.mtimeMs >= now - maxAgeDays * 86400_000) continue;
      if (dryRun) removed.add(path);
      else try { await rm(path); removed.add(path); }
      catch { /* Leave busy logs for the next pass. */ }
    }
  } else if (!dryRun) {
    for (const receipt of receipts) {
      if (/^[a-f0-9-]{36}$/.test(receipt.owner)) store.retention?.fileDone?.(receipt.path);
    }
  }
  return [...removed];
}

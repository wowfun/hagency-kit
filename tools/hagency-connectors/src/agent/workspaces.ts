import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { AgentRuntimeConfig } from '../contracts/agent.js';
import { processAlive } from '../platform/retention.js';
import type { Storage } from '../storage/index.js';

type WorkspaceReader = {
  batches: Pick<Storage['batches'], 'owner'>;
  tasks: Pick<Storage['tasks'], 'find'>;
};

const workspaceName = /^(?:task-[0-9a-f-]{36}|(?:probe|task)-[A-Za-z0-9_-]{6,})$/;
const optionalStat = (path: string) => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });

function directWorkspace(root: string, value: string): string | undefined {
  const path = resolve(value);
  if (dirname(path) === root && workspaceName.test(basename(path))) return path;
}

async function workspaceOwner(path: string): Promise<{ kind: 'task' | 'batch' | 'probe'; id: string; pid: number } | undefined> {
  const marker = join(path, '.hgcn-workspace.json');
  const metadata = await optionalStat(marker);
  if (!metadata?.isFile() || metadata.size > 4096) return;
  let owner;
  try { owner = JSON.parse(await readFile(marker, 'utf8')); }
  catch (error) { if (error instanceof SyntaxError) return; throw error; }
  if (owner?.version !== 1) return;
  const pid = owner.pid ?? 0;
  if (owner.probe === true && owner.batch === undefined && owner.task === undefined) return { kind: 'probe', id: 'probe', pid };
  if (typeof owner.batch === 'string' && owner.task === undefined) return { kind: 'batch', id: owner.batch, pid };
  if (typeof owner.task === 'string' && owner.batch === undefined) return { kind: 'task', id: owner.task, pid };
}

async function* orphanWorkspaces(agent: AgentRuntimeConfig, store: WorkspaceReader) {
  const root = resolve(agent.runtimeDirectory);
  if (!(await optionalStat(root))?.isDirectory()) return;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !workspaceName.test(entry.name)) continue;
    const path = join(root, entry.name);
    if (!(await optionalStat(path))?.isDirectory()) continue;
    const owner = await workspaceOwner(path);
    if (!owner || processAlive(owner.pid)) continue;
    if (owner.kind === 'probe') {
      yield { id: owner.id, kind: 'probe' as const, path };
    } else if (owner.kind === 'batch') {
      const current = store.batches.owner(owner.id);
      if (current && ['prepared', 'running'].includes(current.state) && current.workspace && resolve(current.workspace) === path) continue;
      yield { id: owner.id, kind: 'batch' as const, path };
    } else {
      const current = store.tasks.find(owner.id);
      if (current && current.state === 'running' && current.workspace && resolve(current.workspace) === path) continue;
      yield { id: owner.id, kind: 'task' as const, path };
    }
  }
}

export async function previewWorkspaces(agent: AgentRuntimeConfig, store: WorkspaceReader): Promise<string[]> {
  const paths: string[] = [];
  for await (const row of orphanWorkspaces(agent, store)) paths.push(row.path);
  return paths;
}

export async function pruneWorkspaces(agent: AgentRuntimeConfig, store: Storage): Promise<string[]> {
  const removed: string[] = [];
  for await (const row of orphanWorkspaces(agent, store)) {
    store.assertLease();
    await rm(row.path, { recursive: true, force: true });
    store.assertLease();
    if (row.kind === 'task') store.tasks.clearWorkspace(row.id, row.path);
    if (row.kind !== 'probe') store.models.clearTaskWorkspaces(row.id);
    removed.push(row.path);
  }
  return removed;
}

export async function pruneWorkspaceReceipts(agent: AgentRuntimeConfig, store: Storage, signal: AbortSignal) {
  const root = resolve(agent.runtimeDirectory), files: string[] = [], skipped: string[] = [];
  for (const receipt of store.retention.files()) {
    if (receipt.kind !== 'task' && receipt.kind !== 'batch') continue;
    signal.throwIfAborted();
    const path = directWorkspace(root, receipt.path);
    try {
      const parent = await optionalStat(root);
      if (path && (!parent || parent.isDirectory())) {
        const directory = parent ? await optionalStat(path) : undefined;
        const owner = directory?.isDirectory() ? await workspaceOwner(path) : undefined;
        if (!directory || owner?.id === receipt.owner && owner.kind === receipt.kind && !processAlive(owner.pid)) {
          signal.throwIfAborted();
          store.assertLease();
          if (directory) { await rm(path, { recursive: true, force: true }); files.push(path); }
          store.assertLease();
          store.retention.fileDone(receipt.path);
          continue;
        }
      }
      skipped.push(receipt.path);
    } catch (error) {
      signal.throwIfAborted();
      store.assertLease();
      skipped.push(receipt.path + ': ' + String(error));
    }
  }
  return { files, skipped };
}

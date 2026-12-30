import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, posix, resolve } from 'node:path';
import type { PinnedFileRecord } from '../types.js';
import { writePrivateFileAtomicSync } from './atomic-file.js';
import { normalizeWorkspaceIdentityKey } from './host-directories.js';
import {
  WorkspaceFileError,
  normalizeWorkspaceRelativePath,
  verifyRegularContainedFile,
} from './workspace-files.js';

export const MAX_PINNED_FILES = 128;

interface PersistedPinnedFilesDoc {
  readonly schemaVersion: 1;
  readonly pinnedFiles: readonly PinnedFileRecord[];
}

function buildPinnedFileKey(workspaceCwd: string, relativePath: string): string {
  return `${normalizeWorkspaceIdentityKey(workspaceCwd)}\0${relativePath}`;
}

function comparePinnedFiles(a: PinnedFileRecord, b: PinnedFileRecord): number {
  return (
    b.pinnedAt - a.pinnedAt ||
    a.name.localeCompare(b.name) ||
    a.relativePath.localeCompare(b.relativePath)
  );
}

/**
 * Bounded single-writer JSON store (`<pluginDataDir>/pinned-files.json`, `<= 128` entries)
 * persisting user-pinned workspace files across reloads and daemon restarts.
 */
export class PinnedFilesStore {
  private readonly cacheByFile = new Map<
    string,
    {
      stamp: string;
      map: Map<string, PinnedFileRecord>;
    }
  >();

  private resolveStoreFile(pluginDataDir: string): string {
    return join(resolve(pluginDataDir), 'pinned-files.json');
  }

  private statStamp(filePath: string): string {
    try {
      const st = statSync(filePath);
      return st.isFile() ? `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}` : '0:0';
    } catch {
      return '0:0';
    }
  }

  private loadMap(pluginDataDir: string): Map<string, PinnedFileRecord> {
    const filePath = this.resolveStoreFile(pluginDataDir);
    const stamp = this.statStamp(filePath);
    const cached = this.cacheByFile.get(filePath);
    if (cached && cached.stamp === stamp) return cached.map;

    const map = new Map<string, PinnedFileRecord>();
    if (stamp !== '0:0') {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedPinnedFilesDoc>;
        if (parsed && parsed.schemaVersion === 1 && Array.isArray(parsed.pinnedFiles)) {
          for (const rec of parsed.pinnedFiles) {
            if (
              rec &&
              typeof rec.workspaceCwd === 'string' &&
              isAbsolute(rec.workspaceCwd) &&
              typeof rec.relativePath === 'string' &&
              rec.relativePath.length > 0 &&
              typeof rec.name === 'string' &&
              rec.name.length > 0
            ) {
              try {
                const rel = normalizeWorkspaceRelativePath(rec.relativePath);
                if (!rel) continue;
                const clean: PinnedFileRecord = {
                  workspaceCwd: rec.workspaceCwd,
                  relativePath: rel,
                  name: rec.name,
                  pinnedAt:
                    typeof rec.pinnedAt === 'number' && Number.isFinite(rec.pinnedAt)
                      ? rec.pinnedAt
                      : 0,
                };
                map.set(buildPinnedFileKey(clean.workspaceCwd, clean.relativePath), clean);
              } catch {
                // Skip invalid persisted entry
              }
            }
          }
        }
      } catch {
        // Ignore corrupted file; start empty cleanly
      }
    }

    if (!this.cacheByFile.has(filePath) && this.cacheByFile.size >= 32) {
      const oldest = this.cacheByFile.keys().next().value;
      if (oldest !== undefined) this.cacheByFile.delete(oldest);
    }
    this.cacheByFile.set(filePath, { stamp, map });
    return map;
  }

  private flushMap(pluginDataDir: string, nextMap: Map<string, PinnedFileRecord>): void {
    const filePath = this.resolveStoreFile(pluginDataDir);
    const sorted = [...nextMap.values()].sort(comparePinnedFiles);
    const trimmed = sorted.slice(0, MAX_PINNED_FILES);
    const persistedMap = new Map<string, PinnedFileRecord>();
    for (const item of trimmed) {
      persistedMap.set(buildPinnedFileKey(item.workspaceCwd, item.relativePath), item);
    }
    const payload: PersistedPinnedFilesDoc = {
      schemaVersion: 1,
      pinnedFiles: trimmed,
    };
    writePrivateFileAtomicSync(filePath, `${JSON.stringify(payload)}\n`);
    this.cacheByFile.set(filePath, { stamp: this.statStamp(filePath), map: persistedMap });
  }

  listRecords(pluginDataDir?: string): readonly PinnedFileRecord[] {
    if (!pluginDataDir) return [];
    return [...this.loadMap(pluginDataDir).values()].sort(comparePinnedFiles);
  }

  async pinFile(
    pluginDataDir: string,
    input: {
      readonly canonicalWorkspaceCwd: string;
      readonly relativePath: string;
    },
    now = Date.now(),
  ): Promise<{ readonly record: PinnedFileRecord; readonly changed: boolean }> {
    const verified = await verifyRegularContainedFile(
      input.canonicalWorkspaceCwd,
      input.relativePath,
    );
    const currentMap = this.loadMap(pluginDataDir);
    const key = buildPinnedFileKey(input.canonicalWorkspaceCwd, verified.canonicalRelativePath);
    const prev = currentMap.get(key);
    const expectedName = posix.basename(verified.canonicalRelativePath);
    if (
      prev &&
      prev.workspaceCwd === input.canonicalWorkspaceCwd &&
      prev.relativePath === verified.canonicalRelativePath &&
      prev.name === expectedName
    ) {
      return { record: prev, changed: false };
    }
    if (!prev && currentMap.size >= MAX_PINNED_FILES) {
      throw new WorkspaceFileError(
        'PIN_LIMIT_REACHED',
        `Cannot pin more than ${MAX_PINNED_FILES} files. Unpin a file first.`,
        { limit: MAX_PINNED_FILES },
      );
    }
    const record: PinnedFileRecord = {
      workspaceCwd: input.canonicalWorkspaceCwd,
      relativePath: verified.canonicalRelativePath,
      name: expectedName,
      pinnedAt: prev?.pinnedAt ?? now,
    };
    const nextMap = new Map(currentMap);
    nextMap.set(key, record);
    this.flushMap(pluginDataDir, nextMap);
    return { record, changed: true };
  }

  unpinFile(
    pluginDataDir: string,
    input: {
      readonly workspaceCwd: string;
      readonly relativePath: string;
    },
  ): boolean {
    const currentMap = this.loadMap(pluginDataDir);
    const normalizedRel = normalizeWorkspaceRelativePath(input.relativePath);
    if (!normalizedRel) return false;
    const key = buildPinnedFileKey(input.workspaceCwd, normalizedRel);
    if (!currentMap.has(key)) return false;
    const nextMap = new Map(currentMap);
    nextMap.delete(key);
    this.flushMap(pluginDataDir, nextMap);
    return true;
  }

  renamePathPrefix(
    pluginDataDir: string,
    input: {
      readonly workspaceCwd: string;
      readonly oldRelativePath: string;
      readonly newRelativePath: string;
      readonly kind: 'file' | 'directory';
    },
  ): boolean {
    const oldRel = normalizeWorkspaceRelativePath(input.oldRelativePath);
    const newRel = normalizeWorkspaceRelativePath(input.newRelativePath);
    if (!oldRel || !newRel || oldRel === newRel) return false;
    const wsKey = normalizeWorkspaceIdentityKey(input.workspaceCwd);
    const currentMap = this.loadMap(pluginDataDir);
    const updates: Array<{
      readonly oldKey: string;
      readonly nextRec: PinnedFileRecord;
    }> = [];
    for (const [key, rec] of currentMap.entries()) {
      if (normalizeWorkspaceIdentityKey(rec.workspaceCwd) !== wsKey) continue;
      let nextRel: string | null = null;
      if (input.kind === 'file') {
        if (rec.relativePath === oldRel) {
          nextRel = newRel;
        }
      } else if (rec.relativePath === oldRel) {
        nextRel = newRel;
      } else if (rec.relativePath.startsWith(`${oldRel}/`)) {
        nextRel = `${newRel}${rec.relativePath.slice(oldRel.length)}`;
      }
      if (!nextRel || nextRel === rec.relativePath) continue;
      updates.push({
        oldKey: key,
        nextRec: {
          workspaceCwd: rec.workspaceCwd,
          relativePath: nextRel,
          name: posix.basename(nextRel),
          pinnedAt: rec.pinnedAt,
        },
      });
    }
    if (updates.length === 0) return false;
    const nextMap = new Map(currentMap);
    for (const u of updates) {
      nextMap.delete(u.oldKey);
    }
    for (const u of updates) {
      nextMap.set(buildPinnedFileKey(u.nextRec.workspaceCwd, u.nextRec.relativePath), u.nextRec);
    }
    this.flushMap(pluginDataDir, nextMap);
    return true;
  }

  removePathPrefix(
    pluginDataDir: string,
    input: {
      readonly workspaceCwd: string;
      readonly relativePath: string;
      readonly kind: 'file' | 'directory';
    },
  ): boolean {
    const targetRel = normalizeWorkspaceRelativePath(input.relativePath);
    if (!targetRel) return false;
    const wsKey = normalizeWorkspaceIdentityKey(input.workspaceCwd);
    const currentMap = this.loadMap(pluginDataDir);
    const toDelete: string[] = [];
    for (const [key, rec] of currentMap.entries()) {
      if (normalizeWorkspaceIdentityKey(rec.workspaceCwd) !== wsKey) continue;
      if (rec.relativePath === targetRel) {
        toDelete.push(key);
      } else if (input.kind === 'directory' && rec.relativePath.startsWith(`${targetRel}/`)) {
        toDelete.push(key);
      }
    }
    if (toDelete.length === 0) return false;
    const nextMap = new Map(currentMap);
    for (const key of toDelete) {
      nextMap.delete(key);
    }
    this.flushMap(pluginDataDir, nextMap);
    return true;
  }
}

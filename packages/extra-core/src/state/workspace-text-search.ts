import { opendir } from 'node:fs/promises';
import { assertWorkspaceTextQuery } from '../pure/contracts.js';
import type { SearchWorkspaceTextInput, SearchWorkspaceTextResult, WorkspaceTextSearchLimit } from '../types.js';
import { createWorkspaceSearchFilter, FILE_INDEX_MAX_ENTRIES } from './workspace-discovery.js';
import {
  normalizeWorkspaceRelativePath,
  MAX_TEXT_PAGE_BYTES,
  readSearchBatch,
  resolveContainedRealPath,
} from './workspace-files.js';

const MAX_LINES = 200;
const MAX_SCAN_BYTES = 64 * 1024 * 1024;
const READ_BATCH = 48;
const SCAN_MS = 5_000;

type Match = SearchWorkspaceTextResult['matches'][number];

function collectLines(matches: Match[], relativePath: string, text: string, pattern: RegExp) {
  let line = 1;
  let from = 0;
  pattern.lastIndex = 0;
  while (matches.length < MAX_LINES) {
    const match = pattern.exec(text);
    if (!match) break;
    let newline = text.indexOf('\n', from);
    while (newline !== -1 && newline < match.index) {
      from = newline + 1;
      line++;
      newline = text.indexOf('\n', from);
    }
    const left = Math.max(from, match.index - 24);
    const right = Math.min(newline < 0 ? text.length : newline, pattern.lastIndex + 100);
    const preview = text.slice(left, right).replace(/\r$/, '');
    matches.push({
      relativePath,
      hit: { line, preview, start: match.index - left, end: pattern.lastIndex - left },
    });
    if (newline < 0) break;
    from = newline + 1;
    pattern.lastIndex = from;
    line++;
  }
}

export async function searchWorkspaceText(
  canonicalRoot: string,
  input: SearchWorkspaceTextInput,
  signal?: AbortSignal,
): Promise<SearchWorkspaceTextResult> {
  assertWorkspaceTextQuery(input.query);
  signal?.throwIfAborted();
  const pattern = new RegExp(input.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const folder = normalizeWorkspaceRelativePath(input.relativePath);
  if (input.relativePath && !folder && input.relativePath !== '.') {
    throw new Error('Invalid search folder.');
  }
  const { realPath: root } = await resolveContainedRealPath(canonicalRoot, folder);
  const include = await createWorkspaceSearchFilter(canonicalRoot, input);
  const deadline = Date.now() + SCAN_MS;
  const directories = [''];
  const matches: Match[] = [];
  let scanned = 0;
  let bytes = 0;
  const reasons = new Set<WorkspaceTextSearchLimit>();
  const result = (): SearchWorkspaceTextResult => ({
    matches, truncated: reasons.size > 0, ...(reasons.size ? { partialReasons: [...reasons] } : {}),
  });
  const exhausted = () => {
    if (matches.length >= MAX_LINES) reasons.add('lines');
    else if (bytes >= MAX_SCAN_BYTES) reasons.add('bytes');
    else if (Date.now() >= deadline) reasons.add('time');
    else return false;
    return true;
  };

  // Resolve against the selected directory even if a descendant changes after enumeration.
  for (const dir of directories) {
    signal?.throwIfAborted();
    if (exhausted()) return result();
    const files: string[] = [];
    let dirRealPath = '';
    try {
      const resolved = await resolveContainedRealPath(root, dir);
      if (resolved.canonicalRelativePath !== dir) {
        reasons.add('unreadable');
        continue;
      }
      dirRealPath = resolved.realPath;
      const handle = await opendir(dirRealPath);
      for await (const entry of handle) {
        if (exhausted()) break;
        if (!entry.isFile() && !entry.isDirectory()) continue;
        const local = dir ? dir + '/' + entry.name : entry.name;
        const path = folder ? folder + '/' + local : local;
        if (!include(path, entry.isDirectory())) continue;
        if (++scanned > FILE_INDEX_MAX_ENTRIES) break;
        if (entry.isDirectory()) directories.push(local);
        else files.push(entry.name);
      }
    } catch (error) {
      if (!dir) throw error;
      reasons.add('unreadable');
      continue;
    }

    files.sort();
    for (let i = 0; i < files.length;) {
      signal?.throwIfAborted();
      if (exhausted()) return result();
      const budget = MAX_SCAN_BYTES - bytes;
      const count = Math.max(1, Math.min(READ_BATCH, Math.floor(budget / MAX_TEXT_PAGE_BYTES)));
      const batch = files.slice(i, i + count);
      i += batch.length;
      const limitBytesPerFile = Math.min(MAX_TEXT_PAGE_BYTES, Math.floor(budget / batch.length));
      if (limitBytesPerFile <= 0) {
        reasons.add('bytes');
        return result();
      }
      let reads;
      try {
        reads = await readSearchBatch(dirRealPath, batch, limitBytesPerFile);
      } catch {
        reasons.add('unreadable');
        break;
      }
      for (const [index, read] of reads.entries()) {
        if (read.status === 'rejected') {
          reasons.add('unreadable');
          continue;
        }
        const { data, partial } = read.value;
        bytes += data.length;
        if (data.includes(0)) continue;
        let text: string;
        try {
          // Streaming mode leaves an incomplete character at the prefix boundary undecoded.
          text = new TextDecoder('utf-8', { fatal: true }).decode(data, { stream: partial });
        } catch {
          reasons.add('unreadable');
          continue;
        }
        if (partial) reasons.add(data.length === MAX_TEXT_PAGE_BYTES ? 'file' : 'bytes');
        const path = [folder, dir, batch[index]].filter(Boolean).join('/');
        collectLines(matches, path, text, pattern);
        if (exhausted()) return result();
      }
    }
    if (scanned > FILE_INDEX_MAX_ENTRIES) {
      reasons.add('entries');
      return result();
    }
    if (exhausted()) return result();
  }
  return result();
}

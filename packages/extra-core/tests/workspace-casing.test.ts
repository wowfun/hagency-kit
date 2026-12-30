import { describe, expect, it, vi } from 'vitest';
import {
  detectHostEnvironment,
  HarnessRuntimeCache,
  resolveWslWorkspaceCase,
} from '../../harness-core/src/index.js';
import { resolvePosixRuntimeDir } from '../src/daemon/protocol.js';

const fsState = vi.hoisted(() => ({ mtimeNs: 1n, listings: 0 }));

// Simulate DrvFS independently of the CI filesystem and the user's mounted drives.
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const names = new Map([
    ['/mnt/q', ['Projects', 'Case', 'case', 'Other']],
    ['/mnt/q/Projects', ['psycheval']],
    ['/mnt/q/Case', ['Example']],
    ['/mnt/q/case', ['Example']],
  ]);
  return {
    ...fs,
    statSync(path: string, options?: import('node:fs').StatOptions) {
      if (typeof path !== 'string' || !path.startsWith('/mnt/q')) return fs.statSync(path, options);
      return { dev: 2n, ino: 1n, mtimeNs: fsState.mtimeNs };
    },
    readdirSync(path: string) {
      if (!path.startsWith('/mnt/q')) return fs.readdirSync(path);
      fsState.listings++;
      const entries = names.get(path);
      if (!entries) throw new Error('Unavailable');
      return entries;
    },
    lstatSync(path: string) {
      if (path === '/run/user/42') return { isDirectory: () => true, uid: 42, mode: 0o700 };
      if (path === '/run/user/43') return { isDirectory: () => true, uid: 43, mode: 0o755 };
      if (path === '/run/user/44') return { isDirectory: () => true, uid: 43, mode: 0o700 };
      if (!path.startsWith('/mnt/q')) return fs.lstatSync(path);
      const ino = path === '/mnt/q/other' ? 3n : path === '/mnt/q/Other' ? 4n : 1n;
      return { dev: 2n, ino };
    },
  };
});

describe('WSL workspaces', () => {
  const host = detectHostEnvironment({ platform: 'linux', isWsl: true });
  it.skipIf(process.platform === 'win32')('uses a private WSL runtime directory when XDG is absent or on a mounted drive', () => {
    const custom = { ...host, windowsMountRoot: '/drives/' };
    expect(resolvePosixRuntimeDir(42, '/tmp/isolated', host)).toBe('/tmp/isolated');
    expect(resolvePosixRuntimeDir(42, undefined, host)).toBe('/run/user/42');
    expect(resolvePosixRuntimeDir(42, '/mnt/d/temp', host)).toBe('/run/user/42');
    expect(resolvePosixRuntimeDir(42, '/drives/d/tmp', custom)).toBe('/run/user/42');
    expect(resolvePosixRuntimeDir(43, 'relative', host)).toBeUndefined();
    expect(resolvePosixRuntimeDir(44, undefined, host)).toBeUndefined();
    expect(resolvePosixRuntimeDir(42, undefined, { ...host, isWsl: false })).toBeUndefined();
  });

  it('reuses parent listings until their filesystem stamp changes', () => {
    const cache = new HarnessRuntimeCache();
    fsState.mtimeNs++;
    const before = fsState.listings;
    resolveWslWorkspaceCase('/mnt/q/projects/psycheval', host, cache);
    resolveWslWorkspaceCase('/mnt/q/Projects/psycheval', host, cache);
    expect(fsState.listings - before).toBe(2);
    fsState.mtimeNs++;
    resolveWslWorkspaceCase('/mnt/q/Projects/psycheval', host, cache);
    expect(fsState.listings - before).toBe(4);
  });

  it('maps multiple Desktop spellings to one on-disk workspace', () => {
    const paths = ['/mnt/q/projects/psycheval', '/mnt/q/Projects/psycheval', '/mnt/q/PROJECTS/Psycheval'];
    expect([...new Set(paths.map(path => resolveWslWorkspaceCase(path, host)))]).toEqual([
      '/mnt/q/Projects/psycheval',
    ]);
  });

  it('preserves distinct directories, ambiguous names, inaccessible paths and native Linux paths', () => {
    for (const path of [
      '/mnt/q/Case/Example', '/mnt/q/case/Example', '/mnt/q/CASE/Example',
      '/mnt/q/other', '/mnt/q/projects/missing', '/mnt/q/Other/child', '/home/user/projects',
    ]) {
      expect(resolveWslWorkspaceCase(path, host)).toBe(path);
    }
    const path = '/mnt/q/projects/psycheval';
    expect(resolveWslWorkspaceCase(path, detectHostEnvironment({ isWsl: false }))).toBe(path);
  });
});

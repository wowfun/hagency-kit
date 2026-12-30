import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveGlobalHarnessPluginConfigPath } from '../src/config.js';
import { resolveDaemonPaths } from '../src/daemon/protocol.js';

describe('XDG paths', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('keeps daemon logs and locks separate from transcripts and global settings', () => {
    const base = join(homedir(), 'custom roots');
    vi.stubEnv('XDG_CONFIG_HOME', join(base, 'cfg'));
    vi.stubEnv('XDG_STATE_HOME', join(base, 'state'));
    vi.stubEnv('XDG_RUNTIME_DIR', join(base, 'run'));
    const paths = resolveDaemonPaths();
    const stateDir = join(base, 'run', 'hagency-extra-harness');
    const persistDir = join(base, 'state', 'hagency', 'extra-harness');
    expect(resolveGlobalHarnessPluginConfigPath()).toBe(join(base, 'cfg', 'hagency', 'harness-plugins.json'));
    expect(paths).toMatchObject({
      stateDir,
      persistDir,
      lockFile: join(stateDir, 'daemon-v2.lock'),
      startupLogFile: join(stateDir, 'daemon-v2.startup.log'),
      transcriptsDir: join(persistDir, 'transcripts-s2'),
    });
    if (process.platform === 'win32') {
      expect(paths.socketPath).toBe(`\\\\.\\pipe\\hagency-extra-harness-${userInfo().username.replace(/[^a-zA-Z0-9_-]/g, '_')}-v2`);
    } else {
      expect(paths.socketPath).toBe(join(stateDir, 'daemon-v2.sock'));
    }
  });

  it.each([undefined, '', 'relative', ...(process.platform === 'win32' ? ['C:relative', '/no-drive'] : [])])(
    'uses home defaults for a missing or invalid XDG root (%s)',
    (value) => {
      vi.stubEnv('XDG_CONFIG_HOME', value);
      vi.stubEnv('XDG_STATE_HOME', value);
      vi.stubEnv('XDG_RUNTIME_DIR', value);
      vi.stubEnv('LOCALAPPDATA', join(homedir(), 'unrelated'));
      expect(resolveGlobalHarnessPluginConfigPath()).toBe(join(homedir(), '.config', 'hagency', 'harness-plugins.json'));
      const paths = resolveDaemonPaths();
      expect(paths.persistDir).toBe(join(homedir(), '.local', 'state', 'hagency', 'extra-harness'));
      if (process.platform === 'win32') {
        expect(paths.stateDir).toBe(join(tmpdir(), `hagency-extra-harness-${userInfo().username.replace(/[^a-zA-Z0-9_-]/g, '_')}`));
      }
    },
  );

  it('applies an explicit state directory to both stores and isolates the endpoint', () => {
    const dir = join(homedir(), 'explicit');
    const paths = resolveDaemonPaths(dir);
    expect(paths.stateDir).toBe(dir);
    expect(paths.persistDir).toBe(dir);
    expect(paths.transcriptsDir).toBe(join(dir, 'transcripts-s2'));
    expect(paths.socketPath).not.toBe(resolveDaemonPaths().socketPath);
  });
});

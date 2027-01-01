import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

describe('External /tmp staged plugins cold-start & lazy dual-driver loading', () => {
  it('stages agy, codex, and dsh plugins to external /tmp, verifies identical runtimeBuildId, and cold-starts each in an isolated --state-dir lazy-loading both drivers', async () => {
    const repoRoot = resolve(process.cwd());
    const stageScriptUrl = pathToFileURL(
      join(repoRoot, 'tools', 'harness-plugins', 'scripts', 'stage-plugins.mjs'),
    ).href;
    const { runStagePlugins } = (await import(stageScriptUrl)) as {
      runStagePlugins(argv: string[]): Promise<void>;
    };

    const outDir = makeTempDir('hagency-staged-plugins-');
    await runStagePlugins(['--out-dir', outDir]);

    const verifyStagedHost = async (
      pluginName: 'agy-extra-harness' | 'codex-extra-harness' | 'dsh-extra-harness',
    ) => {
      const pluginDir = join(outDir, pluginName);
      const stateDir = makeTempDir(`staged-state-${pluginName}-`);
      const extraCoreUrl = pathToFileURL(
        join(pluginDir, 'scripts/runtime/node_modules/@hagency/extra-core/dist/index.js'),
      ).href;
      const daemonMainPath =
        pluginName === 'dsh-extra-harness'
          ? join(
              pluginDir,
              'scripts/runtime/node_modules/@hagency/extra-host-mcp/dist/daemon-main.js',
            )
          : join(pluginDir, 'scripts/runtime/dist/daemon-main.js');
      const hostMjsUrl = pathToFileURL(join(pluginDir, 'scripts/host.mjs')).href;

      const probeCode = `
        import { DaemonClient, getProcessRuntimeBuildId } from ${JSON.stringify(extraCoreUrl)};
        import * as hostMod from ${JSON.stringify(hostMjsUrl)};
        const buildId = getProcessRuntimeBuildId();
        const client = new DaemonClient({
          daemonEntryScript: ${JSON.stringify(daemonMainPath)},
          customStateDir: ${JSON.stringify(stateDir)},
          defaultPrincipal: {
            kind: 'mcp_model',
            ownerConversationId: 'staged-cold-conv-1',
            uiNegotiated: false,
          },
        });
        try {
          const agents = await client.listAgents({ cwd: ${JSON.stringify(outDir)} });
          const hello = await client.hello(false);
          const drivers = [...new Set(agents.map((a) => a.driver))].sort();
          process.stdout.write(JSON.stringify({
            host: hostMod.host,
            hasDshApply: typeof hostMod.apply === 'function',
            localBuildId: buildId,
            daemonBuildId: hello.runtimeBuildId,
            drivers,
          }) + '\\n');
        } finally {
          await client.shutdownDaemon(true).catch(() => {});
          client.disconnect();
        }
      `;

      const { stdout } = await execFileAsync(
        process.execPath,
        ['--input-type=module', '-e', probeCode],
        {
          cwd: outDir,
          timeout: 30_000,
          env: {
            PATH: process.env.PATH ?? '',
            HOME: stateDir,
            XDG_CONFIG_HOME: join(stateDir, 'cfg'),
            XDG_STATE_HOME: join(stateDir, 'xdg-state'),
            XDG_RUNTIME_DIR: stateDir,
            HAGENCY_DISABLE_IMPLICIT_SEARCH_DIRS: '1',
          },
        },
      );
      return JSON.parse(stdout.trim()) as {
        host: string;
        hasDshApply: boolean;
        localBuildId: string;
        daemonBuildId: string;
        drivers: string[];
      };
    };

    const agyRes = await verifyStagedHost('agy-extra-harness');
    const codexRes = await verifyStagedHost('codex-extra-harness');
    const dshRes = await verifyStagedHost('dsh-extra-harness');

    expect(agyRes.host).toBe('agy');
    expect(codexRes.host).toBe('codex');
    expect(dshRes.host).toBe('dsh');
    expect(dshRes.hasDshApply).toBe(true);

    // Both drivers ('acp' and 'codex') lazy-loaded inside each cold-started staged daemon!
    expect(agyRes.drivers).toEqual(['acp', 'codex']);
    expect(codexRes.drivers).toEqual(['acp', 'codex']);
    expect(dshRes.drivers).toEqual(['acp', 'codex']);

    // Deterministic runtimeBuildId matches across client & daemon and across all 3 staged host plugins!
    expect(agyRes.localBuildId).toHaveLength(32);
    expect(agyRes.daemonBuildId).toBe(agyRes.localBuildId);
    expect(codexRes.localBuildId).toBe(agyRes.localBuildId);
    expect(dshRes.localBuildId).toBe(agyRes.localBuildId);
  }, 60_000);
});

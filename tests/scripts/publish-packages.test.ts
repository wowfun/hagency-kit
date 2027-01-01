import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PUBLIC_PACKAGES, repoRoot } from '../../scripts/pack-packages.mjs';
import {
  compareSemver,
  evaluatePromotionPolicy,
  executeGroupPublish,
} from '../../scripts/publish-packages.mjs';
import { upsertGitHubRelease } from '../../scripts/upsert-github-release.mjs';
import {
  validateAuditSignaturesReport,
  verifyPublishedGroup,
} from '../../scripts/verify-published.mjs';
import { writeReleaseReceipt } from '../../scripts/write-release-receipt.mjs';

const tempDirs: string[] = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'hagency-pub-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('hagency-kit publish-packages & unified release receipts', () => {
  it('evaluates SemVer ordering and all five promotion policy outcomes', () => {
    expect(compareSemver('0.0.1-rc.2', '0.0.1-rc.1')).toBe(1);
    expect(compareSemver('0.0.1', '0.0.1-rc.9')).toBe(1);
    expect(compareSemver('0.0.1-rc.1', '0.0.0-stage.1')).toBe(1);

    expect(
      evaluatePromotionPolicy({ kind: 'network_error', error: 'timeout' }, '0.0.1-rc.1'),
    ).toMatchObject({ allowed: false, state: 'network_error' });

    expect(
      evaluatePromotionPolicy({ kind: 'not_found', versions: [], distTags: {} }, '0.0.0-stage.1'),
    ).toMatchObject({ allowed: false, state: 'staging_channel_only' });

    expect(
      evaluatePromotionPolicy(
        {
          kind: 'found',
          versions: ['0.0.0-stage.1', '0.0.1-rc.1'],
          distTags: { stage: '0.0.0-stage.1', latest: '0.0.0-stage.1' },
        },
        '0.0.1-rc.1',
      ),
    ).toEqual({ allowed: true, alreadyCurrent: false, state: 'absent_or_stage_only' });

    const rcState = {
      kind: 'found' as const,
      versions: ['0.0.1-rc.1', '0.0.1-rc.2'],
      distTags: { latest: '0.0.1-rc.2', next: '0.0.1-rc.2' },
    };
    expect(evaluatePromotionPolicy(rcState, '0.0.1-rc.1').allowed).toBe(false);
    expect(evaluatePromotionPolicy(rcState, '0.0.1-rc.2')).toEqual({
      allowed: true,
      alreadyCurrent: true,
      state: 'prerelease_latest',
    });

    const stableState = {
      kind: 'found' as const,
      versions: ['0.1.0', '0.2.0-rc.1'],
      distTags: { latest: '0.1.0', next: '0.2.0-rc.1' },
    };
    expect(evaluatePromotionPolicy(stableState, '0.2.0-rc.1')).toMatchObject({
      allowed: false,
      state: 'stable_history_present',
    });
  });

  it('fetches abbreviated packuments, orchestrates SDK upload/promotion with lagged read-back retry, and writes crash journals', async () => {
    const dir = await makeTempDir();
    const version = JSON.parse(
      await readFile(join(repoRoot, PUBLIC_PACKAGES[0]!.dir, 'package.json'), 'utf8'),
    ).version as string;

    const sumLines: string[] = [];
    const integrities = new Map<string, string>();
    for (const pkg of PUBLIC_PACKAGES) {
      const slug = pkg.name.replace(/^@/, '').replace('/', '-');
      const filename = `${slug}-${version}.tgz`;
      const bytes = Buffer.from(`tarball:${pkg.name}@${version}`);
      await writeFile(join(dir, filename), bytes);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
      sumLines.push(`${sha256}  ${filename}`);
      integrities.set(pkg.name, integrity);
    }
    await writeFile(join(dir, 'SHA256SUMS.txt'), `${sumLines.join('\n')}\n`);

    const registry = new Map<
      string,
      {
        distTags: Record<string, string>;
        versions: Record<string, { dist: { integrity: string } }>;
        staleReads: number;
      }
    >();
    for (const pkg of PUBLIC_PACKAGES) {
      registry.set(pkg.name, {
        distTags: { latest: '0.0.0-stage.1', stage: '0.0.0-stage.1' },
        versions: { '0.0.0-stage.1': { dist: { integrity: 'sha512-stage' } } },
        staleReads: pkg.name === '@hagency/driver-codex' ? 1 : 0,
      });
    }

    let seenAccept = '';
    const mockFetch = (async (input, init) => {
      seenAccept = String((init?.headers as Record<string, string> | undefined)?.accept ?? '');
      const pkgName = decodeURIComponent(String(input).split('/').pop()!);
      const st = registry.get(pkgName);
      if (!st) return new Response('{}', { status: 404 });
      const latest =
        st.staleReads > 0 && st.distTags.latest === version
          ? (st.staleReads--, '0.0.0-stage.1')
          : st.distTags.latest;
      return new Response(
        JSON.stringify({
          'dist-tags': { ...st.distTags, latest },
          versions: st.versions,
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const receiptOut = join(dir, 'receipt.json');
    const receipt = await executeGroupPublish({
      group: 'sdk',
      packagesDir: dir,
      mode: 'full',
      receiptOut,
      retryDelayMs: 0,
      fetchImpl: mockFetch,
      runNpm: (args) => {
        if (args[0] === 'publish') {
          const pkg = PUBLIC_PACKAGES.find((p) =>
            args[1]!.endsWith(`${p.name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`),
          )!;
          const st = registry.get(pkg.name)!;
          st.versions[version] = { dist: { integrity: integrities.get(pkg.name)! } };
          st.distTags.next = version;
        } else if (args[0] === 'dist-tag' && args[1] === 'add') {
          const [scopeAndPkg, ver] = args[2]!.split('@').slice(-2);
          registry.get(`@${scopeAndPkg}`)!.distTags[args[3]!] = ver!;
        }
        return { status: 0, stdout: 'ok', stderr: '' };
      },
    });

    expect(seenAccept).toContain('application/vnd.npm.install-v1+json');
    expect(receipt.promotion_status).toBe('promoted_and_verified');

    // Unified release receipt helper reads dynamic manifest versions for plugins and hgc
    const sumsPath = join(dir, 'plugins-SHA256SUMS.txt');
    await writeFile(sumsPath, `${'a'.repeat(64)}  codex-extra-harness.tar.gz\n`);
    const pluginReceipt = writeReleaseReceipt({
      group: 'plugins',
      sumsFile: sumsPath,
      receiptOut: join(dir, 'plugins-receipt.json'),
      tag: 'plugins-v0.0.1-rc.1',
    });
    expect(pluginReceipt.version).toBe('0.0.1-rc.1');

    const hgcReceipt = writeReleaseReceipt({
      group: 'hgc',
      sumsFile: sumsPath,
      receiptOut: join(dir, 'hgc-receipt.json'),
      tag: 'hgc-v0.0.1rc1',
    });
    expect(hgcReceipt.version).toBe('0.0.1rc1');
  });

  it('scopes audit signature checks to target packages, polls abbreviated packuments, and blocks INCOMPLETE_PROMOTION releases', async () => {
    const dir = await makeTempDir();
    const version = JSON.parse(
      await readFile(join(repoRoot, PUBLIC_PACKAGES[0]!.dir, 'package.json'), 'utf8'),
    ).version as string;

    const sumLines: string[] = [];
    const integrities = new Map<string, string>();
    for (const pkg of PUBLIC_PACKAGES) {
      const slug = pkg.name.replace(/^@/, '').replace('/', '-');
      const filename = `${slug}-${version}.tgz`;
      const bytes = Buffer.from(`verify:${pkg.name}@${version}`);
      await writeFile(join(dir, filename), bytes);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
      sumLines.push(`${sha256}  ${filename}`);
      integrities.set(pkg.name, integrity);
    }
    await writeFile(join(dir, 'SHA256SUMS.txt'), `${sumLines.join('\n')}\n`);

    // 1. Third-party unsigned transitive dependency in `missing` (which makes npm exit 1) does NOT block our signed packages
    let pollCalls = 0;
    await verifyPublishedGroup({
      group: 'sdk',
      packagesDir: dir,
      propagationDelayMs: 0,
      maxPropagationAttempts: 3,
      fetchImpl: (async (input) => {
        pollCalls += 1;
        const pkgName = decodeURIComponent(String(input).split('/').pop()!);
        // Simulate 1 round of packument propagation lag on the first probe
        if (pollCalls === 1) {
          return new Response(JSON.stringify({ 'dist-tags': {}, versions: {} }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            'dist-tags': { next: version },
            versions: { [version]: { dist: { integrity: integrities.get(pkgName) } } },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
      runNpm: (args) => {
        if (args[0] === 'install') return { status: 0, stdout: 'installed', stderr: '' };
        // Simulate npm audit signatures exiting 1 because an unrelated transitive dep is in `missing`
        return {
          status: 1,
          stdout: JSON.stringify({
            invalid: [],
            missing: [{ name: 'legacy-third-party-dep', version: '1.0.0' }],
            verified: PUBLIC_PACKAGES.map((p) => ({
              name: p.name,
              version,
              attestations: { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } },
            })),
          }),
          stderr: '',
        };
      },
      runNode: () => ({ status: 0, stdout: '', stderr: '' }),
    });
    expect(pollCalls).toBeGreaterThan(PUBLIC_PACKAGES.length);

    // 2. Missing signature or missing provenance on our own package, or ANY invalid signature, fails loudly
    expect(() =>
      validateAuditSignaturesReport(
        {
          invalid: [],
          missing: [{ name: '@hagency/harness-core', version }],
          verified: [],
        },
        [{ name: '@hagency/harness-core', version }],
      ),
    ).toThrow(/Missing registry signature/);

    expect(() =>
      validateAuditSignaturesReport(
        {
          invalid: [{ name: 'tampered-dep', version: '1.0.0' }],
          missing: [],
          verified: [
            {
              name: '@hagency/harness-core',
              version,
              attestations: { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } },
            },
          ],
        },
        [{ name: '@hagency/harness-core', version }],
      ),
    ).toThrow(/Invalid registry signatures/);

    // 3. upsertGitHubRelease refuses INCOMPLETE_PROMOTION crash journals and updates prerelease flag on reruns
    const crashReceipt = join(dir, 'crash-receipt.json');
    await writeFile(
      crashReceipt,
      JSON.stringify({ promotion_status: 'INCOMPLETE_PROMOTION', artifacts: [] }),
    );
    expect(() =>
      upsertGitHubRelease({
        tag: 'sdk-v0.0.1-rc.1',
        receiptPath: crashReceipt,
        assets: [join(dir, 'SHA256SUMS.txt')],
        runGh: () => ({ status: 0, stdout: '', stderr: '' }),
      }),
    ).toThrow(/INCOMPLETE_PROMOTION/);

    const okReceipt = join(dir, 'ok-receipt.json');
    await writeFile(
      okReceipt,
      JSON.stringify({ promotion_status: 'promoted_and_verified', artifacts: [] }),
    );
    const ghCalls: string[][] = [];
    const upserted = upsertGitHubRelease({
      tag: 'sdk-v0.0.1-rc.1',
      receiptPath: okReceipt,
      assets: [join(dir, 'SHA256SUMS.txt')],
      runGh: (args) => {
        ghCalls.push(args);
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    expect(upserted).toEqual({ action: 'updated', tag: 'sdk-v0.0.1-rc.1', prerelease: true });
    expect(ghCalls[1]).toContain('--prerelease=true');
    expect(ghCalls[2]).toContain('--clobber');
  });
});

#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSha256Sums, repoRoot, resolvePackageGroup } from './pack-packages.mjs';
import { fetchPackumentState } from './publish-packages.mjs';

function defaultRunNpm(args, cwd, env = process.env) {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npmCmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    shell: process.platform === 'win32',
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  return res;
}

function defaultRunNode(args, cwd, env = process.env) {
  const res = spawnSync(process.execPath, args, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });
  if (res.error) throw res.error;
  return res;
}

function sleepMs(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((r) => setTimeout(r, ms));
}

export function loadExpectedGroupTargets(groupName, packagesDir) {
  const { group, lockstep, packages } = resolvePackageGroup(groupName);
  const sumsText = readFileSync(join(packagesDir, 'SHA256SUMS.txt'), 'utf8');
  const shaMap = parseSha256Sums(sumsText);
  let expectedVersion;
  const targets = packages.map((pkg) => {
    const pkgJson = JSON.parse(readFileSync(join(repoRoot, pkg.dir, 'package.json'), 'utf8'));
    if (!expectedVersion) {
      expectedVersion = pkgJson.version;
    } else if (lockstep && pkgJson.version !== expectedVersion) {
      throw new Error(`Lockstep version mismatch on ${pkg.name}`);
    }
    const slug = pkg.name.replace(/^@/, '').replace('/', '-');
    const filename = `${slug}-${pkgJson.version}.tgz`;
    const bytes = readFileSync(join(packagesDir, filename));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (shaMap.get(filename) !== sha256) {
      throw new Error(`SHA-256 mismatch on ${filename}`);
    }
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    return {
      name: pkg.name,
      version: String(pkgJson.version),
      bin: pkgJson.bin ?? null,
      filename,
      sha256,
      integrity,
    };
  });
  return { group, targets };
}

export function validateAuditSignaturesReport(report, targets) {
  if (!report || typeof report !== 'object') {
    throw new Error('Malformed npm audit signatures JSON report.');
  }
  const invalid = Array.isArray(report.invalid) ? report.invalid : [];
  if (invalid.length > 0) {
    throw new Error(`Invalid registry signatures detected: ${JSON.stringify(invalid)}`);
  }
  const missing = Array.isArray(report.missing) ? report.missing : [];
  const verified = Array.isArray(report.verified) ? report.verified : [];

  for (const target of targets) {
    const missingSelf = missing.find(
      (entry) => entry?.name === target.name && entry?.version === target.version,
    );
    if (missingSelf) {
      throw new Error(
        `Missing registry signature for published package ${target.name}@${target.version}: ${JSON.stringify(missingSelf)}`,
      );
    }
    const hit = verified.find(
      (entry) => entry?.name === target.name && entry?.version === target.version,
    );
    if (!hit) {
      throw new Error(
        `Published package ${target.name}@${target.version} not present in verified signature set.`,
      );
    }
    if (!hit?.attestations?.provenance?.predicateType) {
      throw new Error(
        `Missing SLSA provenance attestation on ${target.name}@${target.version}: ${JSON.stringify(hit)}`,
      );
    }
  }
}

export async function verifyPublishedGroup(options = {}) {
  const {
    group: groupName = 'sdk',
    packagesDir = join(
      repoRoot,
      '.local',
      groupName === 'sdk' ? 'package' : `package-${groupName}`,
    ),
    registryOrigin = 'https://registry.npmjs.org',
    maxPropagationAttempts = 30,
    propagationDelayMs = 20_000,
    fetchImpl = fetch,
    runNpm = defaultRunNpm,
    runNode = defaultRunNode,
  } = options;

  const { group, targets } = loadExpectedGroupTargets(groupName, packagesDir);

  // 1. Poll abbreviated packuments (fast metadata probe; fail immediately on non-404 errors or integrity mismatch)
  for (let attempt = 1; attempt <= Math.max(1, maxPropagationAttempts); attempt += 1) {
    const pending = [];
    for (const target of targets) {
      const state = await fetchPackumentState(target.name, registryOrigin, fetchImpl);
      if (state.kind === 'network_error') {
        throw new Error(`Registry metadata probe failed for ${target.name}: ${state.error}`);
      }
      const verEntry = state.kind === 'found' ? state.versionMap?.[target.version] : undefined;
      if (!verEntry) {
        pending.push(`${target.name}@${target.version}`);
        continue;
      }
      const remoteIntegrity = verEntry.dist?.integrity;
      if (remoteIntegrity !== target.integrity) {
        throw new Error(
          `Remote integrity mismatch on ${target.name}@${target.version}: remote=${remoteIntegrity} !== local=${target.integrity}`,
        );
      }
    }
    if (pending.length === 0) break;
    if (attempt === maxPropagationAttempts) {
      throw new Error(
        `Timed out after ${maxPropagationAttempts} attempts waiting for packument propagation: ${pending.join(', ')}`,
      );
    }
    console.log(
      `[verify:${group}] Packument propagation pending for ${pending.join(', ')} (attempt ${attempt}/${maxPropagationAttempts}); retrying in ${Math.round(propagationDelayMs / 1000)}s...`,
    );
    await sleepMs(propagationDelayMs);
  }

  // 2. Single cleanroom install + runtime import / CLI smoke + scoped provenance audit
  const cleanroom = mkdtempSync(join(tmpdir(), `hagency-verify-${group}-`));
  try {
    writeFileSync(
      join(cleanroom, 'package.json'),
      JSON.stringify({ name: `verify-${group}`, private: true, type: 'module' }, null, 2) + '\n',
      'utf8',
    );
    const registryArgs = registryOrigin ? ['--registry', registryOrigin] : [];
    const specs = targets.map((t) => `${t.name}@${t.version}`);
    const installRes = runNpm(
      ['install', '--save-exact', '--no-audit', '--no-fund', ...specs, ...registryArgs],
      cleanroom,
    );
    if (installRes.status !== 0) {
      throw new Error(
        `Cleanroom npm install failed for ${specs.join(' ')}:\n${installRes.stdout}\n${installRes.stderr}`,
      );
    }

    // Smoke-check runtime imports or CLI binaries inside cleanroom
    if (group === 'connectors') {
      const binPath = join(cleanroom, 'node_modules', '@hagency', 'connectors', 'dist/src/cli.js');
      const binRes = runNode([binPath, '--help'], cleanroom);
      if (binRes.status !== 0) {
        throw new Error(`Cleanroom hgcn --help failed:\n${binRes.stdout}\n${binRes.stderr}`);
      }
    } else {
      const importScript = targets
        .map(
          (t, idx) =>
            `import * as m${idx} from ${JSON.stringify(t.name)}; if (Object.keys(m${idx}).length === 0) throw new Error('Empty module ' + ${JSON.stringify(t.name)});`,
        )
        .join('\n');
      const impRes = runNode(['--input-type=module', '-e', importScript], cleanroom);
      if (impRes.status !== 0) {
        throw new Error(
          `Cleanroom ESM import smoke check failed:\n${impRes.stdout}\n${impRes.stderr}`,
        );
      }
    }

    // `npm audit signatures` exits 1 whenever ANY transitive 3P dependency lacks a signature;
    // parse its JSON regardless of exit status so transitive missing entries do not hide diagnostics.
    const auditRes = runNpm(
      ['audit', 'signatures', '--json', '--include-attestations', ...registryArgs],
      cleanroom,
    );
    let report;
    try {
      report = JSON.parse(auditRes.stdout);
    } catch {
      throw new Error(
        `Failed to parse npm audit signatures JSON (exit=${auditRes.status}):\nSTDOUT:\n${auditRes.stdout}\nSTDERR:\n${auditRes.stderr}`,
      );
    }
    try {
      validateAuditSignaturesReport(report, targets);
    } catch (err) {
      console.error(
        `[verify:${group}] Signature audit report:\n${JSON.stringify(report, null, 2)}`,
      );
      throw err;
    }
    console.log(
      `[verify:${group}] Verified cleanroom install, runtime smoke check, registry signatures, and SLSA provenance for ${specs.join(', ')}.`,
    );
  } finally {
    rmSync(cleanroom, { recursive: true, force: true });
  }
}

const isDirectMain =
  typeof process.argv[1] === 'string' && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectMain) {
  const argv = process.argv.slice(2);
  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : undefined;
  };
  await verifyPublishedGroup({
    group: getArg('--group') ?? 'sdk',
    ...(getArg('--packages-dir') ? { packagesDir: resolve(getArg('--packages-dir')) } : {}),
    ...(getArg('--registry') ? { registryOrigin: getArg('--registry') } : {}),
  });
}

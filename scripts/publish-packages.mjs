import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PUBLIC_PACKAGES, repoRoot } from './pack-packages.mjs';

const PUBLISH_ORDER = PUBLIC_PACKAGES.map((pkg) => pkg.name);
const SAFE_TARBALL_FILENAME_RE = /^[a-z0-9][a-z0-9._-]*\.tgz$/i;

function runNpm(args, env = process.env) {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npmCmd, args, {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    windowsHide: true,
    shell: process.platform === 'win32',
  });
  if (res.error) throw res.error;
  return res;
}

const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const confirmRelease = argv.includes('--confirm-release');
const packagesDirIdx = argv.indexOf('--packages-dir');
const packagesDir =
  packagesDirIdx >= 0 && argv[packagesDirIdx + 1]
    ? resolve(argv[packagesDirIdx + 1])
    : join(repoRoot, '.local', 'package');
const registryIdx = argv.indexOf('--registry');
const explicitRegistry =
  registryIdx >= 0 && argv[registryIdx + 1] ? argv[registryIdx + 1] : undefined;

if (!dryRun && !confirmRelease) {
  console.error(
    'Refusing live npm publish without explicit --confirm-release (use --dry-run to rehearse against verified .tgz artifacts).',
  );
  process.exit(2);
}

const manifestPath = join(packagesDir, 'manifest.json');
const shaPath = join(packagesDir, 'SHA256SUMS.txt');
if (!existsSync(manifestPath) || !existsSync(shaPath)) {
  throw new Error(`Missing ${manifestPath} or ${shaPath}; run "pnpm run check:packages" first.`);
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const shaLines = new Map(
  readFileSync(shaPath, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [sha, fname] = line.trim().split(/\s+/);
      return [fname, sha];
    }),
);

const orderedArtifacts = PUBLISH_ORDER.map((pkgName) => {
  const entry = manifest.packages.find((p) => p.name === pkgName);
  if (!entry) throw new Error(`Manifest missing ${pkgName}`);
  if (typeof entry.filename !== 'string' || !SAFE_TARBALL_FILENAME_RE.test(entry.filename)) {
    throw new Error(`Invalid tarball filename in manifest for ${pkgName}: ${String(entry.filename)}`);
  }
  const tgzPath = join(packagesDir, entry.filename);
  if (!existsSync(tgzPath)) throw new Error(`Missing tarball ${tgzPath}`);
  const bytes = readFileSync(tgzPath);
  const actualSha256 = createHash('sha256').update(bytes).digest('hex');
  if (shaLines.get(entry.filename) !== actualSha256) {
    throw new Error(`SHA-256 verification failed for ${entry.filename}`);
  }
  return { ...entry, tgzPath };
});

const registryArgs = explicitRegistry ? ['--registry', explicitRegistry] : [];

for (const art of orderedArtifacts) {
  if (dryRun) {
    const res = runNpm([
      'publish',
      art.tgzPath,
      '--tag',
      'next',
      '--access',
      'public',
      '--dry-run',
      ...registryArgs,
    ]);
    if (res.status !== 0) {
      throw new Error(`npm publish --dry-run failed for ${art.filename}:\n${res.stdout}\n${res.stderr}`);
    }
    console.log(`[publish:dry-run] Verified ${art.name}@${art.version} (${art.filename}, sha256=${art.sha256})`);
    continue;
  }

  // Interrupted-run idempotency check: inspect remote integrity if version already exists on registry
  const viewRes = runNpm(['view', `${art.name}@${art.version}`, 'dist.integrity', '--json', ...registryArgs]);
  if (viewRes.status === 0 && viewRes.stdout.trim()) {
    const remoteIntegrity = JSON.parse(viewRes.stdout.trim());
    if (remoteIntegrity === art.integrity) {
      console.log(`[publish] ${art.name}@${art.version} already published with matching integrity; continuing.`);
      continue;
    }
    throw new Error(
      `Version ${art.name}@${art.version} already exists on registry with different integrity (${remoteIntegrity} !== ${art.integrity}); bump lockstep version across all ${PUBLISH_ORDER.length} packages.`,
    );
  }

  const pubRes = runNpm([
    'publish',
    art.tgzPath,
    '--tag',
    'next',
    '--access',
    'public',
    ...registryArgs,
  ]);
  if (pubRes.status !== 0) {
    throw new Error(`npm publish failed for ${art.filename}:\n${pubRes.stdout}\n${pubRes.stderr}`);
  }
  console.log(`[publish] Published ${art.name}@${art.version} to --tag next`);
}

if (!dryRun) {
  for (const art of orderedArtifacts) {
    const tagRes = runNpm(['dist-tag', 'add', `${art.name}@${art.version}`, 'latest', ...registryArgs]);
    if (tagRes.status !== 0) {
      throw new Error(`Failed promoting ${art.name}@${art.version} to latest:\n${tagRes.stderr}`);
    }
    console.log(`[publish] Promoted ${art.name}@${art.version} -> latest`);
  }
}

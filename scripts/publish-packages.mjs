import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoRoot, resolvePackageGroup } from './pack-packages.mjs';

const SAFE_TARBALL_FILENAME_RE = /^[a-z0-9][a-z0-9._-]*\.tgz$/i;

export function parseSemver(raw) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(raw).trim());
  if (!m) throw new Error(`Invalid SemVer string: "${raw}"`);
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

export function compareSemver(aRaw, bRaw) {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) return a[field] > b[field] ? 1 : -1;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const pa = a.prerelease[i];
    const pb = b.prerelease[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    if (pa === pb) continue;
    const na = /^\d+$/.test(pa) ? Number(pa) : null;
    const nb = /^\d+$/.test(pb) ? Number(pb) : null;
    if (na !== null && nb !== null) return na > nb ? 1 : -1;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return pa > pb ? 1 : -1;
  }
  return 0;
}

export function evaluatePromotionPolicy(packumentState, candidateVersion) {
  if (packumentState.kind === 'network_error') {
    return {
      allowed: false,
      state: 'network_error',
      reason: `Registry lookup failed (${packumentState.error}); refusing to assume package state.`,
    };
  }
  const candidate = parseSemver(candidateVersion);
  const candidateIsPrerelease = candidate.prerelease.length > 0;
  if (
    candidateIsPrerelease &&
    (candidate.prerelease[0] === 'alpha' || candidate.prerelease[0] === 'stage')
  ) {
    return {
      allowed: false,
      state: 'staging_channel_only',
      reason: `Version ${candidateVersion} belongs to ${candidate.prerelease[0]} channel and must never touch latest.`,
    };
  }

  const versions = packumentState.kind === 'not_found' ? [] : packumentState.versions;
  const distTags = packumentState.kind === 'not_found' ? {} : packumentState.distTags;
  const hasStableHistory = versions.some((v) => {
    try {
      return parseSemver(v).prerelease.length === 0;
    } catch {
      return false;
    }
  });
  const currentLatest = distTags.latest;

  if (hasStableHistory) {
    if (candidateIsPrerelease) {
      return {
        allowed: false,
        state: 'stable_history_present',
        reason: `Package already has stable release history; prerelease ${candidateVersion} must stay on "next" only.`,
      };
    }
    if (currentLatest && compareSemver(candidateVersion, currentLatest) < 0) {
      return {
        allowed: false,
        state: 'stable_history_present',
        reason: `Refusing to move latest backwards from ${currentLatest} to ${candidateVersion}.`,
      };
    }
    return {
      allowed: true,
      alreadyCurrent: currentLatest === candidateVersion,
      state: 'stable_history_present',
    };
  }

  const onlyStageVersions =
    versions.length === 0 || versions.every((v) => /^0\.0\.0-stage\./.test(v));
  if (!currentLatest || /^0\.0\.0-stage\./.test(currentLatest) || onlyStageVersions) {
    return {
      allowed: true,
      alreadyCurrent: currentLatest === candidateVersion,
      state: 'absent_or_stage_only',
    };
  }

  const cmp = compareSemver(candidateVersion, currentLatest);
  if (cmp < 0) {
    return {
      allowed: false,
      state: 'prerelease_latest',
      reason: `Refusing to move pre-stable latest backwards from ${currentLatest} to ${candidateVersion}.`,
    };
  }
  return {
    allowed: true,
    alreadyCurrent: cmp === 0,
    state: 'prerelease_latest',
  };
}

export async function fetchPackumentState(
  packageName,
  registryOrigin = 'https://registry.npmjs.org',
  fetchImpl = fetch,
) {
  const encoded = packageName.startsWith('@')
    ? `@${encodeURIComponent(packageName.slice(1))}`
    : encodeURIComponent(packageName);
  const url = `${registryOrigin.replace(/\/+$/, '')}/${encoded}`;
  let res;
  try {
    res = await fetchImpl(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    return { kind: 'network_error', error: err instanceof Error ? err.message : String(err) };
  }
  if (res.status === 404) {
    return { kind: 'not_found', versions: [], distTags: {} };
  }
  if (!res.ok) {
    return { kind: 'network_error', error: `HTTP ${res.status} from ${url}` };
  }
  const body = await res.json();
  return {
    kind: 'found',
    versions: Object.keys(body.versions ?? {}),
    distTags: body['dist-tags'] ?? {},
    versionMap: body.versions ?? {},
  };
}

function defaultRunNpm(args, env = process.env) {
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

export async function executeGroupPublish(options) {
  const {
    group = 'sdk',
    packagesDir = join(repoRoot, '.local', group === 'sdk' ? 'package' : `package-${group}`),
    registryOrigin = 'https://registry.npmjs.org',
    mode = 'dry-run',
    provenance = false,
    receiptOut,
    commitSha = process.env.GITHUB_SHA ?? 'local',
    gitTag = process.env.GITHUB_REF_NAME ?? null,
    runNpm = defaultRunNpm,
    fetchImpl = fetch,
  } = options ?? {};

  const { packages: groupPackages } = resolvePackageGroup(group);
  const publishOrder = groupPackages.map((p) => p.name);

  const manifestPath = join(packagesDir, 'manifest.json');
  const shaPath = join(packagesDir, 'SHA256SUMS.txt');
  if (!existsSync(manifestPath) || !existsSync(shaPath)) {
    throw new Error(`Missing ${manifestPath} or ${shaPath}; pack group "${group}" first.`);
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

  const orderedArtifacts = publishOrder.map((pkgName) => {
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

  // Enforce strict v8 ordering: @hagency/connectors live publish requires Group B SDK to exist on target registry first
  if (group === 'connectors' && mode !== 'dry-run') {
    for (const sdkDep of ['@hagency/harness-core', '@hagency/driver-acp']) {
      const depState = await fetchPackumentState(sdkDep, registryOrigin, fetchImpl);
      if (depState.kind !== 'found' || depState.versions.every((v) => /^0\.0\.0-stage\./.test(v))) {
        throw new Error(
          `Cannot publish @hagency/connectors before upstream ${sdkDep} has a real published release on ${registryOrigin}.`,
        );
      }
    }
  }

  const registryArgs = registryOrigin ? ['--registry', registryOrigin] : [];

  if (mode === 'dry-run' || mode === 'upload' || mode === 'full') {
    for (const art of orderedArtifacts) {
      const parsed = parseSemver(art.version);
      const uploadTag =
        parsed.prerelease[0] === 'alpha' || parsed.prerelease[0] === 'stage'
          ? parsed.prerelease[0]
          : 'next';

      if (mode === 'dry-run') {
        const res = runNpm([
          'publish',
          art.tgzPath,
          '--tag',
          uploadTag,
          '--access',
          'public',
          '--dry-run',
          ...registryArgs,
        ]);
        if (res.status !== 0) {
          throw new Error(`npm publish --dry-run failed for ${art.filename}:\n${res.stdout}\n${res.stderr}`);
        }
        console.log(`[publish:dry-run] Verified ${art.name}@${art.version} (${art.filename})`);
        continue;
      }

      const state = await fetchPackumentState(art.name, registryOrigin, fetchImpl);
      if (state.kind === 'network_error') {
        throw new Error(`Registry lookup error for ${art.name}: ${state.error}`);
      }
      const existingVer = state.kind === 'found' ? state.versionMap[art.version] : undefined;
      if (existingVer) {
        const remoteIntegrity = existingVer.dist?.integrity;
        if (remoteIntegrity === art.integrity) {
          console.log(`[publish] ${art.name}@${art.version} already uploaded with matching integrity; continuing.`);
          continue;
        }
        throw new Error(
          `Integrity conflict on ${art.name}@${art.version} (${remoteIntegrity} !== ${art.integrity}); bump version.`,
        );
      }

      const pubRes = runNpm([
        'publish',
        art.tgzPath,
        '--tag',
        uploadTag,
        '--access',
        'public',
        ...(provenance ? ['--provenance'] : []),
        ...registryArgs,
      ]);
      if (pubRes.status !== 0) {
        throw new Error(`npm publish failed for ${art.filename}:\n${pubRes.stdout}\n${pubRes.stderr}`);
      }
      console.log(`[publish] Uploaded ${art.name}@${art.version} (--tag ${uploadTag})`);
    }
  }

  const previousDistTags = {};
  const finalDistTags = {};
  let promotionStatus = mode === 'upload' || mode === 'dry-run' ? 'not_requested' : 'pending';

  if (mode === 'promote' || mode === 'full') {
    const decisions = [];
    for (const art of orderedArtifacts) {
      const state = await fetchPackumentState(art.name, registryOrigin, fetchImpl);
      const decision = evaluatePromotionPolicy(state, art.version);
      if (!decision.allowed) {
        if (
          decision.state === 'stable_history_present' &&
          parseSemver(art.version).prerelease.length > 0
        ) {
          promotionStatus = 'kept_on_next_due_to_stable_history';
          decisions.length = 0;
          break;
        }
        throw new Error(`Promotion blocked for ${art.name}@${art.version}: ${decision.reason}`);
      }
      if (state.kind !== 'found' || !state.versionMap[art.version]) {
        throw new Error(`Cannot promote ${art.name}@${art.version}: version missing on registry.`);
      }
      previousDistTags[art.name] = { ...state.distTags };
      decisions.push({ art, decision });
    }

    if (decisions.length > 0) {
      promotionStatus = 'INCOMPLETE_PROMOTION';
      if (receiptOut) {
        mkdirSync(dirname(resolve(receiptOut)), { recursive: true });
        writeFileSync(
          resolve(receiptOut),
          JSON.stringify(
            {
              repo: 'wowfun/hagency-kit',
              group,
              tag: gitTag,
              commit_sha: commitSha,
              version: manifest.version,
              promotion_status: promotionStatus,
              previous_dist_tags: previousDistTags,
              artifacts: orderedArtifacts.map(({ name, filename, sha256, integrity }) => ({
                name,
                filename,
                sha256,
                integrity,
              })),
            },
            null,
            2,
          ) + '\n',
        );
      }

      for (const { art, decision } of decisions) {
        if (!decision.alreadyCurrent) {
          const tagRes = runNpm([
            'dist-tag',
            'add',
            `${art.name}@${art.version}`,
            'latest',
            ...registryArgs,
          ]);
          if (tagRes.status !== 0) {
            throw new Error(`Failed promoting ${art.name}@${art.version} to latest:\n${tagRes.stderr}`);
          }
        }
        const verifyState = await fetchPackumentState(art.name, registryOrigin, fetchImpl);
        if (verifyState.kind !== 'found' || verifyState.distTags.latest !== art.version) {
          throw new Error(`Read-back verification failed for ${art.name} latest dist-tag.`);
        }
        finalDistTags[art.name] = verifyState.distTags;
        console.log(`[publish] Promoted & verified ${art.name}@${art.version} -> latest`);
      }
      promotionStatus = 'promoted_and_verified';
    }
  }

  const receipt = {
    repo: 'wowfun/hagency-kit',
    group,
    tag: gitTag,
    commit_sha: commitSha,
    version: manifest.version,
    promotion_status: promotionStatus,
    previous_dist_tags: previousDistTags,
    final_dist_tags: finalDistTags,
    artifacts: orderedArtifacts.map(({ name, filename, sha256, integrity }) => ({
      name,
      filename,
      sha256,
      integrity,
    })),
    verified_at: new Date().toISOString(),
  };

  if (receiptOut) {
    mkdirSync(dirname(resolve(receiptOut)), { recursive: true });
    writeFileSync(resolve(receiptOut), JSON.stringify(receipt, null, 2) + '\n');
  }
  return receipt;
}

const isDirectMain =
  typeof process.argv[1] === 'string' && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectMain) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const uploadOnly = argv.includes('--upload-only');
  const promoteOnly = argv.includes('--promote-only');
  const confirmRelease = argv.includes('--confirm-release');
  const provenance = argv.includes('--provenance');
  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : undefined;
  };

  if (!dryRun && !confirmRelease) {
    console.error(
      'Refusing live npm publish without explicit --confirm-release (use --dry-run to rehearse against verified .tgz artifacts).',
    );
    process.exit(2);
  }

  const group = getArg('--group') ?? 'sdk';
  const mode = dryRun ? 'dry-run' : uploadOnly ? 'upload' : promoteOnly ? 'promote' : 'full';

  await executeGroupPublish({
    group,
    mode,
    provenance,
    ...(getArg('--packages-dir') ? { packagesDir: resolve(getArg('--packages-dir')) } : {}),
    ...(getArg('--registry') ? { registryOrigin: getArg('--registry') } : {}),
    ...(getArg('--receipt-out') ? { receiptOut: getArg('--receipt-out') } : {}),
  });
}

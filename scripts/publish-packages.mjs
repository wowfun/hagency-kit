import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSha256Sums, repoRoot, resolvePackageGroup } from './pack-packages.mjs';

const ABBREVIATED_PACKUMENT_ACCEPT =
  'application/vnd.npm.install-v1+json, application/json;q=0.8';
const STAGING_ONLY_CHANNELS = new Set(['alpha', 'stage']);

export function isStageBootstrapVersion(raw) {
  return /^0\.0\.0-stage\./.test(String(raw));
}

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
  if (candidateIsPrerelease && STAGING_ONLY_CHANNELS.has(candidate.prerelease[0])) {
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
    versions.length === 0 || versions.every((v) => isStageBootstrapVersion(v));
  if (!currentLatest || isStageBootstrapVersion(currentLatest) || onlyStageVersions) {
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
  timeoutMs = 15_000,
) {
  const encoded = packageName.startsWith('@')
    ? `@${encodeURIComponent(packageName.slice(1))}`
    : encodeURIComponent(packageName);
  const url = `${registryOrigin.replace(/\/+$/, '')}/${encoded}`;
  let res;
  try {
    res = await fetchImpl(url, {
      headers: { accept: ABBREVIATED_PACKUMENT_ACCEPT },
      signal: AbortSignal.timeout(timeoutMs),
    });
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

function logNpmTranscript(prefix, res) {
  const out = [res.stdout?.trim(), res.stderr?.trim()].filter(Boolean).join('\n');
  if (out) console.log(`${prefix}\n${out}`);
}

function buildReceipt({
  repoSlug,
  group,
  gitTag,
  commitSha,
  version,
  promotionStatus,
  previousDistTags,
  finalDistTags,
  artifacts,
  includeVerifiedAt = true,
}) {
  return {
    repo: repoSlug,
    group,
    tag: gitTag,
    commit_sha: commitSha,
    version,
    promotion_status: promotionStatus,
    previous_dist_tags: previousDistTags,
    final_dist_tags: finalDistTags,
    artifacts: artifacts.map(({ name, filename, sha256, integrity }) => ({
      name,
      filename,
      sha256,
      integrity,
    })),
    ...(includeVerifiedAt ? { verified_at: new Date().toISOString() } : {}),
  };
}

function writeReceiptFile(receiptOut, receipt) {
  if (!receiptOut) return;
  const abs = resolve(receiptOut);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
}

function sleepMs(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((r) => setTimeout(r, ms));
}

export async function executeGroupPublish(options = {}) {
  const {
    group: groupName = 'sdk',
    packagesDir = join(
      repoRoot,
      '.local',
      groupName === 'sdk' ? 'package' : `package-${groupName}`,
    ),
    registryOrigin = 'https://registry.npmjs.org',
    mode = 'dry-run',
    offline = false,
    provenance = false,
    receiptOut,
    repoSlug = process.env.GITHUB_REPOSITORY ?? 'wowfun/hagency-kit',
    commitSha = process.env.GITHUB_SHA ?? 'local',
    gitTag = process.env.GITHUB_REF_NAME ?? null,
    runNpm = defaultRunNpm,
    fetchImpl = fetch,
    timeoutMs = 15_000,
    readBackRetries = 4,
    retryDelayMs = 2_000,
  } = options;

  const { group, lockstep, packages } = resolvePackageGroup(groupName);
  const sumsPath = join(packagesDir, 'SHA256SUMS.txt');
  let sumsText;
  try {
    sumsText = readFileSync(sumsPath, 'utf8');
  } catch {
    throw new Error(`Missing ${sumsPath}; pack "${group}" first.`);
  }
  const shaMap = parseSha256Sums(sumsText);

  let expectedVersion;
  const artifacts = packages.map((pkg) => {
    const pkgJson = JSON.parse(readFileSync(join(repoRoot, pkg.dir, 'package.json'), 'utf8'));
    if (!expectedVersion) {
      expectedVersion = pkgJson.version;
    } else if (lockstep && pkgJson.version !== expectedVersion) {
      throw new Error(`Lockstep version mismatch on ${pkg.name}`);
    }
    const slug = pkg.name.replace(/^@/, '').replace('/', '-');
    const filename = `${slug}-${pkgJson.version}.tgz`;
    const tgzPath = join(packagesDir, filename);
    let bytes;
    try {
      bytes = readFileSync(tgzPath);
    } catch {
      throw new Error(`Missing tarball: ${tgzPath}`);
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (shaMap.get(filename) !== sha256) {
      throw new Error(`SHA-256 mismatch for ${filename}`);
    }
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    return {
      name: pkg.name,
      version: pkgJson.version,
      filename,
      tgzPath,
      sha256,
      integrity,
    };
  });

  const fetchAllStates = async () => {
    const pairs = await Promise.all(
      artifacts.map(async (art) => [
        art.name,
        await fetchPackumentState(art.name, registryOrigin, fetchImpl, timeoutMs),
      ]),
    );
    return new Map(pairs);
  };

  const registryArgs = registryOrigin ? ['--registry', registryOrigin] : [];

  if (mode === 'dry-run' || mode === 'upload' || mode === 'full') {
    const preUploadStates = mode === 'dry-run' && offline ? null : await fetchAllStates();

    for (const art of artifacts) {
      const parsed = parseSemver(art.version);
      const uploadTag = STAGING_ONLY_CHANNELS.has(parsed.prerelease[0])
        ? parsed.prerelease[0]
        : 'next';
      const state = preUploadStates?.get(art.name);

      if (state) {
        if (state.kind === 'network_error') {
          throw new Error(`Registry lookup error for ${art.name}: ${state.error}`);
        }
        const existingVer =
          state.kind === 'found' ? state.versionMap?.[art.version] : undefined;
        if (existingVer) {
          const remoteIntegrity = existingVer.dist?.integrity;
          if (remoteIntegrity === art.integrity) {
            console.log(
              `[upload] ${art.name}@${art.version} already uploaded with matching integrity; skipping.`,
            );
            continue;
          }
          throw new Error(
            `Integrity conflict on ${art.name}@${art.version}: remote=${remoteIntegrity} !== local=${art.integrity}.`,
          );
        }
        if (uploadTag === 'next' && state.kind === 'found') {
          const currentNext = state.distTags.next;
          if (
            currentNext &&
            !isStageBootstrapVersion(currentNext) &&
            compareSemver(art.version, currentNext) < 0
          ) {
            throw new Error(
              `Refusing to move "next" dist-tag backwards on ${art.name} from ${currentNext} to ${art.version}.`,
            );
          }
        }
      }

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
          throw new Error(`npm publish --dry-run failed for ${art.filename}:\n${res.stderr}`);
        }
        logNpmTranscript(`[dry-run] ${art.name}@${art.version}`, res);
        continue;
      }

      const res = runNpm([
        'publish',
        art.tgzPath,
        '--tag',
        uploadTag,
        '--access',
        'public',
        ...(provenance ? ['--provenance'] : []),
        ...registryArgs,
      ]);
      if (res.status !== 0) {
        throw new Error(
          `npm publish failed for ${art.filename}:\n${res.stdout}\n${res.stderr}`,
        );
      }
      logNpmTranscript(`[upload] ${art.name}@${art.version}`, res);
    }

    if (mode === 'dry-run' && preUploadStates) {
      for (const art of artifacts) {
        const parsed = parseSemver(art.version);
        const decision = evaluatePromotionPolicy(preUploadStates.get(art.name), art.version);
        if (
          !decision.allowed &&
          !(decision.state === 'stable_history_present' && parsed.prerelease.length > 0) &&
          decision.state !== 'staging_channel_only'
        ) {
          throw new Error(
            `Dry-run promotion rehearsal blocked for ${art.name}@${art.version}: ${decision.reason}`,
          );
        }
      }
    }
  }

  const previousDistTags = {};
  const finalDistTags = {};
  let promotionStatus =
    mode === 'upload'
      ? 'uploaded_to_staging_tag'
      : mode === 'dry-run'
        ? 'dry_run_verified'
        : 'pending';

  if (mode === 'promote' || mode === 'full') {
    const prePromoteStates = await fetchAllStates();
    const decisions = [];
    for (const art of artifacts) {
      const parsed = parseSemver(art.version);
      const state = prePromoteStates.get(art.name);
      const decision = evaluatePromotionPolicy(state, art.version);
      if (!decision.allowed) {
        if (
          (decision.state === 'stable_history_present' ||
            decision.state === 'staging_channel_only') &&
          parsed.prerelease.length > 0
        ) {
          promotionStatus =
            decision.state === 'staging_channel_only'
              ? 'kept_on_staging_channel'
              : 'kept_on_next_due_to_stable_history';
          decisions.length = 0;
          break;
        }
        throw new Error(
          `Promotion blocked for ${art.name}@${art.version}: ${decision.reason}`,
        );
      }
      if (state.kind !== 'found' || !state.versionMap?.[art.version]) {
        throw new Error(`Cannot promote ${art.name}@${art.version}: version not found on registry.`);
      }
      if (state.versionMap[art.version].dist?.integrity !== art.integrity) {
        throw new Error(`Remote integrity mismatch before promote for ${art.name}@${art.version}`);
      }
      previousDistTags[art.name] = { ...state.distTags };
      decisions.push({ art, decision });
    }

    if (decisions.length > 0) {
      promotionStatus = 'INCOMPLETE_PROMOTION';
      writeReceiptFile(
        receiptOut,
        buildReceipt({
          repoSlug,
          group,
          gitTag,
          commitSha,
          version: expectedVersion,
          promotionStatus,
          previousDistTags,
          finalDistTags,
          artifacts,
          includeVerifiedAt: false,
        }),
      );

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
            throw new Error(
              `dist-tag add latest failed for ${art.name}@${art.version}:\n${tagRes.stderr}`,
            );
          }
          logNpmTranscript(`[promote] ${art.name}@${art.version}`, tagRes);
        }

        let verified = false;
        for (let attempt = 1; attempt <= Math.max(1, readBackRetries); attempt += 1) {
          const verifyState = await fetchPackumentState(
            art.name,
            registryOrigin,
            fetchImpl,
            timeoutMs,
          );
          if (verifyState.kind === 'found' && verifyState.distTags.latest === art.version) {
            finalDistTags[art.name] = verifyState.distTags;
            verified = true;
            break;
          }
          if (attempt < readBackRetries) {
            await sleepMs(retryDelayMs * attempt);
          }
        }
        if (!verified) {
          throw new Error(
            `Read-back verification failed for ${art.name} latest dist-tag after ${readBackRetries} attempts.`,
          );
        }
      }
      promotionStatus = 'promoted_and_verified';
    }
  }

  const receipt = buildReceipt({
    repoSlug,
    group,
    gitTag,
    commitSha,
    version: expectedVersion,
    promotionStatus,
    previousDistTags,
    finalDistTags,
    artifacts,
  });
  writeReceiptFile(receiptOut, receipt);
  return receipt;
}

const isDirectMain =
  typeof process.argv[1] === 'string' && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectMain) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const offline = argv.includes('--offline');
  const uploadOnly = argv.includes('--upload-only');
  const promoteOnly = argv.includes('--promote-only');
  const confirm = argv.includes('--confirm-release');
  const provenance = argv.includes('--provenance');
  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : undefined;
  };

  if (!dryRun && !confirm) {
    console.error('Refusing live registry mutation without --confirm-release (use --dry-run).');
    process.exit(2);
  }
  const mode = dryRun ? 'dry-run' : uploadOnly ? 'upload' : promoteOnly ? 'promote' : 'full';
  await executeGroupPublish({
    group: getArg('--group') ?? 'sdk',
    mode,
    offline,
    provenance,
    ...(getArg('--packages-dir') ? { packagesDir: resolve(getArg('--packages-dir')) } : {}),
    ...(getArg('--registry') ? { registryOrigin: getArg('--registry') } : {}),
    ...(getArg('--receipt-out') ? { receiptOut: getArg('--receipt-out') } : {}),
  });
}

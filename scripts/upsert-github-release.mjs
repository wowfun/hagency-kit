#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoRoot } from './pack-packages.mjs';

function defaultRunGh(args, env = process.env) {
  const ghCmd = process.platform === 'win32' ? 'gh.exe' : 'gh';
  const res = spawnSync(ghCmd, args, {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.error) throw res.error;
  return res;
}

export function isPrereleaseTag(tag) {
  return /-|rc/i.test(String(tag));
}

export function upsertGitHubRelease({
  tag,
  receiptPath,
  assets,
  repoSlug = process.env.GITHUB_REPOSITORY || 'wowfun/hagency-kit',
  runGh = defaultRunGh,
}) {
  if (!tag) throw new Error('Missing required --tag');
  if (!receiptPath) throw new Error('Missing required --receipt');
  const absReceipt = resolve(receiptPath);
  if (!existsSync(absReceipt)) {
    throw new Error(`Missing release receipt: ${absReceipt}`);
  }
  const receipt = JSON.parse(readFileSync(absReceipt, 'utf8'));
  if (receipt.promotion_status === 'INCOMPLETE_PROMOTION') {
    throw new Error(
      `Refusing to publish GitHub Release ${tag} with INCOMPLETE_PROMOTION crash journal (${absReceipt}).`,
    );
  }
  const allAssets = [...new Set([...assets.map((a) => resolve(a)), absReceipt])];
  for (const file of allAssets) {
    if (!existsSync(file)) {
      throw new Error(`Missing release asset: ${file}`);
    }
  }

  const prerelease = isPrereleaseTag(tag);
  const viewRes = runGh(['release', 'view', tag, '--repo', repoSlug]);
  if (viewRes.status === 0) {
    const editRes = runGh([
      'release',
      'edit',
      tag,
      '--repo',
      repoSlug,
      '--title',
      tag,
      `--prerelease=${prerelease ? 'true' : 'false'}`,
    ]);
    if (editRes.status !== 0) {
      throw new Error(`gh release edit failed for ${tag}:\n${editRes.stderr}`);
    }
    const uploadRes = runGh([
      'release',
      'upload',
      tag,
      ...allAssets,
      '--repo',
      repoSlug,
      '--clobber',
    ]);
    if (uploadRes.status !== 0) {
      throw new Error(`gh release upload failed for ${tag}:\n${uploadRes.stderr}`);
    }
    return { action: 'updated', tag, prerelease };
  }

  const createArgs = [
    'release',
    'create',
    tag,
    ...allAssets,
    '--repo',
    repoSlug,
    '--title',
    tag,
    '--generate-notes',
    ...(prerelease ? ['--prerelease'] : []),
  ];
  const createRes = runGh(createArgs);
  if (createRes.status !== 0) {
    throw new Error(`gh release create failed for ${tag}:\n${createRes.stderr}`);
  }
  return { action: 'created', tag, prerelease };
}

const isDirectMain =
  typeof process.argv[1] === 'string' && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectMain) {
  const argv = process.argv.slice(2);
  let tag;
  let receiptPath;
  let repoSlug;
  const assets = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tag') {
      tag = argv[++i];
    } else if (arg === '--receipt') {
      receiptPath = argv[++i];
    } else if (arg === '--repo') {
      repoSlug = argv[++i];
    } else {
      assets.push(arg);
    }
  }
  const outcome = upsertGitHubRelease({
    tag,
    receiptPath,
    assets,
    ...(repoSlug ? { repoSlug } : {}),
  });
  console.log(`[github-release] ${outcome.action} ${outcome.tag} (prerelease=${outcome.prerelease}).`);
}

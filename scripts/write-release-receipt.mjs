#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSha256Sums, repoRoot } from './pack-packages.mjs';

function resolveGroupVersion(group) {
  if (group === 'plugins') {
    const manifest = JSON.parse(
      readFileSync(
        join(repoRoot, 'tools/harness-plugins/plugins/codex-extra-harness/plugin.json'),
        'utf8',
      ),
    );
    return String(manifest.version);
  }
  if (group === 'hgc') {
    const pyproject = readFileSync(join(repoRoot, 'tools/hagency-cli/pyproject.toml'), 'utf8');
    const match = /^version\s*=\s*"([^"]+)"/m.exec(pyproject);
    if (!match?.[1]) throw new Error('Unable to read version from tools/hagency-cli/pyproject.toml');
    return match[1];
  }
  throw new Error(`Unsupported receipt group "${group}" (expected plugins or hgc)`);
}

export function writeReleaseReceipt({
  group,
  sumsFile,
  receiptOut,
  tag = process.env.RELEASE_TAG || process.env.GITHUB_REF_NAME || null,
  repoSlug = process.env.GITHUB_REPOSITORY || 'wowfun/hagency-kit',
  commitSha,
  promotionStatus = 'github_release_verified',
}) {
  const resolvedSha =
    commitSha ||
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  const version = resolveGroupVersion(group);
  const shaMap = parseSha256Sums(readFileSync(resolve(sumsFile), 'utf8'));
  const artifacts = [...shaMap.entries()].map(([name, sha256]) => ({ name, sha256 }));
  if (artifacts.length === 0) {
    throw new Error(`No artifacts listed in ${sumsFile}`);
  }
  const receipt = {
    repo: repoSlug,
    group,
    tag,
    commit_sha: resolvedSha,
    version,
    promotion_status: promotionStatus,
    artifacts,
    verified_at: new Date().toISOString(),
  };
  const outAbs = resolve(receiptOut);
  mkdirSync(dirname(outAbs), { recursive: true });
  writeFileSync(outAbs, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  return receipt;
}

const isDirectMain =
  typeof process.argv[1] === 'string' && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectMain) {
  const getArg = (flag) => {
    const idx = process.argv.indexOf(flag);
    return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : undefined;
  };
  const group = getArg('--group');
  const sumsFile = getArg('--sums');
  const receiptOut = getArg('--out');
  if (!group || !sumsFile || !receiptOut) {
    console.error('Usage: node scripts/write-release-receipt.mjs --group <plugins|hgc> --sums <SHA256SUMS.txt> --out <receipt.json>');
    process.exit(2);
  }
  writeReleaseReceipt({
    group,
    sumsFile,
    receiptOut,
    ...(getArg('--tag') ? { tag: getArg('--tag') } : {}),
    ...(getArg('--promotion-status') ? { promotionStatus: getArg('--promotion-status') } : {}),
  });
}

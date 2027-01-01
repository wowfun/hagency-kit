import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const connectorsRoot = resolve(scriptDir, '..');
const workspaceRoot = resolve(connectorsRoot, '../..');

function rewriteTarballPackageJson(tgzPath, transformManifest) {
  const tar = gunzipSync(readFileSync(tgzPath));
  const out = [];
  let offset = 0;
  let pendingPax = null;
  let replaced = false;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const nameRaw = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefixRaw = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const entryName = (prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw).replace(/^\.\//, '');
    const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const sizeText = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
    const dataStart = offset + 512;
    const paddedSize = Math.ceil(size / 512) * 512;
    const nextOffset = dataStart + paddedSize;

    if (typeFlag === 'x') {
      pendingPax = tar.subarray(offset, nextOffset);
      offset = nextOffset;
      continue;
    }

    if ((typeFlag === '0' || typeFlag === '') && entryName === 'package/package.json') {
      const manifest = JSON.parse(tar.subarray(dataStart, dataStart + size).toString('utf8'));
      const updatedJson = Buffer.from(JSON.stringify(transformManifest(manifest), null, 2) + '\n', 'utf8');
      const newHeader = Buffer.from(header);
      const octalSize = updatedJson.length.toString(8).padStart(11, '0') + '\0';
      newHeader.write(octalSize, 124, 12, 'ascii');
      newHeader.fill(0x20, 148, 156);
      let sum = 0;
      for (let i = 0; i < 512; i += 1) sum += newHeader[i];
      newHeader.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
      const paddedPayload = Buffer.alloc(Math.ceil(updatedJson.length / 512) * 512);
      updatedJson.copy(paddedPayload);
      out.push(newHeader, paddedPayload);
      pendingPax = null;
      replaced = true;
    } else {
      if (pendingPax) {
        out.push(pendingPax);
        pendingPax = null;
      }
      out.push(tar.subarray(offset, nextOffset));
    }
    offset = nextOffset;
  }

  if (!replaced) {
    throw new Error(`package/package.json was not found inside ${tgzPath}`);
  }
  out.push(Buffer.alloc(1024));
  writeFileSync(tgzPath, gzipSync(Buffer.concat(out)));
}

function packOne(pkgDir, packDir) {
  const before = new Set(readdirSync(packDir));
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const res = spawnSync(pnpmCmd, ['pack', '--pack-destination', packDir], {
    cwd: pkgDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`pnpm pack failed in ${pkgDir}:\n${res.stdout}\n${res.stderr}`);
  }
  const created = readdirSync(packDir).filter((name) => name.endsWith('.tgz') && !before.has(name));
  if (created.length !== 1) {
    throw new Error(`Expected 1 packed tarball from ${pkgDir}, found ${created.length}`);
  }
  return join(packDir, created[0]);
}

const [packDirArg, persistDirArg] = process.argv.slice(2);
if (!packDirArg || !persistDirArg) {
  console.error('Usage: node pack-local-tarballs.mjs <packDir> <persistDir>');
  process.exit(2);
}

const packDir = resolve(packDirArg);
const persistDir = resolve(persistDirArg);
mkdirSync(packDir, { recursive: true });
mkdirSync(persistDir, { recursive: true });

for (const existing of readdirSync(persistDir)) {
  if (/^hagency-(harness-core|driver-acp|connectors)-.*\.tgz$/.test(existing)) {
    rmSync(join(persistDir, existing), { force: true });
  }
}

const harnessCorePacked = packOne(join(workspaceRoot, 'packages/harness-core'), packDir);
const driverAcpPacked = packOne(join(workspaceRoot, 'packages/driver-acp'), packDir);
const connectorsPacked = packOne(connectorsRoot, packDir);

const harnessCorePersisted = join(persistDir, readdirSync(packDir).find((n) => n.startsWith('hagency-harness-core-')));
const driverAcpPersisted = join(persistDir, readdirSync(packDir).find((n) => n.startsWith('hagency-driver-acp-')));
const connectorsPersisted = join(persistDir, readdirSync(packDir).find((n) => n.startsWith('hagency-connectors-')));

copyFileSync(harnessCorePacked, harnessCorePersisted);
copyFileSync(driverAcpPacked, driverAcpPersisted);
copyFileSync(connectorsPacked, connectorsPersisted);

rewriteTarballPackageJson(driverAcpPersisted, (manifest) => ({
  ...manifest,
  dependencies: {
    ...manifest.dependencies,
    '@hagency/harness-core': `file:${harnessCorePersisted}`,
  },
}));

rewriteTarballPackageJson(connectorsPersisted, (manifest) => ({
  ...manifest,
  dependencies: {
    ...manifest.dependencies,
    '@hagency/harness-core': `file:${harnessCorePersisted}`,
    '@hagency/driver-acp': `file:${driverAcpPersisted}`,
  },
}));

process.stdout.write(connectorsPersisted);

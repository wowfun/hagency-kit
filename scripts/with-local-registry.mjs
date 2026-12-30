import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractPackageJsonFromTarball, repoRoot, runPnpmAsync } from './pack-packages.mjs';

const defaultRegistryCacheDir = join(tmpdir(), 'hagency-local-registry-cache');

function loadLocalTarballs(packagesDir) {
  const map = new Map();
  if (!existsSync(packagesDir)) {
    throw new Error(`Local packages directory does not exist: ${packagesDir}`);
  }
  for (const entry of readdirSync(packagesDir)) {
    if (!entry.endsWith('.tgz')) continue;
    const fullPath = join(packagesDir, entry);
    const bytes = readFileSync(fullPath);
    const manifest = extractPackageJsonFromTarball(bytes);
    const shasum = createHash('sha1').update(bytes).digest('hex');
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    map.set(manifest.name, {
      name: manifest.name,
      version: manifest.version,
      filename: entry,
      bytes,
      manifest,
      shasum,
      integrity,
    });
  }
  if (map.size === 0) {
    throw new Error(`No .tgz files found in ${packagesDir}`);
  }
  return map;
}

function cacheKeyToSafeFile(key) {
  return createHash('sha256').update(key).digest('hex');
}

function writeAtomicSync(targetPath, data) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, data);
  renameSync(tmpPath, targetPath);
}

function rewritePackumentTarballs(packument, baseOrigin) {
  if (!packument || typeof packument !== 'object' || !packument.versions) {
    return packument;
  }
  const cloned = structuredClone(packument);
  for (const verObj of Object.values(cloned.versions)) {
    if (verObj && typeof verObj === 'object' && verObj.dist && typeof verObj.dist.tarball === 'string') {
      const parsedUpstream = new URL(verObj.dist.tarball);
      verObj.dist.tarball = `${baseOrigin}${parsedUpstream.pathname}`;
    }
  }
  return cloned;
}

export async function startLocalRegistryServer(options) {
  const {
    packagesDir = join(repoRoot, '.local', 'package'),
    cacheDir = defaultRegistryCacheDir,
    upstreamOrigin = 'https://registry.npmjs.org',
  } = options ?? {};

  const localPackages = loadLocalTarballs(resolve(packagesDir));
  const metaCacheDir = join(resolve(cacheDir), 'meta');
  const tgzCacheDir = join(resolve(cacheDir), 'tarballs');
  mkdirSync(metaCacheDir, { recursive: true });
  mkdirSync(tgzCacheDir, { recursive: true });

  let upstreamOffline = false;
  let baseOrigin = '';

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', baseOrigin || 'http://127.0.0.1');

      if (url.pathname === '/-/ping') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }

      if (url.pathname.includes('/-/') && url.pathname.endsWith('.tgz')) {
        const sepIdx = url.pathname.indexOf('/-/');
        const pkgPart = decodeURIComponent(url.pathname.slice(1, sepIdx));
        const filePart = decodeURIComponent(url.pathname.slice(sepIdx + 3));
        const localTarHit = localPackages.get(pkgPart);
        if (localTarHit) {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(localTarHit.bytes.length),
          });
          res.end(localTarHit.bytes);
          return;
        }
        const upstreamUrl = `${upstreamOrigin.replace(/\/+$/, '')}/${pkgPart}/-/${filePart}`;
        const cacheFile = join(tgzCacheDir, `${cacheKeyToSafeFile(upstreamUrl)}.tgz`);
        if (existsSync(cacheFile)) {
          const bytes = readFileSync(cacheFile);
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(bytes.length),
          });
          res.end(bytes);
          return;
        }
        if (upstreamOffline) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: `OFFLINE_CACHE_MISS: ${upstreamUrl}` }));
          return;
        }
        const upstreamRes = await fetch(upstreamUrl);
        if (!upstreamRes.ok) {
          res.writeHead(upstreamRes.status);
          res.end(`Upstream tarball error ${upstreamRes.status}`);
          return;
        }
        const buf = Buffer.from(await upstreamRes.arrayBuffer());
        writeAtomicSync(cacheFile, buf);
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(buf.length),
        });
        res.end(buf);
        return;
      }

      // Package metadata request: `/@scope%2fname` or `/@scope/name` or `/name`
      const decodedPath = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
      if (!decodedPath || decodedPath.startsWith('-/')) {
        res.writeHead(404);
        res.end('{}');
        return;
      }

      // Check local @hagency/* packages first
      const localHit = localPackages.get(decodedPath);
      if (localHit) {
        const unscoped = localHit.name.includes('/')
          ? localHit.name.split('/')[1]
          : localHit.name;
        const tarballUrl = `${baseOrigin}/${localHit.name}/-/${unscoped}-${localHit.version}.tgz`;
        const versionManifest = {
          ...localHit.manifest,
          _id: `${localHit.name}@${localHit.version}`,
          dist: {
            shasum: localHit.shasum,
            integrity: localHit.integrity,
            tarball: tarballUrl,
          },
        };
        const syntheticTimestamp = '2026-01-01T00:00:00.000Z';
        const packument = {
          _id: localHit.name,
          name: localHit.name,
          'dist-tags': {
            latest: localHit.version,
            next: localHit.version,
          },
          time: {
            created: syntheticTimestamp,
            modified: syntheticTimestamp,
            [localHit.version]: syntheticTimestamp,
          },
          versions: {
            [localHit.version]: versionManifest,
          },
        };
        const body = Buffer.from(JSON.stringify(packument));
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': String(body.length),
        });
        res.end(body);
        return;
      }

      const metaFile = join(metaCacheDir, `${cacheKeyToSafeFile(decodedPath)}.json`);
      let rawPackument;
      if (existsSync(metaFile)) {
        rawPackument = JSON.parse(readFileSync(metaFile, 'utf8'));
      } else {
        if (upstreamOffline) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: `OFFLINE_META_MISS: ${decodedPath}` }));
          return;
        }
        const encodedPkg = decodedPath.startsWith('@')
          ? `@${encodeURIComponent(decodedPath.slice(1))}`
          : encodeURIComponent(decodedPath);
        const upstreamRes = await fetch(`${upstreamOrigin.replace(/\/+$/, '')}/${encodedPkg}`, {
          headers: {
            accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*',
          },
        });
        if (!upstreamRes.ok) {
          res.writeHead(upstreamRes.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: `Upstream ${upstreamRes.status} for ${decodedPath}` }));
          return;
        }
        rawPackument = await upstreamRes.json();
        writeAtomicSync(metaFile, Buffer.from(JSON.stringify(rawPackument)));
      }

      const rewritten = rewritePackumentTarballs(rawPackument, baseOrigin);
      const body = Buffer.from(JSON.stringify(rewritten));
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(body.length),
      });
      res.end(body);
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral local registry port');
  }
  baseOrigin = `http://127.0.0.1:${addr.port}`;

  return {
    registryUrl: baseOrigin,
    localPackages,
    setOfflineMode(offline) {
      upstreamOffline = Boolean(offline);
    },
    close() {
      return new Promise((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      });
    },
  };
}

function runCommandAsync(cmd, args, options) {
  return new Promise((resolveExit, rejectExit) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd ?? process.cwd(),
      env: options.env,
      stdio: 'inherit',
      windowsHide: true,
    });
    child.once('error', rejectExit);
    child.once('close', (code) => resolveExit(code ?? 1));
  });
}

async function warmupProjectAgainstRegistry(targetProjectDir, registryUrl, baseEnv) {
  const pkgJsonPath = join(targetProjectDir, 'package.json');
  if (!existsSync(pkgJsonPath)) return;
  const rawPkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  const prodDeps = rawPkg.dependencies ?? {};
  if (Object.keys(prodDeps).length === 0) return;

  const warmTmp = mkdtempSync(join(tmpdir(), 'hagency-reg-warmup-'));
  try {
    writeFileSync(
      join(warmTmp, 'package.json'),
      JSON.stringify({ name: 'registry-warmup-probe', private: true, dependencies: prodDeps }, null, 2),
      'utf8',
    );
    writeFileSync(join(warmTmp, 'pnpm-workspace.yaml'), 'strictDepBuilds: true\nallowBuilds: {}\n', 'utf8');
    const warmEnv = {
      ...baseEnv,
      npm_config_registry: registryUrl,
      pnpm_config_registry: registryUrl,
      pnpm_config_store_dir: join(warmTmp, 'store'),
      pnpm_config_cache_dir: join(warmTmp, 'cache'),
    };
    await runPnpmAsync(['install', '--no-lockfile', '--ignore-scripts'], warmTmp, warmEnv, 'inherit');
  } finally {
    rmSync(warmTmp, { recursive: true, force: true });
  }
}

function inferWarmupDirFromCommand(cmdArgs) {
  const joined = cmdArgs.join(' ');
  const cdMatch = /\bcd\s+([^\s&;]+)/.exec(joined);
  if (cdMatch?.[1] && existsSync(join(resolve(cdMatch[1]), 'package.json'))) {
    return resolve(cdMatch[1]);
  }
  return process.cwd();
}

const isDirectMain =
  typeof process.argv[1] === 'string' && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectMain) {
  const argv = process.argv.slice(2);
  const sepIdx = argv.indexOf('--');
  if (sepIdx < 0 || sepIdx + 1 >= argv.length) {
    console.error(
      'Usage: node scripts/with-local-registry.mjs [--packages-dir <dir>] [--cache-dir <dir>] [--warmup-dir <dir>] [--offline-after-warmup] -- <command...>',
    );
    process.exit(2);
  }

  const flags = argv.slice(0, sepIdx);
  const cmd = argv[sepIdx + 1];
  const cmdArgs = argv.slice(sepIdx + 2);

  const readFlag = (name, fallback) => {
    const i = flags.indexOf(name);
    return i >= 0 && flags[i + 1] ? resolve(flags[i + 1]) : fallback;
  };

  const packagesDir = readFlag('--packages-dir', join(repoRoot, '.local', 'package'));
  const cacheDir = readFlag('--cache-dir', defaultRegistryCacheDir);
  const offlineAfterWarmup = flags.includes('--offline-after-warmup');
  const warmupDir = readFlag('--warmup-dir', inferWarmupDirFromCommand([cmd, ...cmdArgs]));

  const srv = await startLocalRegistryServer({ packagesDir, cacheDir });
  console.log(`[local-registry] Serving ${srv.localPackages.size} @hagency/* tarballs at ${srv.registryUrl}`);

  try {
    const childEnv = {
      ...process.env,
      npm_config_registry: srv.registryUrl,
      pnpm_config_registry: srv.registryUrl,
      NPM_CONFIG_REGISTRY: srv.registryUrl,
    };

    if (offlineAfterWarmup) {
      console.log(`[local-registry] Warming up upstream metadata & tarball cache from ${warmupDir} ...`);
      await warmupProjectAgainstRegistry(warmupDir, srv.registryUrl, childEnv);
      srv.setOfflineMode(true);
      console.log('[local-registry] Upstream network DISABLED (100% air-gapped local registry mode active).');
    }

    const exitCode = await runCommandAsync(cmd, cmdArgs, { env: childEnv });
    process.exitCode = exitCode;
  } finally {
    await srv.close();
  }
}

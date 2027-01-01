import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(__dirname, '..');

function loadPublicPackagesFromTsconfig() {
  const tsconfigPublic = JSON.parse(
    readFileSync(join(repoRoot, 'tsconfig.public.json'), 'utf8'),
  );
  const refs = Array.isArray(tsconfigPublic.references) ? tsconfigPublic.references : [];
  return refs.map((ref) => {
    const dir = String(ref.path).replace(/^\.\//, '').replace(/\\/g, '/');
    const pkgJson = JSON.parse(readFileSync(join(repoRoot, dir, 'package.json'), 'utf8'));
    return { name: String(pkgJson.name), dir, entryRel: 'dist/index.js' };
  });
}

export const PUBLIC_PACKAGES = loadPublicPackagesFromTsconfig();
export const CONNECTORS_PACKAGES = [
  { name: '@hagency/connectors', dir: 'tools/hagency-connectors', entryRel: 'dist/src/cli.js' },
];

export function resolvePackageGroup(group = 'sdk') {
  if (group === 'sdk') return { group: 'sdk', lockstep: true, packages: PUBLIC_PACKAGES };
  if (group === 'connectors') {
    return { group: 'connectors', lockstep: false, packages: CONNECTORS_PACKAGES };
  }
  if (group === 'all') {
    return {
      group: 'all',
      lockstep: false,
      packages: [...PUBLIC_PACKAGES, ...CONNECTORS_PACKAGES],
    };
  }
  throw new Error(`Unknown package group "${group}" (expected sdk, connectors, or all)`);
}

export function resolvePnpmInvocation(args) {
  const execPath = process.env.npm_execpath;
  if (execPath && basename(execPath).startsWith('pnpm')) {
    return /\.[cm]?js$/i.test(execPath)
      ? { cmd: process.execPath, argv: [execPath, ...args], useShell: false }
      : {
          cmd: execPath,
          argv: args,
          useShell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(execPath),
        };
  }
  const cmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  return { cmd, argv: args, useShell: process.platform === 'win32' };
}

export function runPnpm(args, cwd, env = process.env) {
  const { cmd, argv, useShell } = resolvePnpmInvocation(args);
  const res = spawnSync(cmd, argv, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    shell: useShell,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`pnpm ${args.join(' ')} failed in ${cwd}:\n${res.stdout}\n${res.stderr}`);
  }
  return res.stdout;
}

export function runPnpmAsync(args, cwd, env = process.env, stdio = 'pipe') {
  const { cmd, argv, useShell } = resolvePnpmInvocation(args);
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(cmd, argv, {
      cwd,
      env,
      stdio: stdio === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: useShell,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.once('error', rejectRun);
    child.once('close', (code) => {
      if (code !== 0) {
        rejectRun(
          new Error(
            `pnpm ${args.join(' ')} failed (${code}) in ${cwd}${
              stdio === 'inherit' ? '' : `:\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`
            }`,
          ),
        );
      } else {
        resolveRun({ stdout, stderr });
      }
    });
  });
}

export function extractPackageJsonFromTarball(tgzBytes) {
  const tar = gunzipSync(tgzBytes);
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const rawPrefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const fullName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const sizeOctal = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = Number.parseInt(sizeOctal || '0', 8) || 0;
    const bodyStart = offset + 512;
    const bodyEnd = bodyStart + size;
    if (fullName === 'package/package.json' || fullName === './package/package.json') {
      return JSON.parse(tar.subarray(bodyStart, bodyEnd).toString('utf8'));
    }
    offset = bodyStart + Math.ceil(size / 512) * 512;
  }
  throw new Error('Tarball does not contain package/package.json');
}

export function parseSha256Sums(sumsText) {
  return new Map(
    String(sumsText)
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [hash, file] = line.trim().split(/\s+/, 2);
        return [file, hash];
      }),
  );
}

export function packPackageGroup(
  groupName = 'sdk',
  outDir = join(repoRoot, '.local', 'package'),
) {
  const { group, lockstep, packages } = resolvePackageGroup(groupName);
  const absOut = resolve(outDir);
  rmSync(absOut, { recursive: true, force: true });
  mkdirSync(absOut, { recursive: true });

  const sdkNames = new Set(PUBLIC_PACKAGES.map((p) => p.name));
  let expectedVersion;
  let expectedSdkVersion;
  const entries = [];

  for (const pkg of packages) {
    const pkgDir = join(repoRoot, pkg.dir);
    const pkgJson = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    if (pkgJson.name !== pkg.name) {
      throw new Error(`Expected package name ${pkg.name} in ${pkg.dir}, got ${pkgJson.name}`);
    }
    if (!expectedVersion) {
      expectedVersion = pkgJson.version;
    } else if (lockstep && pkgJson.version !== expectedVersion) {
      throw new Error(
        `Lockstep version mismatch: ${pkg.name}@${pkgJson.version} !== ${expectedVersion}`,
      );
    }
    if (sdkNames.has(pkg.name)) {
      if (!expectedSdkVersion) {
        expectedSdkVersion = pkgJson.version;
      } else if (pkgJson.version !== expectedSdkVersion) {
        throw new Error(
          `SDK lockstep version mismatch: ${pkg.name}@${pkgJson.version} !== ${expectedSdkVersion}`,
        );
      }
    }

    const distEntry = join(pkgDir, pkg.entryRel ?? 'dist/index.js');
    if (!existsSync(distEntry)) {
      throw new Error(
        `Missing compiled ${pkg.entryRel ?? 'dist/index.js'} for ${pkg.name}. Build the package group first.`,
      );
    }

    runPnpm(['pack', '--pack-destination', absOut], pkgDir);
    const slug = pkg.name.replace(/^@/, '').replace('/', '-');
    const filename = `${slug}-${pkgJson.version}.tgz`;
    const tarballPath = join(absOut, filename);
    if (!existsSync(tarballPath)) {
      throw new Error(`Expected packed tarball at ${tarballPath}`);
    }
    const bytes = readFileSync(tarballPath);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

    entries.push({
      name: pkg.name,
      version: pkgJson.version,
      dir: pkg.dir,
      filename,
      sha256,
      integrity,
      byteLength: bytes.length,
    });
  }

  const shaSumsLines = entries.map((e) => `${e.sha256}  ${e.filename}`).join('\n') + '\n';
  writeFileSync(join(absOut, 'SHA256SUMS.txt'), shaSumsLines, 'utf8');
  writeFileSync(
    join(absOut, 'manifest.json'),
    JSON.stringify({ group, version: expectedVersion, packages: entries }, null, 2) + '\n',
    'utf8',
  );

  return { group, outDir: absOut, version: expectedVersion, packages: entries };
}

export function packPublicPackages(outDir = join(repoRoot, '.local', 'package')) {
  return packPackageGroup('sdk', outDir);
}

const isDirectMain =
  typeof process.argv[1] === 'string' && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectMain) {
  const groupIdx = process.argv.indexOf('--group');
  const group =
    groupIdx >= 0 && process.argv[groupIdx + 1] ? process.argv[groupIdx + 1] : 'sdk';
  const outIdx = process.argv.indexOf('--out-dir');
  const outDir =
    outIdx >= 0 && process.argv[outIdx + 1]
      ? resolve(process.argv[outIdx + 1])
      : join(repoRoot, '.local', group === 'sdk' ? 'package' : `package-${group}`);
  const result = packPackageGroup(group, outDir);
  for (const p of result.packages) {
    console.log(
      `[pack:${result.group}] ${p.name}@${p.version} -> ${p.filename} (${p.byteLength} B, sha256=${p.sha256.slice(0, 16)}...)`,
    );
  }
}

import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(__dirname, '..');
const defaultPluginsRoot = join(workspaceRoot, 'plugins');
const sharedEntrypointsDir = join(__dirname, 'plugin-entrypoints');

const dependencyWorkspacePackages = new Map([
  ['@hagency/subagent-core', 'core'],
  ['@hagency/subagent-driver-acp', 'driver-acp'],
  ['@hagency/subagent-driver-codex', 'driver-codex'],
]);
const allInternalNames = new Set([
  ...dependencyWorkspacePackages.keys(),
  '@hagency/subagent-host-mcp',
]);
const allPlugins = ['agy-extra-harness'];

function isCompileTimeArtifact(fileName) {
  return (
    fileName.endsWith('.ts') ||
    fileName.endsWith('.cts') ||
    fileName.endsWith('.mts') ||
    fileName.endsWith('.map')
  );
}

/**
 * Physical directory identity check (`P1 #2`): prevents Windows case-differing spellings
 * (`D:\projects\...` vs `D:\Projects\...`), symlinks, or directory junctions pointing at
 * `defaultPluginsRoot` from being treated as an external output directory and deleting
 * the source plugin templates!
 */
export function isSamePhysicalDirectory(dirA, dirB) {
  const absA = resolve(dirA);
  const absB = resolve(dirB);
  if (absA === absB) return true;
  if (process.platform === 'win32' && absA.toLowerCase() === absB.toLowerCase()) {
    return true;
  }
  if (!existsSync(absA) || !existsSync(absB)) {
    return false;
  }
  try {
    const realA = realpathSync.native(absA);
    const realB = realpathSync.native(absB);
    if (
      realA === realB ||
      (process.platform === 'win32' && realA.toLowerCase() === realB.toLowerCase())
    ) {
      return true;
    }
  } catch {}
  try {
    const stA = statSync(absA, { bigint: true });
    const stB = statSync(absB, { bigint: true });
    if (stA.ino !== 0n && stA.dev === stB.dev && stA.ino === stB.ino) {
      return true;
    }
  } catch {}
  return false;
}

function collectCleanRelativeCopyPlan(
  srcDir,
  relDestDir,
  plan,
  skipNodeModules = true,
  isExternalPkgRoot = false,
) {
  plan.dirs.add(relDestDir);
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (
      (skipNodeModules && entry.name === 'node_modules') ||
      entry.name === '.bin' ||
      (isExternalPkgRoot && entry.name === 'src') ||
      isCompileTimeArtifact(entry.name)
    ) {
      continue;
    }
    const srcPath = join(srcDir, entry.name);
    const relDestPath = relDestDir ? join(relDestDir, entry.name) : entry.name;

    if (entry.isDirectory()) {
      collectCleanRelativeCopyPlan(srcPath, relDestPath, plan, skipNodeModules, false);
    } else if (entry.isFile()) {
      plan.copyFiles.push([srcPath, relDestPath]);
    } else if (entry.isSymbolicLink()) {
      const realSrc = realpathSync(srcPath);
      const st = statSync(realSrc);
      if (st.isDirectory()) {
        collectCleanRelativeCopyPlan(realSrc, relDestPath, plan, skipNodeModules, false);
      } else if (st.isFile()) {
        plan.copyFiles.push([realSrc, relDestPath]);
      }
    }
  }
}

function findPackageRootUpwards(startPath, depName) {
  let cursor = statSync(startPath).isDirectory() ? startPath : dirname(startPath);
  while (true) {
    const candidatePkgJson = join(cursor, 'package.json');
    if (existsSync(candidatePkgJson)) {
      try {
        const parsed = JSON.parse(readFileSync(candidatePkgJson, 'utf8'));
        if (parsed.name === depName) return cursor;
      } catch {}
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      throw new Error(`Unable to locate package root for "${depName}" from ${startPath}`);
    }
    cursor = parent;
  }
}

function resolveInstalledPackageDir(fromPkgJsonPath, depName) {
  let searchDir = dirname(fromPkgJsonPath);
  while (true) {
    const nmCandidate = join(searchDir, 'node_modules', ...depName.split('/'), 'package.json');
    if (existsSync(nmCandidate)) {
      const realPkgJson = realpathSync(nmCandidate);
      const parsed = JSON.parse(readFileSync(realPkgJson, 'utf8'));
      if (parsed.name === depName) {
        return dirname(realPkgJson);
      }
    }
    if (searchDir === workspaceRoot) break;
    const parent = dirname(searchDir);
    if (parent === searchDir) break;
    searchDir = parent;
  }

  const req = createRequire(fromPkgJsonPath);
  try {
    const resolvedPkg = realpathSync(req.resolve(`${depName}/package.json`));
    return findPackageRootUpwards(resolvedPkg, depName);
  } catch {
    const entry = realpathSync(req.resolve(depName));
    return findPackageRootUpwards(entry, depName);
  }
}

function sanitizeManifestForRuntime(rawManifest) {
  const manifest = structuredClone(rawManifest);
  delete manifest.devDependencies;
  delete manifest.scripts;
  if (manifest.dependencies) {
    for (const [dep, ver] of Object.entries(manifest.dependencies)) {
      if (typeof ver === 'string' && ver.startsWith('workspace:')) {
        manifest.dependencies[dep] = '0.1.0';
      }
    }
  }
  return manifest;
}

/**
 * Builds the complete locked dependency & compiled `dist/` copy plan ONCE in memory (`P3 #30`)
 * without writing or walking an intermediate `/tmp` tree.
 */
export function buildRuntimePlan() {
  const plan = {
    dirs: new Set(['']),
    writeFiles: [], // Array<[relPath, content]>
    copyFiles: [], // Array<[absSrc, relPath]>
  };

  const hostMcpRoot = join(workspaceRoot, 'packages', 'host-mcp');
  const hostMcpManifest = sanitizeManifestForRuntime(
    JSON.parse(readFileSync(join(hostMcpRoot, 'package.json'), 'utf8')),
  );
  plan.writeFiles.push(['package.json', JSON.stringify(hostMcpManifest, null, 2)]);
  collectCleanRelativeCopyPlan(join(hostMcpRoot, 'dist'), 'dist', plan);

  const hoistedRealDirs = new Map();
  const visitedEdges = new Set();
  const populatedRelDirs = new Set();

  function visitDepsOf(pkgJsonPath, parentRelDir) {
    const manifest = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    const depNames = new Set(Object.keys(manifest.dependencies ?? {}));
    const peerMeta = manifest.peerDependenciesMeta ?? {};
    for (const peerName of Object.keys(manifest.peerDependencies ?? {})) {
      if (depNames.has(peerName)) continue;
      try {
        resolveInstalledPackageDir(pkgJsonPath, peerName);
        depNames.add(peerName);
      } catch (err) {
        if (!peerMeta[peerName]?.optional) throw err;
      }
    }

    for (const depName of depNames) {
      if (allInternalNames.has(depName)) continue;

      const realPkgDir = resolveInstalledPackageDir(pkgJsonPath, depName);
      const depPkgJsonPath = join(realPkgDir, 'package.json');

      let relPkgDir;
      const existingHoistedDir = hoistedRealDirs.get(depName);
      if (existingHoistedDir === undefined) {
        hoistedRealDirs.set(depName, realPkgDir);
        relPkgDir = join('node_modules', ...depName.split('/'));
      } else if (existingHoistedDir === realPkgDir) {
        relPkgDir = join('node_modules', ...depName.split('/'));
      } else {
        relPkgDir = parentRelDir
          ? join(parentRelDir, 'node_modules', ...depName.split('/'))
          : join('node_modules', ...depName.split('/'));
      }

      const edgeKey = `${realPkgDir}::${relPkgDir}`;
      if (visitedEdges.has(edgeKey)) continue;
      visitedEdges.add(edgeKey);

      if (!populatedRelDirs.has(relPkgDir)) {
        populatedRelDirs.add(relPkgDir);
        collectCleanRelativeCopyPlan(realPkgDir, relPkgDir, plan, true, true);
      }
      visitDepsOf(depPkgJsonPath, relPkgDir);
    }
  }

  const rootManifests = [
    join(hostMcpRoot, 'package.json'),
    ...[...dependencyWorkspacePackages.values()].map((dir) =>
      join(workspaceRoot, 'packages', dir, 'package.json'),
    ),
  ];
  for (const rootPkgJson of rootManifests) {
    visitDepsOf(rootPkgJson, '');
  }

  for (const [pkgName, dir] of dependencyWorkspacePackages.entries()) {
    const pkgRoot = join(workspaceRoot, 'packages', dir);
    const relPkgDir = join('node_modules', ...pkgName.split('/'));
    plan.dirs.add(relPkgDir);

    const manifest = sanitizeManifestForRuntime(
      JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')),
    );
    plan.writeFiles.push([
      join(relPkgDir, 'package.json'),
      JSON.stringify(manifest, null, 2),
    ]);
    collectCleanRelativeCopyPlan(join(pkgRoot, 'dist'), join(relPkgDir, 'dist'), plan);
  }

  return plan;
}

async function materializeRuntimePlan(plan, destRuntimeRoot, concurrency = 64) {
  const sortedDirs = [...plan.dirs].sort((a, b) => a.length - b.length);
  for (const relDir of sortedDirs) {
    await mkdir(relDir ? join(destRuntimeRoot, relDir) : destRuntimeRoot, { recursive: true });
  }
  await Promise.all(
    plan.writeFiles.map(([relPath, content]) =>
      writeFile(join(destRuntimeRoot, relPath), content, 'utf8'),
    ),
  );

  let idx = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, Math.max(1, plan.copyFiles.length)) },
    async () => {
      while (true) {
        const current = idx++;
        if (current >= plan.copyFiles.length) break;
        const [absSrc, relDest] = plan.copyFiles[current];
        await copyFile(absSrc, join(destRuntimeRoot, relDest));
      }
    },
  );
  await Promise.all(workers);
}

function syncLaunchersIntoScriptsDir(scriptsDir) {
  mkdirSync(scriptsDir, { recursive: true });
  const canonicalLaunchers = new Set(readdirSync(sharedEntrypointsDir));
  const isStaleLauncherFile = (name) =>
    /\.(mjs|sh|cmd|bat)$/i.test(name) ||
    name === 'agx' ||
    name === 'side-extra' ||
    name === 'side-external';
  for (const existing of readdirSync(scriptsDir)) {
    if (
      existing !== 'runtime' &&
      !existing.startsWith('.runtime-') &&
      !canonicalLaunchers.has(existing) &&
      isStaleLauncherFile(existing)
    ) {
      rmSync(join(scriptsDir, existing), { force: true });
    }
  }
  for (const launcher of canonicalLaunchers) {
    cpSync(join(sharedEntrypointsDir, launcher), join(scriptsDir, launcher));
  }
  if (process.platform !== 'win32') {
    for (const entry of canonicalLaunchers) {
      if (!entry.endsWith('.cmd')) {
        chmodSync(join(scriptsDir, entry), 0o755);
      }
    }
  }
}

/**
 * Atomically swaps `stagingDir -> publishedDir` using a sibling `backupDir` (`P2 #26`):
 * - Never touches `publishedDir` until `stagingDir` is 100% populated.
 * - If swapping `stagingDir -> publishedDir` fails, restores `backupDir -> publishedDir`.
 * - If restore ALSO fails, preserves `backupDir` on disk instead of deleting the last good copy!
 */
export function swapDirectoryNonDestructive(stagingDir, publishedDir, backupDir, renameFn = renameSync) {
  const hadExisting = existsSync(publishedDir);
  if (hadExisting) {
    rmSync(backupDir, { recursive: true, force: true });
    renameFn(publishedDir, backupDir);
  }
  let swapSucceeded = false;
  try {
    renameFn(stagingDir, publishedDir);
    swapSucceeded = true;
  } catch (swapErr) {
    if (hadExisting && existsSync(backupDir) && !existsSync(publishedDir)) {
      try {
        renameFn(backupDir, publishedDir);
      } catch (restoreErr) {
        rmSync(stagingDir, { recursive: true, force: true });
        throw new Error(
          `Failed to publish ${publishedDir} (${swapErr instanceof Error ? swapErr.message : String(swapErr)}) and failed to restore previous bundle (${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}); recoverable previous bundle preserved at ${backupDir}.`,
        );
      }
    }
    rmSync(stagingDir, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
    throw swapErr;
  }
  if (swapSucceeded && hadExisting) {
    rmSync(backupDir, { recursive: true, force: true });
  }
}

export async function runStageAgyPlugins(argv = process.argv.slice(2)) {
  const outDirFlagIdx = argv.indexOf('--out-dir');
  const outPluginsRoot =
    outDirFlagIdx >= 0 && argv[outDirFlagIdx + 1]
      ? resolve(argv[outDirFlagIdx + 1])
      : defaultPluginsRoot;

  const onlyFlagIdx = argv.indexOf('--only');
  const onlyPlugin = onlyFlagIdx >= 0 ? argv[onlyFlagIdx + 1] : undefined;
  if (onlyFlagIdx >= 0 && !onlyPlugin) {
    throw new Error('Missing plugin name after --only');
  }

  const plugins = onlyPlugin ? allPlugins.filter((p) => p === onlyPlugin) : allPlugins;
  if (plugins.length === 0) {
    throw new Error(
      `Unknown plugin name for --only: "${onlyPlugin}". Expected one of: ${allPlugins.join(', ')}`,
    );
  }

  mkdirSync(outPluginsRoot, { recursive: true });
  const inPlace = isSamePhysicalDirectory(outPluginsRoot, defaultPluginsRoot);
  const runtimePlan = buildRuntimePlan();

  for (const pluginName of plugins) {
    const srcPluginDir = join(defaultPluginsRoot, pluginName);
    const destPluginDir = join(outPluginsRoot, pluginName);
    const token = `${process.pid}-${Date.now()}`;

    if (inPlace) {
      const scriptsDir = join(srcPluginDir, 'scripts');
      const targetRuntimeDir = join(scriptsDir, 'runtime');
      const stagingRuntimeDir = join(scriptsDir, `.runtime-staging-${token}`);
      const backupRuntimeDir = join(scriptsDir, `.runtime-prev-${token}`);

      mkdirSync(scriptsDir, { recursive: true });
      rmSync(stagingRuntimeDir, { recursive: true, force: true });
      try {
        await materializeRuntimePlan(runtimePlan, stagingRuntimeDir);
        syncLaunchersIntoScriptsDir(scriptsDir);
        swapDirectoryNonDestructive(stagingRuntimeDir, targetRuntimeDir, backupRuntimeDir);
      } catch (err) {
        rmSync(stagingRuntimeDir, { recursive: true, force: true });
        throw err;
      }
    } else {
      // External `--out-dir`: build the ENTIRE replacement plugin inside `stagingPluginDir`
      // BEFORE touching any existing `destPluginDir`!
      if (isSamePhysicalDirectory(srcPluginDir, destPluginDir)) {
        throw new Error(
          `Refusing external plugin staging onto identical physical directory: ${destPluginDir}`,
        );
      }
      const stagingPluginDir = join(outPluginsRoot, `.${pluginName}-staging-${token}`);
      const backupPluginDir = join(outPluginsRoot, `.${pluginName}-prev-${token}`);
      rmSync(stagingPluginDir, { recursive: true, force: true });

      try {
        mkdirSync(stagingPluginDir, { recursive: true });
        for (const entry of readdirSync(srcPluginDir, { withFileTypes: true })) {
          if (entry.name === 'scripts') continue;
          cpSync(join(srcPluginDir, entry.name), join(stagingPluginDir, entry.name), {
            recursive: true,
          });
        }
        const stagingScriptsDir = join(stagingPluginDir, 'scripts');
        syncLaunchersIntoScriptsDir(stagingScriptsDir);
        await materializeRuntimePlan(runtimePlan, join(stagingScriptsDir, 'runtime'));
        swapDirectoryNonDestructive(stagingPluginDir, destPluginDir, backupPluginDir);
      } catch (err) {
        rmSync(stagingPluginDir, { recursive: true, force: true });
        throw err;
      }
    }

    console.log(
      `[stage-agy] Atomically staged locked tsc runtime into ${join(destPluginDir, 'scripts', 'runtime')}`,
    );
  }
}

const isDirectMain =
  typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  isSamePhysicalDirectory(dirname(resolve(process.argv[1])), __dirname) &&
  resolve(process.argv[1]).endsWith('stage-agy-plugins.mjs');

if (isDirectMain) {
  await runStageAgyPlugins();
}

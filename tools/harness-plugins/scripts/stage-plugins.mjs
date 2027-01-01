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

import { harnessPluginsRoot, repoRoot, selectPlugins } from './plugins.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultPluginsRoot = join(harnessPluginsRoot, 'plugins');
const sharedEntrypointsDir = join(__dirname, 'plugin-entrypoints');

const workspacePackages = new Map([
  ['@hagency/harness-core', 'harness-core'],
  ['@hagency/driver-acp', 'driver-acp'],
  ['@hagency/driver-codex', 'driver-codex'],
  ['@hagency/extra-core', 'extra-core'],
  ['@hagency/extra-host-mcp', 'host-mcp'],
  ['@hagency/extra-host-dsh', 'host-dsh'],
]);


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
    if (searchDir === repoRoot) break;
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
        const internalDir = workspacePackages.get(dep);
        if (!internalDir) {
          throw new Error(`Unmapped workspace dependency "${dep}" while staging runtime manifest`);
        }
        const depPkg = JSON.parse(
          readFileSync(join(repoRoot, 'packages', internalDir, 'package.json'), 'utf8'),
        );
        manifest.dependencies[dep] = depPkg.version;
      }
    }
  }
  return manifest;
}

/**
 * Builds the complete locked dependency & compiled `dist/` copy plan ONCE in memory (`P3 #30`)
 * without writing or walking an intermediate `/tmp` tree.
 */
export function buildRuntimePlan(rootPackageName = '@hagency/extra-host-mcp') {
  const plan = {
    dirs: new Set(['']),
    writeFiles: [], // Array<[relPath, content]>
    copyFiles: [], // Array<[absSrc, relPath]>
  };

  const rootWorkspaceDir = workspacePackages.get(rootPackageName);
  if (!rootWorkspaceDir) {
    throw new Error(`Unknown runtime root package "${rootPackageName}".`);
  }
  const rootPackageDir = join(repoRoot, 'packages', rootWorkspaceDir);
  const rootManifest = sanitizeManifestForRuntime(
    JSON.parse(readFileSync(join(rootPackageDir, 'package.json'), 'utf8')),
  );
  plan.writeFiles.push(['package.json', JSON.stringify(rootManifest, null, 2)]);
  collectCleanRelativeCopyPlan(join(rootPackageDir, 'dist'), 'dist', plan);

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
      if (depName === rootPackageName) continue;

      const internalWorkspaceDir = workspacePackages.get(depName);
      if (internalWorkspaceDir) {
        const internalDir = join(repoRoot, 'packages', internalWorkspaceDir);
        const internalPkgJsonPath = join(internalDir, 'package.json');
        const relPkgDir = join('node_modules', ...depName.split('/'));
        const edgeKey = `${internalDir}::${relPkgDir}`;
        if (visitedEdges.has(edgeKey)) continue;
        visitedEdges.add(edgeKey);
        if (!populatedRelDirs.has(relPkgDir)) {
          populatedRelDirs.add(relPkgDir);
          plan.dirs.add(relPkgDir);
          const manifest = sanitizeManifestForRuntime(
            JSON.parse(readFileSync(internalPkgJsonPath, 'utf8')),
          );
          plan.writeFiles.push([join(relPkgDir, 'package.json'), JSON.stringify(manifest, null, 2)]);
          collectCleanRelativeCopyPlan(join(internalDir, 'dist'), join(relPkgDir, 'dist'), plan);
        }
        visitDepsOf(internalPkgJsonPath, relPkgDir);
        continue;
      }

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

  visitDepsOf(join(rootPackageDir, 'package.json'), '');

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

async function stageScripts(scriptsDir, runtimePlan, plugin) {
  mkdirSync(scriptsDir, { recursive: true });
  if (plugin.kind === 'dsh') {
    writeFileSync(
      join(scriptsDir, 'host.mjs'),
      "export { apply, inject, name } from './runtime/dist/index.js';\nexport const host = 'dsh';\n",
    );
    const clientSource = join(repoRoot, plugin.clientBundle);
    if (!existsSync(clientSource)) {
      throw new Error(
        `Missing DSH client bundle at ${clientSource}. Run "pnpm run build:dsh-client" before staging.`,
      );
    }
    cpSync(clientSource, join(scriptsDir, 'client.js'));
    cpSync(join(sharedEntrypointsDir, 'side-entry.mjs'), join(scriptsDir, 'side-entry.mjs'));
    if (process.platform !== 'win32') {
      chmodSync(join(scriptsDir, 'side-entry.mjs'), 0o755);
    }
    await materializeRuntimePlan(runtimePlan, join(scriptsDir, 'runtime'));
    return;
  }
  writeFileSync(join(scriptsDir, 'host.mjs'), `export const host = ${JSON.stringify(plugin.host)};\n`);
  for (const entry of readdirSync(sharedEntrypointsDir)) {
    cpSync(join(sharedEntrypointsDir, entry), join(scriptsDir, entry));
    if (process.platform !== 'win32' && !entry.endsWith('.cmd') && !entry.endsWith('.md')) {
      chmodSync(join(scriptsDir, entry), 0o755);
    }
  }
  await materializeRuntimePlan(runtimePlan, join(scriptsDir, 'runtime'));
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

export async function runStagePlugins(argv = process.argv.slice(2)) {
  const outDirFlagIdx = argv.indexOf('--out-dir');
  const outPluginsRoot =
    outDirFlagIdx >= 0 && argv[outDirFlagIdx + 1]
      ? resolve(argv[outDirFlagIdx + 1])
      : defaultPluginsRoot;

  const plugins = selectPlugins(argv);
  if (argv.includes('--clean')) {
    for (const { name } of plugins) {
      rmSync(join(outPluginsRoot, name, 'scripts'), { recursive: true, force: true });
    }
    return;
  }

  mkdirSync(outPluginsRoot, { recursive: true });
  const inPlace = isSamePhysicalDirectory(outPluginsRoot, defaultPluginsRoot);
  const runtimePlans = new Map();

  for (const plugin of plugins) {
    const { name: pluginName } = plugin;
    const srcPluginDir = join(defaultPluginsRoot, pluginName);
    const destPluginDir = join(outPluginsRoot, pluginName);
    const token = `${process.pid}-${Date.now()}`;
    const rootPackageName = plugin.rootPackage;
    if (!runtimePlans.has(rootPackageName)) {
      runtimePlans.set(rootPackageName, buildRuntimePlan(rootPackageName));
    }
    const runtimePlan = runtimePlans.get(rootPackageName);

    if (inPlace) {
      const scriptsDir = join(srcPluginDir, 'scripts');
      const pending = join(srcPluginDir, `.scripts-staging-${token}`);
      const previous = join(srcPluginDir, `.scripts-prev-${token}`);
      try {
        await stageScripts(pending, runtimePlan, plugin);
        swapDirectoryNonDestructive(pending, scriptsDir, previous);
      } finally {
        rmSync(pending, { recursive: true, force: true });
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
          if (entry.name === 'scripts' || entry.name.startsWith('.scripts-')) continue;
          cpSync(join(srcPluginDir, entry.name), join(stagingPluginDir, entry.name), {
            recursive: true,
          });
        }
        const stagingScriptsDir = join(stagingPluginDir, 'scripts');
        await stageScripts(stagingScriptsDir, runtimePlan, plugin);
        swapDirectoryNonDestructive(stagingPluginDir, destPluginDir, backupPluginDir);
      } catch (err) {
        rmSync(stagingPluginDir, { recursive: true, force: true });
        throw err;
      }
    }

    console.log(
      `[stage] Atomically staged locked tsc runtime into ${join(destPluginDir, 'scripts', 'runtime')}`,
    );
  }
}

const isDirectMain =
  typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  isSamePhysicalDirectory(dirname(resolve(process.argv[1])), __dirname) &&
  resolve(process.argv[1]).endsWith('stage-plugins.mjs');

if (isDirectMain) {
  await runStagePlugins();
}

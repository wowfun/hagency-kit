import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { PUBLIC_PACKAGES, repoRoot, runPnpmAsync } from './pack-packages.mjs';
import { startLocalRegistryServer } from './with-local-registry.mjs';

const packagesOutDir = join(repoRoot, '.local', 'package');

function runChecked(program, args, cwd, env = process.env) {
  const res = spawnSync(program, args, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(program),
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `Command failed (${res.status}): ${program} ${args.join(' ')}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    );
  }
  return res;
}

function listFilesRecursive(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  const walk = (cur) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

function unpackTarballToDir(tarballPath, destDir) {
  mkdirSync(destDir, { recursive: true });
  runChecked('tar', ['-xzf', tarballPath, '-C', destDir], destDir);
  return join(destDir, 'package');
}

function verifyTarballChecksumsAndManifests(unpackedBaseDir) {
  const manifestFile = join(packagesOutDir, 'manifest.json');
  const shaFile = join(packagesOutDir, 'SHA256SUMS.txt');
  if (!existsSync(manifestFile) || !existsSync(shaFile)) {
    throw new Error('Missing .local/package/manifest.json or SHA256SUMS.txt; run pack:packages first.');
  }
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  const shaText = readFileSync(shaFile, 'utf8');
  const unpackedDirs = new Map();

  for (const pkg of manifest.packages) {
    const tgzPath = join(packagesOutDir, pkg.filename);
    const actualSha = createHash('sha256').update(readFileSync(tgzPath)).digest('hex');
    if (actualSha !== pkg.sha256 || !shaText.includes(`${actualSha}  ${pkg.filename}`)) {
      throw new Error(`SHA-256 mismatch on ${pkg.filename}`);
    }

    const unpackedPkgDir = unpackTarballToDir(tgzPath, join(unpackedBaseDir, pkg.filename.replace(/\.tgz$/, '')));
    unpackedDirs.set(pkg.name, { meta: pkg, dir: unpackedPkgDir });

    const pkgJsonText = readFileSync(join(unpackedPkgDir, 'package.json'), 'utf8');
    if (pkgJsonText.includes('workspace:')) {
      throw new Error(`${pkg.name} packed package.json still contains unresolved "workspace:" protocol`);
    }
    const pkgJson = JSON.parse(pkgJsonText);

    // Zero lifecycle/install scripts in published tarballs
    for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
      if (pkgJson.scripts?.[hook]) {
        throw new Error(`${pkg.name} must not contain lifecycle script "${hook}"`);
      }
    }

    // Strict dependency closure rules
    const deps = pkgJson.dependencies ?? {};
    const depKeys = Object.keys(deps).sort();
    if (pkg.name === '@hagency/harness-core') {
      if (depKeys.length !== 0) {
        throw new Error(`@hagency/harness-core must have 0 runtime dependencies, got: ${depKeys.join(', ')}`);
      }
    } else if (pkg.name === '@hagency/driver-codex') {
      if (JSON.stringify(depKeys) !== JSON.stringify(['@hagency/harness-core'])) {
        throw new Error(`@hagency/driver-codex must depend ONLY on @hagency/harness-core, got: ${depKeys.join(', ')}`);
      }
      if (deps['@hagency/harness-core'] !== manifest.version) {
        throw new Error(`@hagency/driver-codex must pin lockstep @hagency/harness-core@${manifest.version}`);
      }
    } else if (pkg.name === '@hagency/driver-acp') {
      if (
        JSON.stringify(depKeys) !==
        JSON.stringify(['@agentclientprotocol/sdk', '@hagency/harness-core', 'zod'])
      ) {
        throw new Error(
          `@hagency/driver-acp must depend ONLY on @hagency/harness-core, @agentclientprotocol/sdk, and zod; got: ${depKeys.join(', ')}`,
        );
      }
      if (deps['@hagency/harness-core'] !== manifest.version) {
        throw new Error(`@hagency/driver-acp must pin lockstep @hagency/harness-core@${manifest.version}`);
      }
      if (!/^[\^~]?2\./.test(deps['@agentclientprotocol/sdk'])) {
        throw new Error(`@hagency/driver-acp must depend on @agentclientprotocol/sdk 2.x, got ${deps['@agentclientprotocol/sdk']}`);
      }
      if (!/^[\^~]?4\./.test(deps.zod)) {
        throw new Error(`@hagency/driver-acp must depend on zod 4.x, got ${deps.zod}`);
      }
    }

    // Check file cleanliness & .d.ts purity inside unpacked tarball
    const allFiles = listFilesRecursive(unpackedPkgDir);
    const dtsFiles = allFiles.filter((f) => f.endsWith('.d.ts'));
    if (dtsFiles.length === 0) {
      throw new Error(`${pkg.name} tarball contains zero .d.ts declaration files`);
    }

    for (const file of allFiles) {
      const rel = relative(unpackedPkgDir, file).replace(/\\/g, '/');
      if (rel.startsWith('src/') || rel.startsWith('tests/') || (rel.endsWith('.ts') && !rel.endsWith('.d.ts'))) {
        throw new Error(`${pkg.name} tarball leaked raw TypeScript source/test file: ${rel}`);
      }
    }

    const forbiddenDtsPatterns = [
      { re: /@hagency\/extra-/, reason: 'references private @hagency/extra-* package' },
      { re: /\.\.\/\.\.\//, reason: 'contains ../../ path escape outside package' },
      { re: /\bPermissionTier\b/, reason: 'leaks Extra-Harness PermissionTier policy type' },
      { re: /\bTIER_RANK\b/, reason: 'leaks Extra-Harness TIER_RANK constant' },
      { re: /\bSubagentGlobalConfig\b/, reason: 'leaks Extra-Harness SubagentGlobalConfig' },
      { re: /\bquotaScope\b/, reason: 'leaks Feedgarden quotaScope policy field' },
      { re: /\bproviderCode\b/, reason: 'leaks product providerCode policy field' },
    ];

    for (const dtsFile of dtsFiles) {
      const content = readFileSync(dtsFile, 'utf8');
      const rel = relative(unpackedPkgDir, dtsFile).replace(/\\/g, '/');
      for (const rule of forbiddenDtsPatterns) {
        if (rule.re.test(content)) {
          throw new Error(`[dts-purity] ${pkg.name}/${rel} ${rule.reason}`);
        }
      }
    }
  }

  return manifest;
}

function runPublintAndAttw(manifest) {
  const publintBin = join(
    repoRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'publint.cmd' : 'publint',
  );
  const attwBin = join(
    repoRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'attw.cmd' : 'attw',
  );

  for (const pkg of manifest.packages) {
    const tgzPath = join(packagesOutDir, pkg.filename);
    runChecked(publintBin, ['--strict', tgzPath], repoRoot);
    runChecked(attwBin, ['--profile', 'esm-only', tgzPath], repoRoot);
  }
}

function runPublicSourceAstChecks() {
  const allowedChildProcessPrefix = resolve(repoRoot, 'packages/harness-core/src/process') + '/';
  const problems = [];

  for (const pkg of PUBLIC_PACKAGES) {
    const srcRoot = resolve(repoRoot, pkg.dir, 'src');
    const tsFiles = listFilesRecursive(srcRoot).filter((f) => f.endsWith('.ts'));

    for (const file of tsFiles) {
      const normFile = resolve(file);
      const relFile = relative(repoRoot, normFile).replace(/\\/g, '/');
      const isAllowedChildProcDir = normFile
        .replace(/\\/g, '/')
        .startsWith(allowedChildProcessPrefix.replace(/\\/g, '/'));

      const sourceText = readFileSync(normFile, 'utf8');
      const sf = ts.createSourceFile(relFile, sourceText, ts.ScriptTarget.Latest, true);

      const topLevelConstNames = new Set();

      // 1. Check module-scope top-level statements for mutable caches (`let`/`var` or `new Map`/`new WeakMap`/empty `new Set`)
      for (const stmt of sf.statements) {
        if (ts.isVariableStatement(stmt)) {
          const flags = stmt.declarationList.flags;
          const isConst = (flags & ts.NodeFlags.Const) !== 0;
          if (!isConst) {
            problems.push(
              `[ast-cache] ${relFile}: forbidden module-scope mutable let/var declaration (${stmt.getText(sf).slice(0, 80)})`,
            );
            continue;
          }
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name)) {
              topLevelConstNames.add(decl.name.text);
            }
            if (decl.initializer && ts.isNewExpression(decl.initializer)) {
              const exprText = decl.initializer.expression.getText(sf);
              if (exprText === 'Map' || exprText === 'WeakMap' || exprText === 'WeakSet') {
                problems.push(
                  `[ast-cache] ${relFile}: forbidden module-scope ${exprText} container "${decl.name.getText(sf)}"`,
                );
              } else if (
                exprText === 'Set' &&
                (!decl.initializer.arguments || decl.initializer.arguments.length === 0)
              ) {
                problems.push(
                  `[ast-cache] ${relFile}: forbidden empty mutable module-scope Set "${decl.name.getText(sf)}"`,
                );
              }
            }
          }
        }
      }

      // 2. Walk full AST for `child_process` imports AND mutations of top-level constants
      const checkModuleSpec = (spec) => {
        if (spec === 'child_process' || spec === 'node:child_process') {
          if (!isAllowedChildProcDir) {
            problems.push(
              `[ast-child-process] ${relFile}: forbidden import of "${spec}" outside packages/harness-core/src/process/`,
            );
          }
        }
      };

      const visit = (node) => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          checkModuleSpec(node.moduleSpecifier.text);
        } else if (ts.isCallExpression(node)) {
          if (
            node.expression.kind === ts.SyntaxKind.ImportKeyword &&
            node.arguments[0] &&
            ts.isStringLiteral(node.arguments[0])
          ) {
            checkModuleSpec(node.arguments[0].text);
          } else if (
            ts.isIdentifier(node.expression) &&
            node.expression.text === 'require' &&
            node.arguments[0] &&
            ts.isStringLiteral(node.arguments[0])
          ) {
            checkModuleSpec(node.arguments[0].text);
          } else if (
            ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            topLevelConstNames.has(node.expression.expression.text) &&
            ['set', 'add', 'delete', 'clear', 'push', 'splice', 'shift', 'unshift'].includes(
              node.expression.name.text,
            )
          ) {
            problems.push(
              `[ast-cache] ${relFile}: forbidden mutation (.${node.expression.name.text}) on module-scope binding "${node.expression.expression.text}"`,
            );
          }
        } else if (
          ts.isImportTypeNode(node) &&
          ts.isLiteralTypeNode(node.argument) &&
          ts.isStringLiteral(node.argument.literal)
        ) {
          checkModuleSpec(node.argument.literal.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
  }

  if (problems.length > 0) {
    throw new Error(problems.join('\n'));
  }
}

async function verifyStandaloneConsumerCompileAndClosure(manifest) {
  const srv = await startLocalRegistryServer({ packagesDir: packagesOutDir });
  const tempRoot = mkdtempSync(join(tmpdir(), 'hagency-standalone-consumer-'));
  try {
    const consumerDir = join(tempRoot, 'consumer');
    mkdirSync(consumerDir, { recursive: true });
    writeFileSync(
      join(consumerDir, 'package.json'),
      JSON.stringify(
        {
          name: 'standalone-sdk-consumer',
          private: true,
          type: 'module',
          dependencies: Object.fromEntries(
            PUBLIC_PACKAGES.map((pkg) => [pkg.name, manifest.version]),
          ),
        },
        null,
        2,
      ),
      'utf8',
    );
    writeFileSync(
      join(consumerDir, 'pnpm-workspace.yaml'),
      'strictDepBuilds: true\nallowBuilds: {}\nminimumReleaseAge: 0\n',
      'utf8',
    );

    const env = {
      ...process.env,
      npm_config_registry: srv.registryUrl,
      pnpm_config_registry: srv.registryUrl,
      pnpm_config_store_dir: join(tempRoot, 'pnpm-store'),
      pnpm_config_cache_dir: join(tempRoot, 'pnpm-cache'),
    };
    delete env.npm_config_minimum_release_age;
    delete env.NPM_CONFIG_MINIMUM_RELEASE_AGE;
    delete env.pnpm_config_minimum_release_age;
    delete env.PNPM_CONFIG_MINIMUM_RELEASE_AGE;
    await runPnpmAsync(['install', '--no-lockfile'], consumerDir, env);

    // Verify dependency closure inside pnpm virtual store (.pnpm):
    // single @agentclientprotocol/sdk (2.x), single zod (4.x), zero @hagency/extra-*!
    const virtualStore = join(consumerDir, 'node_modules', '.pnpm');
    const storeEntries = existsSync(virtualStore) ? readdirSync(virtualStore) : [];
    const acpSdkDirs = storeEntries.filter((e) => e.startsWith('@agentclientprotocol+sdk@'));
    const zodDirs = storeEntries.filter((e) => e.startsWith('zod@'));
    const extraDirs = storeEntries.filter((e) => e.startsWith('@hagency+extra-'));

    if (extraDirs.length > 0) {
      throw new Error(`Consumer closure leaked private @hagency/extra-* packages: ${extraDirs.join(', ')}`);
    }
    if (acpSdkDirs.length !== 1 || !acpSdkDirs[0].startsWith('@agentclientprotocol+sdk@2.')) {
      throw new Error(
        `Expected exactly 1 @agentclientprotocol/sdk@2.x in consumer closure, got: ${acpSdkDirs.join(', ')}`,
      );
    }
    if (zodDirs.length !== 1 || !zodDirs[0].startsWith('zod@4.')) {
      throw new Error(`Expected exactly 1 zod@4.x in consumer closure, got: ${zodDirs.join(', ')}`);
    }

    // Write BOTH interactive session consumer and fixed-task consumer and compile with strict NodeNext tsc
    writeFileSync(
      join(consumerDir, 'interactive-consumer.ts'),
      `import {
  HarnessRuntimeCache,
  type InteractiveAccessProfile,
  type SubagentDriver,
} from '@hagency/harness-core';
import { AcpSubagentDriver } from '@hagency/driver-acp';
import { CodexSubagentDriver } from '@hagency/driver-codex';

export async function verifyInteractiveTypes(cwd: string, signal: AbortSignal): Promise<void> {
  const cache = new HarnessRuntimeCache({ ttlMs: 30_000 });
  const drivers: readonly SubagentDriver[] = [
    new AcpSubagentDriver({ cache }),
    new CodexSubagentDriver({ cache }),
  ];
  const profile: InteractiveAccessProfile = {
    profileId: 'read-only',
    privilegeRank: 0,
    requiresReadOnlyMode: true,
    autoApproveSingleAllowOnce: false,
  };
  for (const drv of drivers) {
    const targets = await drv.listTargets();
    if (targets.length > 0) {
      const handle = await drv.openSession(
        {
          sessionId: '00000000-0000-4000-8000-000000000001',
          cwd,
          additionalDirectories: [],
          runtimePreference: 'auto',
          accessProfile: profile,
        },
        {
          emit() {},
          evaluateAccess: () => 'escalate',
          requestAction: async () => ({ outcome: 'cancelled' }),
        },
        signal,
      );
      await handle.close();
    }
  }
}
`,
      'utf8',
    );

    writeFileSync(
      join(consumerDir, 'fixed-task-consumer.ts'),
      `import {
  isHarnessExecutionError,
  probeInvocationRaw,
  resolveExplicitInvocation,
  type TokenUsage,
} from '@hagency/harness-core';
import {
  probeAcpTarget,
  runAcpFixedTask,
  type AcpConfirmedSelection,
  type AcpFixedTaskResult,
} from '@hagency/driver-acp';

export async function verifyFixedTaskTypes(
  command: string,
  cwd: string,
  signal: AbortSignal,
): Promise<{ confirmed: AcpConfirmedSelection; result: AcpFixedTaskResult; usage?: TokenUsage }> {
  const invocation = await resolveExplicitInvocation({
    command,
    baseArgs: ['acp'],
    envPolicy: {
      mode: 'strict-allowlist',
      sourceEnv: {},
      allowKeys: ['DEEPSEEK_API_KEY'],
      secretAllowKeys: ['DEEPSEEK_API_KEY'],
    },
  });
  await probeInvocationRaw(invocation, { args: ['--version'], signal });

  try {
    const confirmed = await probeAcpTarget(
      {
        invocation,
        cwd,
        selection: { mode: 'feedgarden', model: 'deepseek/deepseek-chat' },
        deadlineAtMs: Date.now() + 30_000,
      },
      signal,
    );
    const result = await runAcpFixedTask(
      {
        invocation,
        cwd,
        selection: { mode: 'feedgarden', model: 'deepseek/deepseek-chat' },
        prompt: 'Summarize feed items',
        deadlineAtMs: Date.now() + 60_000,
        awaitReady: async (sel) => {
          if (!sel.sessionId) throw new Error('missing sessionId');
        },
      },
      signal,
    );
    return { confirmed, result, usage: result.tokenUsage };
  } catch (err) {
    if (signal.aborted) throw signal.reason;
    if (isHarnessExecutionError(err) && err.stage === 'prompt' && err.dispatchState === 'dispatched_uncertain') {
      throw new Error(\`Prompt failed after dispatch (http=\${err.httpStatus ?? 'none'})\`);
    }
    throw err;
  }
}
`,
      'utf8',
    );

    const typesNodeDir = resolve(repoRoot, 'node_modules', '@types');
    writeFileSync(
      join(consumerDir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2023',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noEmit: true,
            skipLibCheck: false,
            typeRoots: [typesNodeDir],
            types: ['node'],
          },
          include: ['interactive-consumer.ts', 'fixed-task-consumer.ts'],
        },
        null,
        2,
      ),
      'utf8',
    );

    const tscEntry = resolve(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    runChecked(process.execPath, [tscEntry, '-p', join(consumerDir, 'tsconfig.json')], consumerDir);

    // Also dynamically import the installed ESM entrypoints in a real Node subprocess!
    runChecked(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import * as hc from '@hagency/harness-core';
        import * as acp from '@hagency/driver-acp';
        import * as codex from '@hagency/driver-codex';
        if (typeof hc.resolveExplicitInvocation !== 'function') throw new Error('missing resolveExplicitInvocation');
        if (typeof acp.runAcpFixedTask !== 'function' || typeof acp.AcpSubagentDriver !== 'function') throw new Error('missing driver-acp exports');
        if (typeof codex.CodexSubagentDriver !== 'function') throw new Error('missing driver-codex exports');
        `,
      ],
      consumerDir,
    );
  } finally {
    await srv.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

const tempUnpack = mkdtempSync(join(tmpdir(), 'hagency-check-pkg-'));
try {
  const manifest = verifyTarballChecksumsAndManifests(tempUnpack);
  console.log('[check:packages] 1/4 Tarball checksums, dependency closures, and .d.ts purity verified.');
  runPublintAndAttw(manifest);
  console.log('[check:packages] 2/4 publint --strict and attw --profile esm-only passed with 0 warnings.');
  runPublicSourceAstChecks();
  console.log('[check:packages] 3/4 TypeScript AST scan passed (sole child_process holder & 0 module-level caches).');
  await verifyStandaloneConsumerCompileAndClosure(manifest);
  console.log('[check:packages] 4/4 Standalone consumer NodeNext strict compile, runtime import, and single SDK/Zod closure passed.');
} finally {
  rmSync(tempUnpack, { recursive: true, force: true });
}

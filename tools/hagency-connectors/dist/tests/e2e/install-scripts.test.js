import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, extname, join, resolve } from 'node:path';
import test, { after } from 'node:test';
const repoRoot = resolve('.');
const installSh = resolve('scripts/install.sh');
const installPs1 = resolve('scripts/install.ps1');
function findExecutable(names, envPath = process.env.PATH ?? process.env.Path ?? '') {
    const dirs = envPath.split(delimiter).map((entry) => entry.trim().replace(/^"|"$/g, '')).filter(Boolean);
    const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
    for (const name of names) {
        for (const dir of dirs) {
            for (const ext of exts) {
                const candidate = join(dir, name + ext);
                if (existsSync(candidate)) {
                    if (process.platform !== 'win32' && extname(candidate).toLowerCase() === '.exe')
                        continue;
                    return candidate;
                }
            }
        }
    }
    return undefined;
}
function findBash() {
    if (process.platform === 'win32') {
        const fromPath = findExecutable(['bash']);
        if (fromPath && !fromPath.toLowerCase().includes('\\system32\\bash.exe'))
            return fromPath;
        for (const candidate of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']) {
            if (existsSync(candidate))
                return candidate;
        }
        return undefined;
    }
    return findExecutable(['bash']);
}
function findPowerShell() {
    return process.platform === 'win32' ? findExecutable(['pwsh', 'powershell']) : findExecutable(['pwsh']);
}
function findPnpmDir() {
    const fromPath = findExecutable(['pnpm']);
    if (fromPath)
        return dirname(fromPath);
    const execPath = process.env.npm_execpath;
    if (execPath && basename(execPath).startsWith('pnpm') && existsSync(execPath))
        return dirname(execPath);
    throw new Error('Cannot locate pnpm in PATH for install-scripts e2e test');
}
function cleanConsumerEnv(overrides) {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
        if (/^npm_config_(allow_scripts|dangerously_allow_all_scripts)$|^NODE_PATH$|^PNPM_HOME$/i.test(key)) {
            delete env[key];
        }
    }
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined)
            delete env[key];
        else
            env[key] = value;
    }
    return env;
}
function runProcess(program, args, cwd, env) {
    return new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(program, args, {
            cwd,
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
        const outChunks = [];
        const errChunks = [];
        child.stdout.on('data', (chunk) => outChunks.push(chunk));
        child.stderr.on('data', (chunk) => errChunks.push(chunk));
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            rejectPromise(new Error(`Timed out running ${program} ${args.join(' ')}`));
        }, 120_000);
        child.once('error', (error) => {
            clearTimeout(timer);
            rejectPromise(error);
        });
        child.once('close', (status) => {
            clearTimeout(timer);
            resolvePromise({
                status,
                stdout: Buffer.concat(outChunks).toString('utf8'),
                stderr: Buffer.concat(errChunks).toString('utf8'),
            });
        });
    });
}
function parseEnvelope(output) {
    const lines = output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith('{"schemaVersion":'));
    assert.equal(lines.length, 1, output);
    return JSON.parse(lines[0]);
}
function countOccurrences(text, needle) {
    return text.split(needle).length - 1;
}
test('repository lockfile and vendored @hagency packages contain no localhost URLs or private flags', async () => {
    const lockfile = await readFile(resolve('pnpm-lock.yaml'), 'utf8');
    assert.doesNotMatch(lockfile, /127\.0\.0\.1|localhost/i, 'pnpm-lock.yaml must never reference ephemeral localhost registries');
    const pkg = JSON.parse(await readFile(resolve('package.json'), 'utf8'));
    assert.ok(pkg.files?.includes('vendor'), 'package.json files must include vendor/ for packed consumers');
    assert.equal(pkg.dependencies['@hagency/harness-core'], undefined, 'unpublished @hagency packages must not be external registry dependencies');
    assert.equal(pkg.dependencies['@hagency/driver-acp'], undefined, 'unpublished @hagency packages must not be external registry dependencies');
    for (const key of ['@hagency/harness-core', '@hagency/driver-acp']) {
        const target = pkg.imports?.[key];
        assert.ok(target?.default && target?.types, `missing package.json#imports entry for ${key}`);
        assert.equal(existsSync(resolve(target.default)), true, `missing vendored runtime: ${target.default}`);
        assert.equal(existsSync(resolve(target.types)), true, `missing vendored types: ${target.types}`);
    }
    const provenance = JSON.parse(await readFile(resolve('vendor/hagency/PROVENANCE.json'), 'utf8'));
    assert.deepEqual(provenance.packages.map((p) => p.name), ['@hagency/harness-core', '@hagency/driver-acp']);
});
test('install scripts fail cleanly without auto-installing when node, pnpm, or engine range is unsatisfied', async (t) => {
    const bash = findBash();
    if (!bash) {
        t.skip('bash is unavailable on this host');
        return;
    }
    const sandbox = await mkdtemp(join(tmpdir(), 'fdg-install-missing-'));
    t.after(() => rm(sandbox, { recursive: true, force: true }));
    const emptyHome = join(sandbox, 'home');
    const emptyPnpmHome = join(sandbox, 'pnpm-home');
    const minimalBin = join(sandbox, 'minimal-bin');
    const nodeOnlyBin = join(sandbox, 'node-only-bin');
    await mkdir(emptyHome, { recursive: true });
    await mkdir(emptyPnpmHome, { recursive: true });
    await mkdir(minimalBin, { recursive: true });
    await mkdir(nodeOnlyBin, { recursive: true });
    for (const util of ['uname', 'cygpath', 'dirname', 'basename', 'tr', 'awk', 'mktemp', 'mkdir', 'rm']) {
        const found = findExecutable([util]);
        if (!found || process.platform === 'win32')
            continue;
        const targetName = basename(found);
        await symlink(found, join(minimalBin, targetName));
        await symlink(found, join(nodeOnlyBin, targetName));
    }
    if (process.platform !== 'win32') {
        await symlink(process.execPath, join(nodeOnlyBin, basename(process.execPath)));
    }
    const badArg = await runProcess(bash, [installSh, '--invalid-option'], sandbox, cleanConsumerEnv({ HOME: emptyHome, PNPM_HOME: emptyPnpmHome }));
    assert.equal(badArg.status, 2);
    assert.match(badArg.stderr, /Unknown argument/);
    if (process.platform !== 'win32') {
        const noNode = await runProcess(bash, [installSh, '--skip-build'], sandbox, cleanConsumerEnv({
            HOME: emptyHome,
            PNPM_HOME: emptyPnpmHome,
            PATH: minimalBin,
        }));
        assert.equal(noNode.status, 1);
        assert.match(noNode.stderr, /node was not found in PATH/);
        const noPnpm = await runProcess(bash, [installSh, '--skip-build'], sandbox, cleanConsumerEnv({
            HOME: emptyHome,
            PNPM_HOME: emptyPnpmHome,
            PATH: nodeOnlyBin,
        }));
        assert.equal(noPnpm.status, 1);
        assert.match(noPnpm.stderr, /pnpm was not found in PATH/);
        const oldNodeBin = join(sandbox, 'old-node-bin');
        await mkdir(oldNodeBin, { recursive: true });
        for (const entry of await readdir(minimalBin)) {
            await symlink(join(minimalBin, entry), join(oldNodeBin, entry));
        }
        const fakeOldNode = join(oldNodeBin, 'node');
        await writeFile(fakeOldNode, `#!${bash}\nexec "${process.execPath}" -e 'Object.defineProperty(process.versions, "node", { value: "22.11.0" }); const idx = process.argv.indexOf("-e"); if (idx >= 0) eval(process.argv[idx + 1]);' -- "$@"\n`);
        await chmod(fakeOldNode, 0o755);
        const badNode = await runProcess(bash, [installSh, '--skip-build'], sandbox, cleanConsumerEnv({
            HOME: emptyHome,
            PNPM_HOME: emptyPnpmHome,
            PATH: oldNodeBin,
        }));
        assert.equal(badNode.status, 1);
        assert.match(badNode.stderr, /Feedgarden requires Node\.js >=24\.12 <25 \|\| >=26 <27/);
    }
    const ps = findPowerShell();
    if (ps) {
        const psBinOnly = join(sandbox, 'ps-node-only');
        await mkdir(psBinOnly, { recursive: true });
        if (process.platform !== 'win32') {
            await symlink(process.execPath, join(psBinOnly, basename(process.execPath)));
        }
        const psPath = process.platform === 'win32'
            ? [dirname(process.execPath), dirname(ps)].join(delimiter)
            : [psBinOnly, dirname(ps)].join(delimiter);
        const noPnpmPs = await runProcess(ps, ['-NonInteractive', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installPs1, '-SkipBuild'], sandbox, cleanConsumerEnv({
            HOME: emptyHome,
            USERPROFILE: emptyHome,
            LOCALAPPDATA: join(sandbox, 'Local'),
            PNPM_HOME: emptyPnpmHome,
            HGCN_INSTALL_USER_ENV_FILE: join(sandbox, 'user-env.json'),
            PATH: psPath,
            Path: psPath,
        }));
        assert.equal(noPnpmPs.status, 1, `${noPnpmPs.stdout}\n${noPnpmPs.stderr}`);
        assert.match(noPnpmPs.stderr, /pnpm was not found in PATH/);
    }
});
let sharedContextPromise;
after(async () => {
    if (!sharedContextPromise)
        return;
    const ctx = await sharedContextPromise;
    await rm(ctx.sharedRoot, { recursive: true, force: true });
});
function getSharedInstallContext() {
    sharedContextPromise ??= (async () => {
        assert.ok(existsSync(resolve('dist/src/cli.js')), 'Build dist/src/cli.js before running e2e tests');
        const sharedRoot = await mkdtemp(join(tmpdir(), 'fdg-install-suite-'));
        return {
            sharedRoot,
            sharedStore: join(sharedRoot, 'store'),
            sharedCache: join(sharedRoot, 'cache'),
            pnpmDir: findPnpmDir(),
        };
    })();
    return sharedContextPromise;
}
test('install.sh installs fdg globally via real pnpm resolution, persists login-shell PATH idempotently, honors --no-modify-path, and leaves the repo clean', async (t) => {
    const bash = findBash();
    if (!bash) {
        t.skip('bash is unavailable on this host');
        return;
    }
    const { sharedRoot, sharedStore, sharedCache, pnpmDir } = await getSharedInstallContext();
    const sandbox = join(sharedRoot, 'posix');
    const home = join(sandbox, 'home');
    const consumerCwd = join(sandbox, 'cwd');
    const pnpmHome = join(sandbox, 'pnpm-home');
    await mkdir(home, { recursive: true });
    await mkdir(consumerCwd, { recursive: true });
    // Pre-populate .bash_profile with a comment referencing .bashrc to prove comments do not suppress login-shell sourcing.
    await writeFile(join(home, '.bash_profile'), '# User login profile (mentions ~/.bashrc in a comment)\nexport HGCN_EXISTING_PROFILE=1\n');
    const basePath = [pnpmDir, dirname(process.execPath), process.env.PATH ?? process.env.Path ?? '']
        .filter(Boolean)
        .join(delimiter);
    const env = cleanConsumerEnv({
        HOME: home,
        USERPROFILE: home,
        SHELL: '/bin/bash',
        PNPM_HOME: pnpmHome,
        PATH: basePath,
        Path: basePath,
        APPDATA: join(sandbox, 'Roaming'),
        LOCALAPPDATA: join(sandbox, 'Local'),
        XDG_CONFIG_HOME: join(sandbox, 'xdg/config'),
        XDG_DATA_HOME: join(sandbox, 'xdg/data'),
        XDG_STATE_HOME: join(sandbox, 'xdg/state'),
        XDG_CACHE_HOME: join(sandbox, 'xdg/cache'),
        npm_config_cache: sharedCache,
        pnpm_config_store_dir: sharedStore,
        pnpm_config_cache_dir: join(sharedCache, 'pnpm'),
    });
    const repoEntriesBefore = (await readdir(repoRoot)).filter((name) => /^feedgarden-.*\.tgz$/.test(name));
    const first = await runProcess(bash, [installSh, '--skip-build'], consumerCwd, env);
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    assert.match(first.stdout, /Installed fdg /);
    const repoEntriesAfter = (await readdir(repoRoot)).filter((name) => /^feedgarden-.*\.tgz$/.test(name));
    assert.deepEqual(repoEntriesAfter, repoEntriesBefore, 'install.sh must not leave tarballs in repo root');
    const archived = (await readdir(join(pnpmHome, 'feedgarden'))).filter((name) => /^feedgarden-.*\.tgz$/.test(name));
    assert.equal(archived.length, 1);
    const bashrcPath = join(home, '.bashrc');
    const bashrcFirst = await readFile(bashrcPath, 'utf8');
    assert.equal(countOccurrences(bashrcFirst, '# >>> feedgarden pnpm >>>'), 1);
    assert.equal(countOccurrences(bashrcFirst, '# <<< feedgarden pnpm <<<'), 1);
    const second = await runProcess(bash, [installSh, '--skip-build'], consumerCwd, env);
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    const bashrcSecond = await readFile(bashrcPath, 'utf8');
    assert.equal(bashrcSecond, bashrcFirst);
    const envWithoutPnpmHome = { ...env };
    delete envWithoutPnpmHome.PNPM_HOME;
    const check = await runProcess(bash, ['--login', '-c', 'fdg version'], consumerCwd, envWithoutPnpmHome);
    assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
    const envelope = parseEnvelope(check.stdout);
    assert.equal(envelope.state, 'completed');
    assert.equal(envelope.result.package, 'feedgarden');
    const noModifyHome = join(sandbox, 'home-no-modify');
    await mkdir(noModifyHome, { recursive: true });
    const noModifyRes = await runProcess(bash, [installSh, '--skip-build', '--no-modify-path'], consumerCwd, { ...env, HOME: noModifyHome, USERPROFILE: noModifyHome });
    assert.equal(noModifyRes.status, 0, `${noModifyRes.stdout}\n${noModifyRes.stderr}`);
    assert.equal(existsSync(join(noModifyHome, '.bashrc')), false);
    assert.equal(existsSync(join(noModifyHome, '.profile')), false);
    assert.equal(existsSync(join(noModifyHome, '.bash_profile')), false);
});
test('install.sh handles Windows Git Bash cygpath normalization and .bash_profile bootstrap', async (t) => {
    const bash = findBash();
    if (!bash) {
        t.skip('bash is unavailable on this host');
        return;
    }
    const { sharedRoot, sharedStore, sharedCache, pnpmDir } = await getSharedInstallContext();
    const sandbox = join(sharedRoot, 'gitbash');
    const home = join(sandbox, 'home');
    const consumerCwd = join(sandbox, 'cwd');
    const localAppData = join(sandbox, 'LocalAppData');
    const shimBin = join(sandbox, 'gitbash-shims');
    await mkdir(home, { recursive: true });
    await mkdir(consumerCwd, { recursive: true });
    await mkdir(localAppData, { recursive: true });
    await mkdir(shimBin, { recursive: true });
    if (process.platform !== 'win32') {
        const unameShim = join(shimBin, 'uname');
        const cygpathShim = join(shimBin, 'cygpath');
        await writeFile(unameShim, '#!/usr/bin/env bash\necho "MINGW64_NT-10.0-22631"\n');
        await writeFile(cygpathShim, '#!/usr/bin/env bash\nif [ "$1" = "-w" ] || [ "$1" = "-u" ]; then shift; fi\nprintf "%s\\n" "$1"\n');
        await chmod(unameShim, 0o755);
        await chmod(cygpathShim, 0o755);
    }
    const basePath = [
        ...(process.platform !== 'win32' ? [shimBin] : []),
        pnpmDir,
        dirname(process.execPath),
        process.env.PATH ?? process.env.Path ?? '',
    ]
        .filter(Boolean)
        .join(delimiter);
    const env = cleanConsumerEnv({
        HOME: home,
        USERPROFILE: home,
        SHELL: '/usr/bin/bash',
        LOCALAPPDATA: localAppData,
        APPDATA: join(sandbox, 'Roaming'),
        PATH: basePath,
        Path: basePath,
        XDG_CONFIG_HOME: join(sandbox, 'xdg/config'),
        XDG_DATA_HOME: join(sandbox, 'xdg/data'),
        XDG_STATE_HOME: join(sandbox, 'xdg/state'),
        XDG_CACHE_HOME: join(sandbox, 'xdg/cache'),
        npm_config_cache: sharedCache,
        pnpm_config_store_dir: sharedStore,
        pnpm_config_cache_dir: join(sharedCache, 'pnpm'),
    });
    const first = await runProcess(bash, [installSh, '--skip-build'], consumerCwd, env);
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    const bashrc = await readFile(join(home, '.bashrc'), 'utf8');
    const bashProfile = await readFile(join(home, '.bash_profile'), 'utf8');
    assert.match(bashrc, /cygpath -w "\$\{PNPM_HOME:-\$LOCALAPPDATA\/pnpm\}"/);
    assert.match(bashrc, /cygpath -u "\$PNPM_HOME"/);
    assert.match(bashProfile, /\.bashrc/);
    const second = await runProcess(bash, [installSh, '--skip-build'], consumerCwd, env);
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    assert.equal(await readFile(join(home, '.bashrc'), 'utf8'), bashrc);
    assert.equal(await readFile(join(home, '.bash_profile'), 'utf8'), bashProfile);
    const loginCheck = await runProcess(bash, ['-c', 'source "$HOME/.bash_profile" && fdg version'], consumerCwd, env);
    assert.equal(loginCheck.status, 0, `${loginCheck.stdout}\n${loginCheck.stderr}`);
    assert.equal(parseEnvelope(loginCheck.stdout).result.package, 'feedgarden');
});
test('install.ps1 installs fdg globally and updates user environment idempotently', async (t) => {
    const ps = findPowerShell();
    if (!ps) {
        t.skip('PowerShell (pwsh/powershell) is unavailable on this host');
        return;
    }
    const { sharedRoot, sharedStore, sharedCache, pnpmDir } = await getSharedInstallContext();
    const sandbox = join(sharedRoot, 'ps1');
    const home = join(sandbox, 'home');
    const consumerCwd = join(sandbox, 'cwd');
    const pnpmHome = join(sandbox, 'pnpm-home');
    const userEnvFile = join(sandbox, 'user-env.json');
    await mkdir(home, { recursive: true });
    await mkdir(consumerCwd, { recursive: true });
    const basePath = [pnpmDir, dirname(process.execPath), process.env.PATH ?? process.env.Path ?? '']
        .filter(Boolean)
        .join(delimiter);
    const env = cleanConsumerEnv({
        HOME: home,
        USERPROFILE: home,
        PNPM_HOME: pnpmHome,
        HGCN_INSTALL_USER_ENV_FILE: userEnvFile,
        PATH: basePath,
        Path: basePath,
        APPDATA: join(sandbox, 'Roaming'),
        LOCALAPPDATA: join(sandbox, 'Local'),
        XDG_CONFIG_HOME: join(sandbox, 'xdg/config'),
        XDG_DATA_HOME: join(sandbox, 'xdg/data'),
        XDG_STATE_HOME: join(sandbox, 'xdg/state'),
        XDG_CACHE_HOME: join(sandbox, 'xdg/cache'),
        npm_config_cache: sharedCache,
        pnpm_config_store_dir: sharedStore,
        pnpm_config_cache_dir: join(sharedCache, 'pnpm'),
    });
    const first = await runProcess(ps, ['-NonInteractive', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installPs1, '-SkipBuild'], consumerCwd, env);
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    assert.match(first.stdout, /Installed fdg /);
    const persistedFirst = JSON.parse(await readFile(userEnvFile, 'utf8'));
    assert.equal(persistedFirst.PNPM_HOME, pnpmHome);
    assert.ok(persistedFirst.Path.length > 0);
    const second = await runProcess(ps, ['-NonInteractive', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installPs1, '-SkipBuild'], consumerCwd, env);
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    const persistedSecond = JSON.parse(await readFile(userEnvFile, 'utf8'));
    assert.deepEqual(persistedSecond, persistedFirst);
});
//# sourceMappingURL=install-scripts.test.js.map
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isUnsupportedWindowsShimError, unwrapWindowsLauncherShim } from '@hagency/harness-core';
/** Use interpreter entrypoints for package-manager shims on Windows, without a shell. */
export function processCommand(program, args, env = process.env) {
    if (process.platform !== 'win32' || !['npm', 'pnpm', 'bundle'].includes(program))
        return [program, args];
    if (program === 'pnpm') {
        const found = windowsCommand(program, env);
        if (found) {
            try {
                return agentCommand(found, args, env);
            }
            catch (error) {
                // npm-generated cmd shims dispatch through %_prog%. Read the installed
                // package's bin declaration for both global and project-local layouts.
                for (const manifest of [resolve(dirname(found), 'node_modules/pnpm/package.json'), resolve(dirname(found), '../pnpm/package.json')]) {
                    if (!existsSync(manifest))
                        continue;
                    let metadata;
                    try {
                        metadata = JSON.parse(readFileSync(manifest, 'utf8'));
                    }
                    catch {
                        continue;
                    }
                    const bin = metadata?.name === 'pnpm' && metadata.bin?.pnpm;
                    if (typeof bin !== 'string')
                        continue;
                    const entry = resolve(dirname(manifest), bin);
                    if (/\.[cm]?js$/i.test(entry) && existsSync(entry))
                        return [process.execPath, [entry, ...args]];
                }
                throw error;
            }
        }
        throw new Error('MANUAL_ACTION: Cannot locate pnpm on PATH. Install the packageManager version from package.json and reopen the terminal');
    }
    const directories = (env.PATH ?? env.Path ?? '').split(delimiter).map(value => value.replace(/^"|"$/g, ''));
    if (program === 'npm') {
        const directory = directories.find(path => existsSync(join(path, 'node_modules/npm/bin/npm-cli.js')));
        if (directory)
            return [process.execPath, [join(directory, 'node_modules/npm/bin/npm-cli.js'), ...args]];
    }
    else {
        const directory = directories.find(path => existsSync(join(path, 'bundle')) && existsSync(join(path, 'ruby.exe')));
        if (directory)
            return [join(directory, 'ruby.exe'), [join(directory, 'bundle'), ...args]];
    }
    throw new Error(`MANUAL_ACTION: Cannot locate ${program === 'npm' ? 'npm/bin/npm-cli.js' : 'Bundler with ruby.exe'} on PATH. Check the active ${program === 'npm' ? 'Node.js/npm' : 'Ruby/Bundler'} installation and reopen the terminal`);
}
const managedDshEntrypointCache = new Map();
export function resolveManagedDshEntrypoint(startDir = dirname(fileURLToPath(import.meta.url))) {
    const key = resolve(startDir);
    const cached = managedDshEntrypointCache.get(key);
    if (cached !== undefined) {
        if (cached === null)
            return undefined;
        if (existsSync(cached))
            return cached;
        managedDshEntrypointCache.delete(key);
    }
    let directory = key;
    while (true) {
        const entry = join(directory, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
        if (existsSync(entry)) {
            managedDshEntrypointCache.set(key, entry);
            return entry;
        }
        const parent = dirname(directory);
        if (parent === directory)
            break;
        directory = parent;
    }
    managedDshEntrypointCache.set(key, null);
    return undefined;
}
export function agentCommand(program, args, env = process.env) {
    if (/\.[cm]?js$/i.test(program))
        return [process.execPath, [resolve(program), ...args]];
    if (program === 'dsh') {
        const entry = resolveManagedDshEntrypoint();
        if (entry)
            return [process.execPath, [entry, ...args]];
    }
    if (process.platform === 'win32') {
        const explicit = isAbsolute(program) || /[\\/]/.test(program);
        const found = windowsCommand(program, env);
        if (found) {
            if (extname(found).toLowerCase() === '.exe')
                return [found, args];
            try {
                const unwrapped = unwrapWindowsLauncherShim(found, { nodeExecOverride: process.execPath });
                return [unwrapped.executable, [...unwrapped.prefixArgs, ...args]];
            }
            catch (error) {
                if (isUnsupportedWindowsShimError(error)) {
                    throw new Error('MANUAL_ACTION: Cannot resolve a literal executable or JavaScript entrypoint from agent shim; configure its entrypoint directly: ' + found);
                }
                throw error;
            }
        }
        if (explicit)
            throw new Error('MANUAL_ACTION: Agent executable does not exist: ' + program);
    }
    return [program, args];
}
function windowsCommand(program, env) {
    const paths = (env.PATH ?? env.Path ?? '').split(delimiter).map(value => value.replace(/^"|"$/g, ''));
    const explicit = isAbsolute(program) || /[\\/]/.test(program);
    const candidates = explicit ? [resolve(program)] : paths.flatMap(path => ['', '.exe', '.cmd', '.bat', '.ps1'].map(extension => join(path, program + extension)));
    return candidates.find(path => existsSync(path) && /\.(exe|cmd|bat|ps1)$/i.test(path));
}
export function pythonExecutable(environment, name = 'python') {
    return resolve(environment, process.platform === 'win32' ? 'Scripts' : 'bin', name + (process.platform === 'win32' ? '.exe' : ''));
}
//# sourceMappingURL=command.js.map
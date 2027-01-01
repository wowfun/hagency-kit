import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { UnsupportedWindowsShimError } from '../errors.js';
import {
  detectHostEnvironment,
  windowsToWslPathChecked,
  wslToWindowsPath,
  type HostEnvironment,
} from '../wsl/interop.js';

export interface UnwrappedShimTarget {
  readonly executable: string;
  readonly prefixArgs: readonly string[];
  readonly entrypointPath: string;
  readonly unwrappedShimPath?: string;
}

const MAX_SHIM_FILE_BYTES = 65_536;

function isRegularFileSync(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isWindowsStylePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

function resolveRelativeToShimDir(
  shimFile: string,
  relTarget: string,
  hostEnv: HostEnvironment,
): string {
  const shimDir = dirname(shimFile);
  if (hostEnv.platform === 'win32' || isWindowsStylePath(shimDir)) {
    return win32.resolve(shimDir, relTarget.replace(/\//g, '\\'));
  }
  return posix.resolve(shimDir, relTarget.replace(/\\/g, '/'));
}

function resolveAbsoluteLiteralInShim(
  rawTarget: string,
  hostEnv: HostEnvironment,
): string | undefined {
  if (/[%$]/.test(rawTarget)) return undefined;
  if (hostEnv.platform === 'win32') {
    return win32.isAbsolute(rawTarget) ? win32.resolve(rawTarget) : undefined;
  }
  if (hostEnv.isWsl) {
    if (/^[a-zA-Z]:[\\/]/.test(rawTarget)) {
      return windowsToWslPathChecked(rawTarget, hostEnv);
    }
    return isAbsolute(rawTarget) ? resolve(rawTarget) : undefined;
  }
  return isAbsolute(rawTarget) ? resolve(rawTarget) : undefined;
}

function findNodeExecutableForShim(
  shimFile: string,
  hostEnv: HostEnvironment,
  nodeExecOverride?: string,
): string | undefined {
  if (nodeExecOverride) return nodeExecOverride;
  if (hostEnv.platform === 'win32') {
    return process.execPath;
  }
  if (hostEnv.isWsl) {
    const shimDir = dirname(shimFile);
    const siblingNode = isWindowsStylePath(shimDir)
      ? win32.join(shimDir, 'node.exe')
      : posix.join(shimDir, 'node.exe');
    if (isRegularFileSync(siblingNode)) return siblingNode;
    const mnt = hostEnv.windowsMountRoot.replace(/\/+$/, '') || '/mnt';
    for (const candidate of [
      `${mnt}/c/Program Files/nodejs/node.exe`,
      ...hostEnv.windowsUserDirs.map((u) => posix.join(u, 'AppData/Roaming/nvm/current/node.exe')),
      ...hostEnv.windowsUserDirs.map((u) => posix.join(u, 'scoop/apps/nodejs/current/node.exe')),
      ...hostEnv.windowsUserDirs.map((u) =>
        posix.join(u, 'AppData/Local/Volta/tools/image/node/current/node.exe'),
      ),
    ]) {
      if (isRegularFileSync(candidate)) return candidate;
    }
    return undefined;
  }
  return process.execPath;
}

/**
 * Safely unwraps deterministic Windows `.cmd`, `.bat`, and `.ps1` package-manager forwarders
 * without spawning `cmd.exe` or `powershell.exe`.
 *
 * Supported shapes:
 * - Native `.exe` forwarder (`"%~dp0...\foo.exe" %*`, `"%dp0%\...\foo.exe" %*`, `& "$basedir/.../foo.exe" $args`)
 * - Node JS forwarder (`"%~dp0node.exe" "%~dp0...\cli.js" %*`, standard npm `IF EXIST "%~dp0\node.exe"` block,
 *   or PowerShell `& "$basedir/node$exe" "$basedir/.../cli.js" $args`) with zero `NODE_OPTIONS` mutations
 *   and zero injected extra flags before `%*` / `$args`.
 *
 * Opaque batch/PowerShell scripts fail closed with `UnsupportedWindowsShimError`.
 */
export function unwrapWindowsLauncherShim(
  shimPath: string,
  options?: {
    readonly hostEnv?: HostEnvironment;
    readonly nodeExecOverride?: string;
  },
): UnwrappedShimTarget {
  const hostEnv = options?.hostEnv ?? detectHostEnvironment();
  const ext = extname(shimPath).toLowerCase();
  if (ext !== '.cmd' && ext !== '.bat' && ext !== '.ps1') {
    return {
      executable: shimPath,
      prefixArgs: [],
      entrypointPath: shimPath,
    };
  }

  let st;
  try {
    st = statSync(shimPath);
  } catch {
    throw new UnsupportedWindowsShimError(shimPath, 'shim file does not exist');
  }
  if (!st.isFile() || st.size > MAX_SHIM_FILE_BYTES) {
    throw new UnsupportedWindowsShimError(
      shimPath,
      !st.isFile() ? 'not a regular file' : 'shim exceeds 64 KiB limit',
    );
  }

  const content = readFileSync(shimPath, 'utf8');
  if (/\bNODE_OPTIONS\s*=|\$env:NODE_OPTIONS\b/i.test(content)) {
    throw new UnsupportedWindowsShimError(shimPath, 'modifies NODE_OPTIONS');
  }

  // Extract all candidate `"<target.(exe|js|mjs|cjs)>" (%*|$args)` forwarding lines
  const forwardRe = /"([^"\r\n]+\.(?:exe|[cm]?js))"\s*(?:%\*|\$args)(?=\s|$|\r)/gi;
  const resolvedTargets: Array<{ readonly targetHostPath: string; readonly isJs: boolean }> = [];

  for (const match of content.matchAll(forwardRe)) {
    const rawTarget = match[1]!;
    const lineStart = content.lastIndexOf('\n', match.index!) + 1;
    const beforeRaw = content
      .slice(lineStart, match.index!)
      .trim()
      .replace(/^@/, '')
      .replace(/^(?:IF\s+EXIST\s+"[^"]+"\s*\(?\s*|ELSE\s*\(?\s*)/i, '')
      .replace(/^(?:\$input\s*\|\s*)?&\s*|^call\s+/i, '')
      .replace(/^"?_prog"?\s*/i, '')
      .trim();

    const isJs = /\.[cm]?js$/i.test(rawTarget);
    if (beforeRaw.length > 0) {
      const nodePrefixRe =
        /^(?:"(?:%~dp0|%dp0%|\$basedir[\\/])?[\\/]?(?:node(?:\.exe|\$exe)?)"|"(?:[a-zA-Z]:[^"%$\r\n]*|\/[^"%$\r\n]*)[\\/]node(?:\.exe)?"|(?:node(?:\.exe)?)|"%_prog%")$/i;
      if (!isJs || !nodePrefixRe.test(beforeRaw)) {
        throw new UnsupportedWindowsShimError(
          shimPath,
          'contains extra arguments or non-node prefix before target',
        );
      }
    }

    let resolvedTargetPath: string | undefined;
    if (/^(?:%~dp0|%dp0%|\$basedir[\\/])/i.test(rawTarget)) {
      const relPart = rawTarget.replace(/^(?:%~dp0|%dp0%|\$basedir)[\\/]*/i, '');
      if (/[%$]/.test(relPart)) {
        throw new UnsupportedWindowsShimError(shimPath, 'contains unexpanded variables in target');
      }
      resolvedTargetPath = resolveRelativeToShimDir(shimPath, relPart, hostEnv);
    } else {
      resolvedTargetPath = resolveAbsoluteLiteralInShim(rawTarget, hostEnv);
    }

    if (!resolvedTargetPath) {
      throw new UnsupportedWindowsShimError(
        shimPath,
        'contains unresolvable variable or relative path',
      );
    }
    resolvedTargets.push({ targetHostPath: resolvedTargetPath, isJs });
  }

  // Verify no line passes extra fixed flags right before `%*` / `$args` (e.g. `"%~dp0foo.exe" --extra %*`)
  if (resolvedTargets.length === 0) {
    throw new UnsupportedWindowsShimError(
      shimPath,
      'no literal .exe or .js/.mjs/.cjs forwarder target found',
    );
  }

  const uniquePaths = [...new Set(resolvedTargets.map((t) => t.targetHostPath))];
  if (uniquePaths.length !== 1) {
    throw new UnsupportedWindowsShimError(shimPath, 'multiple distinct forwarder targets found');
  }

  const target = resolvedTargets[0]!;
  if (!existsSync(target.targetHostPath) || !isRegularFileSync(target.targetHostPath)) {
    throw new UnsupportedWindowsShimError(
      shimPath,
      `forwarded target does not exist: ${target.targetHostPath}`,
    );
  }

  if (!target.isJs) {
    return {
      executable: target.targetHostPath,
      prefixArgs: [],
      entrypointPath: target.targetHostPath,
      unwrappedShimPath: shimPath,
    };
  }

  const nodeExe = findNodeExecutableForShim(shimPath, hostEnv, options?.nodeExecOverride);
  if (!nodeExe) {
    throw new UnsupportedWindowsShimError(
      shimPath,
      'Windows node.exe could not be located to run forwarded JavaScript entrypoint from WSL',
    );
  }

  const scriptArgForNode =
    hostEnv.isWsl && /\.exe$/i.test(nodeExe)
      ? wslToWindowsPath(target.targetHostPath, hostEnv)
      : target.targetHostPath;

  return {
    executable: nodeExe,
    prefixArgs: [scriptArgForNode],
    entrypointPath: target.targetHostPath,
    unwrappedShimPath: shimPath,
  };
}

import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { promisify } from 'node:util';
import type { ResolvedRuntime } from '../types.js';

const execFileAsync = promisify(execFile);

export interface HostEnvironment {
  readonly platform: NodeJS.Platform;
  readonly isWsl: boolean;
  readonly wslDistroName?: string;
  readonly wslMirroredNetworking?: boolean;
  readonly hostRuntime: ResolvedRuntime;
  readonly windowsMountRoot: string;
  readonly windowsUserDirs: readonly string[];
  readonly explicitWindowsUserDirs?: boolean;
}

let cachedHostEnv: HostEnvironment | undefined;
const lazyWinUserDirsByMountRoot = new Map<string, Promise<readonly string[]>>();

function mapWindowsDriveToMount(winPath: string, windowsMountRoot: string): string | undefined {
  const driveMatch = /^([a-zA-Z]):(?:[\\/](.*))?$/.exec(winPath);
  if (!driveMatch || !driveMatch[1]) return undefined;
  const drive = driveMatch[1].toLowerCase();
  const sub = driveMatch[2] ? driveMatch[2].replace(/\\/g, '/') : '';
  const base = windowsMountRoot.replace(/\/+$/, '');
  return sub.length > 0 ? posix.normalize(`${base}/${drive}/${sub}`) : `${base}/${drive}`;
}

/**
 * Fast, non-blocking check for the current Windows user directory in WSL without spawning
 * `cmd.exe` on the daemon event loop (checks `USERPROFILE` env or exact username match).
 * When Linux and Windows account names differ, `resolveWindowsUserDirsAsync` queries
 * `cmd.exe /d /c echo %USERPROFILE%` lazily off the event loop and caches the result.
 */
function detectImmediateWindowsUserDirs(windowsMountRoot: string): string[] {
  const envProfile = process.env.USERPROFILE?.trim();
  if (envProfile) {
    const mapped = envProfile.startsWith('/')
      ? posix.normalize(envProfile)
      : mapWindowsDriveToMount(envProfile, windowsMountRoot);
    if (mapped && existsSync(mapped)) {
      return [mapped];
    }
  }

  const usersBase = `${windowsMountRoot.replace(/\/+$/, '')}/c/Users`;
  if (existsSync(usersBase)) {
    try {
      const linuxUser = userInfo().username.toLowerCase();
      const skipped = new Set(['public', 'default', 'default user', 'all users']);
      if (!skipped.has(linuxUser)) {
        for (const entry of readdirSync(usersBase, { withFileTypes: true })) {
          if (entry.isDirectory() && entry.name.toLowerCase() === linuxUser) {
            return [join(usersBase, entry.name)];
          }
        }
      }
    } catch {
      // Ignore unreadable /mnt/c/Users
    }
  }

  return [];
}

export async function resolveWindowsUserDirsAsync(
  hostEnv: HostEnvironment = detectHostEnvironment(),
): Promise<readonly string[]> {
  if (!hostEnv.isWsl) return [];
  if (hostEnv.windowsUserDirs.length > 0 || hostEnv.explicitWindowsUserDirs) {
    return hostEnv.windowsUserDirs;
  }

  const mountKey = hostEnv.windowsMountRoot.replace(/\/+$/, '') || '/mnt';
  let pending = lazyWinUserDirsByMountRoot.get(mountKey);
  if (!pending) {
    pending = (async () => {
      const cmdExe = `${mountKey}/c/Windows/System32/cmd.exe`;
      try {
        await stat(cmdExe);
        const { stdout } = await execFileAsync(cmdExe, ['/d', '/c', 'echo %USERPROFILE%'], {
          encoding: 'utf8',
          timeout: 1_500,
        });
        const out = stdout.trim();
        if (out && !out.includes('%USERPROFILE%')) {
          const mapped = mapWindowsDriveToMount(out, mountKey);
          if (mapped && (await stat(mapped)).isDirectory()) {
            if (cachedHostEnv && cachedHostEnv.windowsMountRoot === hostEnv.windowsMountRoot) {
              cachedHostEnv = { ...cachedHostEnv, windowsUserDirs: [mapped] };
            }
            return [mapped];
          }
        }
      } catch {
        // Interop unavailable
      }
      return detectImmediateWindowsUserDirs(mountKey);
    })();
    lazyWinUserDirsByMountRoot.set(mountKey, pending);
  }
  return pending;
}

export function detectHostEnvironment(overrides?: Partial<HostEnvironment>): HostEnvironment {
  if (overrides) {
    const platform = overrides.platform ?? process.platform;
    const isWsl = overrides.isWsl ?? false;
    const hostRuntime: ResolvedRuntime =
      overrides.hostRuntime ??
      (platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : isWsl ? 'wsl' : 'linux');
    return {
      platform,
      isWsl,
      ...(overrides.wslDistroName ? { wslDistroName: overrides.wslDistroName } : {}),
      ...(overrides.wslMirroredNetworking !== undefined
        ? { wslMirroredNetworking: overrides.wslMirroredNetworking }
        : {}),
      hostRuntime,
      windowsMountRoot: overrides.windowsMountRoot ?? '/mnt',
      windowsUserDirs: overrides.windowsUserDirs ?? [],
      ...(overrides.windowsUserDirs !== undefined ? { explicitWindowsUserDirs: true } : {}),
    };
  }
  if (cachedHostEnv) return cachedHostEnv;

  const platform = process.platform;
  let isWsl = false;
  const wslDistroName = process.env.WSL_DISTRO_NAME;

  if (platform === 'linux') {
    if (wslDistroName || process.env.WSL_INTEROP) {
      isWsl = true;
    } else if (existsSync('/proc/version')) {
      try {
        const ver = readFileSync('/proc/version', 'utf8').toLowerCase();
        isWsl = ver.includes('microsoft') || ver.includes('wsl');
      } catch {
        isWsl = false;
      }
    }
  }

  const windowsMountRoot = '/mnt';
  const windowsUserDirs = isWsl ? detectImmediateWindowsUserDirs(windowsMountRoot) : [];
  const wslMirroredNetworking = isWsl ? existsSync('/sys/class/net/loopback0') : undefined;

  const hostRuntime: ResolvedRuntime =
    platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : isWsl ? 'wsl' : 'linux';

  cachedHostEnv = {
    platform,
    isWsl,
    ...(wslDistroName ? { wslDistroName } : {}),
    ...(wslMirroredNetworking !== undefined ? { wslMirroredNetworking } : {}),
    hostRuntime,
    windowsMountRoot,
    windowsUserDirs,
  };
  return cachedHostEnv;
}

export function isWindowsPathMountInWsl(filePath: string, mountRoot = '/mnt'): boolean {
  const normalized = posix.normalize(filePath);
  const prefix = mountRoot.endsWith('/') ? mountRoot : `${mountRoot}/`;
  if (!normalized.startsWith(prefix)) return false;
  const rest = normalized.slice(prefix.length);
  return /^[a-zA-Z](\/|$)/.test(rest);
}

function isWindowsExecutableName(commandOrPath: string): boolean {
  return /\.(exe|cmd|bat|ps1)$/i.test(commandOrPath);
}

export function classifyExecutableRuntime(
  executablePath: string,
  hostEnv: HostEnvironment = detectHostEnvironment(),
): ResolvedRuntime {
  if (hostEnv.platform === 'win32') {
    if (/^wsl(\.exe)?$/i.test(win32.basename(executablePath))) return 'wsl';
    return 'windows';
  }
  if (hostEnv.isWsl) {
    if (
      isWindowsPathMountInWsl(executablePath, hostEnv.windowsMountRoot) ||
      isWindowsExecutableName(executablePath)
    ) {
      return 'windows';
    }
    return 'wsl';
  }
  return hostEnv.platform === 'darwin' ? 'darwin' : 'linux';
}

function mapPosixMountToWindowsDrive(normalized: string, hostEnv: HostEnvironment): string | undefined {
  const prefix = hostEnv.windowsMountRoot.endsWith('/')
    ? hostEnv.windowsMountRoot
    : `${hostEnv.windowsMountRoot}/`;
  if (normalized.startsWith(prefix)) {
    const rest = normalized.slice(prefix.length);
    const match = /^([a-zA-Z])(?:\/(.*))?$/.exec(rest);
    if (match && match[1]) {
      const drive = match[1].toUpperCase();
      const sub = match[2] ? match[2].replace(/\//g, '\\') : '';
      return `${drive}:\\${sub}`;
    }
  }
  return undefined;
}

function mapWslRootToUnc(normalized: string, hostEnv: HostEnvironment): string {
  const distro = hostEnv.wslDistroName || 'Ubuntu';
  const rel = normalized.replace(/^\/+/, '').replace(/\//g, '\\');
  return rel.length > 0 ? `\\\\wsl.localhost\\${distro}\\${rel}` : `\\\\wsl.localhost\\${distro}`;
}

/**
 * Pure, zero-subprocess POSIX -> Windows path translation (`/mnt/<drive>` -> `<DRIVE>:\`
 * and `/...` -> `\\wsl.localhost\<distro>\...`). Never blocks the daemon event loop.
 */
export function wslToWindowsPath(
  posixPath: string,
  hostEnv: HostEnvironment = detectHostEnvironment(),
): string {
  if (/^[a-zA-Z]:[\\/]/.test(posixPath) || posixPath.startsWith('\\\\')) {
    return posixPath;
  }
  const normalized = posix.normalize(posixPath);
  const fast = mapPosixMountToWindowsDrive(normalized, hostEnv);
  if (fast !== undefined) return fast;
  if (hostEnv.isWsl) {
    return mapWslRootToUnc(normalized, hostEnv);
  }
  return normalized;
}

/**
 * Pure, zero-subprocess checked Windows -> POSIX path translation.
 * Security invariant: `\\wsl.localhost\<distro>\...` is ONLY mapped to `/...` when
 * `<distro>` matches `hostEnv.wslDistroName` (case-insensitively); foreign UNC or
 * unconvertible strings return `undefined`.
 */
export function windowsToWslPathChecked(
  winPath: string,
  hostEnv: HostEnvironment = detectHostEnvironment(),
): string | undefined {
  if (winPath.startsWith('/')) {
    return posix.normalize(winPath);
  }
  const driveMapped = mapWindowsDriveToMount(winPath, hostEnv.windowsMountRoot);
  if (driveMapped !== undefined) {
    return driveMapped;
  }

  const uncMatch = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i.exec(winPath);
  if (uncMatch) {
    const uncDistro = uncMatch[1] ?? '';
    if (
      hostEnv.wslDistroName &&
      uncDistro.toLowerCase() === hostEnv.wslDistroName.toLowerCase()
    ) {
      const sub = uncMatch[2] ? uncMatch[2].replace(/\\/g, '/') : '';
      return posix.normalize(`/${sub}`);
    }
    return undefined;
  }

  return undefined;
}

export function windowsToWslPath(
  winPath: string,
  hostEnv: HostEnvironment = detectHostEnvironment(),
): string {
  return windowsToWslPathChecked(winPath, hostEnv) ?? winPath;
}

export async function translatePathForTargetAsync(
  hostPath: string,
  targetRuntime: ResolvedRuntime,
  hostEnv: HostEnvironment = detectHostEnvironment(),
): Promise<string> {
  if (hostEnv.isWsl && targetRuntime === 'windows') {
    return wslToWindowsPath(hostPath, hostEnv);
  }
  if (hostEnv.platform === 'win32' && (targetRuntime === 'wsl' || targetRuntime === 'linux')) {
    return windowsToWslPath(hostPath, hostEnv);
  }
  return hostPath;
}

export function translatePathFromTargetChecked(
  targetPath: string,
  targetRuntime: ResolvedRuntime,
  hostEnv: HostEnvironment = detectHostEnvironment(),
): string | undefined {
  if (!targetPath || targetPath.includes('\0')) return undefined;
  if (hostEnv.isWsl && targetRuntime === 'windows') {
    return windowsToWslPathChecked(targetPath, hostEnv);
  }
  if (hostEnv.platform === 'win32' && (targetRuntime === 'wsl' || targetRuntime === 'linux')) {
    if (/^[a-zA-Z]:[\\/]/.test(targetPath) || targetPath.startsWith('\\\\')) {
      return targetPath;
    }
    if (!targetPath.startsWith('/')) return undefined;
    const fast = mapPosixMountToWindowsDrive(posix.normalize(targetPath), hostEnv);
    if (fast !== undefined) return fast;
    if (hostEnv.wslDistroName) {
      return mapWslRootToUnc(posix.normalize(targetPath), hostEnv);
    }
    return undefined;
  }
  if (hostEnv.platform !== 'win32') {
    if (/^[a-zA-Z]:(?:[\\/]|$)/.test(targetPath) || targetPath.startsWith('\\\\')) {
      return undefined;
    }
  } else if (targetPath.startsWith('/') && !targetPath.startsWith('//')) {
    return undefined;
  }
  return targetPath;
}

export function translatePathFromTarget(
  targetPath: string,
  targetRuntime: ResolvedRuntime,
  hostEnv: HostEnvironment = detectHostEnvironment(),
): string {
  return translatePathFromTargetChecked(targetPath, targetRuntime, hostEnv) ?? targetPath;
}

export interface WslEnvEntry {
  readonly key: string;
  readonly flag?: 'u' | 'p' | 'l' | 'w';
}

export function mergeWslEnv(
  existingWslEnv: string | undefined,
  entries: readonly WslEnvEntry[],
): string {
  const map = new Map<string, string>();
  if (existingWslEnv) {
    for (const rawPart of existingWslEnv.split(':')) {
      const part = rawPart.trim();
      if (!part) continue;
      const slashIdx = part.indexOf('/');
      const key = slashIdx >= 0 ? part.slice(0, slashIdx) : part;
      if (key) map.set(key.toUpperCase(), part);
    }
  }
  for (const entry of entries) {
    if (!entry.key) continue;
    const formatted = entry.flag ? `${entry.key}/${entry.flag}` : entry.key;
    map.set(entry.key.toUpperCase(), formatted);
  }
  return Array.from(map.values()).join(':');
}

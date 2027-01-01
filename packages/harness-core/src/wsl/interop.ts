import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, posix, win32 } from 'node:path';
import type { HarnessRuntimeCache } from '../cache.js';
import type { ResolvedRuntime } from '../types.js';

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

export function mapWindowsDriveToMount(
  winPath: string,
  windowsMountRoot: string,
): string | undefined {
  const driveMatch = /^([a-zA-Z]):(?:[\\/](.*))?$/.exec(winPath);
  if (!driveMatch || !driveMatch[1]) return undefined;
  const drive = driveMatch[1].toLowerCase();
  const sub = driveMatch[2] ? driveMatch[2].replace(/\\/g, '/') : '';
  const base = windowsMountRoot.replace(/\/+$/, '');
  return sub.length > 0 ? posix.normalize(`${base}/${drive}/${sub}`) : `${base}/${drive}`;
}

export function detectImmediateWindowsUserDirs(
  windowsMountRoot: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const envProfile = env.USERPROFILE?.trim();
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

export function detectHostEnvironment(overrides?: Partial<HostEnvironment>): HostEnvironment {
  if (overrides) {
    const platform = overrides.platform ?? process.platform;
    const isWsl = overrides.isWsl ?? false;
    const hostRuntime: ResolvedRuntime =
      overrides.hostRuntime ??
      (platform === 'win32'
        ? 'windows'
        : platform === 'darwin'
          ? 'darwin'
          : isWsl
            ? 'wsl'
            : 'linux');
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
    platform === 'win32'
      ? 'windows'
      : platform === 'darwin'
        ? 'darwin'
        : isWsl
          ? 'wsl'
          : 'linux';

  return {
    platform,
    isWsl,
    ...(wslDistroName ? { wslDistroName } : {}),
    ...(wslMirroredNetworking !== undefined ? { wslMirroredNetworking } : {}),
    hostRuntime,
    windowsMountRoot,
    windowsUserDirs,
  };
}

export function isWindowsPathMountInWsl(filePath: string, mountRoot = '/mnt'): boolean {
  const normalized = posix.normalize(filePath.replace(/\\/g, '/'));
  const cleanMount = posix.normalize(mountRoot.replace(/\\/g, '/'));
  const prefix = cleanMount.endsWith('/') ? cleanMount : `${cleanMount}/`;
  if (!normalized.startsWith(prefix)) return false;
  const rest = normalized.slice(prefix.length);
  return /^[a-zA-Z](\/|$)/.test(rest);
}

function readWorkspaceParent(parent: string, cache?: HarnessRuntimeCache): readonly string[] {
  const { dev, ino, mtimeNs } = statSync(parent, { bigint: true });
  const stamp = [dev, ino, mtimeNs].join(':');
  const cached = cache?.getWorkspaceParentNames(parent, stamp);
  if (cached) return cached;
  const names = readdirSync(parent);
  cache?.setWorkspaceParentNames(parent, stamp, names);
  return names;
}

export function resolveWslWorkspaceCase(
  cwd: string,
  host = detectHostEnvironment(),
  cache?: HarnessRuntimeCache,
): string {
  if (
    !host.isWsl ||
    !isWindowsPathMountInWsl(cwd, host.windowsMountRoot) ||
    cwd !== posix.normalize(cwd)
  ) {
    return cwd;
  }
  const [drive, ...parts] = posix.relative(host.windowsMountRoot, cwd).split('/');
  if (!drive || !parts.length) return cwd;
  let parent = posix.join(host.windowsMountRoot, drive);
  try {
    for (const part of parts) {
      const names = readWorkspaceParent(parent, cache);
      if (names.includes(part)) {
        parent = posix.join(parent, part);
        continue;
      }
      const folded = part.toLowerCase();
      const matches = names.filter((name) => name.toLowerCase() === folded);
      if (matches.length !== 1) return cwd;
      const candidate = posix.join(parent, matches[0]!);
      const from = lstatSync(posix.join(parent, part), { bigint: true });
      const to = lstatSync(candidate, { bigint: true });
      if (!from.ino || from.dev !== to.dev || from.ino !== to.ino) return cwd;
      parent = candidate;
    }
    return parent;
  } catch {
    return cwd;
  }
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

function mapPosixMountToWindowsDrive(
  normalized: string,
  hostEnv: HostEnvironment,
): string | undefined {
  const cleanPath = posix.normalize(normalized.replace(/\\/g, '/'));
  const cleanMount = posix.normalize(hostEnv.windowsMountRoot.replace(/\\/g, '/'));
  const prefix = cleanMount.endsWith('/') ? cleanMount : `${cleanMount}/`;
  if (cleanPath.startsWith(prefix)) {
    const rest = cleanPath.slice(prefix.length);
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

export function wslToWindowsPath(
  posixPath: string,
  hostEnv: HostEnvironment = detectHostEnvironment(),
): string {
  const fastMounted = mapPosixMountToWindowsDrive(posixPath, hostEnv);
  if (fastMounted !== undefined) return fastMounted;
  if (/^[a-zA-Z]:[\\/]/.test(posixPath) || posixPath.startsWith('\\\\')) {
    return posixPath;
  }
  const normalized = posix.normalize(posixPath);
  if (hostEnv.isWsl) {
    return mapWslRootToUnc(normalized, hostEnv);
  }
  return normalized;
}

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

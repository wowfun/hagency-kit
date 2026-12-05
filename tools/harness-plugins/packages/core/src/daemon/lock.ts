import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { readLinuxProcStartToken } from '../process/supervisor.js';

export interface AcquiredDaemonLock {
  readonly fd: number;
  readonly token: string;
  readonly dev: number;
  readonly ino: number;
}

export function isLockHolderPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function acquireExclusiveLock(lockFile: string): AcquiredDaemonLock {
  const fd = openSync(lockFile, 'wx', 0o600);
  const token = randomUUID();
  const startToken = readLinuxProcStartToken(process.pid);
  try {
    writeSync(
      fd,
      JSON.stringify({
        token,
        pid: process.pid,
        ...(startToken ? { startToken } : {}),
        createdAt: Date.now(),
      }),
    );
  } catch {
    // Best-effort metadata write
  }
  let dev = 0;
  let ino = 0;
  try {
    const st = fstatSync(fd);
    dev = st.dev;
    ino = st.ino;
  } catch {}
  return { fd, token, dev, ino };
}

function inspectStaleOrDeadLock(
  lockFile: string,
  maxLiveLeaseMs?: number,
): {
  readonly stale: boolean;
  readonly stat?: Stats;
} {
  let st: Stats;
  let raw: string;
  try {
    st = statSync(lockFile);
    const ageMs = Date.now() - st.mtimeMs;
    // Allow 100ms for a fresh locker between `openSync('wx')` and `writeSync(pid)`
    if (ageMs < 100) return { stale: false };
    raw = readFileSync(lockFile, 'utf8').trim();
    if (!raw) return { stale: ageMs > 500, stat: st };
  } catch {
    return { stale: false };
  }

  const ageMs = Date.now() - st.mtimeMs;
  let parsed: { pid?: unknown; startToken?: unknown };
  try {
    parsed = JSON.parse(raw) as { pid?: unknown; startToken?: unknown };
  } catch {
    // Malformed non-empty lock metadata: recover once past initial write window
    return { stale: ageMs > 1_000, stat: st };
  }

  if (typeof parsed.pid === 'number') {
    if (!isLockHolderPidAlive(parsed.pid)) {
      return { stale: true, stat: st };
    }
    if (process.platform === 'linux' && typeof parsed.startToken === 'string') {
      const liveStartToken = readLinuxProcStartToken(parsed.pid);
      if (!liveStartToken || liveStartToken !== parsed.startToken) {
        return { stale: true, stat: st };
      }
    }
    if (maxLiveLeaseMs !== undefined && ageMs > maxLiveLeaseMs) {
      return { stale: true, stat: st };
    }
    // Never steal a mutex lock held by a verified live process
    return { stale: false };
  }
  return { stale: ageMs > 1_000, stat: st };
}

function evictVerifiedStaleLock(lockFile: string, expectedStat: Stats): boolean {
  try {
    const current = statSync(lockFile);
    if (
      current.mtimeMs !== expectedStat.mtimeMs ||
      (expectedStat.ino !== 0 &&
        current.ino !== 0 &&
        (current.dev !== expectedStat.dev || current.ino !== expectedStat.ino))
    ) {
      return false;
    }
    const trashPath = `${lockFile}.stale-${process.pid}-${randomUUID()}`;
    renameSync(lockFile, trashPath);
    rmSync(trashPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function tryAcquireMutexLock(lockFile: string): AcquiredDaemonLock | undefined {
  try {
    return acquireExclusiveLock(lockFile);
  } catch {
    const check = inspectStaleOrDeadLock(lockFile, undefined);
    if (check.stale && check.stat && evictVerifiedStaleLock(lockFile, check.stat)) {
      try {
        return acquireExclusiveLock(lockFile);
      } catch {}
    }
    return undefined;
  }
}

export function tryAcquireDaemonLock(
  lockFile: string,
  connectTimeoutMs = 8_000,
): AcquiredDaemonLock | undefined {
  try {
    return acquireExclusiveLock(lockFile);
  } catch {
    const maxLiveLeaseMs = Math.max(connectTimeoutMs * 4, 30_000);
    const check = inspectStaleOrDeadLock(lockFile, maxLiveLeaseMs);
    if (check.stale && check.stat && evictVerifiedStaleLock(lockFile, check.stat)) {
      try {
        return acquireExclusiveLock(lockFile);
      } catch {}
    }
    return undefined;
  }
}

function isLockStillOwnedOnDisk(lock: AcquiredDaemonLock, lockFile: string): boolean {
  try {
    const st = statSync(lockFile);
    if (lock.ino !== 0 && st.ino !== 0 && (st.dev !== lock.dev || st.ino !== lock.ino)) {
      return false;
    }
    const raw = readFileSync(lockFile, 'utf8').trim();
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { token?: unknown };
    return parsed.token === lock.token;
  } catch {
    return false;
  }
}

export function releaseDaemonLock(lock: AcquiredDaemonLock | undefined, lockFile: string): void {
  if (!lock) return;
  const ownedBeforeClose = isLockStillOwnedOnDisk(lock, lockFile);
  try {
    closeSync(lock.fd);
  } catch {}
  if (!ownedBeforeClose || !isLockStillOwnedOnDisk(lock, lockFile)) {
    return;
  }
  try {
    rmSync(lockFile, { force: true });
  } catch {}
}

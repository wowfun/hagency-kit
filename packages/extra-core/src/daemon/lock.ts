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
import { readLinuxProcStartToken } from '@hagency/harness-core';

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

function acquireExclusiveLock(
  lockFile: string,
  extraMeta?: Readonly<Record<string, unknown>>,
): AcquiredDaemonLock {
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
        ...(extraMeta ?? {}),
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
  readonly holderPid?: number;
} {
  let st: Stats;
  let raw: string;
  try {
    st = statSync(lockFile);
    const ageMs = Date.now() - st.mtimeMs;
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
    return { stale: ageMs > 1_000, stat: st };
  }

  if (typeof parsed.pid === 'number') {
    if (!isLockHolderPidAlive(parsed.pid)) {
      return { stale: true, stat: st, holderPid: parsed.pid };
    }
    if (process.platform === 'linux' && typeof parsed.startToken === 'string') {
      const liveStartToken = readLinuxProcStartToken(parsed.pid);
      if (!liveStartToken || liveStartToken !== parsed.startToken) {
        return { stale: true, stat: st, holderPid: parsed.pid };
      }
    }
    if (maxLiveLeaseMs !== undefined && ageMs > maxLiveLeaseMs) {
      return { stale: true, stat: st, holderPid: parsed.pid };
    }
    return { stale: false, holderPid: parsed.pid };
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

/**
 * Cross-protocol `<persistDir>/store-writer.lock` single-writer mutex for
 * `RetainedTranscriptStore` and `NativePrivacyTombstoneStore`.
 * Never steals a lock held by a verified live PID (+ Linux `/proc` startToken);
 * waits up to `waitTimeoutMs` for an older draining daemon to release the store.
 */
export function tryAcquireStoreWriterLockOnce(
  lockFile: string,
  meta?: Readonly<Record<string, unknown>>,
):
  | { readonly acquired: true; readonly lock: AcquiredDaemonLock }
  | { readonly acquired: false; readonly holderPid?: number } {
  try {
    return { acquired: true, lock: acquireExclusiveLock(lockFile, meta) };
  } catch {
    const check = inspectStaleOrDeadLock(lockFile, undefined);
    if (check.stale && check.stat && evictVerifiedStaleLock(lockFile, check.stat)) {
      try {
        return { acquired: true, lock: acquireExclusiveLock(lockFile, meta) };
      } catch {}
    }
    return {
      acquired: false,
      ...(check.holderPid !== undefined ? { holderPid: check.holderPid } : {}),
    };
  }
}

export async function acquireStoreWriterLock(
  lockFile: string,
  options?: {
    readonly waitTimeoutMs?: number;
    readonly protocolVersion?: number;
    readonly runtimeBuildId?: string;
  },
): Promise<AcquiredDaemonLock> {
  const waitTimeoutMs = options?.waitTimeoutMs ?? 12_000;
  const meta = {
    ...(options?.protocolVersion !== undefined
      ? { protocolVersion: options.protocolVersion }
      : {}),
    ...(options?.runtimeBuildId ? { runtimeBuildId: options.runtimeBuildId } : {}),
  };

  const first = tryAcquireStoreWriterLockOnce(lockFile, meta);
  if (first.acquired) {
    return first.lock;
  }

  const deadline = Date.now() + Math.max(0, waitTimeoutMs);
  let lastHolderPid = first.holderPid;
  let backoffMs = 30;
  while (Date.now() < deadline) {
    await new Promise<void>((r) => setTimeout(r, backoffMs));
    backoffMs = Math.min(backoffMs + 20, 150);
    const attempt = tryAcquireStoreWriterLockOnce(lockFile, meta);
    if (attempt.acquired) {
      return attempt.lock;
    }
    if (attempt.holderPid !== undefined) {
      lastHolderPid = attempt.holderPid;
    }
  }

  throw new Error(
    `STORE_WRITER_LOCKED: Persistent store lock "${lockFile}" is held by another live daemon${
      lastHolderPid ? ` (pid=${lastHolderPid})` : ''
    }.`,
  );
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
  try {
    closeSync(lock.fd);
  } catch {}
  if (!isLockStillOwnedOnDisk(lock, lockFile)) {
    return;
  }
  try {
    rmSync(lockFile, { force: true });
  } catch {}
}

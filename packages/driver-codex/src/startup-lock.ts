function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Codex session startup aborted by caller'));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Codex session startup aborted by caller'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Matches ONLY genuine transient SQLite lock/busy errors during concurrent `codex app-server`
 * state DB initialization — never permanent errors such as wrapped `sqlite_corrupt` or malformed DBs.
 */
export function isPermanentCodexSqliteFatalError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('sqlite_corrupt') ||
    msg.includes('disk image malformed') ||
    msg.includes('database disk image is malformed') ||
    msg.includes('not a database')
  );
}

export function isCodexSqliteContentionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  if (
    isPermanentCodexSqliteFatalError(err) ||
    msg.includes('corrupt') ||
    msg.includes('malformed') ||
    msg.includes('permission denied') ||
    msg.includes('readonly database')
  ) {
    return false;
  }
  return (
    msg.includes('database is locked') ||
    msg.includes('database table is locked') ||
    msg.includes('database schema is locked') ||
    msg.includes('sqlite_busy') ||
    msg.includes('sqlite_locked')
  );
}

export interface RetrySqliteOptions {
  readonly deadlineAt: number;
  readonly signal?: AbortSignal;
  readonly maxAttempts?: number;
}

export async function retryCodexStartupOnSqliteContention<T>(
  fn: (remainingMs: number) => Promise<T>,
  options: RetrySqliteOptions,
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 4;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      throw options.signal.reason;
    }
    const remainingMs = Math.max(1, options.deadlineAt - Date.now());
    try {
      return await fn(remainingMs);
    } catch (err: unknown) {
      const hasBudget = options.deadlineAt - Date.now() > 250;
      if (
        attempt < maxAttempts &&
        !options.signal?.aborted &&
        hasBudget &&
        isCodexSqliteContentionError(err)
      ) {
        const jitterMs = 100 + attempt * 150 + Math.floor(Math.random() * 120);
        await sleepWithAbort(jitterMs, options.signal);
        continue;
      }
      throw err;
    }
  }

  throw new Error('Codex startup exhausted retry attempts');
}

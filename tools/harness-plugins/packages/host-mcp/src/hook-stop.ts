import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const __dirname = dirname(fileURLToPath(import.meta.url));

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Zero-import fast-path Stop hook:
 * - On normal turn completions (99.9% of turns), reads stdin and exits with `{}` without
 *   dynamically loading `@hagency/subagent-core` or touching any IPC socket.
 * - On `USER_CANCELED`, lazily loads `DaemonClient`, skips connecting on POSIX when no
 *   socket file exists, and scopes `interruptByOwner` to `--driver` (`acp` or `codex`)
 *   so dual-plugin installations never send duplicate cancellation RPCs for the same session.
 */
export async function runStopHook(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  try {
    const raw = await readStdinText();
    if (raw.includes('USER_CANCELED')) {
      const payload = JSON.parse(raw) as Record<string, unknown>;
      const terminationReason = payload.terminationReason;
      const conversationId = payload.conversationId;

      if (
        terminationReason === 'USER_CANCELED' &&
        typeof conversationId === 'string' &&
        conversationId.length > 0
      ) {
        const { values } = parseArgs({
          args: [...argv],
          options: {
            driver: { type: 'string' },
            'state-dir': { type: 'string' },
          },
          strict: false,
        });
        const customStateDir =
          typeof values['state-dir'] === 'string' ? values['state-dir'] : undefined;
        const driverFilter =
          values.driver === 'acp' || values.driver === 'codex' ? values.driver : undefined;

        const { DaemonClient, resolveDaemonPaths } = await import('@hagency/subagent-core');
        const paths = resolveDaemonPaths(customStateDir);
        if (process.platform === 'win32' || existsSync(paths.socketPath)) {
          const client = new DaemonClient({
            daemonEntryScript: join(__dirname, 'daemon-main.js'),
            customStateDir,
            ...(driverFilter ? { expectedDriver: driverFilter } : {}),
            autoStart: false,
          });
          await client.interruptByOwner(conversationId, false, driverFilter).catch(() => {});
        }
      }
    }
  } catch {
    // Hooks fail open per Antigravity contract; never block host termination.
  }

  process.stdout.write('{}\n');
}

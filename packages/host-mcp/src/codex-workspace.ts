import { statSync } from 'node:fs';
import { join } from 'node:path';
import type WebSocketType from 'ws';
import { codexOwner, isReservedOwner } from './hosts.js';

let cachedWsCtorPromise: Promise<typeof WebSocketType> | undefined;
function loadWebSocketCtor(): Promise<typeof WebSocketType> {
  cachedWsCtorPromise ??= import('ws').then((m) => m.default);
  return cachedWsCtorPromise;
}

// New threads and a restarting Desktop server can become available shortly after a miss.
const recentMisses = new Map<string, number>();
const RETRY_MS = 5_000;

// A new Desktop thread may be loaded in the WSL daemon before its rollout exists.
// Use only the profile's existing local control socket and never resume the thread.
export async function readDesktopWorkspace(
  home: string,
  owner: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (process.platform === 'win32' || signal?.aborted || !isReservedOwner(owner)) return undefined;
  const socket = join(home, 'app-server-control', 'app-server-control.sock');
  if (!statSync(socket, { throwIfNoEntry: false })?.isSocket()) return undefined;
  const key = socket + '\0' + owner;
  if ((recentMisses.get(key) ?? 0) > Date.now()) return undefined;
  const threadId = owner.slice('codex-'.length);
  const WebSocket = await loadWebSocketCtor();
  if (signal?.aborted) return undefined;
  const cwd = await new Promise<string | undefined>((resolve) => {
    const ws = new WebSocket(`ws+unix://${socket}:/`, { maxPayload: 512 * 1024, perMessageDeflate: false });
    const stop = () => finish();
    const timer = setTimeout(stop, 1200);
    let initialized = false;
    function finish(cwd?: string) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      ws.off('close', stop);
      ws.removeAllListeners('message');
      resolve(cwd);
      ws.terminate();
    }
    signal?.addEventListener('abort', stop, { once: true });
    ws.on('error', stop);
    ws.once('close', stop);
    ws.once('open', () => {
      ws.send(JSON.stringify({
        id: 1, method: 'initialize',
        params: { clientInfo: { name: 'hagency_extra', title: 'Extra Harness', version: '0.1.0' } },
      }));
    });
    ws.on('message', (data) => {
      try {
        const { id, result, error } = JSON.parse(data.toString());
        if (id !== (initialized ? 2 : 1)) return;
        if (error || !result) return stop();
        if (!initialized) {
          initialized = true;
          ws.send(JSON.stringify({ method: 'initialized' }));
          ws.send(JSON.stringify({ id: 2, method: 'thread/read', params: { threadId, includeTurns: false } }));
          return;
        }
        const thread = result.thread;
        finish(codexOwner(thread?.id) === owner && typeof thread?.cwd === 'string' ? thread.cwd : undefined);
      } catch {
        stop();
      }
    });
  });
  recentMisses.delete(key);
  if (!cwd && !signal?.aborted) {
    if (recentMisses.size >= 64) recentMisses.delete(recentMisses.keys().next().value!);
    recentMisses.set(key, Date.now() + RETRY_MS);
  }
  return cwd;
}

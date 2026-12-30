import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { MAX_IPC_LINE_BYTES, NdjsonLineFramer } from '@hagency/extra-core';
import type { McpCallToolResult } from './mcp-server.js';
import { META_BOOTSTRAP_KEY, UiLeaseError, VIEW_AUTH_ARG_KEY } from './ui-lease-registry.js';

const execFileAsync = promisify(execFile);
const wsl = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe');
const local = 'local';
const targetFile = 'sidebar-environment.json';

export function parseDistributions(bytes: Buffer): string[] {
  const names = bytes.toString(bytes.includes(0) ? 'utf16le' : 'utf8').split(/\r?\n/);
  return [...new Set(names.map(s => s.trim()).filter(name =>
    name && !name.startsWith('-') && !/[\x00-\x1f\\/]/.test(name) && !/^docker-desktop(?:-data)?$/i.test(name),
  ))];
}

let cachedWinDistros: { readonly expiresAt: number; readonly names: string[] } | undefined;

async function distributions(): Promise<string[]> {
  if (process.platform !== 'win32') return [];
  const now = Date.now();
  if (cachedWinDistros && now < cachedWinDistros.expiresAt) {
    return cachedWinDistros.names;
  }
  try {
    const { stdout } = await execFileAsync(wsl, ['--list', '--quiet'], {
      windowsHide: true, encoding: 'buffer', timeout: 3500, maxBuffer: 128 * 1024,
    });
    const names = parseDistributions(stdout);
    cachedWinDistros = { expiresAt: now + 10_000, names };
    return names;
  } catch {
    return [];
  }
}

// Run the same packaged JS in Linux. No interpolation of commands, paths or distro names.
// Avoid shell startup files that print to stdout or depend on an interactive terminal.
const launchScript = `
set -e
export PATH="$HOME/.local/bin:$HOME/.opencode/bin:$PATH"
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  export NVM_DIR="$HOME/.nvm"
  . "$NVM_DIR/nvm.sh" --no-use >&2
  nvm use --silent default >&2 || true
fi
command -v node >/dev/null || exit 71
entry=$(wslpath -u "$1") || exit 72
[ -r "$entry" ] || exit 72
data="$HOME/.codex/plugins/data/agent-plugins/$2"
exec node "$entry" --shared --data-dir "$data"
`;

function spawnWorker(distro: string, dataDir: string) {
  const entry = fileURLToPath(new URL('../../mcp-entry.mjs', import.meta.url));
  const key = basename(dataDir);
  if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error('Invalid Codex plugin data directory.');
  return spawn(wsl, ['--distribution', distro, '--cd', '~', '--exec', '/bin/bash',
    '--noprofile', '--norc', '-c', launchScript, 'extra-harness', entry, key], {
    windowsHide: true, stdio: 'pipe', windowsVerbatimArguments: false,
  });
}

type Params = Record<string, unknown>;
type Reply = (error?: Error, value?: unknown) => void;

// Each private workbench gets an independent Linux MCP connection. Only its public
// workbench operations are forwarded; the Linux lease never leaves this process.
export class SidebarWorker {
  private readonly threadId = randomUUID();
  private readonly pending = new Map<number, Reply>();
  private seq = 0;
  private failure?: Error;
  private lease?: string;
  private idle?: NodeJS.Timeout;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    const framer = new NdjsonLineFramer(MAX_IPC_LINE_BYTES, line => {
      try {
        const message = JSON.parse(line);
        if (typeof message?.id !== 'number') return;
        const error = message.error ? new Error('WSL rejected the workbench request.') : undefined;
        this.pending.get(message.id)?.(error, message.result);
      } catch {
        this.close(new Error('Invalid response from the WSL workbench.'));
      }
    }, () => this.close(new Error('Oversized response from the WSL workbench.')));
    child.stdout.on('data', chunk => framer.push(chunk));
    child.stderr.resume();
    child.on('error', () => this.close());
    child.stdin.on('error', () => this.close());
    child.stdout.on('error', () => this.close());
    child.once('close', code => this.close(new Error(code === 71
      ? 'Node.js was not found in the WSL distribution.'
      : code === 72 ? 'The Windows plugin directory is not mounted in WSL.'
      : 'WSL workbench disconnected. Reconnect or choose Windows Local.')));
  }

  close(error = new Error('WSL workbench disconnected. Reconnect or choose Windows Local.')) {
    if (this.failure) return;
    this.failure = error;
    clearTimeout(this.idle);
    for (const finish of this.pending.values()) finish(error);
    this.child.stdin.end();
    if (this.child.exitCode === null) this.child.kill();
  }

  private send(message: Params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  private request<T>(method: string, params: Params, signal: AbortSignal): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    signal.throwIfAborted();
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(), 30 * 60_000).unref();
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const cancel = () => {
        this.send({ method: 'notifications/cancelled', params: { requestId: id } });
        finish(new Error(signal.aborted ? 'WSL request cancelled.' : 'WSL request timed out.'));
      };
      const timer = setTimeout(cancel, this.lease ? 180_000 : 12_000);
      const finish: Reply = (error, value) => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        if (error) reject(error);
        else resolve(value as T);
      };
      this.pending.set(id, finish);
      signal.addEventListener('abort', cancel, { once: true });
      this.send({ id, method, params });
    });
  }

  private tool(name: string, args: Params, signal: AbortSignal) {
    return this.request<McpCallToolResult>('tools/call', {
      name, arguments: args, _meta: { threadId: this.threadId },
    }, signal);
  }

  async activate(signal: AbortSignal) {
    const activationSignal = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
    await this.request('initialize', {
      protocolVersion: '2025-06-18',
      clientInfo: { name: 'extra-harness-sidebar', version: '1' },
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    }, activationSignal);
    this.send({ method: 'notifications/initialized' });
    const launch = await this.tool('open_workbench', {}, activationSignal);
    const boot = launch._meta?.[META_BOOTSTRAP_KEY] as Params | undefined;
    if (!boot?.launchTicket) throw new Error('WSL workbench launch failed.');
    const resource = await this.request<{ contents: { text: string }[] }>(
      'resources/read', { uri: 'ui://extra/workbench.html' }, activationSignal,
    );
    const bootNonce = /name="extra-view-boot" content="([^"]+)"/.exec(resource.contents[0]?.text ?? '')?.[1];
    if (!bootNonce) throw new Error('WSL workbench resource unavailable.');
    const result = await this.tool('app_activate_view', {
      [VIEW_AUTH_ARG_KEY]: { bootNonce, launchTicket: boot.launchTicket, hostSurfaceCaps: {} },
    }, activationSignal);
    const sc = result.structuredContent;
    if (result.isError || typeof sc?.leaseToken !== 'string' || !sc.snapshot || sc.leaseScope !== 'workbench') {
      throw new Error(result.content[0]?.text ?? 'Could not activate the WSL workbench.');
    }
    this.lease = sc.leaseToken;
    return sc.snapshot;
  }

  call(name: string, args: Params, signal: AbortSignal) {
    if (!this.lease || !name.startsWith('app_') || name === 'app_activate_view') {
      throw new Error('Invalid WSL workbench operation.');
    }
    // Only request safe lease renewal when we know this operation was never sent.
    if (this.failure) throw new UiLeaseError('UI_LEASE_EXPIRED', this.failure.message);
    return this.tool(name, { ...args, [VIEW_AUTH_ARG_KEY]: { leaseToken: this.lease } }, signal);
  }
}

export class SidebarEnvironments {
  constructor(
    private readonly dataDir: string,
    private readonly list = distributions,
    private readonly spawnChild = spawnWorker,
  ) {}

  async choices(requested: unknown) {
    const available = [local, ...(await this.list()).map(name => 'wsl:' + name)];
    let current = local;
    if (requested !== undefined) {
      if (typeof requested !== 'string') throw new Error('Invalid sidebar environment.');
      current = requested;
    } else {
      try {
        const pref = JSON.parse(readFileSync(join(this.dataDir, targetFile), 'utf8'));
        if (typeof pref?.environment === 'string' && pref.environment.startsWith('wsl:') && pref.environment.length > 4) {
          current = pref.environment;
        }
      } catch {
        // Missing or malformed preferences must not prevent opening the local workbench.
      }
    }
    return { current, available };
  }

  open({ current, available }: { current: string; available: string[] }) {
    if (!available.includes(current)) throw new Error('WSL distribution unavailable. Retry or select Windows Local.');
    return current === local ? undefined : new SidebarWorker(this.spawnChild(current.slice(4), this.dataDir));
  }

  remember(environment: string) {
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const path = join(this.dataDir, targetFile);
    const temp = path + '.' + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify({ environment }) + '\n', { mode: 0o600, flag: 'wx' });
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
  }
}

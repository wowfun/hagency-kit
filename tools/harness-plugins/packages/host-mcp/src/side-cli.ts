import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  assertEffortIdentifier,
  assertPermissionTier,
  assertRuntimePreference,
  DaemonClient,
  isChooserGuardRequest,
  MAX_HOST_WAIT_MS,
  normalizeWorkspaceIdentityKey,
  resolveDefaultAgyPluginDataDir,
  type CallerPrincipalPayload,
  type OnApprovalRequest,
  type PendingActionRequest,
  type PendingActionResolution,
  type PermissionTier,
  type RuntimePreference,
  type SessionSummary,
  type WaitSnapshot,
} from '@hagency/subagent-core';
import {
  formatAgentsText,
  formatSessionsText,
  renderPendingRequestBlock,
  resolveBundledDaemonEntryScript,
} from './format.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MANAGED_BIN_MARKER = 'Managed by agy-extra-harness (side-cli --install-bin)';
const CLI_LAUNCHER_NAMES = ['agx', 'side-extra'] as const;
const DEFAULT_SIDE_TURN_TIMEOUT_MS = 30 * 60_000;
const MAX_SIDE_TURN_TIMEOUT_MS = 2 * 60 * 60_000;
const PAUSE_BUFFERED_INPUT_LINES = 256;
const PAUSE_BUFFERED_INPUT_CHARS = 64 * 1024;
const MAX_BUFFERED_INPUT_CHARS = 8 * 1024 * 1024;

function resolveSideEntryTargetScript(): string {
  const stagedLauncher = resolve(__dirname, '..', '..', 'side-entry.mjs');
  if (existsSync(stagedLauncher)) {
    return stagedLauncher;
  }
  return join(__dirname, 'side-cli.js');
}

function canonicalizePathIfExists(p: string): string {
  const abs = resolve(p);
  if (!existsSync(abs)) return abs;
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

interface ExistingLauncherBackup {
  readonly destPath: string;
  readonly kind: 'none' | 'file' | 'symlink';
  readonly content?: string;
  readonly mode?: number;
  readonly linkTarget?: string;
}

function inspectAndAuthorizeManagedBinDestination(
  destPath: string,
  targetScript: string,
): ExistingLauncherBackup {
  const st = lstatSync(destPath, { throwIfNoEntry: false });
  if (!st) {
    return { destPath, kind: 'none' };
  }
  if (st.isSymbolicLink()) {
    const rawTarget = readlinkSync(destPath);
    const resolvedLink = canonicalizePathIfExists(resolve(dirname(destPath), rawTarget));
    const canonicalTarget = canonicalizePathIfExists(targetScript);
    if (resolvedLink === canonicalTarget) {
      return { destPath, kind: 'symlink', linkTarget: rawTarget };
    }
    throw new Error(`Refusing to overwrite unrelated existing symlink at ${destPath}.`);
  }
  if (st.isFile()) {
    const existing = readFileSync(destPath, 'utf8');
    const lines = existing.split(/\r?\n/, 4);
    const hasExactManagedHeader = lines.some(
      (line) =>
        line.trim() === `# ${MANAGED_BIN_MARKER}` ||
        line.trim() === `REM ${MANAGED_BIN_MARKER}`,
    );
    if (hasExactManagedHeader) {
      return { destPath, kind: 'file', content: existing, mode: st.mode };
    }
  }
  throw new Error(`Refusing to overwrite existing non-managed file at ${destPath}.`);
}

export function installSideCliLaunchers(options: {
  readonly binDir?: string;
  readonly targetScript?: string;
  readonly platform?: NodeJS.Platform;
}): readonly string[] {
  const platform = options.platform ?? process.platform;
  const binDir = resolve(options.binDir ?? join(homedir(), '.local', 'bin'));
  const targetScript = resolve(options.targetScript ?? resolveSideEntryTargetScript());

  const posixEscapedTarget = targetScript.replace(/(["\\$`])/g, '\\$1');
  const posixBody = [
    '#!/usr/bin/env sh',
    `# ${MANAGED_BIN_MARKER}`,
    `exec node "${posixEscapedTarget}" "$@"`,
    '',
  ].join('\n');
  const cmdBody = [
    '@echo off',
    `REM ${MANAGED_BIN_MARKER}`,
    `node "${targetScript.replace(/"/g, '""')}" %*`,
    '',
  ].join('\r\n');

  const planned: Array<{
    readonly destPath: string;
    readonly body: string;
    readonly executable: boolean;
  }> = [];
  for (const name of CLI_LAUNCHER_NAMES) {
    planned.push({
      destPath: join(binDir, name),
      body: posixBody,
      executable: platform !== 'win32',
    });
    if (platform === 'win32') {
      planned.push({
        destPath: join(binDir, `${name}.cmd`),
        body: cmdBody,
        executable: false,
      });
    }
  }

  // Phase 1: Validate EVERY destination upfront before mutating anything!
  const backups = planned.map((item) =>
    inspectAndAuthorizeManagedBinDestination(item.destPath, targetScript),
  );

  mkdirSync(binDir, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const stagedTemps: string[] = [];
  const committedIndices: number[] = [];

  try {
    // Phase 2: Stage all temporary replacement files
    for (const item of planned) {
      const tmpPath = `${item.destPath}.${stamp}.tmp`;
      writeFileSync(tmpPath, item.body, { encoding: 'utf8', mode: item.executable ? 0o755 : 0o644 });
      if (item.executable) {
        chmodSync(tmpPath, 0o755);
      }
      stagedTemps.push(tmpPath);
    }

    // Phase 3: Atomic rename into place
    for (let i = 0; i < planned.length; i += 1) {
      renameSync(stagedTemps[i]!, planned[i]!.destPath);
      committedIndices.push(i);
    }
    return planned.map((item) => item.destPath);
  } catch (err) {
    for (const tmp of stagedTemps) {
      try {
        if (existsSync(tmp)) rmSync(tmp, { force: true });
      } catch {}
    }
    for (const idx of committedIndices) {
      const b = backups[idx]!;
      try {
        rmSync(b.destPath, { force: true });
        if (b.kind === 'file' && b.content !== undefined) {
          writeFileSync(b.destPath, b.content, { encoding: 'utf8', mode: b.mode ?? 0o755 });
        } else if (b.kind === 'symlink' && b.linkTarget !== undefined) {
          symlinkSync(b.linkTarget, b.destPath);
        }
      } catch {}
    }
    throw err;
  }
}

export function deriveLocalCliOwnerId(canonicalCwd: string): string {
  const hash = createHash('sha256').update(canonicalCwd, 'utf8').digest('hex').slice(0, 16);
  return `local-cli:${hash}`;
}

export interface RunSideCliIo {
  readonly daemonClient?: DaemonClient;
  readonly input?: Readable;
  readonly output?: Writable;
  readonly env?: NodeJS.ProcessEnv;
  readonly sliceWaitMs?: number;
}

const REPL_HELP = [
  'Commands:',
  '  /agent <id>          Switch extra agent (preserves history via Portable Context Handoff)',
  '  /model <id|clear>    Switch model on current session',
  '  /effort <id|clear>   Switch reasoning effort (low | medium | high | xhigh | clear)',
  '  /tier <tier>         Switch permission tier (read-only | workspace-write | auto-review | full-access)',
  '  /runtime <mode>      Switch runtime preference (auto | native | wsl | windows)',
  '  /agents              List discovered extra agents',
  '  /sessions            List side-chat sessions in current scope',
  '  /new [title]         Start a fresh side-chat draft (created on next prompt)',
  '  /switch <sessionId>  Switch active side-chat session (requires unique ID or prefix)',
  '  /steer <message>     Steer running turn',
  '  /stop                Interrupt active turn',
  '  /close               Close current session subprocess',
  '  /help                Show this help',
  '  /quit                Exit REPL',
].join('\n');

export async function runSideCli(
  argv: readonly string[] = process.argv.slice(2),
  io: RunSideCliIo = {},
): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: {
      cwd: { type: 'string' },
      ui: { type: 'boolean' },
      session: { type: 'string' },
      agent: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      tier: { type: 'string' },
      runtime: { type: 'string' },
      prompt: { type: 'string' },
      new: { type: 'boolean' },
      list: { type: 'boolean' },
      agents: { type: 'boolean' },
      'timeout-ms': { type: 'string' },
      'auto-approve': { type: 'boolean' },
      'deny-approvals': { type: 'boolean' },
      'install-bin': { type: 'boolean' },
      'bin-dir': { type: 'string' },
      'data-dir': { type: 'string' },
      'state-dir': { type: 'string' },
      help: { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
  });

  const out = io.output ?? process.stdout;
  const writeLine = (line = ''): void => {
    out.write(`${line}\n`);
  };

  if (values.help) {
    writeLine(
      [
        'Usage: agx | side-extra [options] [prompt]',
        '  --cwd <path>            Workspace directory (default: current directory)',
        '  --ui                    Access ui_private Extra Harness / Extra Side Chat sessions',
        '  --session <sessionId>   Target an existing side-chat sessionId (implies --ui)',
        '  --agent <id>            Extra agent ID (e.g. codex, dsh, agy, opencode, gemini)',
        '  --model <id>            Model ID override',
        '  --effort <id>           Reasoning effort override',
        '  --tier <tier>           Permission tier override',
        '  --runtime <mode>        Runtime preference override (auto | native | wsl | windows)',
        '  --prompt <text>         Send a one-shot message and exit',
        '  --new                   Force creating a new side-chat session',
        '  --agents                List discovered extra agents and exit',
        '  --list                  List side-chat sessions in scope and exit',
        '  --timeout-ms <ms>       Per-turn settlement timeout in ms (default: 1800000)',
        '  --auto-approve          Auto-approve one-shot permission prompts in scripted runs',
        '  --deny-approvals        Auto-decline permission prompts (onApprovalRequest="deny")',
        '  --install-bin           Install `agx` and `side-extra` launchers into ~/.local/bin (or --bin-dir)',
        '  --bin-dir <dir>         Custom target directory for --install-bin',
        '  --data-dir <dir>        Plugin data directory override',
        '  --state-dir <dir>       Daemon state directory override',
        '',
        REPL_HELP,
      ].join('\n'),
    );
    return;
  }

  const env = io.env ?? process.env;
  if (values['install-bin']) {
    const customBinDir =
      typeof values['bin-dir'] === 'string' && values['bin-dir'].trim()
        ? values['bin-dir'].trim()
        : undefined;
    const targetBinDir = resolve(customBinDir ?? join(env.HOME || homedir(), '.local', 'bin'));
    const installed = installSideCliLaunchers({ binDir: targetBinDir });
    for (const p of installed) {
      writeLine(`Installed ${p}`);
    }
    const pathEntries = (env.PATH ?? env.Path ?? '')
      .split(process.platform === 'win32' ? ';' : delimiter)
      .filter(Boolean)
      .map((entry) => resolve(entry));
    if (!pathEntries.includes(targetBinDir)) {
      writeLine(`Note: add ${targetBinDir} to your PATH to invoke \`agx\` or \`side-extra\` directly.`);
    }
    return;
  }
  const rawCwd = typeof values.cwd === 'string' && values.cwd.trim() ? values.cwd.trim() : process.cwd();
  const absCwd = resolve(rawCwd);
  const canonicalCwd = existsSync(absCwd) ? realpathSync(absCwd) : absCwd;

  const explicitSessionArg =
    typeof values.session === 'string' && values.session.trim()
      ? values.session.trim()
      : undefined;
  const cliWorkspaceScopeId = deriveLocalCliOwnerId(canonicalCwd);
  const allowUiPrivateAccess = Boolean(values.ui || explicitSessionArg);
  const principal: CallerPrincipalPayload = {
    kind: 'direct_cli',
    cliWorkspaceScopeId,
    allowUiPrivateAccess,
  };

  const discoveredPluginData = resolveDefaultAgyPluginDataDir(env);
  const pluginDataDir =
    typeof values['data-dir'] === 'string' && values['data-dir'].trim()
      ? resolve(values['data-dir'].trim())
      : typeof env.PLUGIN_DATA === 'string' && env.PLUGIN_DATA.trim()
        ? resolve(env.PLUGIN_DATA.trim())
        : existsSync(discoveredPluginData)
          ? discoveredPluginData
          : undefined;
  const customStateDir =
    typeof values['state-dir'] === 'string' && values['state-dir'].trim()
      ? resolve(values['state-dir'].trim())
      : undefined;

  const daemonEntryScript = resolveBundledDaemonEntryScript(__dirname);
  const client =
    io.daemonClient ??
    new DaemonClient({
      daemonEntryScript,
      ...(customStateDir ? { customStateDir } : {}),
      defaultPrincipal: principal,
      autoStart: true,
    });

  let currentAgent = typeof values.agent === 'string' && values.agent.trim() ? values.agent.trim() : undefined;
  let currentModel = typeof values.model === 'string' && values.model.trim() ? values.model.trim() : undefined;
  let currentEffort =
    typeof values.effort === 'string' && values.effort.trim()
      ? assertEffortIdentifier(values.effort.trim(), 'effort')
      : undefined;
  let currentTier: PermissionTier | undefined =
    typeof values.tier === 'string' && values.tier.trim()
      ? assertPermissionTier(values.tier.trim(), 'tier')
      : undefined;
  let currentRuntime: RuntimePreference | undefined =
    typeof values.runtime === 'string' && values.runtime.trim()
      ? assertRuntimePreference(values.runtime.trim(), 'runtime')
      : undefined;
  const approvalMode: OnApprovalRequest = values['deny-approvals'] ? 'deny' : 'ask';
  const sliceWaitMs = Math.min(Math.max(50, io.sliceWaitMs ?? 120_000), MAX_HOST_WAIT_MS);
  const parsedTurnTimeout = Number(values['timeout-ms']);
  const turnTimeoutMs =
    Number.isFinite(parsedTurnTimeout) && parsedTurnTimeout > 0
      ? Math.min(Math.max(50, Math.floor(parsedTurnTimeout)), MAX_SIDE_TURN_TIMEOUT_MS)
      : DEFAULT_SIDE_TURN_TIMEOUT_MS;

  const inputStream = io.input ?? process.stdin;
  const isInteractiveTty = Boolean((inputStream as NodeJS.ReadStream).isTTY);
  const rl = createInterface({
    input: inputStream,
    ...(isInteractiveTty ? { output: out } : {}),
    terminal: isInteractiveTty,
    crlfDelay: Infinity,
  });

  const lineQueue: string[] = [];
  let queuedInputChars = 0;
  let streamPaused = false;
  let inputOverflowError: Error | undefined;
  let lineWaiter:
    | {
        resolve(line: string | null): void;
        reject(err: Error): void;
      }
    | undefined;
  let inputClosed = false;

  rl.on('line', (line) => {
    if (inputOverflowError) return;
    if (lineWaiter) {
      const waiter = lineWaiter;
      lineWaiter = undefined;
      waiter.resolve(line);
      return;
    }
    if (queuedInputChars + line.length > MAX_BUFFERED_INPUT_CHARS) {
      inputOverflowError = new Error(
        `Terminal input buffer exceeded ${Math.round(MAX_BUFFERED_INPUT_CHARS / (1024 * 1024))} MiB before consumption; refusing to drop commands.`,
      );
      rl.close();
      return;
    }
    lineQueue.push(line);
    queuedInputChars += line.length;
    if (
      !streamPaused &&
      (lineQueue.length >= PAUSE_BUFFERED_INPUT_LINES ||
        queuedInputChars >= PAUSE_BUFFERED_INPUT_CHARS)
    ) {
      streamPaused = true;
      rl.pause();
    }
  });
  rl.on('close', () => {
    inputClosed = true;
    if (lineWaiter) {
      const waiter = lineWaiter;
      lineWaiter = undefined;
      if (inputOverflowError) {
        waiter.reject(inputOverflowError);
      } else {
        waiter.resolve(null);
      }
    }
  });

  const nextInputLine = async (
    promptLabel?: string,
    abortSignal?: AbortSignal,
  ): Promise<string | null> => {
    if (abortSignal?.aborted) {
      return null;
    }
    if (inputOverflowError) {
      throw inputOverflowError;
    }
    if (promptLabel && isInteractiveTty) {
      out.write(promptLabel);
    }
    if (lineQueue.length > 0) {
      const next = lineQueue.shift()!;
      queuedInputChars = Math.max(0, queuedInputChars - next.length);
      if (
        streamPaused &&
        !inputClosed &&
        lineQueue.length < Math.floor(PAUSE_BUFFERED_INPUT_LINES / 2) &&
        queuedInputChars < Math.floor(PAUSE_BUFFERED_INPUT_CHARS / 2)
      ) {
        streamPaused = false;
        rl.resume();
      }
      return next;
    }
    if (inputClosed) {
      return null;
    }
    return new Promise<string | null>((resolveLine, rejectLine) => {
      const onAbort = () => {
        if (lineWaiter === entry) {
          lineWaiter = undefined;
        }
        resolveLine(null);
      };
      const entry = {
        resolve: (val: string | null) => {
          abortSignal?.removeEventListener('abort', onAbort);
          resolveLine(val);
        },
        reject: (err: Error) => {
          abortSignal?.removeEventListener('abort', onAbort);
          rejectLine(err);
        },
      };
      lineWaiter = entry;
      abortSignal?.addEventListener('abort', onAbort, { once: true });
    });
  };

  try {
    if (values.agents) {
      const agents = await client.listAgents({
        principal,
        cwd: canonicalCwd,
        ...(pluginDataDir ? { pluginDataDir } : {}),
      });
      writeLine(formatAgentsText(agents));
      return;
    }

    if (values.list) {
      const sessions = await client.listSessions({
        principal,
        role: 'side_chat',
        includeClosed: true,
      });
      writeLine(formatSessionsText(sessions));
      return;
    }

    const canonicalCwdKey = normalizeWorkspaceIdentityKey(canonicalCwd);
    const matchesSelectedWorkspaceAndVisibility = (s: SessionSummary): boolean => {
      const sCanon = normalizeWorkspaceIdentityKey(canonicalizePathIfExists(s.cwd));
      if (sCanon !== canonicalCwdKey) return false;
      const effectiveAccess = s.sideChatAccess ?? 'local_cli';
      return allowUiPrivateAccess
        ? effectiveAccess === 'ui_private'
        : effectiveAccess === 'local_cli';
    };

    let activeSessionId: string | undefined;
    let activeSummary: SessionSummary | undefined;

    if (explicitSessionArg) {
      const list = await client.listSessions({
        principal,
        role: 'side_chat',
        includeClosed: true,
      });
      const exact = list.find(
        (s) => s.sessionId === explicitSessionArg || s.name === explicitSessionArg,
      );
      if (!exact) {
        throw new Error(
          `Session "${explicitSessionArg}" not found or not accessible in current scope.`,
        );
      }
      activeSessionId = exact.sessionId;
      activeSummary = exact;
    } else if (!values.new) {
      const list = await client.listSessions({
        principal,
        role: 'side_chat',
        includeClosed: true,
      });
      const candidate = list.find(
        (s) => !s.archived && s.canSend && matchesSelectedWorkspaceAndVisibility(s),
      );
      if (candidate) {
        activeSessionId = candidate.sessionId;
        activeSummary = candidate;
      }
    }

    const resolvePendingInteractively = async (
      sessionId: string,
      req: PendingActionRequest,
      signal: AbortSignal,
    ): Promise<PendingActionResolution> => {
      if (values['auto-approve'] && req.kind === 'permission' && !isChooserGuardRequest(req)) {
        if (req.options && req.options.length > 0) {
          const allowOnce = req.options.find((o) => o.kind === 'allow_once');
          if (allowOnce) {
            return { outcome: 'selected', optionId: allowOnce.optionId };
          }
        } else {
          return { outcome: 'approved' };
        }
      }

      writeLine('');
      writeLine(`--- Action Required [${req.kind}] ---`);
      for (const l of renderPendingRequestBlock(req)) {
        writeLine(`  ${l}`);
      }
      if (req.detailsTruncated) {
        try {
          const full = await client.peek(sessionId, {
            principal,
            requestId: req.requestId,
            detailsOffset: 0,
            detailsLimit: 16_384,
            signal,
          });
          if (full.detailsSlice) {
            writeLine('  Full details:');
            for (const dl of full.detailsSlice.split('\n').slice(0, 40)) {
              writeLine(`    ${dl}`);
            }
            if (full.detailsHasMore) {
              writeLine('    …[additional request details truncated for display]');
            }
          }
        } catch {
          writeLine(
            '  [Note: option labels/details were truncated in snapshot; respond using exact optionId.]',
          );
        }
      }

      if (req.kind === 'permission') {
        const opts = req.options ?? [];
        if (opts.length > 0) {
          opts.forEach((o, idx) => {
            writeLine(`  [${idx + 1}] ${o.label} (${o.optionId} · ${o.kind})`);
          });
          const rawAns = await nextInputLine('Select option number/id or [d]eny: ', signal);
          if (rawAns === null || signal.aborted) {
            return { outcome: 'cancelled' };
          }
          const ans = rawAns.trim() || 'd';
          if (ans.toLowerCase() === 'd' || ans.toLowerCase() === 'n' || ans.toLowerCase() === 'deny') {
            return { outcome: 'denied' };
          }
          const num = Number(ans);
          if (Number.isInteger(num) && num >= 1 && num <= opts.length) {
            return { outcome: 'selected', optionId: opts[num - 1]!.optionId };
          }
          const byId = opts.find((o) => o.optionId === ans);
          if (byId) {
            return { outcome: 'selected', optionId: byId.optionId };
          }
          return { outcome: 'denied' };
        }
        const rawAns = await nextInputLine(
          'Approve? [y]es / [a]llow for session / [n]o: ',
          signal,
        );
        if (rawAns === null || signal.aborted) {
          return { outcome: 'cancelled' };
        }
        const ans = rawAns.trim().toLowerCase() || 'n';
        if (ans === 'a' || ans === 'always') {
          return { outcome: 'approved', rememberForSession: true };
        }
        if (ans === 'y' || ans === 'yes') {
          return { outcome: 'approved' };
        }
        return { outcome: 'denied' };
      }

      if (req.questions && req.questions.length > 0) {
        const answers: Record<string, string> = {};
        for (const q of req.questions) {
          const rawAns = await nextInputLine(`  ${q.question} (${q.id}): `, signal);
          if (rawAns === null || signal.aborted) {
            return { outcome: 'cancelled' };
          }
          answers[q.id] = rawAns.trim();
        }
        return { outcome: 'answers', answers };
      }

      const rawJson = await nextInputLine(
        `Provide JSON answers for ${sessionId} (or "cancel"): `,
        signal,
      );
      if (rawJson === null || signal.aborted) {
        return { outcome: 'cancelled' };
      }
      const trimmedJson = rawJson.trim() || 'cancel';
      if (trimmedJson.toLowerCase() === 'cancel') {
        return { outcome: 'cancelled' };
      }
      try {
        const parsed = JSON.parse(trimmedJson) as Record<
          string,
          string | number | boolean | readonly string[]
        >;
        return { outcome: 'answers', answers: parsed };
      } catch {
        return { outcome: 'denied' };
      }
    };

    const executeTurnToSettlement = async (
      promptText: string,
      includeChoiceOverrides: boolean,
    ): Promise<{ readonly snap?: WaitSnapshot; readonly failed: boolean }> => {
      const turnAbort = new AbortController();
      let interrupted = false;
      let timedOut = false;
      let remainingMs = turnTimeoutMs;

      const onSig = (): void => {
        interrupted = true;
        turnAbort.abort();
      };
      process.once('SIGINT', onSig);
      process.once('SIGTERM', onSig);

      const runRpcWithRemainingDeadline = async <T>(
        fn: (sliceMs: number, signal: AbortSignal) => Promise<T>,
      ): Promise<T | undefined> => {
        if (remainingMs <= 0) {
          timedOut = true;
          turnAbort.abort();
          return undefined;
        }
        const sliceMs = Math.min(sliceWaitMs, remainingMs);
        const start = Date.now();
        const timer = setTimeout(() => {
          timedOut = true;
          turnAbort.abort();
        }, remainingMs);
        timer.unref?.();
        try {
          const res = await fn(sliceMs, turnAbort.signal);
          remainingMs -= Math.max(1, Date.now() - start);
          return res;
        } catch (err: unknown) {
          remainingMs -= Math.max(1, Date.now() - start);
          if (turnAbort.signal.aborted || interrupted || timedOut) {
            return undefined;
          }
          throw err;
        } finally {
          clearTimeout(timer);
        }
      };

      let snap: WaitSnapshot | undefined;
      try {
        snap = await runRpcWithRemainingDeadline((waitMs, signal) =>
          client.sendSideChat(
            {
              ...(activeSessionId ? { sessionId: activeSessionId } : { cwd: canonicalCwd }),
              prompt: promptText,
              onApprovalRequest: approvalMode,
              ...(includeChoiceOverrides || !activeSessionId
                ? {
                    ...(currentAgent ? { agent: currentAgent } : {}),
                    ...(currentModel ? { model: currentModel } : {}),
                    ...(currentEffort ? { effort: currentEffort } : {}),
                    ...(currentTier ? { permissionTier: currentTier } : {}),
                    ...(currentRuntime ? { runtime: currentRuntime } : {}),
                  }
                : {}),
              ...(pluginDataDir ? { pluginDataDir } : {}),
              waitMs,
            },
            { principal, signal },
          ),
        );

        if (snap) {
          activeSessionId = snap.session.sessionId;
          activeSummary = snap.session;
        }

        while (snap && !turnAbort.signal.aborted) {
          if (snap.status === 'running') {
            const nextSnap = await runRpcWithRemainingDeadline((waitMs, signal) =>
              client.wait(snap!.session.sessionId, waitMs, {
                principal,
                ...(snap!.turnId ? { turnId: snap!.turnId } : {}),
                signal,
              }),
            );
            if (!nextSnap) break;
            snap = nextSnap;
            activeSummary = snap.session;
            if (snap.status === 'running' && remainingMs <= 0) {
              timedOut = true;
              break;
            }
            continue;
          }

          if (snap.status === 'requires_action') {
            let firstReq: PendingActionRequest | undefined = snap.pendingRequests?.[0];
            if (!firstReq && snap.omittedPendingRequests && snap.omittedPendingRequests.length > 0) {
              const omitted = snap.omittedPendingRequests[0]!;
              firstReq = {
                requestId: omitted.requestId,
                sessionId: snap.session.sessionId,
                ...(snap.turnId ? { turnId: snap.turnId } : {}),
                kind: omitted.kind,
                title: omitted.title,
                detailsTruncated: true,
                createdAt: Date.now(),
              };
            }
            if (!firstReq) {
              writeLine(
                `[${snap.session.agentId} · requires_action] Session "${snap.session.sessionId}" is awaiting an unsupported or omitted interaction; resolve it in Extra Harness or cancel.`,
              );
              return { snap, failed: true };
            }

            // Pause execution deadline while waiting on local interactive user input
            const resolution = await resolvePendingInteractively(
              snap.session.sessionId,
              firstReq,
              turnAbort.signal,
            );
            if (turnAbort.signal.aborted || interrupted) break;

            const responded = await runRpcWithRemainingDeadline((waitMs, signal) =>
              client.respond(
                {
                  sessionId: snap!.session.sessionId,
                  requestId: firstReq!.requestId,
                  resolution,
                  waitMs,
                },
                { principal, signal },
              ),
            );
            if (!responded) break;
            snap = responded;
            activeSummary = snap.session;
            continue;
          }
          break;
        }
      } finally {
        process.off('SIGINT', onSig);
        process.off('SIGTERM', onSig);
      }

      const targetSid = snap?.session.sessionId ?? activeSessionId;
      const agentLabel = snap?.session.agentId ?? activeSummary?.agentId ?? currentAgent ?? 'agent';

      if (interrupted) {
        if (targetSid) {
          await client.cancelSession(targetSid, 'turn', { principal }).catch(() => {});
        }
        writeLine(`[${agentLabel} · interrupted] Active turn interrupted.`);
        return { snap, failed: true };
      }

      if (timedOut && (!snap || snap.status !== 'settled')) {
        writeLine(
          `[${agentLabel} · timeout] Turn exceeded --timeout-ms=${turnTimeoutMs} before settling${
            targetSid ? ` (sessionId=${targetSid})` : ''
          }.`,
        );
        return { snap, failed: true };
      }

      if (!snap) {
        return { failed: true };
      }

      activeSessionId = snap.session.sessionId;
      activeSummary = snap.session;
      if (snap.stopReason === 'error' || snap.diagnostic) {
        writeLine(
          `[${snap.session.agentId} · ${snap.stopReason ?? snap.session.state}] ${snap.diagnostic ?? ''}`.trim(),
        );
      }

      if (snap.output) {
        if (!snap.outputTruncated || !snap.turnId) {
          writeLine(snap.output);
        } else {
          out.write(snap.output);
          let nextByteOffset =
            snap.outputByteLength ?? Buffer.byteLength(snap.output, 'utf8');
          let stillTruncated = true;
          try {
            while (stillTruncated) {
              const page = await client.readTurnOutput(
                snap.session.sessionId,
                snap.turnId,
                nextByteOffset,
                65_536,
                { principal },
              );
              if (page.slice.length > 0) {
                out.write(page.slice);
              }
              if (!page.truncated || page.nextByteOffset <= nextByteOffset) {
                stillTruncated = false;
                break;
              }
              nextByteOffset = page.nextByteOffset;
            }
            out.write('\n');
          } catch {
            out.write('\n');
            writeLine(
              `[Warning: output truncated at ${nextByteOffset} bytes; inspect sessionId=${snap.session.sessionId} turnId=${snap.turnId} to read remaining output.]`,
            );
          }
        }
      }

      const isFailed = snap.stopReason === 'error' || snap.session.state === 'failed';
      return { snap, failed: isFailed };
    };

    const oneShotPrompt =
      (typeof values.prompt === 'string' && values.prompt.trim()) ||
      (positionals.length > 0 ? positionals.join(' ').trim() : '');

    if (oneShotPrompt) {
      const outcome = await executeTurnToSettlement(oneShotPrompt, true);
      if (outcome.failed) {
        process.exitCode = 1;
      }
      return;
    }

    if (activeSummary && (currentAgent || currentModel || currentEffort || currentTier || currentRuntime)) {
      activeSummary = await client.updateSessionChoices(
        {
          sessionId: activeSummary.sessionId,
          ...(currentAgent ? { agent: currentAgent } : {}),
          ...(currentModel ? { model: currentModel } : {}),
          ...(currentEffort ? { effort: currentEffort } : {}),
          ...(currentTier ? { permissionTier: currentTier } : {}),
          ...(currentRuntime ? { runtime: currentRuntime } : {}),
          ...(pluginDataDir ? { pluginDataDir } : {}),
        },
        { principal },
      );
    }

    const bannerAgent = activeSummary?.agentId ?? currentAgent ?? 'default';
    const bannerModel = activeSummary?.model ?? currentModel;
    const bannerTier = activeSummary?.permissionTier ?? currentTier ?? 'default';
    const bannerSession = activeSummary ? `session ${activeSummary.sessionId.slice(0, 8)}` : 'new draft';
    writeLine(
      `Extra Side Chat [${bannerAgent}${bannerModel ? ` · ${bannerModel}` : ''} · ${bannerTier}] (${bannerSession}, scope ${allowUiPrivateAccess ? 'ui_private' : cliWorkspaceScopeId})`,
    );
    if (isInteractiveTty) {
      writeLine('Type a message or /help for commands.');
    }

    while (true) {
      const tagAgent = activeSummary?.agentId ?? currentAgent;
      const tagModel = activeSummary?.model ?? currentModel;
      const tag = tagAgent ? `[${tagAgent}${tagModel ? `:${tagModel}` : ''}]> ` : '> ';
      const rawLine = await nextInputLine(tag);
      if (rawLine === null) break;
      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      if (trimmed.startsWith('/')) {
        const spaceIdx = trimmed.indexOf(' ');
        const cmd = (spaceIdx >= 0 ? trimmed.slice(0, spaceIdx) : trimmed).toLowerCase();
        const arg = spaceIdx >= 0 ? trimmed.slice(spaceIdx + 1).trim() : '';

        if (cmd === '/quit' || cmd === '/exit') {
          break;
        }
        if (cmd === '/help') {
          writeLine(REPL_HELP);
          continue;
        }
        if (cmd === '/agents') {
          const agents = await client.listAgents({
            principal,
            cwd: canonicalCwd,
            ...(pluginDataDir ? { pluginDataDir } : {}),
          });
          writeLine(formatAgentsText(agents));
          continue;
        }
        if (cmd === '/sessions') {
          const list = await client.listSessions({
            principal,
            role: 'side_chat',
            includeClosed: true,
          });
          writeLine(formatSessionsText(list));
          continue;
        }
        if (cmd === '/new') {
          activeSessionId = undefined;
          activeSummary = undefined;
          writeLine(
            `Prepared fresh side-chat draft in ${canonicalCwd} (session will be created on next message).`,
          );
          continue;
        }
        if (cmd === '/switch') {
          if (!arg) {
            writeLine('Usage: /switch <sessionId>');
            continue;
          }
          const list = await client.listSessions({
            principal,
            role: 'side_chat',
            includeClosed: true,
          });
          const exactMatches = list.filter((s) => s.sessionId === arg || s.name === arg);
          const matches =
            exactMatches.length > 0
              ? exactMatches
              : list.filter((s) => s.sessionId.startsWith(arg));
          if (matches.length === 0) {
            writeLine(`Session "${arg}" not found in scope.`);
            continue;
          }
          if (matches.length > 1) {
            writeLine(
              `Ambiguous session prefix "${arg}" matches ${matches.length} sessions (${matches
                .slice(0, 5)
                .map((m) => m.sessionId.slice(0, 12))
                .join(', ')}); provide more characters.`,
            );
            continue;
          }
          const target = matches[0]!;
          activeSessionId = target.sessionId;
          activeSummary = target;
          currentAgent = target.agentId;
          currentModel = target.model;
          currentEffort = target.effort;
          currentTier = target.permissionTier;
          writeLine(`Switched to session ${target.sessionId} (${target.agentId} · turns=${target.turnCount}).`);
          continue;
        }
        if (cmd === '/agent') {
          if (!arg) {
            writeLine(`Current agent: ${activeSummary?.agentId ?? currentAgent ?? 'default'}`);
            continue;
          }
          currentAgent = arg;
          currentModel = undefined;
          currentEffort = undefined;
          if (activeSessionId) {
            activeSummary = await client.updateSessionChoices(
              {
                sessionId: activeSessionId,
                agent: arg,
                model: null,
                effort: null,
                ...(pluginDataDir ? { pluginDataDir } : {}),
              },
              { principal },
            );
            writeLine(
              `Switched session ${activeSummary.sessionId.slice(0, 8)} to agent=${activeSummary.agentId} (Portable Context Handoff armed for next turn).`,
            );
          } else {
            writeLine(`Draft agent set to ${arg}.`);
          }
          continue;
        }
        if (cmd === '/model') {
          if (!arg) {
            writeLine(`Current model: ${activeSummary?.model ?? currentModel ?? 'default'}`);
            continue;
          }
          const clear = arg === 'clear' || arg === 'default';
          currentModel = clear ? undefined : arg;
          if (activeSessionId) {
            activeSummary = await client.updateSessionChoices(
              {
                sessionId: activeSessionId,
                model: clear ? null : arg,
                ...(pluginDataDir ? { pluginDataDir } : {}),
              },
              { principal },
            );
            writeLine(`Updated model=${activeSummary.model ?? 'default'}.`);
          } else {
            writeLine(`Draft model=${currentModel ?? 'default'}.`);
          }
          continue;
        }
        if (cmd === '/effort') {
          if (!arg) {
            writeLine(`Current effort: ${activeSummary?.effort ?? currentEffort ?? 'default'}`);
            continue;
          }
          const clear = arg === 'clear' || arg === 'default';
          const validated = clear ? undefined : assertEffortIdentifier(arg, 'effort');
          currentEffort = validated;
          if (activeSessionId) {
            activeSummary = await client.updateSessionChoices(
              {
                sessionId: activeSessionId,
                effort: clear ? null : validated!,
                ...(pluginDataDir ? { pluginDataDir } : {}),
              },
              { principal },
            );
            writeLine(`Updated effort=${activeSummary.effort ?? 'default'}.`);
          } else {
            writeLine(`Draft effort=${currentEffort ?? 'default'}.`);
          }
          continue;
        }
        if (cmd === '/tier') {
          if (!arg) {
            writeLine(`Current permission tier: ${activeSummary?.permissionTier ?? currentTier ?? 'default'}`);
            continue;
          }
          const tier = assertPermissionTier(arg, 'tier');
          currentTier = tier;
          if (activeSessionId) {
            activeSummary = await client.updateSessionChoices(
              {
                sessionId: activeSessionId,
                permissionTier: tier,
                ...(pluginDataDir ? { pluginDataDir } : {}),
              },
              { principal },
            );
            writeLine(`Updated permissionTier=${activeSummary.permissionTier}.`);
          } else {
            writeLine(`Draft permissionTier=${tier}.`);
          }
          continue;
        }
        if (cmd === '/runtime') {
          if (!arg) {
            writeLine(
              `Current runtime: ${activeSummary?.resolvedRuntime ?? currentRuntime ?? 'auto'}`,
            );
            continue;
          }
          const rt = assertRuntimePreference(arg, 'runtime');
          currentRuntime = rt;
          if (activeSessionId) {
            activeSummary = await client.updateSessionChoices(
              {
                sessionId: activeSessionId,
                runtime: rt,
                ...(pluginDataDir ? { pluginDataDir } : {}),
              },
              { principal },
            );
            writeLine(`Updated runtime=${rt}.`);
          } else {
            writeLine(`Draft runtime=${rt}.`);
          }
          continue;
        }
        if (cmd === '/steer') {
          if (!arg || !activeSessionId) {
            writeLine('Usage: /steer <message>');
            continue;
          }
          const res = await client.steer(activeSessionId, arg, { principal });
          writeLine(res.accepted ? 'Steer injected.' : `Steer rejected: ${res.reason ?? 'not running'}`);
          continue;
        }
        if (cmd === '/stop') {
          if (!activeSessionId) {
            writeLine('No active session.');
            continue;
          }
          activeSummary = await client.cancelSession(activeSessionId, 'turn', { principal });
          writeLine(`Stopped active turn (state=${activeSummary.state}).`);
          continue;
        }
        if (cmd === '/close') {
          if (!activeSessionId) {
            writeLine('No active session.');
            continue;
          }
          activeSummary = await client.cancelSession(activeSessionId, 'session', { principal });
          writeLine(`Closed session ${activeSummary.sessionId.slice(0, 8)}.`);
          continue;
        }

        writeLine(`Unknown command "${cmd}". Type /help for commands.`);
        continue;
      }

      try {
        await executeTurnToSettlement(trimmed, false);
      } catch (err: unknown) {
        writeLine(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    rl.close();
    if (!io.daemonClient) {
      client.disconnect();
    }
  }
}

const isDirectMain =
  typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectMain) {
  runSideCli(process.argv.slice(2)).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${msg}\n`);
    process.exitCode = 1;
  });
}

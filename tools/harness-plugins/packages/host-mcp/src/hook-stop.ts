import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MAX_HOOK_STDIN_BYTES = 64 * 1024;
const MAX_RECORDED_WORKSPACES = 128;
const RECORDED_WORKSPACE_TTL_MS = 7 * 24 * 60 * 60_000;
const RECORDED_WORKSPACE_TOUCH_INTERVAL_MS = 6 * 60 * 60_000;

async function readStdinText(maxBytes = MAX_HOOK_STDIN_BYTES): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    totalBytes += buf.byteLength;
    if (totalBytes <= maxBytes) {
      chunks.push(buf);
    } else {
      process.stdin.destroy();
      return '';
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isSafeConversationId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= 128 &&
    !id.includes('\0') &&
    id !== '.' &&
    id !== '..' &&
    !/[/\\]/.test(id)
  );
}

function resolveHookPluginDataDir(): string {
  const fromEnv = process.env.PLUGIN_DATA?.trim();
  if (fromEnv && isAbsolute(fromEnv)) return fromEnv;
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-extra-harness');
}

function pruneRecordedWorkspaces(workspacesDir: string, now = Date.now()): void {
  try {
    const entries = readdirSync(workspacesDir);
    const survivors: Array<{ readonly filePath: string; readonly mtimeMs: number }> = [];
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const filePath = join(workspacesDir, name);
      try {
        const st = statSync(filePath);
        if (!st.isFile()) continue;
        if (now - st.mtimeMs >= RECORDED_WORKSPACE_TTL_MS) {
          rmSync(filePath, { force: true });
        } else {
          survivors.push({ filePath, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }
    if (survivors.length > MAX_RECORDED_WORKSPACES) {
      survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = survivors.length - MAX_RECORDED_WORKSPACES;
      for (let i = 0; i < excess; i++) {
        try {
          rmSync(survivors[i]!.filePath, { force: true });
        } catch {}
      }
    }
  } catch {}
}

function recordConversationWorkspace(
  payload: Record<string, unknown>,
  skipDirectoryPrune = false,
): void {
  const conversationId = payload.conversationId ?? payload.conversation_id;
  if (!isSafeConversationId(conversationId)) return;

  const rawWsList = Array.isArray(payload.workspacePaths)
    ? payload.workspacePaths
    : Array.isArray(payload.workspace_paths)
      ? payload.workspace_paths
      : [];
  const workspacePaths = rawWsList.filter(
    (p): p is string => typeof p === 'string' && isAbsolute(p.trim()),
  );
  const rawCwd =
    typeof payload.cwd === 'string' && isAbsolute(payload.cwd.trim())
      ? payload.cwd.trim()
      : workspacePaths[0]?.trim();
  const rawTranscript = payload.transcriptPath ?? payload.transcript_path;
  const transcriptPath =
    typeof rawTranscript === 'string' && isAbsolute(rawTranscript.trim())
      ? rawTranscript.trim()
      : undefined;
  const rawProjectId =
    payload.projectId ?? payload.project_id ?? process.env.ANTIGRAVITY_PROJECT_ID;
  const projectId = isSafeConversationId(rawProjectId) ? rawProjectId : undefined;
  if (!rawCwd && !transcriptPath) return;

  const now = Date.now();
  const pluginDataDir = resolveHookPluginDataDir();
  const workspacesDir = join(pluginDataDir, 'workspaces');
  const targetFile = join(workspacesDir, `${conversationId}.json`);
  let existedBefore = false;
  let preservedTranscriptPath = transcriptPath;
  let preservedProjectId = projectId;
  let needsWorkspaceWrite = true;
  try {
    if (existsSync(targetFile)) {
      existedBefore = true;
      const existing = JSON.parse(readFileSync(targetFile, 'utf8')) as {
        cwd?: string;
        transcriptPath?: string;
        projectId?: string;
        updatedAt?: number;
      };
      if (!preservedTranscriptPath && typeof existing.transcriptPath === 'string') {
        preservedTranscriptPath = existing.transcriptPath;
      }
      if (!preservedProjectId && isSafeConversationId(existing.projectId)) {
        preservedProjectId = existing.projectId;
      }
      const isFresh =
        typeof existing.updatedAt === 'number' &&
        now - existing.updatedAt < RECORDED_WORKSPACE_TOUCH_INTERVAL_MS;
      if (
        isFresh &&
        existing.cwd === rawCwd &&
        existing.transcriptPath === preservedTranscriptPath &&
        existing.projectId === preservedProjectId
      ) {
        needsWorkspaceWrite = false;
      }
    }
  } catch {
    // Overwrite malformed cache entry below.
  }

  if (needsWorkspaceWrite) {
    mkdirSync(workspacesDir, { recursive: true, mode: 0o700 });
    const tmpFile = `${targetFile}.${process.pid}-${now}.tmp`;
    writeFileSync(
      tmpFile,
      JSON.stringify({
        ...(rawCwd ? { cwd: rawCwd } : {}),
        ...(preservedTranscriptPath ? { transcriptPath: preservedTranscriptPath } : {}),
        ...(preservedProjectId ? { projectId: preservedProjectId } : {}),
        updatedAt: now,
      }),
      { encoding: 'utf8', mode: 0o600 },
    );
    renameSync(tmpFile, targetFile);
    if (!skipDirectoryPrune && !existedBefore) {
      pruneRecordedWorkspaces(workspacesDir, now);
    }
  }

  if (preservedProjectId && rawCwd) {
    const projectsDir = join(pluginDataDir, 'projects');
    const projectFile = join(projectsDir, `${preservedProjectId}.json`);
    let projectExistedBefore = false;
    let needsProjectWrite = true;
    try {
      if (existsSync(projectFile)) {
        projectExistedBefore = true;
        const existingProj = JSON.parse(readFileSync(projectFile, 'utf8')) as {
          cwd?: string;
          updatedAt?: number;
        };
        const isFresh =
          typeof existingProj.updatedAt === 'number' &&
          now - existingProj.updatedAt < RECORDED_WORKSPACE_TOUCH_INTERVAL_MS;
        if (isFresh && existingProj.cwd === rawCwd) {
          needsProjectWrite = false;
        }
      }
    } catch {
      // Overwrite malformed cache entry below.
    }
    if (needsProjectWrite) {
      mkdirSync(projectsDir, { recursive: true, mode: 0o700 });
      const tmpProjectFile = `${projectFile}.${process.pid}-${now}.tmp`;
      writeFileSync(
        tmpProjectFile,
        JSON.stringify({
          projectId: preservedProjectId,
          cwd: rawCwd,
          updatedAt: now,
        }),
        { encoding: 'utf8', mode: 0o600 },
      );
      renameSync(tmpProjectFile, projectFile);
      if (!skipDirectoryPrune && !projectExistedBefore) {
        pruneRecordedWorkspaces(projectsDir, now);
      }
    }
  }
}

/**
 * Zero-import fast-path lifecycle hook (`SessionStart`, `Stop`):
 * - Best-effort records `{ cwd, transcriptPath, updatedAt }` per `conversationId` under
 *   `<PLUGIN_DATA>/workspaces/<conversationId>.json` so out-of-band Side Chat sessions inherit the
 *   main conversation's exact workspace even when opened from UI entrypoints with `{}` args.
 * - On `Stop` with `USER_CANCELED`, lazily loads `DaemonClient` and invokes `interruptByOwner`
 *   independently of workspace cache I/O so unwritable cache paths never block cancellation.
 */
export async function runStopHook(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  try {
    const raw = await readStdinText();
    if (raw.includes('conversationId') || raw.includes('conversation_id')) {
      const payload = JSON.parse(raw) as Record<string, unknown>;
      const terminationReason = payload.terminationReason ?? payload.termination_reason;
      const conversationId = payload.conversationId ?? payload.conversation_id;
      const isUserCanceled = terminationReason === 'USER_CANCELED';

      try {
        recordConversationWorkspace(payload, isUserCanceled);
      } catch {
        // Best-effort workspace hint; never prevent USER_CANCELED from interrupting active subagents!
      }

      if (
        isUserCanceled &&
        typeof conversationId === 'string' &&
        conversationId.length > 0
      ) {
        const { values } = parseArgs({
          args: [...argv],
          options: {
            'state-dir': { type: 'string' },
          },
          strict: false,
        });
        const customStateDir =
          typeof values['state-dir'] === 'string' ? values['state-dir'] : undefined;

        const [{ DaemonClient, resolveDaemonPaths }, { resolveBundledDaemonEntryScript }] =
          await Promise.all([import('@hagency/subagent-core'), import('./format.js')]);
        const paths = resolveDaemonPaths(customStateDir);
        if (process.platform === 'win32' || existsSync(paths.socketPath)) {
          const daemonEntryScript = resolveBundledDaemonEntryScript(__dirname);
          const client = new DaemonClient({
            daemonEntryScript,
            customStateDir,
            autoStart: false,
          });
          await client.interruptByOwner(conversationId, false).catch(() => {});
        }
      }
    }
  } catch {
    // Hooks fail open per Antigravity contract; never block host lifecycle.
  }

  process.stdout.write('{}\n');
}

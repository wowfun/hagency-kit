import { homedir } from 'node:os';
import {
  awaitCancelSettleOrDispose,
  buildChildEnvironment,
  detectHostEnvironment,
  getEnvCaseInsensitive,
  isWindowsPathMountInWsl,
  loadSubagentConfig,
  raceStartupHandshake,
  resolveDaemonPaths,
  resolveWindowsUserDirsAsync,
  spawnSupervisedProcess,
  TIER_RANK,
  translatePathForTargetAsync,
  translatePathFromTarget,
  translatePathFromTargetChecked,
  type DriverOpenSpec,
  type DriverSessionHandle,
  type DriverSessionSink,
  type DriverTurnResult,
  type HostEnvironment,
  type PendingActionOption,
  type PendingActionQuestion,
  type PermissionTier,
  type RuntimePreference,
  type SubagentDriver,
  type SubagentGlobalConfig,
  type TargetDescriptor,
} from '@hagency/subagent-core';
import {
  discoverCodexCandidatesAsync,
  listCodexTargets,
  selectCodexCandidate,
} from './resolver.js';
import { retryCodexStartupOnSqliteContention } from './startup-lock.js';
import {
  classifyCodexTurnTerminal,
  CodexJsonRpcPeer,
  mapPermissionTierToThreadStartParams,
  mapPermissionTierToTurnStartParams,
  sanitizeUnicodeText,
} from './wire.js';

type JsonObject = Record<string, unknown>;

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const CANCEL_SETTLE_GRACE_MS = 1_500;
const MAX_STREAMED_FALLBACK_CHARS = 16 * 1024 * 1024;

const KNOWN_COMMAND_APPROVAL_KEYS = new Set([
  'threadId',
  'turnId',
  'itemId',
  'approvalId',
  'reason',
  'availableDecisions',
  'commandActions',
  'kind',
  'command',
  'cwd',
  'environmentId',
  'networkApprovalContext',
  'additionalPermissions',
  'proposedExecpolicyAmendment',
  'proposedNetworkPolicyAmendments',
]);

const KNOWN_FILE_CHANGE_APPROVAL_KEYS = new Set([
  'threadId',
  'turnId',
  'itemId',
  'approvalId',
  'reason',
  'availableDecisions',
  'grantRoot',
]);

const KNOWN_PERMISSIONS_APPROVAL_KEYS = new Set([
  'threadId',
  'turnId',
  'itemId',
  'reason',
  'permissions',
  'environmentId',
]);

function canonicalStableJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStableJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const entries = keys
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalStableJson((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(',')}}`;
}

function buildCodexCommandScopeKey(specCwd: string, params: JsonObject): string | undefined {
  if (Object.keys(params).some((k) => !KNOWN_COMMAND_APPROVAL_KEYS.has(k))) {
    return undefined;
  }
  if (params.kind !== undefined && params.kind !== null && params.kind !== 'command') {
    return undefined;
  }
  if (typeof params.command !== 'string' || params.command.length === 0) {
    return undefined;
  }
  return `codex-cmd:${specCwd}::${canonicalStableJson({
    kind: 'command',
    cwd: typeof params.cwd === 'string' ? params.cwd : '',
    command: params.command,
    environmentId: params.environmentId ?? null,
    networkApprovalContext: params.networkApprovalContext ?? null,
    additionalPermissions: params.additionalPermissions ?? null,
  })}`;
}

function buildCodexFileChangeScopeKey(
  specCwd: string,
  params: JsonObject,
  verifyPaths: readonly string[],
): string | undefined {
  if (Object.keys(params).some((k) => !KNOWN_FILE_CHANGE_APPROVAL_KEYS.has(k))) {
    return undefined;
  }
  if (verifyPaths.length === 0) {
    return undefined;
  }
  return `codex-grant-root:${specCwd}::${canonicalStableJson(verifyPaths)}`;
}

function buildCodexPermissionsScopeKey(specCwd: string, params: JsonObject): string | undefined {
  if (Object.keys(params).some((k) => !KNOWN_PERMISSIONS_APPROVAL_KEYS.has(k))) {
    return undefined;
  }
  return `codex-perms:${specCwd}::${canonicalStableJson({
    permissions: params.permissions ?? {},
    environmentId: params.environmentId ?? null,
  })}`;
}

function appendCappedSurrogateSafe(current: string, addition: string, cap: number): string {
  if (current.length >= cap || addition.length === 0) return current;
  const remain = cap - current.length;
  if (addition.length <= remain) return current + addition;
  let cut = remain;
  const last = addition.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff && cut < addition.length) {
    cut -= 1;
  }
  return cut > 0 ? current + addition.slice(0, cut) : current;
}

export interface CodexDriverOptions {
  readonly hostEnv?: HostEnvironment;
  readonly customStateDir?: string;
}

export class CodexSubagentDriver implements SubagentDriver {
  readonly driverId = 'codex';
  private readonly hostEnv: HostEnvironment;

  constructor(private readonly options: CodexDriverOptions = {}) {
    this.hostEnv = options.hostEnv ?? detectHostEnvironment();
  }

  resolveOpenDefaults(config: SubagentGlobalConfig): {
    readonly runtime?: RuntimePreference;
    readonly model?: string;
  } {
    return {
      runtime: config.codex.runtime,
      ...(config.codex.defaultModel ? { model: config.codex.defaultModel } : {}),
    };
  }

  async listTargets(
    cwd?: string,
    pluginDataDir?: string,
    callerEnv?: Readonly<Record<string, string>>,
  ): Promise<readonly TargetDescriptor[]> {
    return listCodexTargets({
      cwd,
      pluginDataDir,
      ...(callerEnv ? { callerEnv } : {}),
      hostEnv: this.hostEnv,
    });
  }

  async openSession(
    spec: DriverOpenSpec,
    sink: DriverSessionSink,
    startupSignal?: AbortSignal,
  ): Promise<DriverSessionHandle> {
    if (startupSignal?.aborted) {
      throw new Error('Session startup aborted before launching Codex app-server');
    }

    const startupTimeoutMs = spec.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const deadlineAt = Date.now() + startupTimeoutMs;

    const config =
      spec.config ??
      loadSubagentConfig({
        cwd: spec.cwd,
        pluginDataDir: spec.pluginDataDir,
        ...(spec.callerEnv ? { env: spec.callerEnv } : {}),
      });
    const callerPath = getEnvCaseInsensitive(spec.callerEnv, 'PATH');
    const callerCodexHome = getEnvCaseInsensitive(spec.callerEnv, 'CODEX_HOME');

    const candidates = await discoverCodexCandidatesAsync({
      cwd: spec.cwd,
      pluginDataDir: spec.pluginDataDir,
      ...(spec.callerEnv ? { callerEnv: spec.callerEnv } : {}),
      hostEnv: this.hostEnv,
      ...(callerPath !== undefined ? { envPath: callerPath } : {}),
      ...(callerCodexHome !== undefined ? { codexHomeOverride: callerCodexHome } : {}),
      config,
      runtimeHint: spec.runtimePreference,
    });
    const chosen = selectCodexCandidate(candidates, spec.runtimePreference, this.hostEnv);

    const explicitEnv: Record<string, string> = {
      ...(chosen.codexHome ? { CODEX_HOME: chosen.codexHome } : {}),
      ...config.codex.env,
    };

    const childEnv = buildChildEnvironment({
      baseEnv: spec.callerEnv,
      explicitEnv,
      pathTypedKeys: ['CODEX_HOME'],
      prependPathDirs: chosen.prependPathDirs,
      targetRuntime: chosen.runtime,
      hostEnv: this.hostEnv,
    });

    const daemonPaths = resolveDaemonPaths(this.options.customStateDir);
    const targetCwd = await translatePathForTargetAsync(spec.cwd, chosen.runtime, this.hostEnv);
    const targetExtraRoots = await Promise.all(
      spec.additionalDirectories.map((d) =>
        translatePathForTargetAsync(d, chosen.runtime, this.hostEnv),
      ),
    );

    let spawnCwd = spec.cwd;
    if (
      this.hostEnv.isWsl &&
      chosen.runtime === 'windows' &&
      !isWindowsPathMountInWsl(spec.cwd, this.hostEnv.windowsMountRoot)
    ) {
      const winUserDirs = await resolveWindowsUserDirsAsync(this.hostEnv);
      spawnCwd = winUserDirs[0] ?? homedir();
    }

    return retryCodexStartupOnSqliteContention(
      async (remainingStartupMs) => {
        if (startupSignal?.aborted) {
          throw new Error('Codex session startup aborted by caller');
        }

        const proc = spawnSupervisedProcess({
          command: chosen.command,
          args: ['app-server', '--stdio'],
          cwd: spawnCwd,
          env: childEnv,
          targetRuntime: chosen.runtime,
          ledgerDir: daemonPaths.ledgerDir,
          hostEnv: this.hostEnv,
        });

        let threadId: string | undefined;
        let activeTurnId: string | undefined;
        let turnEpoch = 0;
        let currentTier: PermissionTier = spec.permissionTier;
        let hasAgentSidePersistentGrant = false;
        let isClosingHandle = false;
        let startupCompleted = false;
        let activeTurnExitRejecter: ((err: Error) => void) | undefined;
        let turnStreamedText = '';
        let totalStreamedChars = 0;
        let turnStreamTruncated = false;
        let turnFinalAnswer: string | undefined;
        let turnPartialAnswer: string | undefined;
        let turnUnphasedAnswer: string | undefined;
        let turnDoneResolver: ((turnObj: JsonObject) => void) | undefined;
        let turnDoneRejecter: ((err: Error) => void) | undefined;

        // Single process-lifetime exit subscription: routes mid-turn exits to the active turn and
        // unexpected idle exits to `sink.onClosed` without accumulating per-turn `.then` closures!
        proc.exited
          .then((outcome) => {
            if (isClosingHandle || !startupCompleted) return;
            const msg = `Codex app-server exited (code=${outcome.exitCode}, signal=${outcome.signal})${
              outcome.stderrTail ? `: ${outcome.stderrTail}` : ''
            }`;
            if (activeTurnExitRejecter) {
              const rej = activeTurnExitRejecter;
              activeTurnExitRejecter = undefined;
              rej(new Error(msg));
            } else {
              sink.onClosed?.(outcome.exitCode === 0 && !outcome.signal ? undefined : msg);
            }
          })
          .catch(() => {});

        const handleNotification = (method: string, params: JsonObject): void => {
          if (threadId && typeof params.threadId === 'string' && params.threadId !== threadId) {
            return;
          }

          switch (method) {
            case 'turn/started': {
              const turn =
                params.turn && typeof params.turn === 'object' ? (params.turn as JsonObject) : undefined;
              if (typeof turn?.id === 'string') {
                activeTurnId = turn.id;
              }
              break;
            }
            case 'item/agentMessage/delta': {
              const delta = typeof params.delta === 'string' ? params.delta : '';
              if (delta) {
                totalStreamedChars += delta.length;
                turnStreamedText = appendCappedSurrogateSafe(
                  turnStreamedText,
                  delta,
                  MAX_STREAMED_FALLBACK_CHARS,
                );
                if (totalStreamedChars > turnStreamedText.length) {
                  turnStreamTruncated = true;
                }
                sink.emit({ type: 'text_delta', text: delta });
              }
              break;
            }
            case 'item/reasoning/summaryTextDelta':
            case 'item/reasoning/textDelta': {
              const delta = typeof params.delta === 'string' ? params.delta : '';
              if (delta) {
                sink.emit({ type: 'thought_delta', text: delta });
              }
              break;
            }
            case 'item/commandExecution/outputDelta': {
              const delta = typeof params.delta === 'string' ? params.delta : '';
              const itemId = typeof params.itemId === 'string' ? params.itemId : 'cmd';
              if (delta) {
                sink.emit({
                  type: 'tool_call',
                  toolCallId: itemId,
                  title: 'commandExecution',
                  kind: 'execute',
                  status: 'in_progress',
                  outputDelta: delta,
                });
              }
              break;
            }
            case 'item/started':
            case 'item/completed': {
              const item =
                params.item && typeof params.item === 'object' ? (params.item as JsonObject) : undefined;
              if (!item) break;
              const itemType = String(item.type ?? '');

              if (
                method === 'item/completed' &&
                itemType === 'agentMessage' &&
                typeof item.text === 'string'
              ) {
                if (item.phase === 'final_answer') {
                  turnFinalAnswer = item.text;
                } else if (item.phase === 'partial_answer') {
                  turnPartialAnswer = item.text;
                } else if (item.phase === null || item.phase === undefined) {
                  turnUnphasedAnswer = item.text;
                }
              } else if (
                itemType === 'commandExecution' ||
                itemType === 'fileChange' ||
                itemType === 'mcpToolCall'
              ) {
                const status =
                  method === 'item/started'
                    ? 'in_progress'
                    : item.status === 'failed' || item.status === 'declined'
                      ? 'failed'
                      : 'completed';
                const title =
                  itemType === 'commandExecution' && typeof item.command === 'string'
                    ? item.command
                    : itemType;
                sink.emit({
                  type: 'tool_call',
                  toolCallId: String(item.id ?? itemType),
                  title,
                  kind:
                    itemType === 'fileChange'
                      ? 'edit'
                      : itemType === 'commandExecution'
                        ? 'execute'
                        : 'other',
                  status,
                });
              }
              break;
            }
            case 'turn/plan/updated': {
              if (Array.isArray(params.plan)) {
                const entries = params.plan
                  .map((p: unknown) => {
                    if (!p || typeof p !== 'object') return undefined;
                    const r = p as JsonObject;
                    return {
                      content: String(r.step ?? r.content ?? ''),
                      status: String(r.status ?? 'pending'),
                    };
                  })
                  .filter((x): x is { content: string; status: string } => Boolean(x));
                sink.emit({ type: 'plan_updated', entries });
              }
              break;
            }
            case 'turn/completed': {
              const turn =
                params.turn && typeof params.turn === 'object' ? (params.turn as JsonObject) : undefined;
              if (turn && (!activeTurnId || turn.id === activeTurnId)) {
                const resolveFn = turnDoneResolver;
                turnDoneResolver = undefined;
                turnDoneRejecter = undefined;
                activeTurnId = undefined;
                resolveFn?.(turn);
              }
              break;
            }
          }
        };

        const handleServerRequest = async (method: string, params: JsonObject): Promise<unknown> => {
          switch (method) {
            case 'item/commandExecution/requestApproval':
            case 'item/fileChange/requestApproval': {
              const isCommand = method === 'item/commandExecution/requestApproval';
              const operation = isCommand ? 'execute' : 'write';
              const available = Array.isArray(params.availableDecisions)
                ? params.availableDecisions.filter((d): d is string => typeof d === 'string')
                : ['accept', 'acceptForSession', 'decline', 'cancel'];

              const verifyPaths: string[] = [];
              if (!isCommand && typeof params.grantRoot === 'string') {
                const checkedRoot = translatePathFromTargetChecked(
                  params.grantRoot,
                  chosen.runtime,
                  this.hostEnv,
                );
                if (checkedRoot) {
                  verifyPaths.push(checkedRoot);
                }
              }

              // Complete scope identification for bridge-managed `rememberForSession`:
              // includes approval kind, cwd, command, environment, network context, and sandbox permissions;
              // unknown fields or non-`command` kinds (`stdin`) remain strictly one-shot (`scopeKey = undefined`).
              const scopeKey = isCommand
                ? buildCodexCommandScopeKey(spec.cwd, params)
                : buildCodexFileChangeScopeKey(spec.cwd, params, verifyPaths);

              const access = sink.evaluateAccess({
                operation,
                paths: verifyPaths,
                allowEmptyPaths: false,
                scopeKey,
              });

              if (access === 'allow' && available.includes('accept')) {
                return { decision: 'accept' };
              }

              const options: PendingActionOption[] = [];
              if (available.includes('accept')) {
                options.push({ optionId: 'accept', label: 'Allow once', kind: 'allow_once' });
              }
              if (available.includes('acceptForSession')) {
                options.push({
                  optionId: 'acceptForSession',
                  label: 'Allow for session',
                  kind: 'allow_always',
                });
              }
              if (available.includes('decline')) {
                options.push({
                  optionId: 'decline',
                  label: 'Decline and continue',
                  kind: 'reject_once',
                });
              }
              if (available.includes('cancel')) {
                options.push({ optionId: 'cancel', label: 'Cancel turn', kind: 'reject_once' });
              }

              const cmdTitle =
                typeof params.command === 'string'
                  ? `Codex command approval: ${params.command}`
                  : isCommand
                    ? 'Codex command execution approval'
                    : 'Codex file change approval';

              const displayLocs: string[] = [...verifyPaths];
              if (typeof params.cwd === 'string' && displayLocs.length === 0) {
                displayLocs.push(translatePathFromTarget(params.cwd, chosen.runtime, this.hostEnv));
              }

              const res = await sink.requestAction({
                kind: 'permission',
                title: typeof params.reason === 'string' ? `${cmdTitle} (${params.reason})` : cmdTitle,
                toolKind: isCommand ? 'execute' : 'edit',
                operation,
                ...(scopeKey ? { scopeKey } : {}),
                ...(verifyPaths.length > 0 ? { paths: verifyPaths } : {}),
                ...(displayLocs.length > 0 ? { locations: displayLocs } : {}),
                options,
                details: params,
              });

              if (res.outcome === 'selected' && available.includes(res.optionId)) {
                if (res.optionId === 'acceptForSession') {
                  hasAgentSidePersistentGrant = true;
                }
                return { decision: res.optionId };
              }
              // Bridge-managed `approved` (with or without `rememberForSession`) ALWAYS sends one-shot
              // `accept` to Codex so native session state is never permanently elevated!
              if (res.outcome === 'approved' && available.includes('accept')) {
                return { decision: 'accept' };
              }
              if (res.outcome === 'denied' && available.includes('decline')) {
                return { decision: 'decline' };
              }
              return { decision: available.includes('cancel') ? 'cancel' : 'decline' };
            }

            case 'item/permissions/requestApproval': {
              if (sink.getMaxPermissionTier() === 'read-only') {
                return { permissions: {}, scope: 'turn' };
              }
              if (currentTier === 'full-access') {
                return {
                  permissions: params.permissions ?? {},
                  scope: 'turn',
                };
              }
              const permScopeKey = buildCodexPermissionsScopeKey(spec.cwd, params);
              if (
                permScopeKey &&
                sink.evaluateAccess({
                  operation: 'other',
                  paths: [],
                  allowEmptyPaths: false,
                  scopeKey: permScopeKey,
                }) === 'allow'
              ) {
                return {
                  permissions: params.permissions ?? {},
                  scope: 'turn',
                };
              }

              const res = await sink.requestAction({
                kind: 'permission',
                title:
                  typeof params.reason === 'string'
                    ? `Codex additional sandbox permissions: ${params.reason}`
                    : 'Codex requested additional sandbox permissions',
                toolKind: 'other',
                operation: 'other',
                ...(permScopeKey ? { scopeKey: permScopeKey } : {}),
                options: [
                  { optionId: 'turn', label: 'Grant for current turn', kind: 'allow_once' },
                  { optionId: 'session', label: 'Grant for session', kind: 'allow_always' },
                  { optionId: 'deny', label: 'Deny additional permissions', kind: 'reject_once' },
                ],
                details: params,
              });

              if (res.outcome === 'selected' && res.optionId === 'session') {
                hasAgentSidePersistentGrant = true;
                return {
                  permissions: params.permissions ?? {},
                  scope: 'session',
                };
              }
              if (
                (res.outcome === 'selected' && res.optionId === 'turn') ||
                res.outcome === 'approved'
              ) {
                return {
                  permissions: params.permissions ?? {},
                  scope: 'turn',
                };
              }
              return { permissions: {}, scope: 'turn' };
            }

            case 'item/tool/requestUserInput': {
              const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
              const questions: PendingActionQuestion[] = rawQuestions
                .map((q: unknown): PendingActionQuestion | undefined => {
                  if (!q || typeof q !== 'object') return undefined;
                  const rec = q as JsonObject;
                  const opts = Array.isArray(rec.options)
                    ? rec.options
                        .map(
                          (
                            o: unknown,
                          ): { readonly label: string; readonly description?: string } | undefined => {
                            if (!o || typeof o !== 'object') return undefined;
                            const ro = o as JsonObject;
                            return {
                              label: String(ro.label ?? ''),
                              ...(typeof ro.description === 'string'
                                ? { description: ro.description }
                                : {}),
                            };
                          },
                        )
                        .filter(
                          (
                            x,
                          ): x is { readonly label: string; readonly description?: string } =>
                            Boolean(x),
                        )
                    : undefined;
                  return {
                    id: String(rec.id ?? 'question'),
                    ...(typeof rec.header === 'string' ? { header: rec.header } : {}),
                    question: String(rec.question ?? ''),
                    ...(rec.isSecret === true ? { isSecret: true } : {}),
                    ...(rec.isOther === true ? { isOther: true } : {}),
                    ...(opts ? { options: opts } : {}),
                  };
                })
                .filter((x): x is PendingActionQuestion => x !== undefined);

              const secretQuestions = questions.filter((q) => q.isSecret === true);
              if (secretQuestions.length > 0) {
                sink.emit({
                  type: 'thought_delta',
                  text: `[security] Declined Codex secret user-input question(s) [${secretQuestions
                    .map((q) => q.id)
                    .join(', ')}]: MCP subagent transcripts cannot safely transport secret values. Configure credentials via environment variables or native CLI authentication instead.\n`,
                });
                return { answers: {} };
              }

              const res = await sink.requestAction({
                kind: 'user_input',
                title: questions[0]?.question ?? 'Codex subagent asked a clarifying question',
                questions,
                details: params,
              });

              if (res.outcome === 'answers') {
                const formatted: Record<string, { answers: string[] }> = {};
                for (const [qid, val] of Object.entries(res.answers)) {
                  formatted[qid] = {
                    answers: Array.isArray(val) ? val.map(String) : [String(val)],
                  };
                }
                return { answers: formatted };
              }
              return { answers: {} };
            }

            case 'mcpServer/elicitation/request': {
              const res = await sink.requestAction({
                kind: 'elicitation',
                title:
                  typeof params.message === 'string'
                    ? params.message
                    : 'Codex MCP server requested elicitation input',
                details: params,
              });
              if (res.outcome === 'answers') {
                return { action: 'accept', content: res.answers, _meta: null };
              }
              if (res.outcome === 'approved') {
                return { action: 'accept', content: {}, _meta: null };
              }
              if (res.outcome === 'denied') {
                return { action: 'decline', content: null, _meta: null };
              }
              return { action: 'cancel', content: null, _meta: null };
            }

            default:
              throw new Error(`Unsupported Codex server request: ${method}`);
          }
        };

        const peer = new CodexJsonRpcPeer(proc.stdout, proc.stdin, {
          onNotification: handleNotification,
          onServerRequest: handleServerRequest,
          onProtocolClosed: (err) => {
            const rejectFn = turnDoneRejecter;
            turnDoneResolver = undefined;
            turnDoneRejecter = undefined;
            rejectFn?.(err ?? new Error('Codex app-server closed unexpectedly'));
          },
        });

        await raceStartupHandshake({
          label: `Codex app-server (${chosen.runtime})`,
          proc,
          timeoutMs: remainingStartupMs,
          startupSignal,
          onCleanupClose: () => peer.close(),
          handshakeFn: async () => {
            await peer.request('initialize', {
              clientInfo: {
                name: 'codex_app_server_daemon',
                title: 'Hagency Subagent Codex Bridge',
                version: '0.1.0',
              },
              capabilities: {
                experimentalApi: true,
              },
            });
            peer.notify('initialized');

            const startRes = (await peer.request('thread/start', {
              cwd: targetCwd,
              ephemeral: true,
              ...(spec.model ? { model: spec.model } : {}),
              ...mapPermissionTierToThreadStartParams(spec.permissionTier, targetExtraRoots),
            })) as JsonObject;

            const threadObj =
              startRes?.thread && typeof startRes.thread === 'object'
                ? (startRes.thread as JsonObject)
                : undefined;
            if (!threadObj || typeof threadObj.id !== 'string') {
              throw new Error('Codex app-server thread/start did not return a thread.id');
            }
            threadId = threadObj.id;
          },
        });
        startupCompleted = true;

        const handle: DriverSessionHandle = {
          nativeSessionId: threadId!,
          resolvedRuntime: chosen.runtime,
          targetId: `codex (${chosen.runtime})`,
          get effectivePermissionTier() {
            return currentTier;
          },
          capabilities: {
            steer: true,
            resume: true,
          },
          validateTierChange: (nextTier: PermissionTier) => {
            if (hasAgentSidePersistentGrant && TIER_RANK[nextTier] < TIER_RANK[currentTier]) {
              throw new Error(
                `Codex session granted persistent agent-side session permissions at "${currentTier}" and cannot safely downgrade to "${nextTier}" in-place; close and start a new session instead.`,
              );
            }
          },
          startTurn: async (
            prompt: string,
            permissionTier: PermissionTier,
            signal: AbortSignal,
          ): Promise<DriverTurnResult> => {
            const myEpoch = ++turnEpoch;
            let thisTurnId: string | undefined;
            let interruptSent = false;
            let rejectAbortRace: ((err: Error) => void) | undefined;

            currentTier = permissionTier;
            turnStreamedText = '';
            totalStreamedChars = 0;
            turnStreamTruncated = false;
            turnFinalAnswer = undefined;
            turnPartialAnswer = undefined;
            turnUnphasedAnswer = undefined;

            const turnCompletion = new Promise<JsonObject>((resolve, reject) => {
              turnDoneResolver = resolve;
              turnDoneRejecter = reject;
            });
            turnCompletion.catch(() => {});

            const sendInterruptOrDisposeOnce = (tid: string): void => {
              if (!threadId || interruptSent) return;
              interruptSent = true;
              void peer
                .request('turn/interrupt', { threadId, turnId: tid }, 5_000)
                .catch(() => {
                  isClosingHandle = true;
                  void proc.dispose({ fast: true });
                });
            };

            const onAbort = (): void => {
              const targetTurnId = thisTurnId ?? (turnEpoch === myEpoch ? activeTurnId : undefined);
              if (targetTurnId) {
                sendInterruptOrDisposeOnce(targetTurnId);
              }
              rejectAbortRace?.(new Error('Turn aborted by caller'));
            };
            const abortSignalPromise = new Promise<never>((_resolve, reject) => {
              rejectAbortRace = reject;
              if (signal.aborted) {
                reject(new Error('Turn aborted by caller'));
              }
            });
            abortSignalPromise.catch(() => {});

            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) onAbort();

            const midTurnExit = new Promise<never>((_resolve, reject) => {
              activeTurnExitRejecter = reject;
            });
            midTurnExit.catch(() => {});

            try {
              const cleanPrompt = sanitizeUnicodeText(prompt);
              const rawTurnStart = peer.requestWithReceipt('turn/start', {
                threadId: threadId!,
                input: [{ type: 'text', text: cleanPrompt, text_elements: [] }],
                ...mapPermissionTierToTurnStartParams(permissionTier, targetCwd, targetExtraRoots),
              });

              rawTurnStart
                .then((res) => {
                  const obj = res && typeof res === 'object' ? (res as JsonObject) : undefined;
                  const turnObj =
                    obj?.turn && typeof obj.turn === 'object' ? (obj.turn as JsonObject) : undefined;
                  if (typeof turnObj?.id === 'string') {
                    thisTurnId = turnObj.id;
                    if (turnEpoch === myEpoch) {
                      activeTurnId = turnObj.id;
                    }
                    if (signal.aborted) {
                      sendInterruptOrDisposeOnce(turnObj.id);
                    }
                  }
                })
                .catch(() => {});

              await Promise.race([rawTurnStart, abortSignalPromise, midTurnExit]);

              const completedTurn = await Promise.race([
                turnCompletion,
                abortSignalPromise,
                midTurnExit,
              ]);

              const explicitAnswer =
                turnFinalAnswer ?? turnPartialAnswer ?? turnUnphasedAnswer;
              const usingStreamFallback = explicitAnswer === undefined;
              const finalText =
                usingStreamFallback && turnStreamTruncated
                  ? `${turnStreamedText}\n\n[Output capture capped at ${turnStreamedText.length} of ${totalStreamedChars} chars]`
                  : (explicitAnswer ?? turnStreamedText);
              const terminal = classifyCodexTurnTerminal(completedTurn);
              const diagParts = [
                ...(terminal.diagnostic ? [terminal.diagnostic] : []),
                ...(usingStreamFallback && turnStreamTruncated
                  ? [
                      `Codex streamed fallback output exceeded ${MAX_STREAMED_FALLBACK_CHARS} chars (${totalStreamedChars} chars streamed).`,
                    ]
                  : []),
              ];

              return {
                stopReason: signal.aborted ? 'cancelled' : terminal.stopReason,
                finalText,
                ...(diagParts.length > 0 ? { diagnostic: diagParts.join(' ') } : {}),
              };
            } catch (err) {
              if (signal.aborted) {
                const settledCleanly = await awaitCancelSettleOrDispose({
                  turnSettlementPromise: turnCompletion.then(() => true).catch(() => false),
                  proc,
                  graceMs: CANCEL_SETTLE_GRACE_MS,
                  onForceClose: () => {
                    isClosingHandle = true;
                    peer.close();
                  },
                });

                if (!settledCleanly) {
                  return {
                    stopReason: 'cancelled',
                    finalText: turnStreamedText,
                    handleClosed: true,
                  };
                }
                return {
                  stopReason: 'cancelled',
                  finalText: turnStreamedText,
                };
              }
              throw err;
            } finally {
              turnStreamedText = '';
              totalStreamedChars = 0;
              turnStreamTruncated = false;
              turnFinalAnswer = undefined;
              turnPartialAnswer = undefined;
              turnUnphasedAnswer = undefined;
              activeTurnExitRejecter = undefined;
              signal.removeEventListener('abort', onAbort);
              if (turnEpoch === myEpoch) {
                turnDoneResolver = undefined;
                turnDoneRejecter = undefined;
              }
            }
          },
          steerTurn: async (message: string) => {
            if (!threadId || !activeTurnId) {
              return {
                accepted: false,
                reason: 'No active Codex turn ID available yet for turn/steer; retry in a moment.',
              };
            }
            try {
              await peer.request(
                'turn/steer',
                {
                  threadId,
                  expectedTurnId: activeTurnId,
                  input: [{ type: 'text', text: sanitizeUnicodeText(message), text_elements: [] }],
                },
                10_000,
              );
              return { accepted: true };
            } catch (err: unknown) {
              return {
                accepted: false,
                reason: err instanceof Error ? err.message : String(err),
              };
            }
          },
          interruptTurn: async () => {
            if (threadId && activeTurnId) {
              await peer
                .request('turn/interrupt', { threadId, turnId: activeTurnId }, 5_000)
                .catch(() => {});
            }
          },
          close: async () => {
            isClosingHandle = true;
            peer.close();
            await proc.dispose();
          },
        };

        return handle;
      },
      { deadlineAt, signal: startupSignal, maxAttempts: 4 },
    );
  }
}

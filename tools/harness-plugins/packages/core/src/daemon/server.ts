import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, rmSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import {
  DEFAULT_SUBAGENT_CONFIG,
  loadSubagentConfig,
  type GlobalPreferencesPatch,
} from '../config.js';
import { NdjsonLineFramer } from '../framing/ndjson-framer.js';
import {
  assertCancelScope,
  assertEffortIdentifier,
  assertOnApprovalRequest,
  assertPermissionTier,
  assertRuntimePreference,
  assertSessionAliasName,
  assertTurnIntent,
  parseActionResolutionInput,
} from '../permissions/policy.js';
import {
  SessionPool,
  type RespondSessionInput,
  type ResumeSessionInput,
  type RunSessionInput,
} from '../pool/session-pool.js';
import { captureCallerConfigEnv } from '../process/env.js';
import { sweepOrphanedProcesses } from '../process/supervisor.js';
import type { ConversationDefaultsPatch } from '../state/panel-stores.js';
import type { SubagentDriver } from '../types.js';
import {
  DAEMON_PROTOCOL_VERSION,
  ensureDaemonStateDir,
  MAX_IPC_LINE_BYTES,
  resolveDaemonPaths,
  sweepObsoleteDaemonVersionState,
  type DaemonPaths,
  type DaemonRpcRequest,
  type DaemonRpcResponse,
} from './protocol.js';

const MAX_IN_FLIGHT_RPCS_PER_SOCKET = 64;

export interface DaemonServerOptions {
  readonly drivers: readonly SubagentDriver[];
  readonly customStateDir?: string;
  readonly reaperIntervalMs?: number;
  /**
   * Used exclusively at daemon startup to read daemon-wide pool parameters
   * (`daemonIdleTtlMs`, `maxActiveSessions`). Per-RPC configuration always resolves
   * from each caller's own environment (`XDG_CONFIG_HOME` / `HOME`).
   */
  readonly startupConfigPath?: string;
}

export interface RunningDaemonServer {
  readonly paths: DaemonPaths;
  readonly pool: SessionPool;
  close(): Promise<void>;
}

function isLiveDaemonListening(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const probe = connect(socketPath);
    const timer = setTimeout(() => {
      probe.destroy();
      resolve(false);
    }, 500);
    probe.once('connect', () => {
      clearTimeout(timer);
      probe.end();
      resolve(true);
    });
    probe.once('error', () => {
      clearTimeout(timer);
      probe.destroy();
      resolve(false);
    });
  });
}

function parseCallerEnvParam(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function validateRunRpc(
  p: Record<string, unknown>,
  callerOwnerId: string,
  waitSignal: AbortSignal,
): RunSessionInput {
  if (typeof p.driver !== 'string' || p.driver.length === 0) {
    throw new Error('sessions.run requires a non-empty driver string');
  }
  if (typeof p.prompt !== 'string' || p.prompt.trim().length === 0) {
    throw new Error('sessions.run requires a non-empty prompt string');
  }
  if (typeof p.cwd !== 'string' || p.cwd.trim().length === 0) {
    throw new Error('sessions.run requires a non-empty cwd string');
  }
  const permissionTier =
    p.permissionTier !== undefined
      ? assertPermissionTier(p.permissionTier, 'permissionTier')
      : undefined;
  const intent = p.intent !== undefined ? assertTurnIntent(p.intent, 'intent') : undefined;
  const onApprovalRequest =
    p.onApprovalRequest !== undefined
      ? assertOnApprovalRequest(p.onApprovalRequest, 'onApprovalRequest')
      : undefined;
  const runtime =
    p.runtime !== undefined ? assertRuntimePreference(p.runtime, 'runtime') : undefined;
  const effort =
    p.effort !== undefined && p.effort !== ''
      ? assertEffortIdentifier(p.effort, 'effort')
      : undefined;
  const name =
    p.name !== undefined && p.name !== '' ? assertSessionAliasName(p.name, 'name') : undefined;
  const additionalDirectories = Array.isArray(p.additionalDirectories)
    ? p.additionalDirectories.filter((x): x is string => typeof x === 'string')
    : undefined;
  const callerEnv = parseCallerEnvParam(p.callerEnv);

  return {
    driver: p.driver,
    prompt: p.prompt,
    cwd: p.cwd,
    callerOwnerId,
    waitSignal,
    ...(typeof p.workerConversationId === 'string' && p.workerConversationId.length > 0
      ? { workerConversationId: p.workerConversationId }
      : {}),
    ...(additionalDirectories ? { additionalDirectories } : {}),
    ...(typeof p.target === 'string' && p.target.length > 0 ? { target: p.target } : {}),
    ...(typeof p.resumeNativeSessionId === 'string' && p.resumeNativeSessionId.trim().length > 0
      ? { resumeNativeSessionId: p.resumeNativeSessionId.trim() }
      : {}),
    ...(runtime ? { runtime } : {}),
    ...(permissionTier ? { permissionTier } : {}),
    ...(intent ? { intent } : {}),
    ...(onApprovalRequest ? { onApprovalRequest } : {}),
    ...(typeof p.keepOpen === 'boolean' ? { keepOpen: p.keepOpen } : {}),
    ...(typeof p.model === 'string' && p.model.length > 0 ? { model: p.model } : {}),
    ...(effort ? { effort } : {}),
    ...(name ? { name } : {}),
    ...(typeof p.label === 'string' && p.label.length > 0 ? { label: p.label } : {}),
    ...(callerEnv ? { callerEnv } : {}),
    ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
      ? { pluginDataDir: p.pluginDataDir }
      : {}),
    ...(typeof p.startupTimeoutMs === 'number' && Number.isFinite(p.startupTimeoutMs)
      ? { startupTimeoutMs: p.startupTimeoutMs }
      : {}),
    ...(typeof p.waitMs === 'number' && Number.isFinite(p.waitMs) ? { waitMs: p.waitMs } : {}),
  };
}

function validateResumeRpc(
  p: Record<string, unknown>,
  callerOwnerId: string,
  waitSignal: AbortSignal,
): ResumeSessionInput {
  if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
    throw new Error('sessions.resume requires sessionId');
  }
  if (typeof p.prompt !== 'string' || p.prompt.trim().length === 0) {
    throw new Error('sessions.resume requires a non-empty prompt');
  }
  const permissionTier =
    p.permissionTier !== undefined
      ? assertPermissionTier(p.permissionTier, 'permissionTier')
      : undefined;
  const intent = p.intent !== undefined ? assertTurnIntent(p.intent, 'intent') : undefined;
  const onApprovalRequest =
    p.onApprovalRequest !== undefined
      ? assertOnApprovalRequest(p.onApprovalRequest, 'onApprovalRequest')
      : undefined;
  const effort =
    p.effort !== undefined && p.effort !== ''
      ? assertEffortIdentifier(p.effort, 'effort')
      : undefined;
  const origin =
    p.origin === 'parent' || p.origin === 'worker' || p.origin === 'user_resume'
      ? p.origin
      : undefined;
  const callerEnv = parseCallerEnvParam(p.callerEnv);
  const configEnv = captureCallerConfigEnv(
    parseCallerEnvParam(p.configEnv) ?? callerEnv,
  );

  return {
    sessionId: p.sessionId,
    prompt: p.prompt,
    callerOwnerId,
    waitSignal,
    ...(typeof p.workerConversationId === 'string' && p.workerConversationId.length > 0
      ? { workerConversationId: p.workerConversationId }
      : {}),
    ...(callerEnv ? { callerEnv } : {}),
    ...(Object.keys(configEnv).length > 0 ? { configEnv } : {}),
    ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
      ? { pluginDataDir: p.pluginDataDir }
      : {}),
    ...(permissionTier ? { permissionTier } : {}),
    ...(intent ? { intent } : {}),
    ...(onApprovalRequest ? { onApprovalRequest } : {}),
    ...(typeof p.keepOpen === 'boolean' ? { keepOpen: p.keepOpen } : {}),
    ...(typeof p.model === 'string' && p.model.length > 0 ? { model: p.model } : {}),
    ...(effort ? { effort } : {}),
    ...(origin ? { origin } : {}),
    ...(typeof p.expectedDriver === 'string' && p.expectedDriver.length > 0
      ? { expectedDriver: p.expectedDriver }
      : {}),
    ...(typeof p.waitMs === 'number' && Number.isFinite(p.waitMs) ? { waitMs: p.waitMs } : {}),
  };
}

function validateRespondRpc(
  p: Record<string, unknown>,
  callerOwnerId: string,
  waitSignal: AbortSignal,
): RespondSessionInput {
  if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
    throw new Error('sessions.respond requires sessionId');
  }
  const requestId =
    typeof p.requestId === 'string' && p.requestId.trim().length > 0
      ? p.requestId.trim()
      : undefined;
  const requestIds = Array.isArray(p.requestIds)
    ? p.requestIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : undefined;
  if (!requestId && (!requestIds || requestIds.length === 0)) {
    throw new Error('sessions.respond requires requestId or non-empty requestIds');
  }

  return {
    sessionId: p.sessionId,
    ...(requestId ? { requestId } : {}),
    ...(requestIds && requestIds.length > 0 ? { requestIds } : {}),
    resolution: parseActionResolutionInput(p.resolution, 'outcome'),
    ...(p.origin === 'ui' || p.origin === 'mcp' ? { origin: p.origin } : {}),
    callerOwnerId,
    waitSignal,
    ...(typeof p.expectedDriver === 'string' && p.expectedDriver.length > 0
      ? { expectedDriver: p.expectedDriver }
      : {}),
    ...(typeof p.waitMs === 'number' && Number.isFinite(p.waitMs) ? { waitMs: p.waitMs } : {}),
  };
}

export async function startDaemonServer(
  options: DaemonServerOptions,
): Promise<RunningDaemonServer> {
  const paths = ensureDaemonStateDir(resolveDaemonPaths(options.customStateDir));

  if (await isLiveDaemonListening(paths.socketPath)) {
    throw new Error(`A live subagent daemon is already listening on ${paths.socketPath}`);
  }

  if (process.platform !== 'win32' && existsSync(paths.socketPath)) {
    try {
      rmSync(paths.socketPath, { force: true });
    } catch {}
  }
  sweepObsoleteDaemonVersionState(paths);

  let daemonConfig = DEFAULT_SUBAGENT_CONFIG;
  try {
    daemonConfig = loadSubagentConfig(
      options.startupConfigPath ? { globalConfigPath: options.startupConfigPath } : {},
    );
  } catch {
    // Keep safe defaults if global config will be surfaced per-run
  }

  const driverMap = new Map<string, SubagentDriver>();
  for (const d of options.drivers) {
    driverMap.set(d.driverId, d);
  }

  const activeSockets = new Set<Socket>();
  let totalInFlightRpcs = 0;
  let server!: Server;
  let closing = false;
  let closePromise: Promise<void> | undefined;

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closing = true;
    const serverClosed = new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });

    closePromise = (async () => {
      await pool.disposeAll();
      for (const sock of activeSockets) {
        sock.destroy();
      }
      await serverClosed;
      if (process.platform !== 'win32') {
        try {
          rmSync(paths.socketPath, { force: true });
        } catch {}
      }
    })();
    return closePromise;
  };

  const pool = new SessionPool({
    drivers: driverMap,
    daemonPaths: paths,
    reaperIntervalMs: options.reaperIntervalMs,
    daemonIdleTtlMs: daemonConfig.daemonIdleTtlMs,
    maxActiveSessions: daemonConfig.maxActiveSessions,
    onIdleEmpty: () => {
      if (totalInFlightRpcs === 0) {
        void close();
      }
    },
  });

  const dispatch = async (
    req: DaemonRpcRequest,
    connectionOwnerFallback: string,
    waitSignal: AbortSignal,
    socketRpcControllers: Map<number | string, AbortController>,
  ): Promise<unknown> => {
    if (closing && req.method !== 'rpc.cancel' && req.method !== 'daemon.shutdown') {
      throw new Error('Subagent session daemon is shutting down');
    }

    const p =
      req.params && typeof req.params === 'object' && !Array.isArray(req.params) ? req.params : {};
    const explicitOwnerId =
      typeof p.callerOwnerId === 'string' && p.callerOwnerId.trim().length > 0
        ? p.callerOwnerId.trim()
        : undefined;
    const callerOwnerId = explicitOwnerId ?? connectionOwnerFallback;
    const expectedDriver =
      typeof p.expectedDriver === 'string' && p.expectedDriver.length > 0
        ? p.expectedDriver
        : undefined;

    switch (req.method) {
      case 'daemon.hello':
        return {
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          pid: process.pid,
          activeSessions: pool.activeSessionCount,
        };
      case 'rpc.cancel': {
        const targetId = p.requestId;
        if (typeof targetId === 'number' || typeof targetId === 'string') {
          socketRpcControllers.get(targetId)?.abort();
        }
        return { cancelled: true };
      }
      case 'daemon.shutdown':
        if (pool.activeSessionCount > 0 && p.force !== true) {
          throw new Error(
            `Refusing unforced daemon.shutdown while ${pool.activeSessionCount} session(s) remain active.`,
          );
        }
        setImmediate(() => {
          void close();
        });
        return { shuttingDown: true };
      case 'targets.list':
        return pool.listTargets(
          String(p.driver ?? ''),
          typeof p.cwd === 'string' ? p.cwd : undefined,
          typeof p.pluginDataDir === 'string' ? p.pluginDataDir : undefined,
          parseCallerEnvParam(p.callerEnv),
        );
      case 'sessions.list':
        return pool.listSessions(
          Boolean(p.includeClosed),
          callerOwnerId,
          typeof p.driver === 'string' && p.driver.length > 0 ? p.driver : expectedDriver,
        );
      case 'sessions.listNative':
        return pool.listNativeSessions({
          driver: String(p.driver ?? expectedDriver ?? ''),
          ...(typeof p.target === 'string' && p.target.trim().length > 0
            ? { target: p.target.trim() }
            : {}),
          ...(typeof p.cwd === 'string' && p.cwd.trim().length > 0 ? { cwd: p.cwd.trim() } : {}),
          ...(typeof p.cursor === 'string' && p.cursor.trim().length > 0
            ? { cursor: p.cursor.trim() }
            : {}),
          callerOwnerId,
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
          signal: waitSignal,
        });
      case 'sessions.importNative':
        return pool.importNativeSession({
          driver: String(p.driver ?? expectedDriver ?? ''),
          nativeSessionId: String(p.nativeSessionId ?? ''),
          cwd: String(p.cwd ?? ''),
          ...(typeof p.target === 'string' && p.target.trim().length > 0
            ? { target: p.target.trim() }
            : {}),
          ...(typeof p.name === 'string' && p.name.trim().length > 0
            ? { name: p.name.trim() }
            : {}),
          ...(typeof p.label === 'string' && p.label.trim().length > 0
            ? { label: p.label.trim() }
            : {}),
          ...(p.runtime !== undefined
            ? { runtime: assertRuntimePreference(p.runtime, 'runtime') }
            : {}),
          ...(p.permissionTier !== undefined
            ? { permissionTier: assertPermissionTier(p.permissionTier, 'permissionTier') }
            : {}),
          callerOwnerId,
          ...(typeof p.pluginDataDir === 'string' && p.pluginDataDir.length > 0
            ? { pluginDataDir: p.pluginDataDir }
            : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
          signal: waitSignal,
        });
      case 'sessions.run':
        return pool.run(validateRunRpc(p, callerOwnerId, waitSignal));
      case 'sessions.resume':
        return pool.resume(validateResumeRpc(p, callerOwnerId, waitSignal));
      case 'sessions.steer':
        return pool.steer(
          String(p.sessionId ?? ''),
          String(p.message ?? ''),
          callerOwnerId,
          expectedDriver,
          typeof p.expectedTurnId === 'string' && p.expectedTurnId ? p.expectedTurnId : undefined,
          p.origin === 'ui' ? 'ui' : 'parent',
        );
      case 'sessions.wait': {
        const originParam: 'mcp' | 'ui' | 'observer' =
          p.origin === 'ui' ? 'ui' : p.origin === 'observer' ? 'observer' : 'mcp';
        const waitToken =
          typeof p.waitToken === 'string' && p.waitToken.trim().length > 0
            ? p.waitToken.trim()
            : undefined;
        const useTokenOrObserver =
          originParam === 'observer' || (!explicitOwnerId && waitToken !== undefined);
        return pool.wait(
          String(p.sessionId ?? ''),
          typeof p.waitMs === 'number' ? p.waitMs : undefined,
          typeof p.afterSeq === 'number' ? p.afterSeq : undefined,
          useTokenOrObserver ? undefined : callerOwnerId,
          expectedDriver,
          waitSignal,
          typeof p.turnId === 'string' && p.turnId ? p.turnId : undefined,
          originParam,
          waitToken,
        );
      }
      case 'sessions.peek': {
        const originParam: 'mcp' | 'ui' = p.origin === 'ui' ? 'ui' : 'mcp';
        const waitToken =
          typeof p.waitToken === 'string' && p.waitToken.trim().length > 0
            ? p.waitToken.trim()
            : undefined;
        const viewToken =
          typeof p.viewToken === 'string' && p.viewToken.trim().length > 0
            ? p.viewToken.trim()
            : undefined;
        const useTokenAuth =
          !explicitOwnerId && (waitToken !== undefined || viewToken !== undefined);
        return pool.peek(
          String(p.sessionId ?? ''),
          typeof p.afterSeq === 'number' ? p.afterSeq : undefined,
          typeof p.limit === 'number' ? p.limit : undefined,
          useTokenAuth ? undefined : callerOwnerId,
          expectedDriver,
          typeof p.outputOffset === 'number' ? p.outputOffset : undefined,
          typeof p.outputLimit === 'number' ? p.outputLimit : undefined,
          typeof p.requestId === 'string' && p.requestId.length > 0 ? p.requestId : undefined,
          typeof p.detailsOffset === 'number' ? p.detailsOffset : undefined,
          typeof p.detailsLimit === 'number' ? p.detailsLimit : undefined,
          typeof p.turnId === 'string' && p.turnId.length > 0 ? p.turnId : undefined,
          {
            origin: originParam,
            ...(waitToken ? { waitToken } : {}),
            ...(viewToken ? { viewToken } : {}),
          },
        );
      }
      case 'sessions.readTranscript': {
        const viewToken =
          typeof p.viewToken === 'string' && p.viewToken.trim().length > 0
            ? p.viewToken.trim()
            : undefined;
        const useTokenAuth = !explicitOwnerId && viewToken !== undefined;
        return pool.readTranscript({
          sessionId: String(p.sessionId ?? ''),
          ...(typeof p.afterSeq === 'number' ? { afterSeq: p.afterSeq } : {}),
          ...(p.scope === 'card' || p.scope === 'full' ? { scope: p.scope } : {}),
          ...(typeof p.focusTurnId === 'string' && p.focusTurnId.length > 0
            ? { focusTurnId: p.focusTurnId }
            : {}),
          ...(typeof p.turnsLimit === 'number' && Number.isFinite(p.turnsLimit)
            ? { turnsLimit: p.turnsLimit }
            : {}),
          ...(typeof p.includeOutputForTurnId === 'string' && p.includeOutputForTurnId.length > 0
            ? { includeOutputForTurnId: p.includeOutputForTurnId }
            : {}),
          ...(typeof p.knownTurnsVersion === 'string' && p.knownTurnsVersion.length > 0
            ? { knownTurnsVersion: p.knownTurnsVersion }
            : {}),
          callerOwnerId: useTokenAuth ? undefined : callerOwnerId,
          expectedDriver,
          ...(viewToken ? { viewToken } : {}),
        });
      }
      case 'sessions.promptRoots':
        return pool.resolveAuthorizedPromptRoots(
          String(p.sessionId ?? ''),
          callerOwnerId,
          expectedDriver,
        );
      case 'sessions.focusTranscript':
        return pool.focusTranscriptSession(
          String(p.driver ?? expectedDriver ?? ''),
          String(p.sessionId ?? ''),
          explicitOwnerId,
        );
      case 'sessions.viewerBootstrap':
        return pool.resolveTranscriptViewerBootstrap({
          driver: String(p.driver ?? expectedDriver ?? ''),
          ...(explicitOwnerId ? { callerOwnerId: explicitOwnerId } : {}),
          ...(typeof p.requestedSessionId === 'string' && p.requestedSessionId.trim().length > 0
            ? { requestedSessionId: p.requestedSessionId.trim() }
            : {}),
          ...(typeof p.viewToken === 'string' && p.viewToken.trim().length > 0
            ? { viewToken: p.viewToken.trim() }
            : {}),
        });
      case 'sessions.ackWake':
        return pool.acknowledgeConversationWake(
          String(p.sessionId ?? ''),
          callerOwnerId,
          expectedDriver,
          {
            ...(typeof p.turnId === 'string' && p.turnId.trim().length > 0
              ? { turnId: p.turnId.trim() }
              : {}),
            ...(p.lease === true ? { lease: true } : {}),
            ...(p.release === true ? { release: true } : {}),
          },
        );
      case 'sessions.respond':
        return pool.respond(validateRespondRpc(p, callerOwnerId, waitSignal));
      case 'sessions.interrupt':
        return pool.interrupt(String(p.sessionId ?? ''), callerOwnerId, expectedDriver);
      case 'sessions.cancel':
        return pool.cancel(
          String(p.sessionId ?? ''),
          p.scope as import('../types.js').CancelScope | undefined,
          callerOwnerId,
          expectedDriver,
        );
      case 'sessions.interruptByOwner':
        return {
          interrupted: await pool.interruptByOwnerConversation(
            String(p.ownerConversationId ?? ''),
            typeof p.driver === 'string' && p.driver.length > 0 ? p.driver : expectedDriver,
          ),
        };
      case 'sessions.close':
        return pool.close(String(p.sessionId ?? ''), callerOwnerId, expectedDriver);
      case 'panel.globalState':
        return pool.getGlobalPanelState({
          driver: String(p.driver ?? expectedDriver ?? ''),
          ...(typeof p.pluginDataDir === 'string' ? { pluginDataDir: p.pluginDataDir } : {}),
          ...(typeof p.targetId === 'string' ? { targetId: p.targetId } : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
        });
      case 'panel.conversationState': {
        if (!explicitOwnerId) {
          throw new Error('panel.conversationState requires explicit callerOwnerId.');
        }
        return pool.getConversationPanelState({
          driver: String(p.driver ?? expectedDriver ?? ''),
          callerOwnerId: explicitOwnerId,
          ...(typeof p.cwd === 'string' ? { cwd: p.cwd } : {}),
          ...(typeof p.pluginDataDir === 'string' ? { pluginDataDir: p.pluginDataDir } : {}),
          ...(typeof p.targetId === 'string' ? { targetId: p.targetId } : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
        });
      }
      case 'panel.setConversationDefaults': {
        if (!explicitOwnerId) {
          throw new Error('panel.setConversationDefaults requires explicit callerOwnerId.');
        }
        if (!p.patch || typeof p.patch !== 'object' || Array.isArray(p.patch)) {
          throw new Error('panel.setConversationDefaults requires a patch object.');
        }
        return pool.setConversationDefaults({
          driver: String(p.driver ?? expectedDriver ?? ''),
          callerOwnerId: explicitOwnerId,
          patch: p.patch as ConversationDefaultsPatch,
          ...(typeof p.cwd === 'string' ? { cwd: p.cwd } : {}),
          ...(typeof p.pluginDataDir === 'string' ? { pluginDataDir: p.pluginDataDir } : {}),
          ...(typeof p.targetId === 'string' ? { targetId: p.targetId } : {}),
          ...(p.changingModel === true ? { changingModel: true } : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
        });
      }
      case 'panel.setGlobalPreferences': {
        if (typeof p.expectedRevision !== 'string' || p.expectedRevision.trim().length === 0) {
          throw new Error('panel.setGlobalPreferences requires expectedRevision.');
        }
        if (!p.patch || typeof p.patch !== 'object' || Array.isArray(p.patch)) {
          throw new Error('panel.setGlobalPreferences requires a patch object.');
        }
        return pool.setGlobalPreferences({
          driver: String(p.driver ?? expectedDriver ?? ''),
          expectedRevision: p.expectedRevision,
          patch: p.patch as GlobalPreferencesPatch,
          ...(typeof p.pluginDataDir === 'string' ? { pluginDataDir: p.pluginDataDir } : {}),
          ...(typeof p.targetId === 'string' ? { targetId: p.targetId } : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
        });
      }
      case 'panel.probeCatalog':
        return pool.probeCatalog({
          driver: String(p.driver ?? expectedDriver ?? ''),
          ...(typeof p.targetId === 'string' ? { targetId: p.targetId } : {}),
          ...(typeof p.cwd === 'string' ? { cwd: p.cwd } : {}),
          ...(typeof p.pluginDataDir === 'string' ? { pluginDataDir: p.pluginDataDir } : {}),
          ...(typeof p.force === 'boolean' ? { force: p.force } : {}),
          callerEnv: parseCallerEnvParam(p.callerEnv),
        });
      default:
        throw new Error(`Unsupported daemon RPC method: ${req.method}`);
    }
  };

  server = createServer((socket) => {
    if (closing) {
      socket.destroy();
      return;
    }
    activeSockets.add(socket);
    const connectionOwnerFallback = `ipc-conn-${randomUUID()}`;
    const socketRpcControllers = new Map<number | string, AbortController>();
    let socketPausedForDrain = false;

    const sendWithBackpressure = (res: DaemonRpcResponse, closeAfter = false): Promise<void> => {
      if (socket.destroyed || !socket.writable) return Promise.resolve();
      let line: string;
      try {
        line = `${JSON.stringify(res)}\n`;
      } catch (err: unknown) {
        line = `${JSON.stringify({
          jsonrpc: '2.0',
          id: res.id ?? null,
          error: {
            code: -32603,
            message: `Failed to serialize daemon response: ${
              err instanceof Error ? err.message : String(err)
            }`,
          },
        })}\n`;
      }
      if (closeAfter) {
        socket.end(line);
        return Promise.resolve();
      }

      return new Promise<void>((resolveWrite) => {
        let settled = false;
        const done = (): void => {
          if (settled) return;
          settled = true;
          socket.off('drain', onDrain);
          socket.off('close', done);
          socket.off('error', done);
          resolveWrite();
        };
        const onDrain = (): void => {
          if (!socket.destroyed && socketPausedForDrain) {
            socketPausedForDrain = false;
            socket.resume();
          }
          done();
        };

        const flushed = socket.write(line, (err) => {
          if (err || flushed) {
            done();
          }
        });
        if (flushed) {
          done();
        } else {
          if (!socketPausedForDrain && !socket.destroyed) {
            socketPausedForDrain = true;
            socket.pause();
          }
          socket.once('drain', onDrain);
          socket.once('close', done);
          socket.once('error', done);
        }
      });
    };

    const framer = new NdjsonLineFramer(
      MAX_IPC_LINE_BYTES,
      (rawLine) => {
        const trimmed = rawLine.trim();
        if (!trimmed) return;
        let parsedUnknown: unknown;
        try {
          parsedUnknown = JSON.parse(trimmed);
        } catch {
          void sendWithBackpressure(
            {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: 'Invalid JSON on daemon IPC' },
            },
            true,
          );
          return;
        }

        if (
          parsedUnknown === null ||
          typeof parsedUnknown !== 'object' ||
          Array.isArray(parsedUnknown)
        ) {
          void sendWithBackpressure({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Request: expected JSON-RPC object' },
          });
          return;
        }

        const rawObj = parsedUnknown as Record<string, unknown>;
        const reqId =
          typeof rawObj.id === 'number' || typeof rawObj.id === 'string' ? rawObj.id : null;
        if (reqId === null || typeof rawObj.method !== 'string' || rawObj.method.length === 0) {
          void sendWithBackpressure({
            jsonrpc: '2.0',
            id: reqId,
            error: {
              code: -32600,
              message:
                'Invalid Request: jsonrpc id (string|number) and non-empty method are required',
            },
          });
          return;
        }

        if (
          rawObj.method !== 'rpc.cancel' &&
          socketRpcControllers.size >= MAX_IN_FLIGHT_RPCS_PER_SOCKET
        ) {
          void sendWithBackpressure({
            jsonrpc: '2.0',
            id: reqId,
            error: {
              code: -32005,
              message: `Too many concurrent RPCs on connection (limit ${MAX_IN_FLIGHT_RPCS_PER_SOCKET})`,
            },
          });
          return;
        }

        const rpcAbort = new AbortController();
        socketRpcControllers.set(reqId, rpcAbort);
        totalInFlightRpcs += 1;

        const validatedReq: DaemonRpcRequest = {
          jsonrpc: '2.0',
          id: reqId,
          method: rawObj.method,
          ...(rawObj.params && typeof rawObj.params === 'object' && !Array.isArray(rawObj.params)
            ? { params: rawObj.params as Record<string, unknown> }
            : {}),
        };

        void dispatch(
          validatedReq,
          connectionOwnerFallback,
          rpcAbort.signal,
          socketRpcControllers,
        )
          .then(
            (result) => sendWithBackpressure({ jsonrpc: '2.0', id: reqId, result }),
            (err: unknown) =>
              sendWithBackpressure({
                jsonrpc: '2.0',
                id: reqId,
                error: {
                  code: -32000,
                  message: err instanceof Error ? err.message : String(err),
                },
              }),
          )
          .finally(() => {
            socketRpcControllers.delete(reqId);
            totalInFlightRpcs = Math.max(0, totalInFlightRpcs - 1);
          });
      },
      () => {
        void sendWithBackpressure(
          {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32600,
              message: `IPC request exceeded maximum frame size (${MAX_IPC_LINE_BYTES} bytes)`,
            },
          },
          true,
        );
      },
    );

    const cleanupSocket = (): void => {
      framer.clear();
      activeSockets.delete(socket);
      for (const ctrl of socketRpcControllers.values()) {
        ctrl.abort();
      }
      socketRpcControllers.clear();
    };

    socket.on('data', (chunk: Buffer) => {
      framer.push(chunk);
    });
    socket.on('close', cleanupSocket);
    socket.on('error', cleanupSocket);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(paths.socketPath, () => {
      server.off('error', reject);
      if (process.platform !== 'win32') {
        try {
          chmodSync(paths.socketPath, 0o600);
        } catch {}
      }
      resolve();
    });
  });

  sweepOrphanedProcesses(paths.ledgerDir);

  return {
    paths,
    pool,
    close,
  };
}

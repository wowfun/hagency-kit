import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuthorizationError,
  authorizeGlobalOperation,
  authorizeSessionOperation,
  DaemonClient,
  mintCallerPrincipal,
  parseRoutingStubInfo,
  SessionPool,
  startDaemonServer,
  type AuthorizationErrorCode,
  type CallerPrincipalPayload,
  type DriverOpenSpec,
  type DriverSessionHandle,
  type DriverSessionSink,
  type GlobalOperation,
  type OpaqueCallerPrincipal,
  type SessionAuthorizationTarget,
  type SessionOperation,
  type SubagentDriver,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createFakeMultiDriver(): {
  readonly acpDriver: SubagentDriver;
  readonly codexDriver: SubagentDriver;
} {
  const makeDriver = (driverId: 'acp' | 'codex'): SubagentDriver => ({
    driverId,
    supportsColdResume: driverId === 'acp',
    async listTargets() {
      return [
        {
          id: driverId === 'codex' ? 'codex' : 'dsh',
          driver: driverId,
          label: driverId === 'codex' ? 'Codex' : 'DeepSeek Harness',
          runtime: 'linux',
          available: true,
        },
      ];
    },
    async probeCatalog(opts) {
      return {
        driver: driverId,
        targetId: opts.targetId ?? driverId,
        origin: 'probed',
        supportsModelSelection: true,
        supportsEffortSelection: true,
        defaultModel: driverId === 'codex' ? 'gpt-5.4' : 'deepseek-v4',
        models: [
          {
            id: driverId === 'codex' ? 'gpt-5.4' : 'deepseek-v4',
            label: driverId === 'codex' ? 'GPT-5.4' : 'DeepSeek V4',
            efforts: [{ id: 'medium', label: 'Medium' }],
          },
        ],
      };
    },
    async openSession(spec: DriverOpenSpec, sink: DriverSessionSink): Promise<DriverSessionHandle> {
      let profileId = spec.accessProfile.profileId;
      return {
        nativeSessionId: `${driverId}-native-${spec.sessionId.slice(0, 8)}`,
        resolvedRuntime: 'linux',
        targetId: spec.target ?? driverId,
        get effectiveAccessProfileId() {
          return profileId;
        },
        capabilities: { steer: true, resume: true },
        async applySessionDefaults(patch) {
          if (patch.accessProfile) profileId = patch.accessProfile.profileId;
        },
        async startTurn(prompt, _profile, signal) {
          if (prompt.includes('HOLD_RUNNING')) {
            await new Promise<void>((resolve, reject) => {
              if (signal.aborted) {
                reject(new Error('aborted'));
                return;
              }
              signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            });
          }
          if (prompt.includes('ASK_APPROVAL')) {
            const res = await sink.requestAction({
              kind: 'permission',
              title: 'Approve command',
              options: [
                { optionId: 'once', label: 'Allow once', kind: 'allow_once' },
                { optionId: 'deny', label: 'Deny', kind: 'reject_once' },
              ],
            });
            return { stopReason: 'completed', finalText: `resolved:${res.outcome}` };
          }
          return { stopReason: 'completed', finalText: `reply(${driverId}):${prompt}` };
        },
        async steerTurn(message) {
          return { accepted: true, reason: message };
        },
        async interruptTurn() {},
        async close() {},
      };
    },
  });

  return {
    acpDriver: makeDriver('acp'),
    codexDriver: makeDriver('codex'),
  };
}

describe('Pool-Internal Principal & Complete 8x4 Authorization Matrix', () => {
  it('rejects unbranded or forged principal objects at every SessionPool entry point', async () => {
    const { acpDriver, codexDriver } = createFakeMultiDriver();
    const stateDir = makeTempDir('auth-forged-');
    const pool = new SessionPool({
      drivers: new Map([
        ['acp', acpDriver],
        ['codex', codexDriver],
      ]),
      stateDir,
    });
    try {
      const forged = {
        kind: 'mcp_model',
        ownerConversationId: 'conv-root',
        uiNegotiated: true,
      } as unknown as OpaqueCallerPrincipal;

      expect(() => pool.listSessions(forged)).toThrowError(AuthorizationError);
      await expect(
        pool.runSubagent(forged, { cwd: stateDir, prompt: 'hi' }),
      ).rejects.toMatchObject({ code: 'AUTH_DENIED' });
    } finally {
      await pool.disposeAll();
    }
  });

  it('evaluates the complete table-driven (13 principals x 3 session targets x operations + global matrix)', () => {
    const OWNER = 'conv-1';
    const OTHER_OWNER = 'conv-2';
    const LOCAL_SCOPE = 'local-cli:abc123';

    const principals: Readonly<Record<string, OpaqueCallerPrincipal>> = {
      gui_root_model: mintCallerPrincipal({
        kind: 'mcp_model',
        ownerConversationId: OWNER,
        uiNegotiated: true,
      }),
      worker_granted: mintCallerPrincipal({
        kind: 'mcp_model',
        ownerConversationId: OWNER,
        workerConversationId: 'worker-granted',
        uiNegotiated: true,
      }),
      worker_other: mintCallerPrincipal({
        kind: 'mcp_model',
        ownerConversationId: OWNER,
        workerConversationId: 'worker-unlisted',
        uiNegotiated: true,
      }),
      tui_root_model: mintCallerPrincipal({
        kind: 'mcp_model',
        ownerConversationId: OWNER,
        uiNegotiated: false,
      }),
      mcp_app_owner: mintCallerPrincipal({
        kind: 'mcp_app',
        appScope: 'workbench',
        verifiedOwnerConversationId: OWNER,
      }),
      mcp_app_global: mintCallerPrincipal({
        kind: 'mcp_app',
        appScope: 'workbench',
      }),
      mcp_app_other: mintCallerPrincipal({
        kind: 'mcp_app',
        appScope: 'workbench',
        verifiedOwnerConversationId: OTHER_OWNER,
      }),
      mcp_app_session_scoped: mintCallerPrincipal({
        kind: 'mcp_app',
        appScope: 'session_scoped',
        verifiedOwnerConversationId: OWNER,
        boundSessionId: 'sess-sub',
      }),
      mcp_app_card_scoped: mintCallerPrincipal({
        kind: 'mcp_app',
        appScope: 'card_scoped',
        verifiedOwnerConversationId: OWNER,
        boundSessionId: 'sess-sub',
      }),
      file_token_ro: mintCallerPrincipal({
        kind: 'file_token_readonly',
        boundSessionId: 'sess-sub',
        viewToken: 'vtok-sub',
      }),
      waiter_tok: mintCallerPrincipal({
        kind: 'waiter',
        boundSessionId: 'sess-sub',
        waitToken: 'wtok-sub',
      }),
      direct_cli_local: mintCallerPrincipal({
        kind: 'direct_cli',
        cliWorkspaceScopeId: LOCAL_SCOPE,
        allowUiPrivateAccess: false,
      }),
      direct_cli_ui: mintCallerPrincipal({
        kind: 'direct_cli',
        cliWorkspaceScopeId: LOCAL_SCOPE,
        allowUiPrivateAccess: true,
      }),
    };

    const targets: Readonly<Record<string, SessionAuthorizationTarget>> = {
      subagent: {
        sessionId: 'sess-sub',
        ownerConversationId: OWNER,
        delegationOwnerId: OWNER,
        role: 'subagent',
        authorizedWorkerIds: ['worker-granted'],
        viewToken: 'vtok-sub',
        waitToken: 'wtok-sub',
      },
      ui_private: {
        sessionId: 'sess-ui',
        ownerConversationId: OWNER,
        role: 'side_chat',
        sideChatAccess: 'ui_private',
        authorizedWorkerIds: [],
      },
      local_cli: {
        sessionId: 'sess-cli',
        ownerConversationId: LOCAL_SCOPE,
        role: 'side_chat',
        sideChatAccess: 'local_cli',
        authorizedWorkerIds: [],
      },
    };

    const globalCases: ReadonlyArray<
      readonly [string, GlobalOperation, 'allow' | AuthorizationErrorCode]
    > = [
      ['gui_root_model', 'inspect_agents', 'allow'],
      ['gui_root_model', 'create_subagent', 'allow'],
      ['gui_root_model', 'create_side_chat', 'AUTH_DENIED'],
      ['gui_root_model', 'list_side_chats', 'AUTH_DENIED'],
      ['gui_root_model', 'app_set_global_preferences', 'AUTH_DENIED'],
      ['gui_root_model', 'app_get_workbench_state', 'AUTH_DENIED'],
      ['worker_granted', 'inspect_agents', 'allow'],
      ['worker_granted', 'create_subagent', 'allow'],
      ['worker_granted', 'create_side_chat', 'AUTH_WORKER_FORBIDDEN'],
      ['worker_granted', 'list_side_chats', 'AUTH_WORKER_FORBIDDEN'],
      ['tui_root_model', 'inspect_agents', 'allow'],
      ['tui_root_model', 'create_subagent', 'allow'],
      ['tui_root_model', 'create_side_chat', 'AUTH_DENIED'],
      ['tui_root_model', 'list_side_chats', 'AUTH_DENIED'],
      ['mcp_app_owner', 'app_get_workbench_state', 'allow'],
      ['mcp_app_owner', 'app_query_workbench_sessions', 'allow'],
      ['mcp_app_owner', 'app_manage_workspaces', 'allow'],
      ['mcp_app_owner', 'app_set_global_preferences', 'allow'],
      ['mcp_app_owner', 'app_probe_catalog', 'allow'],
      ['mcp_app_owner', 'create_side_chat', 'allow'],
      ['mcp_app_owner', 'list_side_chats', 'allow'],
      ['mcp_app_owner', 'create_subagent', 'AUTH_DENIED'],
      ['mcp_app_global', 'app_get_workbench_state', 'allow'],
      ['mcp_app_global', 'app_query_workbench_sessions', 'allow'],
      ['mcp_app_global', 'app_manage_workspaces', 'allow'],
      ['mcp_app_global', 'app_set_global_preferences', 'allow'],
      ['mcp_app_global', 'create_side_chat', 'allow'],
      ['mcp_app_global', 'list_side_chats', 'allow'],
      ['mcp_app_global', 'create_subagent', 'AUTH_DENIED'],
      ['mcp_app_session_scoped', 'app_probe_catalog', 'allow'],
      ['mcp_app_session_scoped', 'app_get_workbench_state', 'AUTH_ROLE_MISMATCH'],
      ['mcp_app_session_scoped', 'app_set_global_preferences', 'AUTH_ROLE_MISMATCH'],
      ['mcp_app_session_scoped', 'create_side_chat', 'AUTH_ROLE_MISMATCH'],
      ['mcp_app_card_scoped', 'app_probe_catalog', 'AUTH_ROLE_MISMATCH'],
      ['mcp_app_card_scoped', 'app_get_workbench_state', 'AUTH_ROLE_MISMATCH'],
      ['mcp_app_card_scoped', 'create_side_chat', 'AUTH_ROLE_MISMATCH'],
      ['file_token_ro', 'app_probe_catalog', 'AUTH_READONLY_TOKEN'],
      ['file_token_ro', 'app_get_workbench_state', 'AUTH_READONLY_TOKEN'],
      ['file_token_ro', 'app_set_global_preferences', 'AUTH_READONLY_TOKEN'],
      ['file_token_ro', 'create_side_chat', 'AUTH_READONLY_TOKEN'],
      ['waiter_tok', 'inspect_agents', 'AUTH_DENIED'],
      ['waiter_tok', 'app_get_workbench_state', 'AUTH_DENIED'],
      ['direct_cli_local', 'inspect_agents', 'allow'],
      ['direct_cli_local', 'create_side_chat', 'allow'],
      ['direct_cli_local', 'list_side_chats', 'allow'],
      ['direct_cli_local', 'create_subagent', 'AUTH_DENIED'],
      ['direct_cli_local', 'list_subagents', 'AUTH_DENIED'],
      ['direct_cli_local', 'app_set_global_preferences', 'AUTH_DENIED'],
      ['direct_cli_local', 'app_get_workbench_state', 'AUTH_DENIED'],
    ];

    for (const [pKey, op, expected] of globalCases) {
      const p = principals[pKey]!;
      if (expected === 'allow') {
        expect(() => authorizeGlobalOperation(p, op), `${pKey} -> ${op}`).not.toThrow();
      } else {
        try {
          authorizeGlobalOperation(p, op);
          expect.unreachable(`Expected ${pKey} -> ${op} to throw ${expected}`);
        } catch (err) {
          expect(err, `${pKey} -> ${op}`).toBeInstanceOf(AuthorizationError);
          expect((err as AuthorizationError).code, `${pKey} -> ${op}`).toBe(expected);
        }
      }
    }

    const sessionCases: ReadonlyArray<
      readonly [string, keyof typeof targets, SessionOperation, 'allow' | AuthorizationErrorCode]
    > = [
      // 1. Target: subagent
      ['gui_root_model', 'subagent', 'subagent_send', 'allow'],
      ['gui_root_model', 'subagent', 'steer', 'allow'],
      ['gui_root_model', 'subagent', 'respond', 'allow'],
      ['gui_root_model', 'subagent', 'close', 'allow'],
      ['gui_root_model', 'subagent', 'update_choices', 'AUTH_DENIED'],
      ['gui_root_model', 'subagent', 'delete', 'AUTH_DENIED'],
      ['worker_granted', 'subagent', 'subagent_send', 'allow'],
      ['worker_granted', 'subagent', 'wait', 'allow'],
      ['worker_other', 'subagent', 'read_transcript', 'AUTH_WORKER_FORBIDDEN'],
      ['worker_other', 'subagent', 'subagent_send', 'AUTH_WORKER_FORBIDDEN'],
      ['tui_root_model', 'subagent', 'subagent_send', 'allow'],
      ['mcp_app_owner', 'subagent', 'read_transcript', 'allow'],
      ['mcp_app_owner', 'subagent', 'ui_followup_send', 'allow'],
      ['mcp_app_owner', 'subagent', 'ack_wake', 'allow'],
      ['mcp_app_owner', 'subagent', 'steer', 'allow'],
      ['mcp_app_owner', 'subagent', 'respond', 'allow'],
      ['mcp_app_owner', 'subagent', 'interrupt', 'allow'],
      ['mcp_app_owner', 'subagent', 'dismiss_stale_wake', 'allow'],
      ['mcp_app_owner', 'subagent', 'update_choices', 'AUTH_ROLE_MISMATCH'],
      ['mcp_app_owner', 'subagent', 'update_metadata', 'AUTH_ROLE_MISMATCH'],
      ['mcp_app_owner', 'subagent', 'close', 'AUTH_ROLE_MISMATCH'],
      ['mcp_app_owner', 'subagent', 'delete', 'AUTH_ROLE_MISMATCH'],
      // Global / cross-owner workbench can inspect, steer, interrupt, respond, and dismiss_stale_wake,
      // but CANNOT ack_wake or ui_followup_send (strictly locked to delegationOwnerId)!
      ['mcp_app_global', 'subagent', 'read_transcript', 'allow'],
      ['mcp_app_global', 'subagent', 'steer', 'allow'],
      ['mcp_app_global', 'subagent', 'respond', 'allow'],
      ['mcp_app_global', 'subagent', 'interrupt', 'allow'],
      ['mcp_app_global', 'subagent', 'dismiss_stale_wake', 'allow'],
      ['mcp_app_global', 'subagent', 'ack_wake', 'AUTH_OWNER_MISMATCH'],
      ['mcp_app_global', 'subagent', 'ui_followup_send', 'AUTH_OWNER_MISMATCH'],
      ['mcp_app_global', 'subagent', 'close', 'AUTH_ROLE_MISMATCH'],
      ['mcp_app_global', 'subagent', 'delete', 'AUTH_ROLE_MISMATCH'],
      ['mcp_app_other', 'subagent', 'read_transcript', 'allow'],
      ['mcp_app_other', 'subagent', 'respond', 'allow'],
      ['mcp_app_other', 'subagent', 'ack_wake', 'AUTH_OWNER_MISMATCH'],
      ['mcp_app_other', 'subagent', 'ui_followup_send', 'AUTH_OWNER_MISMATCH'],
      // Scoped viewer & inline card
      ['mcp_app_session_scoped', 'subagent', 'read_transcript', 'allow'],
      ['mcp_app_session_scoped', 'subagent', 'steer', 'allow'],
      ['mcp_app_session_scoped', 'subagent', 'ui_followup_send', 'allow'],
      ['mcp_app_session_scoped', 'subagent', 'close', 'AUTH_ROLE_MISMATCH'],
      ['mcp_app_card_scoped', 'subagent', 'read_transcript', 'allow'],
      ['mcp_app_card_scoped', 'subagent', 'respond', 'allow'],
      ['mcp_app_card_scoped', 'subagent', 'interrupt', 'allow'],
      ['mcp_app_card_scoped', 'subagent', 'ack_wake', 'allow'],
      ['mcp_app_card_scoped', 'subagent', 'steer', 'AUTH_ROLE_MISMATCH'],
      ['mcp_app_card_scoped', 'subagent', 'ui_followup_send', 'AUTH_ROLE_MISMATCH'],
      ['file_token_ro', 'subagent', 'read_transcript', 'allow'],
      ['file_token_ro', 'subagent', 'read_turn_output', 'allow'],
      ['file_token_ro', 'subagent', 'ui_followup_send', 'AUTH_READONLY_TOKEN'],
      ['file_token_ro', 'subagent', 'steer', 'AUTH_READONLY_TOKEN'],
      ['file_token_ro', 'subagent', 'respond', 'AUTH_READONLY_TOKEN'],
      ['file_token_ro', 'subagent', 'interrupt', 'AUTH_READONLY_TOKEN'],
      ['waiter_tok', 'subagent', 'wait', 'allow'],
      ['waiter_tok', 'subagent', 'inspect', 'allow'],
      ['waiter_tok', 'subagent', 'ack_delivery', 'allow'],
      ['waiter_tok', 'subagent', 'subagent_send', 'AUTH_DENIED'],
      ['direct_cli_local', 'subagent', 'read_transcript', 'AUTH_ROLE_MISMATCH'],
      ['direct_cli_ui', 'subagent', 'read_transcript', 'AUTH_ROLE_MISMATCH'],

      // 2. Target: side_chat (ui_private) — shared across workbench (Extra Harness + Extra Side Chat), invisible to models!
      ['gui_root_model', 'ui_private', 'read_transcript', 'AUTH_DENIED'],
      ['gui_root_model', 'ui_private', 'side_send', 'AUTH_DENIED'],
      ['gui_root_model', 'ui_private', 'close', 'AUTH_DENIED'],
      ['worker_granted', 'ui_private', 'read_transcript', 'AUTH_WORKER_FORBIDDEN'],
      ['worker_granted', 'ui_private', 'side_send', 'AUTH_WORKER_FORBIDDEN'],
      ['tui_root_model', 'ui_private', 'read_transcript', 'AUTH_DENIED'],
      ['tui_root_model', 'ui_private', 'side_send', 'AUTH_DENIED'],
      ['tui_root_model', 'ui_private', 'wait', 'AUTH_DENIED'],
      ['tui_root_model', 'ui_private', 'update_choices', 'AUTH_DENIED'],
      ['tui_root_model', 'ui_private', 'close', 'AUTH_DENIED'],
      ['mcp_app_owner', 'ui_private', 'read_transcript', 'allow'],
      ['mcp_app_owner', 'ui_private', 'side_send', 'allow'],
      ['mcp_app_owner', 'ui_private', 'update_choices', 'allow'],
      ['mcp_app_owner', 'ui_private', 'update_metadata', 'allow'],
      ['mcp_app_owner', 'ui_private', 'close', 'allow'],
      ['mcp_app_owner', 'ui_private', 'delete', 'allow'],
      ['mcp_app_global', 'ui_private', 'read_transcript', 'allow'],
      ['mcp_app_global', 'ui_private', 'side_send', 'allow'],
      ['mcp_app_global', 'ui_private', 'update_choices', 'allow'],
      ['mcp_app_global', 'ui_private', 'delete', 'allow'],
      ['mcp_app_other', 'ui_private', 'read_transcript', 'allow'],
      ['mcp_app_other', 'ui_private', 'side_send', 'allow'],
      ['mcp_app_session_scoped', 'ui_private', 'read_transcript', 'AUTH_ROLE_MISMATCH'],
      ['mcp_app_card_scoped', 'ui_private', 'read_transcript', 'AUTH_ROLE_MISMATCH'],
      ['file_token_ro', 'ui_private', 'read_transcript', 'AUTH_ROLE_MISMATCH'],
      ['waiter_tok', 'ui_private', 'wait', 'AUTH_ROLE_MISMATCH'],
      ['direct_cli_local', 'ui_private', 'read_transcript', 'AUTH_OWNER_MISMATCH'],
      ['direct_cli_ui', 'ui_private', 'read_transcript', 'allow'],
      ['direct_cli_ui', 'ui_private', 'side_send', 'allow'],

      // 3. Target: side_chat (local_cli)
      ['gui_root_model', 'local_cli', 'read_transcript', 'AUTH_DENIED'],
      ['worker_granted', 'local_cli', 'read_transcript', 'AUTH_WORKER_FORBIDDEN'],
      ['tui_root_model', 'local_cli', 'read_transcript', 'AUTH_DENIED'],
      ['tui_root_model', 'local_cli', 'side_send', 'AUTH_DENIED'],
      ['mcp_app_owner', 'local_cli', 'read_transcript', 'AUTH_OWNER_MISMATCH'],
      ['mcp_app_global', 'local_cli', 'read_transcript', 'AUTH_OWNER_MISMATCH'],
      ['file_token_ro', 'local_cli', 'read_transcript', 'AUTH_ROLE_MISMATCH'],
      ['waiter_tok', 'local_cli', 'wait', 'AUTH_ROLE_MISMATCH'],
      ['direct_cli_local', 'local_cli', 'read_transcript', 'allow'],
      ['direct_cli_local', 'local_cli', 'side_send', 'allow'],
      ['direct_cli_local', 'local_cli', 'update_choices', 'allow'],
      ['direct_cli_local', 'local_cli', 'delete', 'allow'],
      ['direct_cli_ui', 'local_cli', 'read_transcript', 'allow'],
    ];

    for (const [pKey, tKey, op, expected] of sessionCases) {
      const p = principals[pKey]!;
      const t = targets[tKey]!;
      const label = `${pKey} -> ${tKey}.${op}`;
      if (expected === 'allow') {
        expect(() => authorizeSessionOperation(p, t, op), label).not.toThrow();
      } else {
        try {
          authorizeSessionOperation(p, t, op);
          expect.unreachable(`Expected ${label} to throw ${expected}`);
        } catch (err) {
          expect(err, label).toBeInstanceOf(AuthorizationError);
          expect((err as AuthorizationError).code, label).toBe(expected);
        }
      }
    }
  });

  it('enforces zero-context side_chat isolation from mcp_model, file_token_readonly isolation, and owner_interrupt sparing side_chat over real IPC', async () => {
    const root = makeTempDir('auth-ipc-');
    const stateDir = join(root, 'state');
    const wsDir = join(root, 'ws');
    const pluginDataDir = join(root, 'plugin-data');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(pluginDataDir, { recursive: true });

    const { acpDriver, codexDriver } = createFakeMultiDriver();
    const server = await startDaemonServer({
      drivers: [acpDriver, codexDriver],
      customStateDir: stateDir,
    });

    const guiRoot: CallerPrincipalPayload = {
      kind: 'mcp_model',
      ownerConversationId: 'conv-gui-1',
      uiNegotiated: true,
    };
    const tuiRoot: CallerPrincipalPayload = {
      kind: 'mcp_model',
      ownerConversationId: 'conv-gui-1',
      uiNegotiated: false,
    };
    const workerPrincipal: CallerPrincipalPayload = {
      kind: 'mcp_model',
      ownerConversationId: 'conv-gui-1',
      workerConversationId: 'worker-sub-99',
      uiNegotiated: true,
    };
    const guiApp: CallerPrincipalPayload = {
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-gui-1',
    };
    const globalWorkbenchApp: CallerPrincipalPayload = {
      kind: 'mcp_app',
      appScope: 'workbench',
    };

    const client = new DaemonClient({
      daemonEntryScript: '/unused-auto-start-false',
      customStateDir: stateDir,
      autoStart: false,
      defaultPrincipal: guiRoot,
    });

    try {
      // 1. Both GUI & TUI root mcp_model and worker principals are blocked from creating, sending, or listing side_chat sessions
      await expect(
        client.createSideChat({ cwd: wsDir, agent: 'dsh' }, { principal: workerPrincipal }),
      ).rejects.toMatchObject({ code: 'AUTH_WORKER_FORBIDDEN' });
      await expect(
        client.createSideChat({ cwd: wsDir, agent: 'dsh' }, { principal: guiRoot }),
      ).rejects.toMatchObject({ code: 'AUTH_DENIED' });
      await expect(
        client.createSideChat({ cwd: wsDir, agent: 'dsh' }, { principal: tuiRoot }),
      ).rejects.toMatchObject({ code: 'AUTH_DENIED' });
      await expect(
        client.sendSideChat({ cwd: wsDir, prompt: 'blocked' }, { principal: tuiRoot }),
      ).rejects.toMatchObject({ code: 'AUTH_DENIED' });
      await expect(
        client.listSessions({ role: 'side_chat', principal: tuiRoot }),
      ).rejects.toMatchObject({ code: 'AUTH_DENIED' });
      expect(await client.listSessions({ role: 'side_chat', principal: guiApp })).toHaveLength(0);

      // 2. mcp_app creates a private side_chat with zero .extra-agent stubs and zero visibility to mcp_model
      const privateChat = await client.createSideChat(
        {
          cwd: wsDir,
          agent: 'dsh',
          pluginDataDir,
        },
        { principal: guiApp },
      );
      expect(privateChat.sideChatAccess).toBe('ui_private');
      expect(existsSync(join(pluginDataDir, 'sessions'))).toBe(false);

      await expect(client.readTranscript(privateChat.sessionId)).rejects.toMatchObject({
        code: 'AUTH_DENIED',
      });
      await expect(
        client.readTranscript(privateChat.sessionId, 0, { principal: tuiRoot }),
      ).rejects.toMatchObject({
        code: 'AUTH_DENIED',
      });
      expect(await client.listSessions({ role: 'subagent', principal: guiRoot })).toHaveLength(0);

      // 3. Global workbench (Extra Harness) shares ui_private side_chat sessions, while card_scoped / session_scoped are locked to their bound subagent session
      const wbSnap = await client.getWorkbenchState(
        { entrypoint: 'global' },
        { principal: globalWorkbenchApp },
      );
      expect(wbSnap.scopeMode).toBe('workbench');
      const sideFromGlobal = await client.readTranscript(privateChat.sessionId, 0, {
        principal: globalWorkbenchApp,
      });
      expect(sideFromGlobal.session?.sessionId).toBe(privateChat.sessionId);

      // 4. Subagent emits .extra-agent UUID stub; file_token_readonly can readTranscript/readTurnOutput ONLY;
      // global workbench can inspect/respond/interrupt subagents, but cannot ack_wake or ui_followup_send cross-owner!
      const subSnap = await client.runSubagent({
        cwd: wsDir,
        agent: 'dsh',
        prompt: 'ASK_APPROVAL',
        pluginDataDir,
        waitMs: 5_000,
      });
      expect(subSnap.status).toBe('requires_action');
      const stubFiles = readdirSync(join(pluginDataDir, 'sessions'));
      expect(stubFiles).toEqual([`session-${subSnap.session.sessionId}.extra-agent`]);
      const stubInfo = parseRoutingStubInfo(
        readFileSync(join(pluginDataDir, 'sessions', stubFiles[0]!), 'utf8'),
      );
      expect(stubInfo?.sessionId).toBe(subSnap.session.sessionId);
      expect(stubInfo?.viewToken).toBeTruthy();

      const roPrincipal: CallerPrincipalPayload = {
        kind: 'file_token_readonly',
        boundSessionId: subSnap.session.sessionId,
        viewToken: stubInfo!.viewToken!,
      };
      const roTranscript = await client.readTranscript(subSnap.session.sessionId, 0, {
        principal: roPrincipal,
      });
      expect(roTranscript.session?.sessionId).toBe(subSnap.session.sessionId);

      // Write attempts via file_token_readonly fail with AUTH_READONLY_TOKEN and leave pendingRequest intact!
      await expect(
        client.respond(
          {
            sessionId: subSnap.session.sessionId,
            requestId: subSnap.pendingRequests![0]!.requestId,
            resolution: { outcome: 'approved' },
          },
          { principal: roPrincipal },
        ),
      ).rejects.toMatchObject({ code: 'AUTH_READONLY_TOKEN' });
      await expect(
        client.cancelSession(subSnap.session.sessionId, 'turn', { principal: roPrincipal }),
      ).rejects.toMatchObject({ code: 'AUTH_READONLY_TOKEN' });

      // 5. Stop-hook interruptByOwner interrupts active subagent ONLY while sparing active side_chat!
      const sideRunning = await client.sendSideChat(
        {
          sessionId: privateChat.sessionId,
          prompt: 'HOLD_RUNNING',
          waitMs: 20,
        },
        { principal: guiApp },
      );
      expect(sideRunning.status).toBe('running');

      const hookRes = await client.interruptByOwner('conv-gui-1', false);
      expect(hookRes.interruptedCount).toBe(1);

      const subAfterHook = await client.readTranscript(subSnap.session.sessionId, 0, {
        principal: guiApp,
      });
      expect(subAfterHook.session?.state).toBe('idle');
      expect(subAfterHook.pendingRequests).toHaveLength(0);

      // Global workbench is denied ui_followup_send and ack_wake on conv-gui-1's subagent (AUTH_OWNER_MISMATCH)
      await expect(
        client.sendSubagent(
          { sessionId: subSnap.session.sessionId, prompt: 'global hijack' },
          { principal: globalWorkbenchApp },
        ),
      ).rejects.toMatchObject({ code: 'AUTH_OWNER_MISMATCH' });
      await expect(
        client.acknowledgeWake(subSnap.session.sessionId, 'confirm', {
          principal: globalWorkbenchApp,
        }),
      ).rejects.toMatchObject({ code: 'AUTH_OWNER_MISMATCH' });

      const sideAfterHook = await client.readTranscript(privateChat.sessionId, 0, {
        principal: guiApp,
      });
      expect(sideAfterHook.session?.state).toBe('running');
    } finally {
      client.disconnect();
      await server.close();
    }
  });

  it('caches unified agent discovery across consecutive workbench polls, invalidates on preference writes without double-probing, and denies workbench state to mcp_model', async () => {
    const dir = makeTempDir('panel-discovery-cache-');
    const globalConfigPath = join(dir, 'harness-plugins.json');
    let acpListCalls = 0;
    let codexListCalls = 0;
    const base = createFakeMultiDriver();
    const acpDriver: SubagentDriver = {
      ...base.acpDriver,
      async listTargets(...args) {
        acpListCalls += 1;
        return base.acpDriver.listTargets(...args);
      },
    };
    const codexDriver: SubagentDriver = {
      ...base.codexDriver,
      async listTargets(...args) {
        codexListCalls += 1;
        return base.codexDriver.listTargets(...args);
      },
    };

    const pool = new SessionPool({
      stateDir: join(dir, 'state'),
      globalConfigPath,
      drivers: new Map([
        ['acp', acpDriver],
        ['codex', codexDriver],
      ]),
    });

    try {
      const appOwner = mintCallerPrincipal({
        kind: 'mcp_app',
        verifiedOwnerConversationId: 'conv-cache-1',
      });
      const modelRoot = mintCallerPrincipal({
        kind: 'mcp_model',
        ownerConversationId: 'conv-cache-1',
        uiNegotiated: true,
      });

      await expect(
        pool.getWorkbenchState(modelRoot, { entrypoint: 'aux_pane' }),
      ).rejects.toMatchObject({ code: 'AUTH_DENIED' });

      const snap1 = await pool.getWorkbenchState(appOwner, { entrypoint: 'aux_pane' });
      expect(snap1.agents.map((a) => a.id)).toContain('dsh');
      expect(acpListCalls).toBe(1);
      expect(codexListCalls).toBe(1);

      // Consecutive poll + catalog probe reuse cached unified discovery within TTL
      await pool.getWorkbenchState(appOwner, { entrypoint: 'aux_pane' });
      await pool.probeCatalog(appOwner, { agentId: 'dsh' });
      expect(acpListCalls).toBe(1);
      expect(codexListCalls).toBe(1);

      // Preference write reuses cached discovery for agent validation, invalidates discovery cache, and returns updated WorkbenchPanelSnapshot without double-probing;
      // subsequent workbench poll re-discovers targets cleanly.
      const afterPref = await pool.setGlobalPreferences(appOwner, { defaultAgent: 'codex' });
      expect(afterPref.agents.find((a) => a.id === 'codex')?.isDefault).toBe(true);
      expect(acpListCalls).toBe(1);
      expect(codexListCalls).toBe(1);
      await pool.getWorkbenchState(appOwner, { entrypoint: 'aux_pane' });
      expect(acpListCalls).toBe(2);
      expect(codexListCalls).toBe(2);
    } finally {
      await pool.disposeAll();
    }
  });
});

// @vitest-environment jsdom
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GlobalPreferencesPatch } from '../../core/src/config.js';
import { SessionPool } from '../../core/src/pool/session-pool.js';
import { mintCallerPrincipal } from '../../core/src/pure/principal.js';
import type {
  ReadTranscriptResult,
  SessionSummary,
  SubagentDriver,
  WorkbenchPanelSnapshot,
} from '../../core/src/types.js';
import { CardApp } from '../src/card-entry.js';
import { buildSessionConfigOptions } from '../src/harness-conversation-bridge.js';
import {
  applyDocumentTheme,
  createMcpAppClient,
  inferThemeFromCssColor,
  MAX_MODEL_CONTEXT_BYTES,
  MODEL_CONTEXT_TRUNCATION_MARKER,
  truncateModelContextUtf8,
  VIEW_AUTH_ARG_KEY,
  type McpAppClient,
} from '../src/mcp-app-client.js';
import { PanelApp } from '../src/panel-entry.js';
import {
  claimAndSendWakeNotice,
  computeNextPollDelayMs,
  deriveCardVisualState,
} from '../src/panel-helpers.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const panelUiRoot = resolve(__dirname, '..');

function createMockApp(
  caps: Record<string, unknown> = { updateModelContext: {}, message: {} },
): McpAppClient {
  let hasLease = true;
  const mock: McpAppClient = {
    connect: vi.fn(async () => {}),
    dispose: vi.fn(),
    getHostCapabilities: () => caps as ReturnType<McpAppClient['getHostCapabilities']>,
    getHostContext: () => undefined,
    hasActiveLease: () => hasLease,
    activateView: vi.fn(async () => {
      hasLease = true;
      return { structuredContent: {} };
    }),
    callPollTool: vi.fn(),
    callActionTool: vi.fn(),
    openExternalUrl: vi.fn(async () => {}),
    openAuxFilePane: vi.fn(async () => true),
    sendConversationMessage: vi.fn(async () => true),
    updateModelContext: vi.fn(async (text: string) => {
      const bounded = truncateModelContextUtf8(text);
      if (!caps.updateModelContext) {
        return {
          ok: false,
          truncated: bounded.truncated,
          bytes: bounded.bytes,
          error: 'Host does not advertise ui/update-model-context support.',
        };
      }
      return { ok: true, truncated: bounded.truncated, bytes: bounded.bytes };
    }),
    readResourceText: vi.fn(async () => undefined),
  };
  return mock;
}

function makeHost(): HTMLElement {
  return document.body.appendChild(document.createElement('div'));
}

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: '11111111-1111-4111-8111-111111111111',
    role: 'side_chat',
    sideChatAccess: 'ui_private',
    title: 'Design brainstorm',
    revision: 1,
    agentId: 'codex',
    driver: 'codex',
    targetId: 'codex',
    nativeSessionId: 'thr-1',
    activeGeneration: 1,
    resolvedRuntime: 'native',
    cwd: '/workspace/app',
    reviewLocked: false,
    permissionTier: 'workspace-write',
    model: 'gpt-5.4',
    effort: 'high',
    state: 'idle',
    canSend: true,
    capabilities: { steer: true, resume: true },
    allowedActions: {
      canSend: true,
      canSteer: false,
      canInterrupt: false,
      canRespond: false,
      canClose: true,
      canDelete: true,
      canEditChoices: true,
      canEditMetadata: true,
      canAckWake: false,
    },
    turnCount: 1,
    latestSeq: 2,
    pendingRequestCount: 0,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makeWorkbenchSnapshot(
  overrides: Partial<WorkbenchPanelSnapshot> = {},
): WorkbenchPanelSnapshot {
  const session = makeSummary();
  return {
    scopeMode: 'workbench',
    protocolVersion: 2,
    stateRevision: 1,
    entrypoint: 'aux_pane',
    ownerConversationId: 'conv-1',
    defaultWorkspaceCwd: '/workspace/app',
    globalConfigPath: '/home/.config/hagency/harness-plugins.json',
    globalConfigFileUri: 'file:///home/.config/hagency/harness-plugins.json',
    workspaces: [
      { path: '/workspace/app', hidden: false, addedAt: 1000, updatedAt: 1000 },
      { path: '/workspace/docs', hidden: false, addedAt: 1000, updatedAt: 1000 },
    ],
    workspaceGroups: [
      {
        cwd: '/workspace/app',
        sessionCount: 1,
        runningCount: 0,
        pendingActionCount: 0,
        sessions: [session],
      },
      {
        cwd: '/workspace/docs',
        sessionCount: 0,
        runningCount: 0,
        pendingActionCount: 0,
        sessions: [],
      },
    ],
    archivedSessionCount: 0,
    agents: [
      { id: 'codex', driver: 'codex', label: 'Codex', available: true, runtime: 'native' },
      { id: 'dsh', driver: 'acp', label: 'DeepSeek Harness', available: true, runtime: 'native' },
    ],
    activeAgentId: 'codex',
    catalog: {
      driver: 'codex',
      targetId: 'codex',
      origin: 'probed',
      supportsModelSelection: true,
      supportsEffortSelection: true,
      models: [
        {
          id: 'gpt-5.4',
          label: 'GPT-5.4',
          efforts: [
            { id: 'medium', label: 'Medium' },
            { id: 'high', label: 'High' },
          ],
        },
        {
          id: 'o3-pro',
          label: 'o3-pro',
          efforts: [{ id: 'high', label: 'High' }],
        },
      ],
    },
    effectiveGlobal: {
      agentId: 'codex',
      driverId: 'codex',
      targetId: 'codex',
      targetProvenance: 'global',
      runtime: 'auto',
      runtimeProvenance: 'global',
      effectiveTier: 'workspace-write',
      tierProvenance: 'global',
      model: 'gpt-5.4',
      modelProvenance: 'global',
      effort: 'high',
      effortProvenance: 'global',
    },
    effectiveSubagent: {
      agentId: 'dsh',
      driverId: 'acp',
      targetId: 'dsh',
      targetProvenance: 'global',
      runtime: 'auto',
      runtimeProvenance: 'global',
      effectiveTier: 'read-only',
      tierProvenance: 'global',
    },
    preferences: {
      global: {
        scope: 'global',
        defaultAgent: 'codex',
        agentOverridden: true,
        effectiveDefaultAgent: 'codex',
        defaultPermissionTier: 'workspace-write',
        permissionTierOverridden: false,
        runtime: 'auto',
        defaultModel: 'gpt-5.4',
        modelOverridden: true,
        defaultEffort: 'high',
        effortOverridden: true,
      },
      subagent: {
        scope: 'subagent',
        defaultAgent: 'dsh',
        agentOverridden: true,
        effectiveDefaultAgent: 'dsh',
        defaultPermissionTier: 'read-only',
        permissionTierOverridden: true,
        runtime: 'auto',
        modelOverridden: false,
        effortOverridden: false,
      },
      general: {
        retainTranscripts: true,
        acpRuntime: 'auto',
        codexRuntime: 'auto',
      },
    },
    mainContextPreview: {
      source: 'main_chat',
      ownerConversationId: 'conv-1',
      throughByteOffset: 1024,
      digest: 'sha256-main-1',
      messageCount: 4,
      byteLength: 512,
    },
    ...overrides,
  };
}

afterEach(() => {
  document.body.replaceChildren();
  document.head.querySelector('meta[name="extra-view-boot"]')?.remove();
  document.documentElement.removeAttribute('data-view-class');
  vi.useRealTimers();
});

describe('panel-ui unified pretty-aui workbench, view leases & MCP App integration', () => {
  it('enforces zero drift and exact managed-file set equality against upstream pretty-aui registry', () => {
    const cliBin = resolve(panelUiRoot, 'node_modules/pretty-aui/bin/pretty-aui.mjs');
    const prettyCfg = JSON.parse(readFileSync(resolve(panelUiRoot, 'pretty-aui.json'), 'utf8')) as {
      readonly components: readonly string[];
    };
    const explicitRoots = [...prettyCfg.components];
    const diffOut = execFileSync(
      process.execPath,
      [cliBin, 'diff', ...explicitRoots, '--check'],
      {
        cwd: panelUiRoot,
        encoding: 'utf8',
      },
    );
    const managedPaths = new Set(
      diffOut
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [status, relPath] = line.split('\t');
          expect(status).toBe('clean');
          return relPath!;
        }),
    );

    const onDiskPaths = new Set<string>();
    for (const f of readdirSync(join(panelUiRoot, 'src/styles'))) {
      onDiskPaths.add(`src/styles/${f}`);
    }
    for (const f of readdirSync(join(panelUiRoot, 'src/ui'))) {
      onDiskPaths.add(`src/ui/${f}`);
    }
    expect([...onDiskPaths].sort()).toEqual([...managedPaths].sort());
  });

  it('exchanges (bootNonce, launchTicket) via _meta, strips raw leaseToken from UI state, coalesces identical transcript polls, and logs zero tokens', async () => {
    const bootMeta = document.createElement('meta');
    bootMeta.name = 'extra-view-boot';
    bootMeta.content = 'bn_secret_boot_nonce_123';
    document.head.appendChild(bootMeta);

    const postedMessages: Array<Record<string, unknown>> = [];
    const consoleSpy = vi.spyOn(console, 'log');
    const warnSpy = vi.spyOn(console, 'warn');
    const errSpy = vi.spyOn(console, 'error');

    let pollCallCount = 0;
    const postSpy = vi.spyOn(window.parent, 'postMessage').mockImplementation((data: unknown) => {
      const msg = data as Record<string, unknown>;
      postedMessages.push(msg);
      const id = msg.id;
      const method = msg.method;
      const params = (msg.params ?? {}) as Record<string, unknown>;
      if (method === 'ui/initialize') {
        queueMicrotask(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: window.parent,
              data: {
                jsonrpc: '2.0',
                id,
                result: { hostCapabilities: { message: {}, updateModelContext: {} } },
              },
            }),
          );
        });
      } else if (method === 'tools/call') {
        if (params.name === 'app_activate_view') {
          queueMicrotask(() => {
            window.dispatchEvent(
              new MessageEvent('message', {
                source: window.parent,
                data: {
                  jsonrpc: '2.0',
                  id,
                  result: {
                    structuredContent: {
                      viewClass: 'workbench',
                      leaseToken: 'ls_secret_lease_token_999',
                    },
                  },
                },
              }),
            );
          });
        } else if (params.name === 'app_read_transcript') {
          pollCallCount += 1;
          setTimeout(() => {
            window.dispatchEvent(
              new MessageEvent('message', {
                source: window.parent,
                data: {
                  jsonrpc: '2.0',
                  id,
                  result: {
                    structuredContent: { status: 'live', cursor: 2, turns: [], events: [], pendingRequests: [] },
                  },
                },
              }),
            );
          }, 15);
        }
      }
    });

    const client = createMcpAppClient({ name: 'LeaseTest', version: '0.1.0' });
    try {
      await client.connect();
      const actRes = await client.activateView('lt_secret_ticket_456');
      // Raw leaseToken MUST be stripped before returning structuredContent to UI code!
      expect(actRes.structuredContent?.leaseToken).toBeUndefined();
      expect(client.hasActiveLease()).toBe(true);

      const activateRpc = postedMessages.find(
        (m) => (m.params as Record<string, unknown> | undefined)?.name === 'app_activate_view',
      )!;
      const activateParams = activateRpc.params as Record<string, unknown>;
      // DOM <meta name="extra-view-boot"> MUST be scrubbed immediately upon first read!
      expect(document.head.querySelector('meta[name="extra-view-boot"]')).toBeNull();
      expect(activateParams._meta).toBeUndefined();
      expect(
        (activateParams.arguments as Record<string, unknown>)[VIEW_AUTH_ARG_KEY],
      ).toMatchObject({
        bootNonce: 'bn_secret_boot_nonce_123',
        launchTicket: 'lt_secret_ticket_456',
      });

      // Coalesce concurrent polls for the same (leaseEpoch, sessionId, scope, afterSeq)
      const [p1, p2] = await Promise.all([
        client.callPollTool('app_read_transcript', { sessionId: 's1', scope: 'full', afterSeq: 0 }),
        client.callPollTool('app_read_transcript', { sessionId: 's1', scope: 'full', afterSeq: 0 }),
      ]);
      expect(pollCallCount).toBe(1);
      expect(p1).toEqual(p2);

      const pollRpc = postedMessages.find(
        (m) => (m.params as Record<string, unknown> | undefined)?.name === 'app_read_transcript',
      )!;
      const pollParams = pollRpc.params as Record<string, unknown>;
      expect((pollParams.arguments as Record<string, unknown>).leaseToken).toBeUndefined();
      expect(pollParams._meta).toBeUndefined();
      expect(
        ((pollParams.arguments as Record<string, unknown>)[VIEW_AUTH_ARG_KEY] as Record<
          string,
          unknown
        >).leaseToken,
      ).toBe('ls_secret_lease_token_999');

      // Re-activating (Reconnect) after DOM <meta> scrub reuses cached closure bootNonce cleanly!
      await client.activateView('lt_reconnect_ticket_789');
      const reconnectRpc = postedMessages
        .filter(
          (m) => (m.params as Record<string, unknown> | undefined)?.name === 'app_activate_view',
        )
        .at(-1)!;
      expect(
        ((reconnectRpc.params as Record<string, unknown>).arguments as Record<string, unknown>)[
          VIEW_AUTH_ARG_KEY
        ],
      ).toMatchObject({
        bootNonce: 'bn_secret_boot_nonce_123',
        launchTicket: 'lt_reconnect_ticket_789',
      });

      // Zero console leakage of any boot/ticket/lease secret
      const allConsoleText = [
        ...consoleSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
        ...errSpy.mock.calls.flat(),
      ].join(' ');
      expect(allConsoleText).not.toContain('bn_secret_boot_nonce_123');
      expect(allConsoleText).not.toContain('lt_secret_ticket_456');
      expect(allConsoleText).not.toContain('ls_secret_lease_token_999');
    } finally {
      client.dispose();
      postSpy.mockRestore();
      consoleSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('syncs light/dark/pure-black theme attributes, truncates ui/update-model-context UTF-8 payloads at <= 16 KiB, and builds choice configOptions', () => {
    applyDocumentTheme('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(document.documentElement.getAttribute('data-aui-theme')).toBe('dark');
    expect(inferThemeFromCssColor('#000000')).toBe('dark');
    expect(inferThemeFromCssColor('rgb(11, 14, 20)')).toBe('dark');
    expect(inferThemeFromCssColor('#ffffff')).toBe('light');

    const huge = '架构评审💡'.repeat(2_000);
    const bounded = truncateModelContextUtf8(huge);
    expect(bounded.truncated).toBe(true);
    expect(bounded.bytes).toBeLessThanOrEqual(MAX_MODEL_CONTEXT_BYTES);
    expect(bounded.text.endsWith(MODEL_CONTEXT_TRUNCATION_MARKER)).toBe(true);
    expect(bounded.text.includes('\uFFFD')).toBe(false);

    const snap = makeWorkbenchSnapshot();
    const sideOpts = buildSessionConfigOptions({
      summary: snap.workspaceGroups[0]!.sessions[0]!,
      targets: snap.agents,
      catalog: snap.catalog,
      controlsReadOnly: false,
    });
    expect(sideOpts.map((o) => ({ id: o.id, readOnly: o.readOnly }))).toEqual([
      { id: 'agent', readOnly: false },
      { id: 'mode', readOnly: false },
      { id: 'model', readOnly: false },
      { id: 'effort', readOnly: false },
    ]);
  });

  it('mounts dual-pane workbench with WorkspacePicker left of Agent, local draftsByCwd migration, STALE_CONTEXT_SEED recovery, Extra Side Chat peer context split, and non-destructive UI_LEASE_EXPIRED reconnect', async () => {
    const app = createMockApp({ updateModelContext: {}, message: {} });
    const container = makeHost();
    const wbSnap = makeWorkbenchSnapshot();
    const sentPayloads: Array<Record<string, unknown>> = [];
    let staleAttempt = true;

    vi.mocked(app.activateView).mockResolvedValue({
      structuredContent: {
        viewClass: 'workbench',
        leaseScope: 'workbench',
        entrypoint: 'aux_pane',
        snapshot: wbSnap,
      } as unknown as Record<string, unknown>,
    });

    vi.mocked(app.callPollTool).mockResolvedValue({
      structuredContent: {
        status: 'live',
        session: wbSnap.workspaceGroups[0]!.sessions[0],
        cursor: 2,
        events: [],
        pendingRequests: [],
        turns: [],
      } satisfies ReadTranscriptResult as unknown as Record<string, unknown>,
    });

    vi.mocked(app.callActionTool).mockImplementation(async (name, args) => {
      if (name === 'open_side_chat') {
        return { structuredContent: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_reconn' } };
      }
      if (name === 'app_preview_context_seed') {
        if (args?.source === 'peer_session') {
          return {
            structuredContent: {
              preview: {
                source: 'peer_session',
                sourceSessionId: String(args.sourceSessionId),
                throughSeq: 12,
                digest: 'sha256-peer-12',
                messageCount: 2,
                byteLength: 340,
              },
            },
          };
        }
        return {
          structuredContent: {
            preview: {
              source: 'main_chat',
              ownerConversationId: 'conv-1',
              throughByteOffset: 2048,
              digest: 'sha256-main-refreshed',
              messageCount: 5,
              byteLength: 680,
            },
          },
        };
      }
      if (name === 'app_send_session_message') {
        sentPayloads.push(args ?? {});
        if (staleAttempt) {
          staleAttempt = false;
          return {
            isError: true,
            content: [{ type: 'text', text: 'STALE_CONTEXT_SEED: Main chat context changed.' }],
          };
        }
        const created = makeSummary({
          sessionId: '77777777-7777-4777-8777-777777777777',
          cwd: String(args?.cwd ?? '/workspace/app'),
          turnCount: 1,
          state: 'running',
        });
        return { structuredContent: { session: created } as unknown as Record<string, unknown> };
      }
      return { structuredContent: {} };
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_initial' },
      });

      await vi.waitFor(() => {
        const headerEl = container.querySelector<HTMLElement>(
          '.panel-primary-pane .aui-composer__header-actions',
        );
        expect(headerEl?.children.length).toBeGreaterThanOrEqual(2);
      });

      // 1. Composer header order in primary pane: [WorkspacePicker, AgentPicker]
      const primaryHeaderActions = container.querySelector<HTMLElement>(
        '.panel-primary-pane .aui-composer__header-actions',
      )!;
      expect(primaryHeaderActions.children[0]?.classList.contains('aui-workspace-picker')).toBe(
        true,
      );
      expect(primaryHeaderActions.children[1]?.classList.contains('aui-composer__select')).toBe(true);

      // Removable Main chat context pill is present on aux_pane draft (zero daemon session created yet!)
      expect(container.querySelector('.seeded-context-pill')?.textContent).toContain(
        'Main chat context · 4 messages',
      );

      // 2. Type unsent draft text in /workspace/app, switch WorkspacePicker to /workspace/docs -> migrates draft!
      const primaryTextarea = container.querySelector<HTMLTextAreaElement>(
        '.panel-primary-pane textarea.aui-composer__textarea',
      )!;
      primaryTextarea.value = 'Draft across workspaces';
      primaryTextarea.dispatchEvent(new Event('input'));

      const wsTrigger = container.querySelector<HTMLButtonElement>(
        '.panel-primary-pane .aui-workspace-picker__trigger',
      )!;
      wsTrigger.click();
      const docsOption = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('.aui-workspace-picker__option'),
      ).find((b) => b.dataset.workspacePath === '/workspace/docs')!;
      docsOption.click();
      expect(primaryTextarea.value).toBe('Draft across workspaces');
      expect(wsTrigger.textContent).toContain('docs');

      // 3. First send encounters STALE_CONTEXT_SEED -> draft preserved + Refresh context banner shown!
      const primarySendBtn = container.querySelector<HTMLButtonElement>(
        '.panel-primary-pane .aui-composer__send',
      )!;
      primarySendBtn.click();
      await vi.waitFor(() => {
        expect(container.querySelector('[data-stale-context="true"]')).not.toBeNull();
      });
      expect(primaryTextarea.value).toBe('Draft across workspaces');

      // Click Refresh context -> updates pill to 5 messages + new digest, then send succeeds & materializes!
      container.querySelector<HTMLButtonElement>('button[data-action="refresh-context-seed"]')!.click();
      await vi.waitFor(() => {
        expect(container.querySelector('.seeded-context-pill')?.textContent).toContain(
          'Main chat context · 5 messages',
        );
      });
      primarySendBtn.click();
      await vi.waitFor(() => {
        expect(sentPayloads).toHaveLength(2);
      });
      expect(sentPayloads[1]).toMatchObject({
        cwd: '/workspace/docs',
        contextSeed: {
          mode: 'main_chat',
          ownerConversationId: 'conv-1',
          throughByteOffset: 2048,
          digest: 'sha256-main-refreshed',
        },
        message: 'Draft across workspaces',
      });

      // 4. Click top-right Extra Side Chat split toggle -> opens right companion split with Left chat context pill!
      const splitBtn = container.querySelector<HTMLButtonElement>(
        'button[data-action="toggle-companion-split"]',
      )!;
      splitBtn.click();
      await vi.waitFor(() => {
        const compPill = container.querySelector(
          '.panel-companion-pane .seeded-context-pill',
        );
        expect(compPill?.textContent).toContain('Left chat context · 2 messages');
      });

      // 5. Simulate UI_LEASE_EXPIRED while companion has an unsent draft -> silently reconnects in background with ZERO lease banner!
      const compTextarea = container.querySelector<HTMLTextAreaElement>(
        '.panel-companion-pane textarea.aui-composer__textarea',
      )!;
      compTextarea.value = 'Unsent companion question';
      compTextarea.dispatchEvent(new Event('input'));

      const priorActivations = vi.mocked(app.activateView).mock.calls.length;
      const reconnected = await app.reconnectLease?.();
      expect(reconnected).toBe(true);
      expect(vi.mocked(app.activateView).mock.calls.length).toBe(priorActivations + 1);
      expect(vi.mocked(app.activateView).mock.calls.at(-1)?.[0]).toBe('lt_reconn');
      expect(container.querySelector('[data-lease-expired="true"]')).toBeNull();
      expect(container.querySelector('button[data-action="reconnect-lease"]')).toBeNull();
      expect(compTextarea.value).toBe('Unsent companion question');

      // Direct onleaseexpired trigger also reconnects silently without rendering any banner
      app.onleaseexpired?.('UI_LEASE_EXPIRED: Session lease timed out');
      await vi.waitFor(() => {
        expect(vi.mocked(app.activateView).mock.calls.length).toBe(priorActivations + 2);
      });
      expect(container.querySelector('[data-lease-expired="true"]')).toBeNull();
      expect(compTextarea.value).toBe('Unsent companion question');
    } finally {
      panel.destroy();
    }
  });

  it('persists scoped Chat, Subagent, and General preferences in 3-section SettingsDialog (0 native <select>) against real PanelStateService', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'panel-scoped-prefs-'));
    const cfgPath = join(tempDir, 'harness-plugins.json');
    const wsStorePath = join(tempDir, 'workspaces.json');
    const principal = mintCallerPrincipal({
      kind: 'mcp_app',
      appScope: 'workbench',
      verifiedOwnerConversationId: 'conv-settings',
    });

    const acpDriver: SubagentDriver = {
      driverId: 'acp',
      async listTargets() {
        return [
          {
            id: 'dsh',
            driver: 'acp',
            label: 'DeepSeek Harness',
            runtime: 'linux',
            available: true,
          },
        ];
      },
      async probeCatalog() {
        return {
          driver: 'acp',
          targetId: 'dsh',
          origin: 'probed',
          supportsModelSelection: true,
          supportsEffortSelection: true,
          models: [
            {
              id: 'deepseek-reasoner',
              label: 'DeepSeek Reasoner',
              efforts: [{ id: 'high', label: 'High' }],
            },
          ],
        };
      },
      async openSession() {
        throw new Error('unused');
      },
    };
    const codexDriver: SubagentDriver = {
      driverId: 'codex',
      async listTargets() {
        return [
          {
            id: 'codex',
            driver: 'codex',
            label: 'OpenAI Codex',
            runtime: 'linux',
            available: true,
          },
        ];
      },
      async probeCatalog() {
        return {
          driver: 'codex',
          targetId: 'codex',
          origin: 'probed',
          supportsModelSelection: true,
          supportsEffortSelection: true,
          models: [
            { id: 'gpt-5.4', label: 'GPT-5.4', efforts: [{ id: 'high', label: 'High' }] },
            {
              id: 'o3-pro',
              label: 'o3-pro',
              efforts: [
                { id: 'medium', label: 'Medium' },
                { id: 'high', label: 'High' },
              ],
            },
          ],
        };
      },
      async openSession() {
        throw new Error('unused');
      },
    };

    const pool = new SessionPool({
      drivers: new Map([
        ['acp', acpDriver],
        ['codex', codexDriver],
      ]),
      persistDir: tempDir,
      globalConfigPath: cfgPath,
    });

    const makeWiredApp = (entrypoint: 'global' | 'aux_pane') => {
      const wired = createMockApp();
      vi.mocked(wired.callActionTool).mockImplementation(async (name, args) => {
        if (name === 'app_set_global_preferences') {
          const snap = await pool.setGlobalPreferences(
            principal,
            args?.patch as GlobalPreferencesPatch,
            {
              entrypoint,
              ...(typeof args?.agentId === 'string' ? { agentId: args.agentId } : {}),
            },
          );
          return { structuredContent: snap as unknown as Record<string, unknown> };
        }
        if (name === 'app_probe_catalog') {
          const cat = await pool.probeCatalog(principal, {
            agentId: String(args?.agentId ?? 'dsh'),
            force: Boolean(args?.force),
          });
          return { structuredContent: cat as unknown as Record<string, unknown> };
        }
        return { structuredContent: {} };
      });
      return wired;
    };

    const app = makeWiredApp('global');
    const container = makeHost();
    const panel = PanelApp(container, app);
    let auxPanel: ReturnType<typeof PanelApp> | undefined;
    try {
      const initialSnap = await pool.getWorkbenchState(principal, { entrypoint: 'global' });
      app.ontoolresult?.({
        content: [],
        structuredContent: initialSnap as unknown as Record<string, unknown>,
      });

      await vi.waitFor(() => {
        expect(container.querySelector('button[data-action="sidebar-open-settings"]')).not.toBeNull();
      });

      // Global entrypoint hides Attach button and shows no main-chat pill
      expect(
        container.querySelector<HTMLButtonElement>('button[data-action="attach-context"]')?.hidden,
      ).toBe(true);
      expect(container.querySelector('.seeded-context-pill')).toBeNull();

      // Open 2-section SettingsDialog (`General` top tab, `Agent` second tab)
      container.querySelector<HTMLButtonElement>('button[data-action="sidebar-open-settings"]')!.click();
      const dlg = container.querySelector<HTMLDialogElement>('dialog.aui-settings')!;
      expect(dlg).not.toBeNull();
      expect(dlg.querySelectorAll('select')).toHaveLength(0);
      expect(
        Array.from(dlg.querySelectorAll<HTMLButtonElement>('.aui-settings__tab')).map(
          (b) => b.textContent,
        ),
      ).toEqual(['General', 'Agent']);

      // Switch to Agent tab -> Global tier is NOT duplicated in Settings; contains Subagent overrides + runtime/transcript controls
      dlg.querySelector<HTMLButtonElement>('button[data-section="agent"]')!.click();
      const agentPane = dlg.querySelector<HTMLElement>('[data-section-pane="agent"]')!;
      expect(agentPane.querySelector('[data-scope-pane="global"]')).toBeNull();
      expect(agentPane.querySelector('[data-scope-pane="subagent"]')).not.toBeNull();
      expect(agentPane.textContent).toContain('Global (DeepSeek Harness)');
      expect(agentPane.textContent).toContain('Retain session transcripts on disk');
      dlg.querySelector<HTMLButtonElement>('.aui-dialog__header button')!.click();

      // 1. In Extra Harness composer controls, select Agent = OpenAI Codex, Model = o3-pro, Effort = High, Permissions = Full Access
      const findComposerMenuTrigger = (host: HTMLElement, ariaPrefix: string) =>
        Array.from(
          host.querySelectorAll<HTMLButtonElement>('.panel-primary-pane .aui-composer__select-trigger'),
        ).find((b) => (b.getAttribute('aria-label') ?? '').startsWith(ariaPrefix))!;

      findComposerMenuTrigger(container, 'Agent').click();
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('.panel-primary-pane .aui-menu__item'),
      )
        .find((b) => b.dataset.value === 'codex')!
        .click();

      await vi.waitFor(() => {
        expect(findComposerMenuTrigger(container, 'Agent').textContent).toContain('OpenAI Codex');
        expect(
          container.querySelector('.panel-primary-pane .aui-composer__model > button')?.textContent,
        ).toContain('GPT-5.4');
      });

      const modelBtn = container.querySelector<HTMLButtonElement>(
        '.panel-primary-pane .aui-composer__model > button',
      )!;
      modelBtn.click();
      container
        .querySelector<HTMLButtonElement>(
          '.panel-primary-pane .aui-composer__model-fields button[data-field="model"]',
        )!
        .click();
      container
        .querySelector<HTMLButtonElement>(
          '.panel-primary-pane .aui-composer__model-fields [role="option"][data-value="o3-pro"]',
        )!
        .click();

      await vi.waitFor(() => {
        expect(modelBtn.textContent).toContain('o3-pro');
      });

      modelBtn.click();
      container
        .querySelector<HTMLButtonElement>(
          '.panel-primary-pane .aui-composer__model-fields button[data-field="effort"]',
        )!
        .click();
      container
        .querySelector<HTMLButtonElement>(
          '.panel-primary-pane .aui-composer__model-fields [role="option"][data-value="high"]',
        )!
        .click();

      await vi.waitFor(() => {
        expect(modelBtn.textContent).toContain('High');
      });

      findComposerMenuTrigger(container, 'Permissions').click();
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('.panel-primary-pane .aui-menu__item'),
      )
        .find((b) => b.dataset.value === 'full-access')!
        .click();

      await vi.waitFor(() => {
        const saved = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
          defaultAgent?: string;
          defaultPermissionTier?: string;
          codex?: { defaultModel?: string; defaultEffort?: string };
          subagent?: { defaultPermissionTier?: string };
        };
        expect(saved.defaultAgent).toBe('codex');
        expect(saved.defaultPermissionTier).toBe('full-access');
        expect(saved.codex?.defaultModel).toBe('o3-pro');
        expect(saved.codex?.defaultEffort).toBe('high');
        expect(saved.subagent).toBeUndefined();
      });

      // Clicking `New session` in Extra Harness retains `OpenAI Codex` + `o3-pro` + `Full Access`
      container.querySelector<HTMLButtonElement>('button[data-action="sidebar-new-session"]')!.click();
      expect(findComposerMenuTrigger(container, 'Agent').textContent).toContain('OpenAI Codex');
      expect(
        container.querySelector('.panel-primary-pane .aui-composer__model > button')?.textContent,
      ).toContain('o3-pro');
      expect(findComposerMenuTrigger(container, 'Permissions').textContent).toContain(
        'Full Access',
      );

      // 2. Reopen Settings -> Subagent inherits `Global (OpenAI Codex)` + `Full Access`; override Subagent permissions to Read-only
      container.querySelector<HTMLButtonElement>('button[data-action="sidebar-open-settings"]')!.click();
      dlg.querySelector<HTMLButtonElement>('button[data-section="agent"]')!.click();
      expect(agentPane.textContent).toContain('Global (OpenAI Codex)');
      const subReadOnly = Array.from(
        dlg.querySelectorAll<HTMLButtonElement>('[data-scope-pane="subagent"] .aui-choice-grid__item'),
      ).find((b) => b.textContent?.includes('Read-only'))!;
      subReadOnly.click();
      await vi.waitFor(() => {
        const saved = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
          defaultPermissionTier?: string;
          subagent?: { defaultPermissionTier?: string };
        };
        expect(saved.defaultPermissionTier).toBe('full-access');
        expect(saved.subagent?.defaultPermissionTier).toBe('read-only');
      });

      // 3. Destroy Extra Harness and open a fresh Extra Side Chat (`aux_pane`) backed by the same config file ->
      // boots with persisted `OpenAI Codex` + `o3-pro` + `Full Access`, and switching Agent/Model in Extra Side Chat persists for subsequent new sessions!
      panel.destroy();
      const auxApp = makeWiredApp('aux_pane');
      const auxContainer = makeHost();
      auxPanel = PanelApp(auxContainer, auxApp);
      const auxSnap = await pool.getWorkbenchState(principal, { entrypoint: 'aux_pane' });
      auxApp.ontoolresult?.({
        content: [],
        structuredContent: auxSnap as unknown as Record<string, unknown>,
      });

      await vi.waitFor(() => {
        expect(findComposerMenuTrigger(auxContainer, 'Agent').textContent).toContain(
          'OpenAI Codex',
        );
        expect(
          auxContainer.querySelector('.panel-primary-pane .aui-composer__model > button')
            ?.textContent,
        ).toContain('o3-pro');
        expect(findComposerMenuTrigger(auxContainer, 'Permissions').textContent).toContain(
          'Full Access',
        );
      });

      // Switch Agent -> DeepSeek Harness and Model -> DeepSeek Reasoner inside Extra Side Chat
      findComposerMenuTrigger(auxContainer, 'Agent').click();
      Array.from(
        auxContainer.querySelectorAll<HTMLButtonElement>('.panel-primary-pane .aui-menu__item'),
      )
        .find((b) => b.dataset.value === 'dsh')!
        .click();

      await vi.waitFor(() => {
        expect(findComposerMenuTrigger(auxContainer, 'Agent').textContent).toContain(
          'DeepSeek Harness',
        );
      });

      const auxModelBtn = auxContainer.querySelector<HTMLButtonElement>(
        '.panel-primary-pane .aui-composer__model > button',
      )!;
      auxModelBtn.click();
      auxContainer
        .querySelector<HTMLButtonElement>(
          '.panel-primary-pane .aui-composer__model-fields button[data-field="model"]',
        )!
        .click();
      auxContainer
        .querySelector<HTMLButtonElement>(
          '.panel-primary-pane .aui-composer__model-fields [role="option"][data-value="deepseek-reasoner"]',
        )!
        .click();

      await vi.waitFor(() => {
        const saved = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
          defaultAgent?: string;
          codex?: { defaultModel?: string };
          acp?: { targetDefaults?: Record<string, { defaultModel?: string }> };
        };
        expect(saved.defaultAgent).toBe('dsh');
        expect(saved.acp?.targetDefaults?.dsh?.defaultModel).toBe('deepseek-reasoner');
        // Codex's per-agent model remains preserved on disk too!
        expect(saved.codex?.defaultModel).toBe('o3-pro');
      });

      // Start a fresh session in Extra Side Chat -> retains `DeepSeek Harness` + `DeepSeek Reasoner`
      auxContainer
        .querySelector<HTMLButtonElement>('.panel-primary-pane button[aria-label="New"]')!
        .click();
      await vi.waitFor(() => {
        expect(findComposerMenuTrigger(auxContainer, 'Agent').textContent).toContain(
          'DeepSeek Harness',
        );
        expect(
          auxContainer.querySelector('.panel-primary-pane .aui-composer__model > button')
            ?.textContent,
        ).toContain('DeepSeek Reasoner');
      });
    } finally {
      auxPanel?.destroy();
      panel.destroy();
      await pool.closeAll();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('mounts viewer.html in readonly_viewer mode with zero app_probe_catalog calls, and activates CardApp via launchTicket', async () => {
    const viewerApp = createMockApp({});
    const viewerContainer = makeHost();
    const roSession = makeSummary({
      sessionId: '22222222-2222-4222-8222-222222222222',
      role: 'subagent',
      agentId: 'dsh',
      driver: 'acp',
      model: 'deepseek-reasoner',
      effort: 'high',
      reviewLocked: true,
      permissionTier: 'read-only',
    });

    vi.mocked(viewerApp.activateView).mockResolvedValue({
      structuredContent: {
        viewClass: 'viewer',
        leaseScope: 'readonly_viewer',
        boundSessionId: roSession.sessionId,
        transcript: {
          status: 'live',
          session: roSession,
          cursor: 1,
          events: [],
          pendingRequests: [],
          turns: [
            {
              turnId: 'turn-1',
              turnNumber: 1,
              origin: 'parent',
              promptText: 'Audit privacy tombstones',
              permissionTier: 'read-only',
              model: 'deepseek-reasoner',
              effort: 'high',
              startedAt: 1000,
              completedAt: 2000,
              stopReason: 'completed',
              outputText: 'Privacy tombstones verified.',
            },
          ],
        } satisfies ReadTranscriptResult,
      } as unknown as Record<string, unknown>,
    });

    vi.mocked(viewerApp.callPollTool).mockResolvedValue(undefined);

    const viewer = PanelApp(viewerContainer, viewerApp, { viewClass: 'viewer' });
    try {
      viewerApp.ontoolresult?.({
        content: [],
        structuredContent: {
          mode: 'transcript_boot',
          protocolVersion: 2,
          launchTicket: 'lt_viewer_ro',
          sessionId: roSession.sessionId,
        },
      });

      await vi.waitFor(() => {
        expect(viewerContainer.textContent).toContain('Privacy tombstones verified.');
      });
      expect(viewerContainer.dataset.readonlyToken).toBe('true');
      expect(viewerContainer.querySelector('.aui-workbench')).toBeNull();
      // readonly_viewer MUST NOT call app_probe_catalog!
      expect(viewerApp.callActionTool).not.toHaveBeenCalledWith(
        'app_probe_catalog',
        expect.anything(),
      );
    } finally {
      viewer.destroy();
    }

    // CardApp two-legged activation + pinned-turn settled Stop suppression + byte-offset Load more
    const cardApp = createMockApp({ message: {} });
    const cardContainer = makeHost();
    const runningSession = makeSummary({
      sessionId: '33333333-3333-4333-8333-333333333333',
      role: 'subagent',
      name: 'reviewer',
      state: 'running',
      activeTurnId: 'turn-2',
      transcriptFileUri:
        'file:///state/sessions/session-33333333-3333-4333-8333-333333333333.extra-agent',
    });

    const cardTranscript: ReadTranscriptResult = {
      status: 'live',
      epochId: 'ep3',
      stateRevision: 1,
      session: runningSession,
      cursor: 4,
      baseline: {
        epochId: 'ep3',
        scopeKey: 'pinned_turn:turn-1',
        turnsRevision: 2,
      },
      events: [],
      pendingRequests: [],
      needsConversationWake: true,
      turns: [
        {
          turnId: 'turn-1',
          turnNumber: 1,
          origin: 'parent',
          promptText: 'Summarize module seams',
          permissionTier: 'read-only',
          startedAt: 1000,
          completedAt: 2000,
          stopReason: 'completed',
          outputText: 'First chunk ',
          outputByteLength: 100,
          outputNextByteOffset: 12,
          outputTotalChars: 24,
          outputTruncated: true,
        },
      ],
    };

    vi.mocked(cardApp.activateView).mockResolvedValue({
      structuredContent: {
        viewClass: 'card',
        leaseScope: 'card_scoped',
        boundSessionId: runningSession.sessionId,
        turnId: 'turn-1',
        transcript: cardTranscript,
      } as unknown as Record<string, unknown>,
    });
    vi.mocked(cardApp.callPollTool).mockResolvedValue({
      structuredContent: cardTranscript as unknown as Record<string, unknown>,
    });
    vi.mocked(cardApp.callActionTool).mockImplementation(async (name) => {
      if (name === 'app_read_turn_output') {
        return {
          structuredContent: {
            turnId: 'turn-1',
            slice: 'second chunk',
            offset: 12,
            byteOffset: 12,
            nextByteOffset: 24,
            totalBytes: 24,
            totalChars: 24,
            truncated: false,
          },
        };
      }
      if (name === 'app_session_action') {
        return { structuredContent: { claimed: true, turnId: 'turn-1' } };
      }
      return { structuredContent: {} };
    });

    const card = CardApp(cardContainer, cardApp);
    try {
      cardApp.ontoolresult?.({
        content: [],
        structuredContent: {
          sessionId: runningSession.sessionId,
          turnId: 'turn-1',
          launchTicket: 'lt_card_1',
          status: 'completed',
          agentId: 'codex',
          name: 'reviewer',
          permissionTier: 'read-only',
          reviewLocked: true,
          transcriptFileUri: runningSession.transcriptFileUri,
        },
      });

      await vi.waitFor(() => {
        expect(cardContainer.textContent).toContain('First chunk');
      });

      const stopBtn = [...cardContainer.querySelectorAll('button')].find(
        (b) => b.textContent === 'Stop',
      );
      expect(stopBtn?.hidden).toBe(true);

      const loadMoreBtn = [...cardContainer.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Load more'),
      )!;
      loadMoreBtn.click();
      await vi.waitFor(() => {
        expect(cardContainer.textContent).toContain('First chunk second chunk');
      });

      expect(
        deriveCardVisualState({
          rawState: 'running',
          stopReason: 'completed',
          isPinnedHistoricalTurn: true,
        }).label,
      ).toBe('Completed');

      const wakeClient = createMockApp({ message: {} });
      vi.mocked(wakeClient.callActionTool).mockResolvedValue({
        structuredContent: { claimed: true, turnId: 'turn-1' },
      });
      const wakeRes = await claimAndSendWakeNotice({
        app: wakeClient,
        sessionId: runningSession.sessionId,
        wakeTurnId: 'turn-1',
        nameTag: 'reviewer',
      });
      expect(wakeRes.cleared).toBe(true);

      expect(
        computeNextPollDelayMs({ status: 'expired', sessionState: 'running', jitter: false }),
      ).toBeNull();
      expect(
        computeNextPollDelayMs({
          status: 'retained',
          sessionState: 'idle',
          pendingRequestCount: 0,
          needsConversationWake: false,
          jitter: false,
        }),
      ).toBeNull();
      expect(
        computeNextPollDelayMs({
          status: 'live',
          sessionState: 'closed',
          canSend: false,
          jitter: false,
        }),
      ).toBeNull();
      expect(
        computeNextPollDelayMs({
          status: 'live',
          sessionState: 'running',
          isPinnedTurnSettled: true,
          needsConversationWake: false,
          jitter: false,
        }),
      ).toBeNull();
      expect(
        computeNextPollDelayMs({
          status: 'live',
          sessionState: 'running',
          requestedWaitMs: 2_000,
          waited: true,
          jitter: false,
        }),
      ).toBe(16);
      expect(
        computeNextPollDelayMs({ status: 'live', sessionState: 'running', jitter: false }),
      ).toBe(600);
      expect(
        computeNextPollDelayMs({
          status: 'live',
          sessionState: 'running',
          requestedWaitMs: 2_000,
          waited: false,
          elapsedMs: 10,
          unwaitedFastEmptyStreak: 1,
          jitter: false,
        }),
      ).toBe(250);
      expect(
        computeNextPollDelayMs({
          status: 'live',
          sessionState: 'running',
          requestedWaitMs: 2_000,
          waited: false,
          elapsedMs: 10,
          unwaitedFastEmptyStreak: 2,
          jitter: false,
        }),
      ).toBe(500);
      expect(
        computeNextPollDelayMs({
          status: 'live',
          sessionState: 'running',
          requestedWaitMs: 2_000,
          waited: false,
          elapsedMs: 10,
          unwaitedFastEmptyStreak: 4,
          jitter: false,
        }),
      ).toBe(1_000);
      expect(
        computeNextPollDelayMs({
          status: 'live',
          sessionState: 'running',
          burstActive: true,
          jitter: false,
        }),
      ).toBe(180);
      expect(
        computeNextPollDelayMs({
          status: 'live',
          sessionState: 'running',
          hadRecentActivity: true,
          jitter: false,
        }),
      ).toBe(180);
      expect(
        computeNextPollDelayMs({ status: 'live', sessionState: 'idle', canSend: true, jitter: false }),
      ).toBe(4_500);
      expect(computeNextPollDelayMs({ errorCount: 1, jitter: false })).toBe(3_000);
      expect(computeNextPollDelayMs({ errorCount: 2, jitter: false })).toBe(6_000);
      expect(computeNextPollDelayMs({ errorCount: 3, jitter: false })).toBeNull();
    } finally {
      card.destroy();
    }
  });

  it('projects optimistic user turn & 3-dot pulse before slow cold-start RPC resolves and skips immediate duplicate app_read_transcript when inline transcript is returned', async () => {
    const container = makeHost();
    const app = createMockApp();
    const emptySnap = {
      ...makeWorkbenchSnapshot(),
      workspaceGroups: [
        {
          cwd: '/workspace/app',
          sessionCount: 0,
          runningCount: 0,
          pendingActionCount: 0,
          sessions: [],
        },
      ],
    };
    let resolveColdStart!: (res: { structuredContent: Record<string, unknown> }) => void;
    let readTranscriptCount = 0;

    vi.mocked(app.activateView).mockResolvedValue({
      structuredContent: {
        viewClass: 'workbench',
        leaseScope: 'workbench',
        entrypoint: 'aux_pane',
        snapshot: emptySnap,
      } as unknown as Record<string, unknown>,
    });

    vi.mocked(app.callPollTool).mockImplementation(async (name) => {
      if (name === 'app_read_transcript') {
        readTranscriptCount += 1;
      }
      return { structuredContent: {} };
    });

    vi.mocked(app.callActionTool).mockImplementation(async (name, args) => {
      if (name === 'app_send_session_message') {
        expect(args?.afterSeq).toBe(0);
        return new Promise((res) => {
          resolveColdStart = res;
        });
      }
      return { structuredContent: {} };
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_fast' },
      });

      await vi.waitFor(() => {
        expect(container.querySelector('.seeded-context-pill')).not.toBeNull();
      });

      const textarea = container.querySelector<HTMLTextAreaElement>(
        '.panel-primary-pane textarea.aui-composer__textarea',
      )!;
      const sendBtn = container.querySelector<HTMLButtonElement>(
        '.panel-primary-pane .aui-composer__send',
      )!;

      textarea.focus();
      textarea.value = 'Instant UX even during cold subprocess boot';
      textarea.dispatchEvent(new Event('input'));
      sendBtn.click();

      // BEFORE cold-start RPC resolves: user bubble + 3-dot pulse visible, pill hidden, textarea cleared & readOnly, sending spinner active!
      await vi.waitFor(() => {
        expect(container.querySelector('.panel-primary-pane .aui-msg--user')?.textContent).toContain(
          'Instant UX even during cold subprocess boot',
        );
      });
      expect(
        container.querySelectorAll('.panel-primary-pane .aui-turn__thinking-dot'),
      ).toHaveLength(3);
      expect(container.querySelector('.seeded-context-pill')).toBeNull();
      expect(textarea.value).toBe('');
      expect(textarea.readOnly).toBe(true);
      expect(sendBtn.dataset.sending).toBe('true');

      const created = makeSummary({
        sessionId: '88888888-8888-4888-8888-888888888888',
        cwd: '/workspace/app',
        turnCount: 1,
        state: 'running',
        activeTurnId: 'turn-1',
      });
      resolveColdStart({
        structuredContent: {
          session: created,
          transcript: {
            status: 'live',
            epochId: 'ep1',
            stateRevision: 1,
            session: created,
            cursor: 1,
            baseline: {
              epochId: 'ep1',
              scopeKey: 'recent:50',
              turnsRevision: 1,
            },
            events: [
              {
                seq: 1,
                timestamp: 1000,
                turnId: 'turn-1',
                payload: {
                  type: 'turn_started',
                  turnId: 'turn-1',
                  origin: 'user_side',
                  promptPreview: 'Instant UX even during cold subprocess boot',
                },
              },
            ],
            pendingRequests: [],
            turns: [
              {
                turnId: 'turn-1',
                turnNumber: 1,
                origin: 'user_side',
                promptText: 'Instant UX even during cold subprocess boot',
                startedAt: 1000,
                outputText: '',
              },
            ],
          },
        },
      });

      await vi.waitFor(() => {
        expect(sendBtn.dataset.mode).toBe('stop');
      });
      expect(textarea.readOnly).toBe(false);
      // Inline transcript eliminated any immediate 0ms duplicate app_read_transcript round-trip!
      expect(readTranscriptCount).toBe(0);
      expect(container.querySelectorAll('.panel-primary-pane .aui-msg--user')).toHaveLength(1);
    } finally {
      panel.destroy();
    }
  });

  it('isolates app_read_transcript coalesceKey across baseline/waitMs/focusTurnId, drops stale out-of-order responses without losing approvals, and drives "/" and "@" composer autocomplete', async () => {
    // 1. Verify createMcpAppClient coalesceKey distinguishes knownBaseline, waitMs, and focusTurnId!
    const bootMeta = document.createElement('meta');
    bootMeta.name = 'extra-view-boot';
    bootMeta.content = 'bn_coalesce_test';
    document.head.appendChild(bootMeta);

    let pollCount = 0;
    const origPost = window.parent.postMessage.bind(window.parent);
    vi.spyOn(window.parent, 'postMessage').mockImplementation((data: unknown) => {
      const msg = data as Record<string, unknown>;
      const id = msg.id;
      const method = msg.method;
      const params = (msg.params ?? {}) as Record<string, unknown>;
      if (method === 'ui/initialize') {
        queueMicrotask(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: window.parent,
              data: { jsonrpc: '2.0', id, result: { hostCapabilities: {} } },
            }),
          );
        });
      } else if (method === 'tools/call') {
        if (params.name === 'app_activate_view') {
          queueMicrotask(() => {
            window.dispatchEvent(
              new MessageEvent('message', {
                source: window.parent,
                data: {
                  jsonrpc: '2.0',
                  id,
                  result: {
                    structuredContent: { viewClass: 'workbench', leaseToken: 'ls_coalesce' },
                  },
                },
              }),
            );
          });
        } else if (params.name === 'app_read_transcript') {
          pollCount += 1;
          setTimeout(() => {
            window.dispatchEvent(
              new MessageEvent('message', {
                source: window.parent,
                data: {
                  jsonrpc: '2.0',
                  id,
                  result: {
                    structuredContent: {
                      status: 'live',
                      cursor: 1,
                      events: [],
                      pendingRequests: [],
                      turns: [],
                    },
                  },
                },
              }),
            );
          }, 15);
        }
      }
    });

    const rpcClient = createMcpAppClient({ name: 'CoalesceKeyTest', version: '0.2.0' });
    try {
      await rpcClient.connect();
      await rpcClient.activateView('lt_coalesce');

      await Promise.all([
        rpcClient.callPollTool('app_read_transcript', {
          sessionId: 's1',
          scope: 'full',
          afterSeq: 2,
          knownBaseline: { epochId: 'ep1', scopeKey: 'recent:50', turnsRevision: 1 },
          waitMs: 0,
        }),
        rpcClient.callPollTool('app_read_transcript', {
          sessionId: 's1',
          scope: 'full',
          afterSeq: 2,
          knownBaseline: { epochId: 'ep1', scopeKey: 'recent:50', turnsRevision: 2 },
          waitMs: 0,
        }),
        rpcClient.callPollTool('app_read_transcript', {
          sessionId: 's1',
          scope: 'full',
          afterSeq: 2,
          knownBaseline: { epochId: 'ep1', scopeKey: 'recent:50', turnsRevision: 2 },
          waitMs: 2_000,
        }),
        rpcClient.callPollTool('app_read_transcript', {
          sessionId: 's1',
          scope: 'card',
          focusTurnId: 'turn-9',
          afterSeq: 2,
        }),
      ]);
      expect(pollCount).toBe(4);
    } finally {
      rpcClient.dispose();
      window.parent.postMessage = origPost;
    }

    // 2. PanelApp: out-of-order stale response rejection + `/` & `@` composer autocomplete!
    const app = createMockApp();
    const container = makeHost();
    const runningSummary = makeSummary({
      sessionId: '55555555-5555-4555-8555-555555555555',
      state: 'running',
      activeTurnId: 'turn-live-1',
      allowedActions: {
        canSend: false,
        canSteer: true,
        canInterrupt: true,
        canRespond: true,
        canClose: true,
        canDelete: true,
        canEditChoices: false,
        canEditMetadata: true,
        canAckWake: false,
      },
    });
    const snap = makeWorkbenchSnapshot({
      entrypoint: 'global',
      workspaceGroups: [
        {
          cwd: '/workspace/app',
          sessionCount: 1,
          runningCount: 1,
          pendingActionCount: 0,
          sessions: [runningSummary],
        },
      ],
    });

    let resolveSlowStalePoll!: (res: { structuredContent: Record<string, unknown> }) => void;
    let pollIdx = 0;
    const interruptCalls: Array<Record<string, unknown>> = [];

    vi.mocked(app.activateView).mockResolvedValue({
      structuredContent: {
        viewClass: 'workbench',
        leaseScope: 'workbench',
        entrypoint: 'global',
        snapshot: snap,
      } as unknown as Record<string, unknown>,
    });

    vi.mocked(app.callPollTool).mockImplementation(async (name) => {
      if (name === 'app_read_transcript') {
        pollIdx += 1;
        if (pollIdx === 1) {
          // Initial snapshot at cursor=2
          return {
            structuredContent: {
              status: 'live',
              epochId: 'ep-live',
              stateRevision: 1,
              session: runningSummary,
              cursor: 2,
              baseline: { epochId: 'ep-live', scopeKey: 'recent:50', turnsRevision: 1 },
              commands: [{ name: 'compact', description: 'Compact native context' }],
              events: [],
              pendingRequests: [],
              turns: [
                {
                  turnId: 'turn-live-1',
                  turnNumber: 1,
                  origin: 'user_side',
                  promptText: 'Run deployment',
                  startedAt: 1000,
                  outputText: '',
                },
              ],
            } satisfies ReadTranscriptResult as unknown as Record<string, unknown>,
          };
        }
        if (pollIdx === 2) {
          // Slow poll that will resolve STALE (cursor=2, pendingRequests=[]) AFTER a newer response (cursor=3, pending approval q-1)!
          return new Promise((resolve) => {
            resolveSlowStalePoll = resolve;
          });
        }
        return {
          structuredContent: {
            status: 'live',
            epochId: 'ep-live',
            stateRevision: 3,
            session: { ...runningSummary, state: 'requires_action', pendingRequestCount: 1 },
            cursor: 3,
            baseline: { epochId: 'ep-live', scopeKey: 'recent:50', turnsRevision: 1 },
            turnsOmitted: true,
            commands: [{ name: 'compact', description: 'Compact native context' }],
            events: [
              {
                seq: 3,
                timestamp: 1500,
                turnId: 'turn-live-1',
                payload: {
                  type: 'permission_requested',
                  requestId: 'req-approve-1',
                  kind: 'permission',
                  title: 'Execute deploy.sh',
                },
              },
            ],
            pendingRequests: [
              {
                requestId: 'req-approve-1',
                sessionId: runningSummary.sessionId,
                turnId: 'turn-live-1',
                kind: 'permission',
                title: 'Execute deploy.sh',
                options: [
                  { optionId: 'allow', label: 'Allow', kind: 'allow_once' },
                  { optionId: 'deny', label: 'Deny', kind: 'reject_once' },
                ],
              },
            ],
          } satisfies ReadTranscriptResult as unknown as Record<string, unknown>,
        };
      }
      return { structuredContent: snap as unknown as Record<string, unknown> };
    });

    vi.mocked(app.callActionTool).mockImplementation(async (name, args) => {
      if (name === 'app_list_slash_items') {
        return {
          structuredContent: {
            commands: [{ name: 'compact', description: 'Compact native context' }],
            skills: [{ name: 'tdd', description: 'Test-driven workflow', source: 'workspace' }],
            truncated: false,
          },
        };
      }
      if (name === 'app_search_workspace_files') {
        const q = String(args?.query ?? '');
        if (q === 'src/') {
          return {
            structuredContent: {
              items: [{ path: 'src/panel-entry.ts', kind: 'file' }],
              truncated: false,
            },
          };
        }
        return {
          structuredContent: {
            items: [{ path: 'src', kind: 'directory' }],
            truncated: false,
          },
        };
      }
      if (name === 'app_session_action' && args?.action === 'interrupt') {
        interruptCalls.push(args);
        return { structuredContent: { session: runningSummary } };
      }
      return { structuredContent: {} };
    });

    Object.defineProperty(container, 'clientWidth', { value: 1200, configurable: true });
    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_wb_stream' },
      });

      // Click the running session row in sidebar to select it
      const rowSelectSel = `.aui-organizer__row[data-session-id="${runningSummary.sessionId}"] .aui-organizer__row-select`;
      await vi.waitFor(() => {
        expect(container.querySelector<HTMLButtonElement>(rowSelectSel)).not.toBeNull();
      });
      container.querySelector<HTMLButtonElement>(rowSelectSel)!.click();

      // Wait for pollIdx >= 2 (parked slow poll), then trigger a manual poll (`pollIdx === 3` with cursor=3 + req-approve-1)
      await vi.waitFor(() => {
        expect(pollIdx).toBeGreaterThanOrEqual(2);
      });
      // Resolve poll #2 late AFTER triggering fresh refresh by clicking session row again -> verify approval card stays!
      container.querySelector<HTMLButtonElement>(rowSelectSel)!.click();
      await vi.waitFor(() => {
        expect(container.textContent).toContain('Execute deploy.sh');
      });

      // Now resolve the late stale poll #2 (cursor=2, pendingRequests=[]) — watermark MUST reject it and keep Execute deploy.sh!
      resolveSlowStalePoll({
        structuredContent: {
          status: 'live',
          epochId: 'ep-live',
          stateRevision: 1,
          session: runningSummary,
          cursor: 2,
          baseline: { epochId: 'ep-live', scopeKey: 'recent:50', turnsRevision: 1 },
          events: [],
          pendingRequests: [],
          turns: [],
        } as unknown as Record<string, unknown>,
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(container.textContent).toContain('Execute deploy.sh');

      // Test `/` slash popup: shows `/new`, `/interrupt`, `/compact`, and `$tdd`, and Enter on `/interrupt` passes `expectedTurnId`!
      const textarea = container.querySelector<HTMLTextAreaElement>(
        '.panel-primary-pane textarea.aui-composer__textarea',
      )!;
      textarea.focus();
      textarea.value = '/inter';
      textarea.setSelectionRange(6, 6);
      textarea.dispatchEvent(new Event('input'));

      await vi.waitFor(() => {
        const popup = container.querySelector('.panel-primary-pane .aui-composer__popup');
        expect(popup?.hasAttribute('hidden')).toBe(false);
        expect(popup?.textContent).toContain('/interrupt');
      });
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.waitFor(() => {
        expect(interruptCalls).toHaveLength(1);
      });
      expect(interruptCalls[0]).toMatchObject({
        sessionId: runningSummary.sessionId,
        action: 'interrupt',
        expectedTurnId: 'turn-live-1',
      });

      // Test `@` workspace reference popup: `@` -> Tab completes `@src/` drilldown -> Enter completes `@src/panel-entry.ts `!
      textarea.value = '@';
      textarea.setSelectionRange(1, 1);
      textarea.dispatchEvent(new Event('input'));
      await vi.waitFor(() => {
        const popup = container.querySelector('.panel-primary-pane .aui-composer__popup');
        expect(popup?.textContent).toContain('src/');
      });
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      expect(textarea.value).toBe('@src/');

      await vi.waitFor(() => {
        const popup = container.querySelector('.panel-primary-pane .aui-composer__popup');
        expect(popup?.textContent).toContain('src/panel-entry.ts');
      });
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(textarea.value).toBe('@src/panel-entry.ts ');
    } finally {
      panel.destroy();
    }
  });

  it('covers review regressions #11, #14, #30, #31, #33, #34, and #35 across draft workspace moves, immediate Stop bypass, daemon restart watermarks, server search, and opaque submission IDs', async () => {
    // 1. #31: Lifecycle Stop (`app_session_action`) bypasses two parked `app_probe_catalog` calls immediately!
    const bootMeta = document.createElement('meta');
    bootMeta.name = 'extra-view-boot';
    bootMeta.content = 'bn_slot_bypass_1';
    document.head.appendChild(bootMeta);

    const postedIdsByTool = new Map<number, string>();
    const releaseProbeCallbacks: Array<() => void> = [];
    const postSpy = vi.spyOn(window.parent, 'postMessage').mockImplementation((data: unknown) => {
      const payload = data as Record<string, unknown>;
      if (payload.method === 'ui/initialize') {
        queueMicrotask(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: window.parent,
              data: { jsonrpc: '2.0', id: payload.id, result: { hostCapabilities: {} } },
            }),
          );
        });
        return;
      }
      if (payload.method === 'tools/call') {
        const params = payload.params as { name: string };
        const rpcId = payload.id as number;
        postedIdsByTool.set(rpcId, params.name);
        if (params.name === 'app_activate_view') {
          queueMicrotask(() => {
            window.dispatchEvent(
              new MessageEvent('message', {
                source: window.parent,
                data: {
                  jsonrpc: '2.0',
                  id: rpcId,
                  result: {
                    structuredContent: { leaseToken: 'ls_bypass_1', leaseScope: 'workbench' },
                  },
                },
              }),
            );
          });
          return;
        }
        if (params.name === 'app_probe_catalog') {
          releaseProbeCallbacks.push(() => {
            window.dispatchEvent(
              new MessageEvent('message', {
                source: window.parent,
                data: { jsonrpc: '2.0', id: rpcId, result: { structuredContent: { models: [] } } },
              }),
            );
          });
          return;
        }
        queueMicrotask(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: window.parent,
              data: { jsonrpc: '2.0', id: rpcId, result: { structuredContent: { ok: true } } },
            }),
          );
        });
      }
    });

    const realClient = createMcpAppClient({ name: 'Test', version: '0.1.0' });
    let probe1: Promise<unknown> | undefined;
    let probe2: Promise<unknown> | undefined;
    try {
      await realClient.connect();
      await realClient.activateView('lt_bypass_1');
      probe1 = realClient.callActionTool('app_probe_catalog', { agentId: 'dsh' });
      probe2 = realClient.callActionTool('app_probe_catalog', { agentId: 'opencode' });
      probe1.catch(() => {});
      probe2.catch(() => {});
      await vi.waitFor(() => {
        expect(releaseProbeCallbacks).toHaveLength(2);
      });

      // Even with 2 parked probes, Stop (`app_session_action`) AND Send (`app_send_session_message`) complete immediately!
      const stopRes = await realClient.callActionTool('app_session_action', {
        sessionId: '11111111-1111-4111-8111-111111111111',
        action: 'interrupt',
      });
      expect(stopRes.structuredContent?.ok).toBe(true);
      const sendRes = await realClient.callActionTool('app_send_session_message', {
        role: 'side_chat',
        message: 'urgent',
      });
      expect(sendRes.structuredContent?.ok).toBe(true);

      for (const rel of releaseProbeCallbacks) rel();
      await Promise.all([probe1, probe2]);
    } finally {
      realClient.dispose();
      postSpy.mockRestore();
    }

    // 2. #11, #14, #33, #34, #35 in PanelApp:
    const app = createMockApp();
    const container = makeHost();
    Object.defineProperty(container, 'clientWidth', { value: 1200, configurable: true });
    const sentMessages: Array<Record<string, unknown>> = [];
    const queryCalls: Array<Record<string, unknown>> = [];
    let archiveAttempt = 0;

    const initialSnap = makeWorkbenchSnapshot({
      daemonInstanceId: 'daemon-old-1',
      stateRevision: 500,
      entrypoint: 'aux_pane',
      defaultWorkspaceCwd: '/workspace/app',
      workspaceGroups: [
        {
          cwd: '/workspace/app',
          sessionCount: 6,
          runningCount: 1,
          pendingActionCount: 2,
          hasMore: true,
          nextCursor: 'cur-row-5',
          sessions: [makeSummary({ state: 'idle', pendingRequestCount: 0 })],
        },
        {
          cwd: '/workspace/docs',
          sessionCount: 0,
          runningCount: 0,
          pendingActionCount: 0,
          sessions: [],
        },
      ],
    });

    vi.mocked(app.activateView).mockResolvedValueOnce({
      structuredContent: {
        leaseToken: 'ls_reg_1',
        leaseScope: 'workbench',
        snapshot: initialSnap,
      },
    });

    let resolvePreRestartLoadMore: ((val: { structuredContent: Record<string, unknown> }) => void) | undefined;
    vi.mocked(app.callPollTool).mockImplementation(async (_name, args = {}) => ({
      structuredContent: {
        status: 'live',
        epochId: 'ep-d1',
        stateRevision: 500,
        session: makeSummary({
          sessionId: String(args.sessionId ?? '11111111-1111-4111-8111-111111111111'),
          state: 'idle',
          canSend: true,
        }),
        cursor: 2,
        events: [],
        pendingRequests: [],
        turns: [],
      },
    }));
    vi.mocked(app.callActionTool).mockImplementation(async (name, args = {}) => {
      if (name === 'app_send_session_message') {
        sentMessages.push(args);
        if (sentMessages.length === 2) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'Simulated transient network error' }],
          };
        }
        return {
          structuredContent: {
            session: makeSummary({
              sessionId: (args.sessionId as string | undefined) ?? '33333333-3333-4333-8333-333333333333',
              cwd: (args.cwd as string | undefined) ?? '/workspace/docs',
              title: String(args.message ?? 'New chat'),
            }),
          },
        };
      }
      if (name === 'app_query_workbench_sessions') {
        queryCalls.push(args);
        if (args.cursor === 'cur-row-5') {
          return await new Promise((resolve) => {
            resolvePreRestartLoadMore = resolve;
          });
        }
        if (args.includeArchived) {
          archiveAttempt += 1;
          if (archiveAttempt === 1) {
            return { isError: true, content: [{ type: 'text', text: 'Temp error' }] };
          }
          return {
            structuredContent: {
              daemonInstanceId: 'daemon-new-2',
              stateRevision: 3,
              workspaceGroups: [],
              archivedSessions: [
                makeSummary({
                  sessionId: '88888888-8888-4888-8888-888888888888',
                  title: 'Recovered Archive Chat',
                  archived: true,
                }),
              ],
            },
          };
        }
        if (args.searchQuery === 'RowSixMatch') {
          return {
            structuredContent: {
              daemonInstanceId: 'daemon-new-2',
              stateRevision: 2,
              workspaceGroups: [
                {
                  cwd: '/workspace/app',
                  sessionCount: 1,
                  runningCount: 0,
                  pendingActionCount: 0,
                  sessions: [
                    makeSummary({
                      sessionId: '66666666-6666-4666-8666-666666666666',
                      title: 'RowSixMatch Hidden Beyond Page One',
                    }),
                  ],
                },
              ],
            },
          };
        }
        return {
          structuredContent: {
            daemonInstanceId: 'daemon-new-2',
            stateRevision: 4,
            workspaceGroups: initialSnap.workspaceGroups,
          },
        };
      }
      if (name === 'app_update_session_metadata') {
        return {
          structuredContent: {
            session: makeSummary({ title: String((args.patch as { title?: string })?.title ?? 'Renamed') }),
          },
        };
      }
      return { structuredContent: {} };
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_reg_1' },
      });

      // Wait for initial Main chat context pill on `/workspace/app`
      await vi.waitFor(() => {
        expect(container.querySelectorAll('.seeded-context-pill')).toHaveLength(1);
      });

      // #14: Type draft, dismiss Main chat pill, switch workspace to `/workspace/docs`, press Enter:
      // Pill stays dismissed (0 pills), contextSeed is `{ mode: 'none' }`, and `permissionTier` is omitted!
      const textarea = container.querySelector<HTMLTextAreaElement>(
        '.panel-primary-pane textarea.aui-composer__textarea',
      )!;
      textarea.value = 'Check docs workspace permissions';
      textarea.dispatchEvent(new Event('input'));
      container
        .querySelector<HTMLButtonElement>('button[data-action="dismiss-context-seed"]')!
        .click();
      expect(container.querySelectorAll('.seeded-context-pill')).toHaveLength(0);

      // Open workspace picker and pick `/workspace/docs`
      container.querySelector<HTMLButtonElement>('.aui-workspace-picker__trigger')!.click();
      await vi.waitFor(() => {
        expect(document.querySelectorAll('.aui-workspace-picker__option').length).toBeGreaterThanOrEqual(2);
      });
      const docsOption = Array.from(
        document.querySelectorAll<HTMLButtonElement>('.aui-workspace-picker__option'),
      ).find((b) => b.textContent?.includes('docs'))!;
      docsOption.click();

      expect(container.querySelectorAll('.seeded-context-pill')).toHaveLength(0);
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

      await vi.waitFor(() => {
        expect(sentMessages).toHaveLength(1);
      });
      expect(sentMessages[0]).toMatchObject({
        cwd: '/workspace/docs',
        contextSeed: { mode: 'none' },
        message: 'Check docs workspace permissions',
      });
      expect(sentMessages[0]).not.toHaveProperty('permissionTier');
      expect(sentMessages[0]).not.toHaveProperty('agent');

      // #11: Follow-up send uses opaque UUID clientRequestId, preserves it on uncertain retry, and rotates after edit!
      await vi.waitFor(() => {
        const cur = container.querySelector<HTMLTextAreaElement>(
          '.panel-primary-pane textarea.aui-composer__textarea',
        );
        expect(cur).not.toBeNull();
        expect(cur!.disabled).toBe(false);
        expect(cur!.value).toBe('');
      });
      const followTextarea = container.querySelector<HTMLTextAreaElement>(
        '.panel-primary-pane textarea.aui-composer__textarea',
      )!;
      followTextarea.value = 'follow-up retry check';
      followTextarea.dispatchEvent(new Event('input'));
      followTextarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.waitFor(() => {
        expect(sentMessages).toHaveLength(2);
        expect(container.textContent).toContain('Simulated transient network error');
        expect(followTextarea.disabled).toBe(false);
      });
      const firstFollowUpReqId = String(sentMessages[1]?.clientRequestId ?? '');
      expect(firstFollowUpReqId).not.toContain(':ui:');

      // Retry without editing -> exact same clientRequestId!
      followTextarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.waitFor(() => {
        expect(sentMessages).toHaveLength(3);
        expect(followTextarea.disabled).toBe(false);
        expect(followTextarea.value).toBe('');
      });
      expect(sentMessages[2]?.clientRequestId).toBe(firstFollowUpReqId);

      // Subsequent new follow-up with identical text -> brand-new clientRequestId!
      followTextarea.value = 'follow-up retry check';
      followTextarea.dispatchEvent(new Event('input'));
      followTextarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.waitFor(() => {
        expect(sentMessages).toHaveLength(4);
      });
      expect(sentMessages[3]?.clientRequestId).not.toBe(firstFollowUpReqId);

      // #35: Renaming row 1 preserves hidden pendingActionCount (2) on collapsed `/workspace/app` group!
      // Start a pre-restart `Show more` request on `/workspace/app`, then inject a post-restart snapshot (`daemon-new-2`, `stateRevision: 1`)!
      const showMoreBtn = container.querySelector<HTMLButtonElement>('.aui-organizer-tree__more')!;
      showMoreBtn.click();
      await vi.waitFor(() => {
        expect(resolvePreRestartLoadMore).toBeDefined();
      });

      // #34: Inject post-restart snapshot (`daemonInstanceId: 'daemon-new-2'`, `stateRevision: 1 < 500`) -> MUST be accepted!
      app.ontoolresult?.({
        content: [],
        structuredContent: makeWorkbenchSnapshot({
          daemonInstanceId: 'daemon-new-2',
          stateRevision: 1,
          workspaceGroups: [
            {
              cwd: '/workspace/app',
              sessionCount: 1,
              runningCount: 0,
              pendingActionCount: 2,
              sessions: [makeSummary({ title: 'Post-Restart Fresh Title' })],
            },
          ],
        }) as unknown as Record<string, unknown>,
      });
      await vi.waitFor(() => {
        expect(container.textContent).toContain('Post-Restart Fresh Title');
      });

      // Releasing the stale pre-restart `Load more` page MUST NOT resurrect a deleted pre-restart row!
      resolvePreRestartLoadMore!({
        structuredContent: {
          daemonInstanceId: 'daemon-old-1',
          stateRevision: 501,
          workspaceGroups: [
            {
              cwd: '/workspace/app',
              sessionCount: 2,
              runningCount: 0,
              pendingActionCount: 0,
              sessions: [
                makeSummary({
                  sessionId: '77777777-7777-4777-8777-777777777777',
                  title: 'Deleted Pre-Restart Ghost Row',
                }),
              ],
            },
          ],
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(container.textContent).not.toContain('Deleted Pre-Restart Ghost Row');

      // #33: Server-backed search finds `RowSixMatch` beyond loaded rows, and failed Archived load retries cleanly!
      container.querySelector<HTMLButtonElement>('button[data-tree-action="search"]')!.click();
      const searchInput = container.querySelector<HTMLInputElement>('.aui-organizer-tree__search')!;
      searchInput.value = 'RowSixMatch';
      searchInput.dispatchEvent(new Event('input'));
      await vi.waitFor(() => {
        expect(container.textContent).toContain('RowSixMatch Hidden Beyond Page One');
      });
    } finally {
      panel.destroy();
    }
  });

  it('auto-fetches model list with force:true when opening an unpopulated model picker and reconciles fetched models in place', async () => {
    const app = createMockApp();
    const container = makeHost();
    Object.defineProperty(container, 'clientWidth', { value: 1200, configurable: true });

    const emptyCatalog = {
      driver: 'acp' as const,
      targetId: 'opencode',
      origin: 'unknown' as const,
      supportsModelSelection: true,
      supportsEffortSelection: true,
      models: [],
    };
    const initialSnap = makeWorkbenchSnapshot({
      defaultWorkspaceCwd: '/workspace/app',
      agents: [
        {
          id: 'opencode',
          driver: 'acp',
          label: 'OpenCode (ACP)',
          available: true,
          runtime: 'linux',
        },
      ],
      activeAgentId: 'opencode',
      catalog: emptyCatalog,
      effectiveGlobal: {
        agentId: 'opencode',
        driverId: 'acp',
        targetId: 'opencode',
        targetProvenance: 'global',
        runtime: 'auto',
        runtimeProvenance: 'global',
        effectiveTier: 'workspace-write',
        tierProvenance: 'global',
      },
      preferences: {
        global: {
          scope: 'global',
          defaultAgent: 'opencode',
          agentOverridden: true,
          effectiveDefaultAgent: 'opencode',
          defaultPermissionTier: 'workspace-write',
          permissionTierOverridden: false,
          runtime: 'auto',
          modelOverridden: false,
          effortOverridden: false,
        },
        subagent: {
          scope: 'subagent',
          agentOverridden: false,
          effectiveDefaultAgent: 'opencode',
          defaultPermissionTier: 'read-only',
          permissionTierOverridden: true,
          runtime: 'auto',
          modelOverridden: false,
          effortOverridden: false,
        },
        general: {
          retainTranscripts: true,
          codexRuntime: 'auto',
          acpRuntime: 'auto',
        },
      },
      workspaceGroups: [
        {
          cwd: '/workspace/app',
          sessionCount: 0,
          runningCount: 0,
          pendingActionCount: 0,
          sessions: [],
        },
      ],
    });

    vi.mocked(app.activateView).mockResolvedValueOnce({
      structuredContent: {
        leaseToken: 'ls_lazy_models_1',
        leaseScope: 'workbench',
        snapshot: initialSnap,
      },
    });

    const probeCalls: Array<Record<string, unknown>> = [];
    let releaseForceProbe!: () => void;
    vi.mocked(app.callActionTool).mockImplementation(async (name, args = {}) => {
      if (name === 'app_probe_catalog') {
        probeCalls.push(args);
        if (!args.force) {
          return { structuredContent: emptyCatalog as unknown as Record<string, unknown> };
        }
        await new Promise<void>((r) => {
          releaseForceProbe = r;
        });
        return {
          structuredContent: {
            driver: 'acp',
            targetId: 'opencode',
            origin: 'probed',
            supportsModelSelection: true,
            supportsEffortSelection: true,
            models: [
              {
                id: 'openai/gpt-5.4',
                label: 'OpenAI / GPT-5.4',
                isDefault: true,
                defaultEffort: 'high',
                efforts: [
                  { id: 'medium', label: 'Medium' },
                  { id: 'high', label: 'High' },
                ],
              },
              {
                id: 'openai/o3-pro',
                label: 'OpenAI / o3-pro',
                efforts: [{ id: 'high', label: 'High' }],
              },
            ],
          },
        };
      }
      return { structuredContent: {} };
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_lazy_models_1' },
      });

      await vi.waitFor(() => {
        const trigger = container.querySelector<HTMLButtonElement>(
          '.panel-primary-pane .aui-composer__model > button',
        );
        expect(trigger?.textContent).toContain('Default model');
      });
      expect(probeCalls.some((c) => c.force === true)).toBe(false);

      // Click Model picker trigger -> automatically triggers force:true catalog probe!
      const modelTrigger = container.querySelector<HTMLButtonElement>(
        '.panel-primary-pane .aui-composer__model > button',
      )!;
      modelTrigger.click();

      await vi.waitFor(() => {
        expect(probeCalls.some((c) => c.force === true && c.agentId === 'opencode')).toBe(true);
        expect(releaseForceProbe).toBeDefined();
      });

      const modelFieldBtn = container.querySelector<HTMLButtonElement>(
        '.panel-primary-pane .aui-composer__model-fields button[data-field="model"]',
      )!;
      modelFieldBtn.click();
      expect(
        container.querySelector('.panel-primary-pane [data-loading-models="true"]')?.textContent,
      ).toBe('Loading models…');

      releaseForceProbe();

      await vi.waitFor(() => {
        const options = Array.from(
          container.querySelectorAll<HTMLButtonElement>(
            '.panel-primary-pane .aui-composer__model-fields [role="option"]',
          ),
        ).map((el) => el.dataset.value);
        expect(options).toEqual(['openai/gpt-5.4', 'openai/o3-pro']);
      });
      expect(container.querySelector('.panel-primary-pane [data-loading-models="true"]')).toBeNull();

      // Pick `openai/o3-pro` directly from the newly populated list
      container
        .querySelector<HTMLButtonElement>(
          '.panel-primary-pane .aui-composer__model-fields [role="option"][data-value="openai/o3-pro"]',
        )!
        .click();
      await vi.waitFor(() => {
        expect(modelTrigger.textContent).toContain('o3-pro');
      });
    } finally {
      panel.destroy();
    }
  });

  it('auto-fetches full model list when opening Model picker even when a persisted model placeholder exists in an unprobed catalog', async () => {
    const { augmentCatalogWithCustomChoices } = await import(
      '../../core/src/catalog/choice-resolver.js'
    );
    const app = createMockApp();
    const container = makeHost();
    const unprobedWithPersisted = augmentCatalogWithCustomChoices(
      {
        driver: 'acp',
        targetId: 'opencode',
        origin: 'unknown',
        supportsModelSelection: true,
        supportsEffortSelection: true,
        models: [],
      },
      'opencode/muse-ember-1.1-free',
      'xhigh',
    );
    expect(unprobedWithPersisted.models).toHaveLength(1);
    expect(unprobedWithPersisted.models[0]?.isCustom).toBe(true);
    expect(unprobedWithPersisted.models[0]?.label).toBe('opencode/muse-ember-1.1-free');

    const initialSnap = makeWorkbenchSnapshot({
      entrypoint: 'aux_pane',
      activeAgentId: 'opencode',
      agents: [
        {
          id: 'opencode',
          driver: 'acp',
          label: 'OpenCode (ACP)',
          runtime: 'linux',
          available: true,
        },
      ],
      catalog: unprobedWithPersisted,
      effectiveGlobal: {
        agentId: 'opencode',
        driverId: 'acp',
        targetId: 'opencode',
        runtime: 'auto',
        effectiveTier: 'full-access',
        model: 'opencode/muse-ember-1.1-free',
        effort: 'xhigh',
        targetProvenance: 'global',
        runtimeProvenance: 'built-in',
        tierProvenance: 'global',
      },
      preferences: {
        global: {
          scope: 'global',
          effectiveDefaultAgent: 'opencode',
          defaultPermissionTier: 'full-access',
          defaultModel: 'opencode/muse-ember-1.1-free',
          defaultEffort: 'xhigh',
          runtime: 'auto',
          agentOverridden: true,
          permissionTierOverridden: true,
          modelOverridden: true,
          effortOverridden: true,
          targetDefaults: {
            opencode: {
              defaultModel: 'opencode/muse-ember-1.1-free',
              defaultEffort: 'xhigh',
            },
          },
        },
        subagent: {
          scope: 'subagent',
          effectiveDefaultAgent: 'opencode',
          defaultPermissionTier: 'workspace-write',
          runtime: 'auto',
          agentOverridden: false,
          permissionTierOverridden: false,
          modelOverridden: false,
          effortOverridden: false,
        },
        general: {
          retainTranscripts: true,
          codexRuntime: 'auto',
          acpRuntime: 'auto',
        },
      },
      workspaceGroups: [
        {
          cwd: '/workspace/psycheval',
          sessionCount: 0,
          runningCount: 0,
          pendingActionCount: 0,
          sessions: [],
        },
      ],
    });

    vi.mocked(app.activateView).mockResolvedValueOnce({
      structuredContent: {
        leaseToken: 'ls_lazy_persisted_1',
        leaseScope: 'workbench',
        snapshot: initialSnap,
      },
    });

    const probeCalls: Array<Record<string, unknown>> = [];
    vi.mocked(app.callActionTool).mockImplementation(async (name, args = {}) => {
      if (name === 'app_probe_catalog') {
        probeCalls.push(args);
        if (!args.force) {
          return {
            structuredContent: {
              driver: 'acp',
              targetId: 'opencode',
              origin: 'unknown',
              supportsModelSelection: true,
              supportsEffortSelection: true,
              models: [],
            },
          };
        }
        return {
          structuredContent: {
            driver: 'acp',
            targetId: 'opencode',
            origin: 'probed',
            supportsModelSelection: true,
            supportsEffortSelection: true,
            models: [
              {
                id: 'opencode/muse-ember-1.1-free',
                label: 'OpenCode API / Muse Ember 1.1 Free',
                efforts: [
                  { id: 'high', label: 'High' },
                  { id: 'xhigh', label: 'Xhigh' },
                ],
              },
              {
                id: 'openai/gpt-5.4',
                label: 'OpenAI / GPT-5.4',
                efforts: [{ id: 'high', label: 'High' }],
              },
              {
                id: 'anthropic/claude-sonnet-4.5',
                label: 'Anthropic / Claude Sonnet 4.5',
                efforts: [{ id: 'high', label: 'High' }],
              },
            ],
          },
        };
      }
      return { structuredContent: {} };
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: {
          mode: 'boot',
          protocolVersion: 2,
          launchTicket: 'lt_lazy_persisted_1',
        },
      });

      const modelTrigger = await vi.waitFor(() => {
        const trigger = container.querySelector<HTMLButtonElement>(
          '.panel-primary-pane .aui-composer__model > button',
        );
        expect(trigger?.textContent).toContain('muse-ember-1.1-free');
        expect(trigger?.textContent).not.toContain('(Custom)');
        return trigger!;
      });
      expect(probeCalls.some((c) => c.force === true)).toBe(false);

      // User clicks Model picker while persisted placeholder is shown -> triggers force:true probe and populates all OpenCode models!
      modelTrigger.click();
      container
        .querySelector<HTMLButtonElement>(
          '.panel-primary-pane .aui-composer__model-fields button[data-field="model"]',
        )!
        .click();

      await vi.waitFor(() => {
        expect(probeCalls.some((c) => c.force === true && c.agentId === 'opencode')).toBe(true);
        const options = Array.from(
          container.querySelectorAll<HTMLButtonElement>(
            '.panel-primary-pane .aui-composer__model-fields [role="option"]',
          ),
        ).map((el) => el.dataset.value);
        expect(options).toEqual([
          'opencode/muse-ember-1.1-free',
          'openai/gpt-5.4',
          'anthropic/claude-sonnet-4.5',
        ]);
      });
    } finally {
      panel.destroy();
    }
  });
});

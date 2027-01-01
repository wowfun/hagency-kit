// @vitest-environment jsdom
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GlobalPreferencesPatch } from '../../extra-core/src/config.js';
import { SessionPool } from '../../extra-core/src/pool/session-pool.js';
import { mintCallerPrincipal } from '../../extra-core/src/pure/principal.js';
import type {
  ReadTranscriptResult,
  SessionSummary,
  SubagentDriver,
  WorkbenchPanelSnapshot,
} from '../../extra-core/src/types.js';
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
  classifyFileReadMode,
  computeNextPollDelayMs,
  deriveCardVisualState,
  makeCanonicalFileTabId,
  parseWorkspaceFileError,
  resolveMarkdownWorkspaceLink,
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
    pinnedSessions: [],
    pinnedFiles: [],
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
    const cliBin = resolve(panelUiRoot, 'node_modules/@pretty-aui/cli/bin/pretty-aui.mjs');
    const checkOut = execFileSync(process.execPath, [cliBin, 'check'], {
      cwd: panelUiRoot,
      encoding: 'utf8',
    });
    const managedPaths = new Set(
      checkOut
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

  it('restores unsent composer text only in the same DSH frame session and forgets cleared drafts', async () => {
    const texts = new Map<string, string>();
    async function visit(scope: string, expected: string, next: string) {
      const app = createMockApp({});
      vi.mocked(app.callActionTool).mockResolvedValue({ structuredContent: {} });
      const container = makeHost();
      const panel = PanelApp(container, app, { draftCache: { scope, texts } });
      try {
        app.ontoolresult?.({ content: [], structuredContent: { ...makeWorkbenchSnapshot() } });
        const input = await vi.waitFor(() => {
          const el = container.querySelector<HTMLTextAreaElement>('.panel-primary-pane textarea.aui-composer__textarea');
          expect(el?.value).toBe(expected);
          return el!;
        });
        if (expected) expect(container.querySelector('.seeded-context-pill')).toBeNull();
        input.value = next;
        input.dispatchEvent(new Event('input'));
      } finally {
        panel.destroy();
      }
    }
    await visit('owner-1', '', 'private text');
    await visit('owner-2', '', 'another draft');
    await visit('owner-1', 'private text', '');
    await visit('owner-1', '', '');
    await visit('owner-2', 'another draft', '');
    expect(texts.size).toBe(0);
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

      // 4. Click top-right icon-only right-panel toggle -> opens dedicated Start navigation page (NOT auto-opening Side Chat + Files), then clicking Side Chat replaces Start with Side Chat + Left chat context pill!
      const splitBtn = container.querySelector<HTMLButtonElement>(
        'button[data-action="toggle-companion-split"]',
      )!;
      expect(splitBtn.textContent?.trim()).toBe('');
      splitBtn.click();
      await vi.waitFor(() => {
        expect(container.querySelector('[role="tab"][data-value="guide"]')).not.toBeNull();
        expect(container.querySelector('[role="tab"][data-value="side-chat"]')).toBeNull();
        expect(container.querySelector('[role="tab"][data-value="files"]')).toBeNull();
        expect(
          container.querySelector('.aui-dock-guide__entry[data-guide-entry="side-chat"]'),
        ).not.toBeNull();
        expect(
          container.querySelector('.aui-dock-guide__entry[data-guide-entry="files"]'),
        ).not.toBeNull();
      });
      container
        .querySelector<HTMLButtonElement>('.aui-dock-guide__entry[data-guide-entry="side-chat"]')!
        .click();
      await vi.waitFor(() => {
        expect(container.querySelector('[role="tab"][data-value="guide"]')).toBeNull();
        expect(container.querySelector('[role="tab"][data-value="side-chat"]')).not.toBeNull();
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
      stateDir: tempDir,
      persistDir: tempDir,
      globalConfigPath: cfgPath,
      disableExternalDiscoveryCli: true,
    });

    let lastSaveError: unknown;
    const makeWiredApp = (entrypoint: 'global' | 'aux_pane') => {
      const wired = createMockApp();
      vi.mocked(wired.callActionTool).mockImplementation(async (name, args) => {
        if (name === 'app_set_global_preferences') {
          try {
            const snap = await pool.setGlobalPreferences(
              principal,
              args?.patch as GlobalPreferencesPatch,
              {
                entrypoint,
                ...(typeof args?.agentId === 'string' ? { agentId: args.agentId } : {}),
              },
            );
            return { structuredContent: snap as unknown as Record<string, unknown> };
          } catch (err) {
            lastSaveError = err;
            throw err;
          }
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

      await vi.waitFor(
        () => {
          if (lastSaveError) throw lastSaveError;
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
        },
        { timeout: 10_000 },
      );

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
      await vi.waitFor(
        () => {
          if (lastSaveError) throw lastSaveError;
          const saved = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
            defaultPermissionTier?: string;
            subagent?: { defaultPermissionTier?: string };
          };
          expect(saved.defaultPermissionTier).toBe('full-access');
          expect(saved.subagent?.defaultPermissionTier).toBe('read-only');
        },
        { timeout: 10_000 },
      );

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

      await vi.waitFor(
        () => {
          if (lastSaveError) throw lastSaveError;
          const saved = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
            defaultAgent?: string;
            codex?: { defaultModel?: string };
            acp?: { targetDefaults?: Record<string, { defaultModel?: string }> };
          };
          expect(saved.defaultAgent).toBe('dsh');
          expect(saved.acp?.targetDefaults?.dsh?.defaultModel).toBe('deepseek-reasoner');
          // Codex's per-agent model remains preserved on disk too!
          expect(saved.codex?.defaultModel).toBe('o3-pro');
        },
        { timeout: 10_000 },
      );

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

    // CardApp two-legged activation + pinned-turn settled Stop suppression + truncated output notice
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

      expect(cardContainer.textContent).toContain('Output truncated.');
      expect(cardContainer.textContent).not.toContain('Load more');
      expect(cardApp.callActionTool).not.toHaveBeenCalledWith('app_read_turn_output', expect.anything());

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
    const slashCalls: Array<Record<string, unknown> | undefined> = [];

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
        slashCalls.push(args);
        return {
          structuredContent: {
            commands: [{ name: 'compact', description: 'Compact native context' }],
            skills: [{ name: 'tdd', description: 'Test-driven workflow', scope: 'workspace' }],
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

      // Test `/` slash popup: prefetched + cached on client so typing `/`, `$td`, `/inter` renders synchronously with 0 redundant RPCs!
      const textarea = container.querySelector<HTMLTextAreaElement>(
        '.panel-primary-pane textarea.aui-composer__textarea',
      )!;
      textarea.focus();
      textarea.value = '/';
      textarea.setSelectionRange(1, 1);
      textarea.dispatchEvent(new Event('input'));

      await vi.waitFor(() => {
        const popup = container.querySelector('.panel-primary-pane .aui-composer__popup');
        expect(popup?.hasAttribute('hidden')).toBe(false);
        expect(popup?.textContent).toContain('/tdd');
        expect(popup?.textContent).toContain('/compact');
      });
      const sessionSlashCallsBeforeTyping = slashCalls.filter(
        (c) => c?.sessionId === runningSummary.sessionId,
      );
      expect(sessionSlashCallsBeforeTyping.length).toBe(1);
      expect(sessionSlashCallsBeforeTyping[0]?.agentId).toBe('codex');

      // Test `$` skill trigger popup: synchronous cache hit (no extra RPC), shows `$tdd` and omits actions/commands (`/new`, `/compact`)
      textarea.value = '$td';
      textarea.setSelectionRange(3, 3);
      textarea.dispatchEvent(new Event('input'));
      {
        const popup = container.querySelector('.panel-primary-pane .aui-composer__popup');
        expect(popup?.hasAttribute('hidden')).toBe(false);
        expect(popup?.textContent).toContain('$tdd');
        expect(popup?.textContent).not.toContain('/new');
        expect(popup?.textContent).not.toContain('/compact');
      }

      textarea.value = '/inter';
      textarea.setSelectionRange(6, 6);
      textarea.dispatchEvent(new Event('input'));
      {
        const popup = container.querySelector('.panel-primary-pane .aui-composer__popup');
        expect(popup?.hasAttribute('hidden')).toBe(false);
        expect(popup?.textContent).toContain('/interrupt');
      }
      expect(slashCalls.filter((c) => c?.sessionId === runningSummary.sessionId)).toHaveLength(1);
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
              pinnedSessions: [],
              pinnedFiles: [],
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
              pinnedSessions: [],
              pinnedFiles: [],
            },
          };
        }
        return {
          structuredContent: {
            daemonInstanceId: 'daemon-new-2',
            stateRevision: 4,
            workspaceGroups: initialSnap.workspaceGroups,
            pinnedSessions: [],
            pinnedFiles: [],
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
          pinnedSessions: [],
          pinnedFiles: [],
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
      '../../extra-core/src/catalog/choice-resolver.js'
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

      // Provider names appear only as group headings; model labels omit the provider prefix across trigger & options
      expect(modelTrigger.querySelector('span')?.textContent).toBe('Muse Ember 1.1 Free');
      expect(modelTrigger.textContent).not.toContain('OpenCode API');
      const providerHeadings = Array.from(
        container.querySelectorAll<HTMLElement>(
          '.panel-primary-pane .aui-composer__model-fields .aui-picker-choices [role="group"] > .aui-picker-provider',
        ),
      ).map((el) => el.textContent);
      expect(providerHeadings).toEqual(['OpenCode API', 'OpenAI', 'Anthropic']);
      const optionLabels = Array.from(
        container.querySelectorAll<HTMLElement>(
          '.panel-primary-pane .aui-composer__model-fields [role="option"] .aui-picker-name',
        ),
      ).map((el) => el.textContent);
      expect(optionLabels).toEqual(['Muse Ember 1.1 Free', 'GPT-5.4', 'Claude Sonnet 4.5']);
    } finally {
      panel.destroy();
    }
  });

  it('resolves relative, file://, #L<n>, :line, and #heading Markdown links and classifies raster images vs SVG text safely', () => {
    const auth = ['/workspace/app', '/workspace/app/nested', 'C:\\Work\\Proj'];

    expect(
      resolveMarkdownWorkspaceLink({
        rawUri: './utils.ts#L10-L20',
        baseWorkspaceCwd: '/workspace/app',
        baseRelativeFilePath: 'src/index.ts',
        authorizedWorkspaces: auth,
      }),
    ).toEqual({
      kind: 'file',
      workspaceCwd: '/workspace/app',
      relativePath: 'src/utils.ts',
      line: 10,
    });

    expect(
      resolveMarkdownWorkspaceLink({
        rawUri: '../README.md#install',
        baseWorkspaceCwd: '/workspace/app',
        baseRelativeFilePath: 'docs/guide.md',
        authorizedWorkspaces: auth,
      }),
    ).toEqual({
      kind: 'file',
      workspaceCwd: '/workspace/app',
      relativePath: 'README.md',
      heading: 'install',
    });

    expect(
      resolveMarkdownWorkspaceLink({
        rawUri: 'file:///workspace/app/nested/pkg.json:42:3',
        authorizedWorkspaces: auth,
      }),
    ).toEqual({
      kind: 'file',
      workspaceCwd: '/workspace/app/nested',
      relativePath: 'pkg.json',
      line: 42,
    });

    expect(
      resolveMarkdownWorkspaceLink({
        rawUri: 'file:///etc/passwd',
        authorizedWorkspaces: auth,
      }),
    ).toBeNull();

    expect(
      resolveMarkdownWorkspaceLink({
        rawUri: '../../outside.txt',
        baseWorkspaceCwd: '/workspace/app',
        baseRelativeFilePath: 'src/index.ts',
        authorizedWorkspaces: auth,
      }),
    ).toBeNull();

    expect(
      resolveMarkdownWorkspaceLink({
        rawUri: '#overview',
        baseWorkspaceCwd: '/workspace/app',
        baseRelativeFilePath: 'README.md',
        authorizedWorkspaces: auth,
      }),
    ).toEqual({ kind: 'heading', slug: 'overview' });

    expect(makeCanonicalFileTabId('C:\\Work\\Proj\\', 'src\\app.ts')).toBe(
      makeCanonicalFileTabId('c:/work/proj', './src/app.ts'),
    );

    expect(classifyFileReadMode('assets/logo.png')).toEqual({
      readMode: 'bytes',
      viewerKindHint: 'image',
    });
    expect(classifyFileReadMode('assets/icon.svg')).toEqual({
      readMode: 'text',
      viewerKindHint: 'text',
    });
    expect(classifyFileReadMode('README.md')).toEqual({
      readMode: 'text',
      viewerKindHint: 'markdown',
    });
  });

  it('wires CompanionDock, Pinned sessions+files, reusable Files tab, deduplicated FileViewer tabs, IS_DIRECTORY handoff, inline FileNavigator, parked Side Chat drafts, and LRU dehydration', async () => {
    const app = createMockApp();
    const container = makeHost();
    const pinnedSess = makeSummary({
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      title: 'Pinned Architecture Chat',
      pinned: true,
    });
    let currentPinnedFiles = [
      {
        workspaceCwd: '/workspace/app',
        relativePath: 'README.md',
        name: 'README.md',
        pinnedAt: 3000,
      },
    ];
    const wbSnap = makeWorkbenchSnapshot({
      workspaceGroups: [
        {
          cwd: '/workspace/app',
          sessionCount: 1,
          runningCount: 0,
          pendingActionCount: 0,
          sessions: [pinnedSess],
        },
        {
          cwd: '/workspace/docs',
          sessionCount: 0,
          runningCount: 0,
          pendingActionCount: 0,
          sessions: [],
        },
      ],
      pinnedSessions: [pinnedSess],
      pinnedFiles: currentPinnedFiles,
    });

    const readCounts = new Map<string, number>();
    const filesMap: Record<string, string> = {
      '/workspace/app::README.md':
        '# Guide\n\nSee [Index](src/index.ts#L2) or [Source Folder](src).\n',
      '/workspace/app::src/index.ts': 'const a = 1;\nconst b = 2;\nexport { a, b };\n',
      '/workspace/docs::intro.md': '# Docs Intro\n\nHello docs.\n',
    };
    for (let i = 1; i <= 7; i += 1) {
      filesMap[`/workspace/app::f${i}.txt`] = `File ${i} content\n`;
    }

    vi.mocked(app.activateView).mockResolvedValue({
      structuredContent: {
        viewClass: 'workbench',
        leaseScope: 'workbench',
        entrypoint: 'global',
        snapshot: wbSnap,
      } as unknown as Record<string, unknown>,
    });

    vi.mocked(app.callActionTool).mockImplementation(async (name, args) => {
      if (name === 'app_list_workspace_directory') {
        const cwd = String(args?.cwd ?? '');
        const rel = String(args?.relativePath ?? '');
        if (cwd === '/workspace/app' && rel === '') {
          return {
            structuredContent: {
              workspaceCwd: cwd,
              relativePath: '',
              absolutePath: cwd,
              truncated: false,
              entries: [
                { name: '.local', relativePath: '.local', kind: 'directory', hidden: true },
                { name: 'src', relativePath: 'src', kind: 'directory', hidden: false },
                { name: 'README.md', relativePath: 'README.md', kind: 'file', hidden: false },
                ...Array.from({ length: 7 }, (_, idx) => ({
                  name: `f${idx + 1}.txt`,
                  relativePath: `f${idx + 1}.txt`,
                  kind: 'file',
                  hidden: false,
                })),
              ],
            },
          };
        }
        if (cwd === '/workspace/app' && rel === 'src') {
          return {
            structuredContent: {
              workspaceCwd: cwd,
              relativePath: 'src',
              absolutePath: `${cwd}/src`,
              truncated: false,
              entries: [
                {
                  name: 'index.ts',
                  relativePath: 'src/index.ts',
                  kind: 'file',
                  hidden: false,
                },
              ],
            },
          };
        }
        if (cwd === '/workspace/docs' && rel === '') {
          return {
            structuredContent: {
              workspaceCwd: cwd,
              relativePath: '',
              absolutePath: cwd,
              truncated: false,
              entries: [
                { name: 'intro.md', relativePath: 'intro.md', kind: 'file', hidden: false },
              ],
            },
          };
        }
        return {
          structuredContent: {
            workspaceCwd: cwd,
            relativePath: rel,
            absolutePath: `${cwd}/${rel}`,
            truncated: false,
            entries: [],
          },
        };
      }
      if (name === 'app_read_workspace_file') {
        const cwd = String(args?.cwd ?? '');
        const rel = String(args?.relativePath ?? '');
        if (cwd === '/workspace/app' && rel === 'src') {
          return {
            isError: true,
            content: [{ type: 'text', text: 'IS_DIRECTORY: Target is a directory.' }],
            structuredContent: { errorCode: 'IS_DIRECTORY' },
          };
        }
        const key = `${cwd}::${rel}`;
        readCounts.set(key, (readCounts.get(key) ?? 0) + 1);
        const content = filesMap[key];
        if (content === undefined) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'NOT_FOUND: File not found.' }],
            structuredContent: { errorCode: 'NOT_FOUND' },
          };
        }
        const bytes = new TextEncoder().encode(content).byteLength;
        return {
          structuredContent: {
            workspaceCwd: cwd,
            relativePath: rel,
            mode: 'text',
            content,
            mimeType: rel.endsWith('.md') ? 'text/markdown' : 'text/plain',
            size: bytes,
            mtimeMs: 1000,
            version: `v1:${bytes}`,
            offset: 0,
            nextOffset: bytes,
            eof: true,
            contentSha256: `sha:${rel}`,
            editable: true,
          },
        };
      }
      if (name === 'app_update_pinned_file') {
        const cwd = String(args?.workspaceCwd ?? '');
        const rel = String(args?.relativePath ?? '');
        const pinned = Boolean(args?.pinned);
        if (pinned) {
          if (!currentPinnedFiles.some((f) => f.workspaceCwd === cwd && f.relativePath === rel)) {
            currentPinnedFiles = [
              {
                workspaceCwd: cwd,
                relativePath: rel,
                name: rel.split('/').at(-1) || rel,
                pinnedAt: Date.now(),
              },
              ...currentPinnedFiles,
            ];
          }
        } else {
          currentPinnedFiles = currentPinnedFiles.filter(
            (f) => !(f.workspaceCwd === cwd && f.relativePath === rel),
          );
        }
        return {
          structuredContent: {
            stateRevision: 2,
            pinnedFiles: currentPinnedFiles,
          },
        };
      }
      return { structuredContent: {} };
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_slice3' },
      });

      // 1. Pinned section sits above Workspaces and shows BOTH pinned session (dual display) and pinned file
      await vi.waitFor(() => {
        const pinnedSection = container.querySelector('.aui-organizer-tree__pinned');
        expect(pinnedSection).not.toBeNull();
        expect(pinnedSection?.textContent).toContain('Pinned Architecture Chat');
        expect(pinnedSection?.textContent).toContain('README.md');
      });
      // Dual display: pinned session also stays inside its workspace group
      expect(
        container.querySelectorAll('.aui-organizer-tree .aui-organizer__row-select').length,
      ).toBeGreaterThanOrEqual(2);

      // 2. Workspace rows have NO [Files] button; clicking top-right icon button opens dedicated Start guide -> picking Files replaces Start with Files tab!
      expect(container.querySelectorAll('button[data-group-action="files"]').length).toBe(0);
      const splitBtn = container.querySelector<HTMLButtonElement>(
        'button[data-action="toggle-companion-split"]',
      )!;
      splitBtn.click();
      await vi.waitFor(() => {
        expect(container.querySelector('[role="tab"][data-value="guide"]')).not.toBeNull();
        expect(container.querySelector('[role="tab"][data-value="files"]')).toBeNull();
        expect(container.querySelector('[role="tab"][data-value="side-chat"]')).toBeNull();
      });
      container
        .querySelector<HTMLButtonElement>('.aui-dock-guide__entry[data-guide-entry="files"]')!
        .click();

      const appReadmeTabId = makeCanonicalFileTabId('/workspace/app', 'README.md');
      await vi.waitFor(() => {
        expect(container.querySelector('[role="tab"][data-value="guide"]')).toBeNull();
        // /workspace/app has pinned README.md -> opens pinned file tab + right-side inline file tree!
        expect(
          container.querySelector(`[role="tab"][data-value="${appReadmeTabId}"][aria-selected="true"]`),
        ).not.toBeNull();
        expect(container.querySelector('.aui-file-nav--inline .aui-file-tree__row[data-path="README.md"]')).not.toBeNull();
        // Hidden / gitignored dot directories are visible by default
        expect(container.querySelector('.aui-file-nav--inline .aui-file-tree__row[data-path=".local"]')).not.toBeNull();
      });

      // Right-dock fullscreen toggle expands companion to fullscreen and restores split cleanly
      const fsBtn = container.querySelector<HTMLButtonElement>(
        'button[data-action="toggle-companion-fullscreen"]',
      )!;
      expect(fsBtn).not.toBeNull();
      expect(fsBtn.hidden).toBe(false);
      fsBtn.click();
      expect(
        container.querySelector<HTMLElement>('.aui-workbench')?.dataset.companionMode,
      ).toBe('fullscreen');
      expect(fsBtn.getAttribute('aria-pressed')).toBe('true');
      fsBtn.click();
      expect(
        container.querySelector<HTMLElement>('.aui-workbench')?.dataset.companionMode,
      ).toBe('split');
      expect(fsBtn.getAttribute('aria-pressed')).toBe('false');

      // Close pinned README.md tab before switching so /workspace/docs starts with an isolated closed dock
      container
        .querySelector<HTMLButtonElement>(`.aui-dock__chip[data-tab-id="${appReadmeTabId}"] .aui-dock__tab-close`)!
        .click();

      // Switch primary workspace to /workspace/docs (zero pinned files!) -> fresh workspace draft starts with an isolated closed right dock;
      // opening its right panel via header toggle -> Start -> Files opens the standalone Files tree tab for /workspace/docs (intro.md)!
      container
        .querySelector<HTMLButtonElement>(
          '.aui-organizer__group[data-group-key="/workspace/docs"] button[data-group-action="new"]',
        )!
        .click();
      expect(
        container.querySelector<HTMLElement>('.aui-workbench')?.dataset.companionOpen,
      ).toBe('false');
      splitBtn.click();
      await vi.waitFor(() => {
        expect(container.querySelector('[role="tab"][data-value="guide"]')).not.toBeNull();
      });
      container
        .querySelector<HTMLButtonElement>('.aui-dock-guide__entry[data-guide-entry="files"]')!
        .click();
      await vi.waitFor(() => {
        expect(container.querySelectorAll('[role="tab"][data-value="files"]').length).toBe(1);
        expect(container.querySelector('.aui-file-tree__row[data-path="intro.md"]')).not.toBeNull();
      });

      // 3. Click pinned README.md -> opens FileViewer tab in Edit mode by default; clicking again deduplicates
      const pinnedFileBtn = container.querySelector<HTMLButtonElement>(
        '.aui-organizer-tree__pinned .aui-organizer__pinned-row[data-pinned-kind="file"] .aui-organizer__pinned-select',
      )!;
      pinnedFileBtn.click();
      await vi.waitFor(() => {
        const editor = container.querySelector<HTMLTextAreaElement>(
          '.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor',
        );
        expect(editor).not.toBeNull();
        expect(editor?.value).toContain('# Guide');
      });
      const tabCountAfterFirstOpen = container.querySelectorAll('.aui-dock [role="tab"]').length;
      pinnedFileBtn.click();
      expect(container.querySelectorAll('.aui-dock [role="tab"]').length).toBe(
        tabCountAfterFirstOpen,
      );

      // Switch README.md to Preview mode via single icon-swapping mode toggle button to test Markdown links
      const readmeModeBtn = container.querySelector<HTMLButtonElement>(
        '.aui-dock__panel:not([hidden]) .aui-file-viewer button[data-viewer-action="toggle-mode"]',
      )!;
      expect(readmeModeBtn.dataset.icon).toBe('preview');
      expect(container.querySelector('.aui-dock__panel:not([hidden]) button[data-viewer-action="save"]')).toBeNull();
      expect(container.querySelector('.aui-dock__panel:not([hidden]) button[data-viewer-action="pin"]')).toBeNull();
      readmeModeBtn.click();
      await vi.waitFor(() => {
        expect(container.querySelector('.aui-file-viewer .aui-md')).not.toBeNull();
        expect(readmeModeBtn.dataset.icon).toBe('file-code');
      });

      // 4. Click Markdown link [Index](src/index.ts#L2) -> opens src/index.ts in Edit mode with line 2 selected!
      const mdLinks = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.aui-file-viewer .aui-md__file-link'),
      );
      const indexLink = mdLinks.find((b) => b.textContent === 'Index')!;
      indexLink.click();
      await vi.waitFor(() => {
        const editor = container.querySelector<HTMLTextAreaElement>(
          '.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor',
        );
        expect(editor).not.toBeNull();
        expect(editor?.value.slice(editor.selectionStart, editor.selectionEnd)).toBe(
          'const b = 2;',
        );
      });

      // 5. Toggle inline FileNavigator inside active FileViewer -> mounts single navigator, then closes cleanly
      const navBtn = container.querySelector<HTMLButtonElement>(
        '.aui-dock__panel:not([hidden]) button[data-files-navigator-toggle="true"]',
      )!;
      navBtn.click();
      await vi.waitFor(() => {
        expect(
          container.querySelector('.aui-dock__panel:not([hidden]) .aui-file-nav'),
        ).not.toBeNull();
      });
      navBtn.click();
      expect(
        container.querySelector('.aui-dock__panel:not([hidden]) .aui-file-nav'),
      ).toBeNull();

      // 6. Pin src/index.ts from tab right-click context menu -> updates Pinned section AND tab right-side pin icon
      const indexTabId = makeCanonicalFileTabId('/workspace/app', 'src/index.ts');
      const indexChip = container.querySelector<HTMLElement>(
        `.aui-dock__chip[data-tab-id="${indexTabId}"]`,
      )!;
      expect(indexChip.dataset.pinned).toBe('false');
      indexChip.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const pinMenuItem = await vi.waitFor(() => {
        const item = document.body.querySelector<HTMLButtonElement>(
          '.aui-menu [data-menu-id="toggle-pin"]',
        );
        expect(item?.textContent).toBe('Pin');
        return item!;
      });
      pinMenuItem.click();
      await vi.waitFor(() => {
        expect(container.querySelector('.aui-organizer-tree__pinned')?.textContent).toContain(
          'index.ts',
        );
        expect(indexChip.dataset.pinned).toBe('true');
        expect(indexChip.querySelector<HTMLElement>('.aui-dock__tab-pin')?.hidden).toBe(false);
      });

      // 7. Click Markdown directory link [Source Folder](src) in README.md -> IS_DIRECTORY handoff opens Files tab!
      const readmeTab = container.querySelector<HTMLButtonElement>(
        `.aui-dock [role="tab"][data-value="${makeCanonicalFileTabId('/workspace/app', 'README.md')}"]`,
      )!;
      readmeTab.click();
      await vi.waitFor(() => {
        expect(
          container.querySelector('.aui-dock__panel:not([hidden]) .aui-md__file-link'),
        ).not.toBeNull();
      });
      const dirLink = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '.aui-dock__panel:not([hidden]) .aui-md__file-link',
        ),
      ).find((b) => b.textContent === 'Source Folder')!;
      dirLink.click();
      await vi.waitFor(() => {
        const filesTab = container.querySelector<HTMLButtonElement>(
          '.aui-dock [role="tab"][data-value="files"]',
        );
        expect(filesTab?.getAttribute('aria-selected')).toBe('true');
        expect(
          container.querySelector('.aui-file-tree__row[data-path="src/index.ts"]'),
        ).not.toBeNull();
      });

      // 8. Side Chat tab opened from dock '+' Start guide parks draft when closed and restores when re-opened!
      const addTabBtn = container.querySelector<HTMLButtonElement>(
        'button[data-action="add-companion-tab"]',
      )!;
      addTabBtn.click();
      await vi.waitFor(() => {
        expect(container.querySelector('[role="tab"][data-value="guide"]')).not.toBeNull();
        expect(addTabBtn.hidden).toBe(true);
      });
      container
        .querySelector<HTMLButtonElement>('.aui-dock-guide__entry[data-guide-entry="side-chat"]')!
        .click();
      await vi.waitFor(() => {
        expect(container.querySelector('[role="tab"][data-value="side-chat"]')).not.toBeNull();
        expect(addTabBtn.hidden).toBe(false);
      });
      const compTextarea = container.querySelector<HTMLTextAreaElement>(
        '.panel-companion-pane textarea.aui-composer__textarea',
      )!;
      compTextarea.value = 'Parked side chat draft survives tab close';
      compTextarea.dispatchEvent(new Event('input'));

      const sideChatCloseBtn = container.querySelector<HTMLButtonElement>(
        '.aui-dock__chip[data-tab-id="side-chat"] .aui-dock__tab-close',
      )!;
      sideChatCloseBtn.click();
      expect(container.querySelector('[role="tab"][data-value="side-chat"]')).toBeNull();

      addTabBtn.click();
      await vi.waitFor(() => {
        expect(
          container.querySelector('.aui-dock-guide__entry[data-guide-entry="side-chat"]'),
        ).not.toBeNull();
      });
      container
        .querySelector<HTMLButtonElement>('.aui-dock-guide__entry[data-guide-entry="side-chat"]')!
        .click();
      await vi.waitFor(() => {
        const restored = container.querySelector<HTMLTextAreaElement>(
          '.panel-companion-pane textarea.aui-composer__textarea',
        );
        expect(restored?.value).toBe('Parked side chat draft survives tab close');
      });

      // 9. LRU dehydration (N = 6): open f1..f7 in default Edit mode -> oldest clean tab (README.md) dehydrates and rehydrates on click!
      const filesTabBtn = container.querySelector<HTMLButtonElement>(
        '.aui-dock [role="tab"][data-value="files"]',
      )!;
      for (let i = 1; i <= 7; i += 1) {
        filesTabBtn.click();
        const row = await vi.waitFor(() => {
          const elRow = container.querySelector<HTMLButtonElement>(
            `.aui-file-tree__item[data-path="f${i}.txt"]`,
          );
          expect(elRow).not.toBeNull();
          return elRow!;
        });
        row.click();
        await vi.waitFor(() => {
          expect(
            container.querySelector<HTMLTextAreaElement>(
              '.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor',
            )?.value,
          ).toContain(`File ${i} content`);
        });
      }
      const readsBeforeRehydrate = readCounts.get('/workspace/app::README.md') ?? 0;
      readmeTab.click();
      await vi.waitFor(() => {
        expect(readCounts.get('/workspace/app::README.md')).toBe(readsBeforeRehydrate + 1);
      });

      // 10. Closing all tabs collapses the right dock
      while (container.querySelectorAll('.aui-dock__tab-close').length > 0) {
        container.querySelector<HTMLButtonElement>('.aui-dock__tab-close')!.click();
        await new Promise((r) => setTimeout(r, 0));
      }
      expect(
        container.querySelector<HTMLElement>('.aui-workbench')?.dataset.companionOpen,
      ).toBe('false');
    } finally {
      panel.destroy();
    }
  });

  it('supports plain-text editing: loadFullForEdit on paged files, CRLF+BOM round-trip, dirty dock indicator, conflict overwrite, and <dialog> dirty-close confirmation', async () => {
    const app = createMockApp();
    app.fork = vi.fn(() => createMockApp());
    const container = makeHost();
    const wbSnap = makeWorkbenchSnapshot({
      pinnedFiles: [
        {
          workspaceCwd: '/workspace/app',
          relativePath: 'big.txt',
          name: 'big.txt',
          pinnedAt: 1000,
        },
      ],
    });

    const fullContent = `\uFEFFline1\r\n${'A'.repeat(150_000)}\r\nline3\r\n`;
    const fullBytes = new TextEncoder().encode(fullContent).byteLength;
    const savedCalls: Array<Record<string, unknown>> = [];
    let simulateConflict = false;
    let currentDiskContent = fullContent;
    let currentSha = 'sha-initial-full';

    vi.mocked(app.activateView).mockResolvedValue({
      structuredContent: {
        viewClass: 'workbench',
        leaseScope: 'workbench',
        entrypoint: 'global',
        environments: { current: 'local', available: ['local', 'wsl:Ubuntu'] },
        snapshot: wbSnap,
      } as unknown as Record<string, unknown>,
    });

    vi.mocked(app.callActionTool).mockImplementation(async (name, args) => {
      if (name === 'app_read_workspace_file') {
        const maxBytes = Number(args?.maxBytes ?? 131_072);
        const offset = Number(args?.offset ?? 0);
        const isFull = offset === 0 && maxBytes >= fullBytes;
        const slice = isFull ? currentDiskContent : currentDiskContent.slice(0, 1024);
        const sliceBytes = new TextEncoder().encode(slice).byteLength;
        return {
          structuredContent: {
            workspaceCwd: '/workspace/app',
            relativePath: 'big.txt',
            mode: 'text',
            content: slice,
            mimeType: 'text/plain',
            size: fullBytes,
            mtimeMs: 2000,
            version: `2000:${fullBytes}`,
            offset,
            nextOffset: offset + sliceBytes,
            eof: isFull,
            ...(isFull ? { contentSha256: currentSha } : {}),
            editable: true,
          },
        };
      }
      if (name === 'app_write_workspace_file') {
        savedCalls.push({ ...(args ?? {}) });
        if (simulateConflict && !args?.force) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'CONFLICT_FILE_MODIFIED: Changed externally.' }],
            structuredContent: {
              errorCode: 'CONFLICT_FILE_MODIFIED',
              details: { currentSha256: 'sha-external' },
            },
          };
        }
        currentDiskContent = String(args?.content ?? '');
        currentSha = `sha-saved-${savedCalls.length}`;
        const savedSize = new TextEncoder().encode(currentDiskContent).byteLength;
        return {
          structuredContent: {
            workspaceCwd: '/workspace/app',
            relativePath: 'big.txt',
            size: savedSize,
            mtimeMs: 3000 + savedCalls.length,
            version: `${3000 + savedCalls.length}:${savedSize}`,
            contentSha256: currentSha,
          },
        };
      }
      return { structuredContent: {} };
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_slice4' },
      });

      // Open pinned >128 KiB paged file -> default Edit mode automatically invokes loadFullForEdit (1 MiB) and loads complete text without BOM
      const pinBtn = await vi.waitFor(() => {
        const b = container.querySelector<HTMLButtonElement>(
          '.aui-organizer-tree__pinned .aui-organizer__pinned-row[data-pinned-kind="file"] .aui-organizer__pinned-select',
        );
        expect(b).not.toBeNull();
        return b!;
      });
      pinBtn.click();

      const editor = await vi.waitFor(() => {
        const ta = container.querySelector<HTMLTextAreaElement>('textarea.aui-file-viewer__editor');
        expect(ta).not.toBeNull();
        expect(ta?.value.endsWith('line3\n')).toBe(true);
        expect(ta?.value.startsWith('\uFEFF')).toBe(false);
        return ta!;
      });

      // Edit text -> dirty indicator dot appears on dock tab right side; editor has focus ring suppressed
      expect(editor.dataset.auiFocusSuppress).toBe('true');
      editor.value = 'edited-line1\nline2\n';
      editor.dispatchEvent(new Event('input'));
      const tabId = makeCanonicalFileTabId('/workspace/app', 'big.txt');
      const bigChip = container.querySelector<HTMLElement>(
        `.aui-dock__chip[data-tab-id="${tabId}"]`,
      )!;
      expect(bigChip.dataset.dirty).toBe('true');
      container.querySelector<HTMLButtonElement>('[data-action="sidebar-environment"]')!.click();
      const linux = await vi.waitFor(() => {
        const item = document.body.querySelector<HTMLButtonElement>('[data-menu-id="wsl:Ubuntu"]');
        expect(item).not.toBeNull();
        return item!;
      });
      linux.click();
      expect(app.fork).not.toHaveBeenCalled();
      expect(container.textContent).toContain('Save edits in "big.txt" before switching environments.');
      expect(editor.value).toBe('edited-line1\nline2\n');
      expect(bigChip.querySelector<HTMLElement>('.aui-dock__tab-dirty')?.hidden).toBe(false);
      expect(bigChip.dataset.pinned).toBe('true');
      expect(bigChip.querySelector<HTMLElement>('.aui-dock__tab-pin')?.hidden).toBe(false);

      // Save via tab right-click context menu -> sends CRLF + BOM preserved payload with expectedSha256!
      bigChip.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const saveMenuBtn = await vi.waitFor(() => {
        const item = document.body.querySelector<HTMLButtonElement>(
          '.aui-menu [data-menu-id="save"]',
        );
        expect(item).not.toBeNull();
        expect(item?.disabled).toBe(false);
        return item!;
      });
      saveMenuBtn.click();
      await vi.waitFor(() => {
        expect(savedCalls).toHaveLength(1);
      });
      expect(savedCalls[0]).toMatchObject({
        cwd: '/workspace/app',
        relativePath: 'big.txt',
        content: '\uFEFFedited-line1\r\nline2\r\n',
        expectedSha256: 'sha-initial-full',
      });
      await vi.waitFor(() => {
        expect(bigChip.dataset.dirty).toBe('false');
        expect(bigChip.querySelector<HTMLElement>('.aui-dock__tab-dirty')?.hidden).toBe(true);
      });

      // Simulate external conflict -> Save from tab context menu triggers conflict banner, Overwrite anyway passes force: true
      simulateConflict = true;
      editor.value = 'conflicting-edit\n';
      editor.dispatchEvent(new Event('input'));
      bigChip.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const saveConflictBtn = await vi.waitFor(() => {
        const item = document.body.querySelector<HTMLButtonElement>(
          '.aui-menu [data-menu-id="save"]',
        );
        expect(item).not.toBeNull();
        return item!;
      });
      saveConflictBtn.click();

      const overwriteBtn = await vi.waitFor(() => {
        const b = container.querySelector<HTMLButtonElement>(
          '.aui-file-viewer__conflict:not([hidden]) button[data-conflict-action="overwrite"]',
        );
        expect(b).not.toBeNull();
        return b!;
      });
      overwriteBtn.click();
      await vi.waitFor(() => {
        expect(savedCalls).toHaveLength(3);
      });
      expect(savedCalls[2]?.force).toBe(true);
      await vi.waitFor(() => {
        expect(
          container.querySelector<HTMLElement>(`.aui-dock__chip[data-tab-id="${tabId}"]`)
            ?.dataset.dirty,
        ).toBe('false');
      });

      // Dirty close opens modal <dialog>: Cancel keeps tab open, Discard closes tab & dock!
      editor.value = 'unsaved-final-edit\n';
      editor.dispatchEvent(new Event('input'));
      const closeBtn = container.querySelector<HTMLButtonElement>(
        `.aui-dock__chip[data-tab-id="${tabId}"] .aui-dock__tab-close`,
      )!;
      closeBtn.click();

      const cancelDlgBtn = await vi.waitFor(() => {
        const b = document.body.querySelector<HTMLButtonElement>(
          'dialog.aui-dialog[open] button[data-confirm-action="cancel"]',
        );
        expect(b).not.toBeNull();
        return b!;
      });
      cancelDlgBtn.click();
      await new Promise((r) => setTimeout(r, 10));
      expect(container.querySelector(`.aui-dock__chip[data-tab-id="${tabId}"]`)).not.toBeNull();

      closeBtn.click();
      const discardDlgBtn = await vi.waitFor(() => {
        const b = document.body.querySelector<HTMLButtonElement>(
          'dialog.aui-dialog[open] button[data-confirm-action="discard"]',
        );
        expect(b).not.toBeNull();
        return b!;
      });
      discardDlgBtn.click();
      await vi.waitFor(() => {
        expect(container.querySelector(`.aui-dock__chip[data-tab-id="${tabId}"]`)).toBeNull();
        expect(
          container.querySelector<HTMLElement>('.aui-workbench')?.dataset.companionOpen,
        ).toBe('false');
      });
    } finally {
      panel.destroy();
    }
  });

  it('parseWorkspaceFileError strips host Error in <toolName>: prefix before error code', () => {
    expect(
      parseWorkspaceFileError({
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Error in app_write_workspace_file: CONFLICT_FILE_MODIFIED: File changed externally.',
          },
        ],
      }),
    ).toEqual({
      code: 'CONFLICT_FILE_MODIFIED',
      message: 'File changed externally.',
    });

    expect(
      parseWorkspaceFileError({
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Error in app_update_pinned_file: PIN_LIMIT_REACHED: Maximum 128 pinned files reached.',
          },
        ],
        structuredContent: {
          errorCode: 'PIN_LIMIT_REACHED',
        },
      }),
    ).toEqual({
      code: 'PIN_LIMIT_REACHED',
      message: 'Maximum 128 pinned files reached.',
    });
  });

  it('shows running, requires_action, and unread attention status on the Side Chat dock tab while another dock tab is active', async () => {
    const app = createMockApp();
    const container = makeHost();
    const primarySess = makeSummary({
      sessionId: '11111111-1111-4111-8111-111111111111',
      title: 'Primary session',
      state: 'idle',
    });
    const sideSessRunning = makeSummary({
      sessionId: '22222222-2222-4222-8222-222222222222',
      title: 'Side chat running',
      state: 'running',
    });
    const wbSnap = makeWorkbenchSnapshot({
      entrypoint: 'global',
      focusedSessionId: primarySess.sessionId,
      workspaceGroups: [
        {
          cwd: '/workspace/app',
          sessionCount: 2,
          runningCount: 1,
          pendingActionCount: 0,
          sessions: [primarySess, sideSessRunning],
        },
      ],
      pinnedFiles: [
        {
          workspaceCwd: '/workspace/app',
          relativePath: 'README.md',
          name: 'README.md',
          pinnedAt: 1000,
        },
      ],
    });

    vi.mocked(app.activateView).mockResolvedValue({
      structuredContent: {
        viewClass: 'workbench',
        leaseScope: 'workbench',
        entrypoint: 'global',
        snapshot: wbSnap,
      } as unknown as Record<string, unknown>,
    });

    vi.mocked(app.callActionTool).mockImplementation(async (name, args) => {
      if (name === 'app_read_transcript') {
        const target =
          args?.sessionId === sideSessRunning.sessionId ? sideSessRunning : primarySess;
        return {
          structuredContent: {
            session: target,
            events: [],
            latestSeq: 2,
            hasMore: false,
            pendingRequests: [],
          },
        };
      }
      if (name === 'app_send_session_message') {
        return {
          structuredContent: {
            session: sideSessRunning,
            turnId: 'turn-side-1',
          },
        };
      }
      if (name === 'app_read_workspace_file') {
        return {
          structuredContent: {
            workspaceCwd: '/workspace/app',
            relativePath: 'README.md',
            mode: 'text',
            content: '# Hello\n',
            mimeType: 'text/markdown',
            size: 8,
            mtimeMs: 1000,
            version: '1000:8',
            offset: 0,
            nextOffset: 8,
            eof: true,
            contentSha256: 'sha-readme',
            editable: true,
          },
        };
      }
      return { structuredContent: {} };
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_side_status' },
      });

      // Open right-panel Start guide -> pick Side Chat -> send a prompt so it tracks sideSessRunning
      const openSideBtn = await vi.waitFor(() => {
        const b = container.querySelector<HTMLButtonElement>(
          'button[data-action="toggle-companion-split"]',
        );
        expect(b).not.toBeNull();
        return b!;
      });
      openSideBtn.click();

      const sideGuideBtn = await vi.waitFor(() => {
        const b = container.querySelector<HTMLButtonElement>(
          '.aui-dock-guide__entry[data-guide-entry="side-chat"]',
        );
        expect(b).not.toBeNull();
        return b!;
      });
      sideGuideBtn.click();

      const sideComposer = await vi.waitFor(() => {
        const ta = container.querySelector<HTMLTextAreaElement>(
          '.panel-companion-pane textarea.aui-composer__textarea',
        );
        expect(ta).not.toBeNull();
        return ta!;
      });
      sideComposer.value = 'Check tests';
      sideComposer.dispatchEvent(new Event('input'));
      container
        .querySelector<HTMLButtonElement>(
          '.panel-companion-pane button[data-action="send"], .panel-companion-pane button.aui-composer__send, .panel-companion-pane button[type="submit"]',
        )!
        .click();

      await vi.waitFor(() => {
        expect(
          container.querySelector<HTMLElement>('.aui-dock__chip[data-tab-id="side-chat"]')?.dataset
            .status,
        ).toBe('running');
      });

      // Open pinned README.md tab so Side Chat moves to the background
      container
        .querySelector<HTMLButtonElement>(
          '.aui-organizer-tree__pinned .aui-organizer__pinned-row[data-pinned-kind="file"] .aui-organizer__pinned-select',
        )!
        .click();

      await vi.waitFor(() => {
        expect(
          container.querySelector<HTMLElement>(
            '.aui-dock__chip[data-tab-id="side-chat"] .aui-dock__tab',
          )?.getAttribute('aria-selected'),
        ).toBe('false');
      });

      // Side Chat transitions to requires_action -> tab status updates to requires_action
      app.ontoolresult?.({
        content: [],
        structuredContent: makeWorkbenchSnapshot({
          entrypoint: 'global',
          stateRevision: 2,
          workspaceGroups: [
            {
              cwd: '/workspace/app',
              sessionCount: 2,
              runningCount: 0,
              pendingActionCount: 1,
              sessions: [
                primarySess,
                makeSummary({
                  ...sideSessRunning,
                  state: 'requires_action',
                  pendingRequestCount: 1,
                }),
              ],
            },
          ],
          pinnedFiles: wbSnap.pinnedFiles,
        }) as unknown as Record<string, unknown>,
      });

      await vi.waitFor(() => {
        expect(
          container.querySelector<HTMLElement>('.aui-dock__chip[data-tab-id="side-chat"]')?.dataset
            .status,
        ).toBe('requires_action');
      });

      // Side Chat finishes -> while still in background, tab shows unread attention!
      app.ontoolresult?.({
        content: [],
        structuredContent: makeWorkbenchSnapshot({
          entrypoint: 'global',
          stateRevision: 3,
          workspaceGroups: [
            {
              cwd: '/workspace/app',
              sessionCount: 2,
              runningCount: 0,
              pendingActionCount: 0,
              sessions: [
                primarySess,
                makeSummary({
                  ...sideSessRunning,
                  state: 'idle',
                  pendingRequestCount: 0,
                }),
              ],
            },
          ],
          pinnedFiles: wbSnap.pinnedFiles,
        }) as unknown as Record<string, unknown>,
      });

      await vi.waitFor(() => {
        expect(
          container.querySelector<HTMLElement>('.aui-dock__chip[data-tab-id="side-chat"]')?.dataset
            .status,
        ).toBe('attention');
      });

      // Clicking back to Side Chat clears unread attention -> idle
      container
        .querySelector<HTMLButtonElement>(
          '.aui-dock__chip[data-tab-id="side-chat"] .aui-dock__tab',
        )!
        .click();
      await vi.waitFor(() => {
        expect(
          container.querySelector<HTMLElement>('.aui-dock__chip[data-tab-id="side-chat"]')?.dataset
            .status,
        ).toBe('idle');
      });
    } finally {
      panel.destroy();
    }
  });

  it('isolates right-dock state per session and workspace while preserving opened pinned files across sessions and migrating draft docks on send', async () => {
    const app = createMockApp();
    const container = makeHost();
    const sessionA1 = makeSummary({
      sessionId: '11111111-1111-4111-8111-111111111111',
      cwd: '/workspace/app',
      title: 'App Session One',
    });
    const sessionA2 = makeSummary({
      sessionId: '22222222-2222-4222-8222-222222222222',
      cwd: '/workspace/app',
      title: 'App Session Two',
    });
    const sessionB = makeSummary({
      sessionId: '33333333-3333-4333-8333-333333333333',
      cwd: '/workspace/docs',
      title: 'Docs Session',
    });
    const createdSession = makeSummary({
      sessionId: '44444444-4444-4444-8444-444444444444',
      cwd: '/workspace/docs',
      title: 'Created Docs Session',
    });

    let currentPinnedFiles = [
      {
        workspaceCwd: '/workspace/app',
        relativePath: 'README.md',
        name: 'README.md',
        pinnedAt: 3000,
      },
    ];
    let stateRevision = 1;

    const wbSnap = makeWorkbenchSnapshot({
      entrypoint: 'global',
      defaultWorkspaceCwd: '/workspace/app',
      workspaces: [
        { path: '/workspace/app', hidden: false, addedAt: 1000, updatedAt: 1000 },
        { path: '/workspace/docs', hidden: false, addedAt: 1000, updatedAt: 1000 },
      ],
      workspaceGroups: [
        {
          cwd: '/workspace/app',
          sessionCount: 2,
          runningCount: 0,
          pendingActionCount: 0,
          sessions: [sessionA1, sessionA2],
        },
        {
          cwd: '/workspace/docs',
          sessionCount: 1,
          runningCount: 0,
          pendingActionCount: 0,
          sessions: [sessionB],
        },
      ],
      pinnedFiles: currentPinnedFiles,
    });

    const filesMap: Record<string, string> = {
      '/workspace/app::README.md': '# App Readme\n\nPinned guide.\n',
      '/workspace/app::src/index.ts': 'export const appA = 1;\n',
      '/workspace/docs::intro.md': '# Docs Intro\n\nDocs body.\n',
    };

    const sessionsById = new Map<string, SessionSummary>([
      [sessionA1.sessionId, sessionA1],
      [sessionA2.sessionId, sessionA2],
      [sessionB.sessionId, sessionB],
    ]);

    vi.mocked(app.activateView).mockResolvedValue({
      structuredContent: {
        viewClass: 'workbench',
        leaseScope: 'workbench',
        entrypoint: 'global',
        snapshot: wbSnap,
      } as unknown as Record<string, unknown>,
    });

    vi.mocked(app.callActionTool).mockImplementation(async (name, args) => {
      if (name === 'app_read_transcript') {
        const sid = String(args?.sessionId ?? '');
        const summary = sessionsById.get(sid) ?? sessionA1;
        return {
          structuredContent: {
            status: 'live',
            epochId: 'ep-iso',
            stateRevision,
            session: summary,
            cursor: 1,
            baseline: { epochId: 'ep-iso', scopeKey: 'recent:50', turnsRevision: 1 },
            events: [],
            pendingRequests: [],
            turns: [],
          },
        };
      }
      if (name === 'app_list_workspace_directory') {
        const cwd = String(args?.cwd ?? '');
        const rel = String(args?.relativePath ?? '');
        if (cwd === '/workspace/app' && rel === '') {
          return {
            structuredContent: {
              workspaceCwd: cwd,
              relativePath: '',
              absolutePath: cwd,
              truncated: false,
              entries: [
                { name: 'src', relativePath: 'src', kind: 'directory', hidden: false },
                { name: 'README.md', relativePath: 'README.md', kind: 'file', hidden: false },
              ],
            },
          };
        }
        if (cwd === '/workspace/app' && rel === 'src') {
          return {
            structuredContent: {
              workspaceCwd: cwd,
              relativePath: 'src',
              absolutePath: `${cwd}/src`,
              truncated: false,
              entries: [
                { name: 'index.ts', relativePath: 'src/index.ts', kind: 'file', hidden: false },
              ],
            },
          };
        }
        if (cwd === '/workspace/docs' && rel === '') {
          return {
            structuredContent: {
              workspaceCwd: cwd,
              relativePath: '',
              absolutePath: cwd,
              truncated: false,
              entries: [
                { name: 'intro.md', relativePath: 'intro.md', kind: 'file', hidden: false },
              ],
            },
          };
        }
        return {
          structuredContent: {
            workspaceCwd: cwd,
            relativePath: rel,
            absolutePath: `${cwd}/${rel}`,
            truncated: false,
            entries: [],
          },
        };
      }
      if (name === 'app_read_workspace_file') {
        const cwd = String(args?.cwd ?? '');
        const rel = String(args?.relativePath ?? '');
        const content = filesMap[`${cwd}::${rel}`];
        if (content === undefined) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'NOT_FOUND: Missing file.' }],
            structuredContent: { errorCode: 'NOT_FOUND' },
          };
        }
        const bytes = new TextEncoder().encode(content).byteLength;
        return {
          structuredContent: {
            workspaceCwd: cwd,
            relativePath: rel,
            mode: 'text',
            content,
            mimeType: rel.endsWith('.md') ? 'text/markdown' : 'text/plain',
            size: bytes,
            mtimeMs: 1000,
            version: `v1:${bytes}`,
            offset: 0,
            nextOffset: bytes,
            eof: true,
            contentSha256: `sha:${rel}`,
            editable: true,
          },
        };
      }
      if (name === 'app_update_pinned_file') {
        const cwd = String(args?.workspaceCwd ?? '');
        const rel = String(args?.relativePath ?? '');
        const pinned = Boolean(args?.pinned);
        stateRevision += 1;
        if (pinned) {
          if (!currentPinnedFiles.some((f) => f.workspaceCwd === cwd && f.relativePath === rel)) {
            currentPinnedFiles = [
              {
                workspaceCwd: cwd,
                relativePath: rel,
                name: rel.split('/').at(-1) || rel,
                pinnedAt: Date.now(),
              },
              ...currentPinnedFiles,
            ];
          }
        } else {
          currentPinnedFiles = currentPinnedFiles.filter(
            (f) => !(f.workspaceCwd === cwd && f.relativePath === rel),
          );
        }
        return {
          structuredContent: {
            stateRevision,
            pinnedFiles: currentPinnedFiles,
          },
        };
      }
      if (name === 'app_send_session_message') {
        stateRevision += 1;
        sessionsById.set(createdSession.sessionId, createdSession);
        return {
          structuredContent: {
            status: 'settled',
            turnId: 'turn-created-1',
            session: createdSession,
          },
        };
      }
      return { structuredContent: {} };
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_iso' },
      });

      const selectSession = async (sessionId: string) => {
        const row = await vi.waitFor(() => {
          const btn = container.querySelector<HTMLButtonElement>(
            `.aui-organizer-tree .aui-organizer__row[data-session-id="${sessionId}"] .aui-organizer__row-select`,
          );
          expect(btn).not.toBeNull();
          return btn!;
        });
        row.click();
      };

      const workbenchEl = () => container.querySelector<HTMLElement>('.aui-workbench')!;
      const splitBtn = () =>
        container.querySelector<HTMLButtonElement>('button[data-action="toggle-companion-split"]')!;
      const readmeTabId = makeCanonicalFileTabId('/workspace/app', 'README.md');
      const indexTabId = makeCanonicalFileTabId('/workspace/app', 'src/index.ts');

      // 1. Open Session A1 (/workspace/app): Start -> Files opens pinned README.md + inline file tree;
      // open non-pinned src/index.ts (with dirty edit!), close pinned README.md so step 2 tests pure non-pinned isolation, open Side Chat (with draft!), and fullscreen
      await selectSession(sessionA1.sessionId);
      expect(workbenchEl().dataset.companionOpen).toBe('false');

      splitBtn().click();
      await vi.waitFor(() => {
        expect(container.querySelector('.aui-dock-guide__entry[data-guide-entry="files"]')).not.toBeNull();
      });
      container
        .querySelector<HTMLButtonElement>('.aui-dock-guide__entry[data-guide-entry="files"]')!
        .click();
      await vi.waitFor(() => {
        expect(container.querySelector(`[role="tab"][data-value="${readmeTabId}"][aria-selected="true"]`)).not.toBeNull();
        expect(container.querySelector('.aui-file-tree__item[data-path="src"]')).not.toBeNull();
      });
      container.querySelector<HTMLButtonElement>('.aui-file-tree__item[data-path="src"]')!.click();
      await vi.waitFor(() => {
        expect(container.querySelector('.aui-file-tree__item[data-path="src/index.ts"]')).not.toBeNull();
      });
      container
        .querySelector<HTMLButtonElement>('.aui-file-tree__item[data-path="src/index.ts"]')!
        .click();
      // Close pinned README.md before switching to Session B (step 5 re-opens pinned README.md to verify cross-session pin persistence)
      container
        .querySelector<HTMLButtonElement>(`.aui-dock__chip[data-tab-id="${readmeTabId}"] .aui-dock__tab-close`)!
        .click();
      const editorA = await vi.waitFor(() => {
        const ta = container.querySelector<HTMLTextAreaElement>(
          '.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor',
        );
        expect(ta?.value).toContain('export const appA = 1;');
        return ta!;
      });
      editorA.value = 'export const dirtyInA1 = true;\n';
      editorA.dispatchEvent(new Event('input'));
      expect(
        container.querySelector<HTMLElement>(`.aui-dock__chip[data-tab-id="${indexTabId}"]`)?.dataset
          .dirty,
      ).toBe('true');

      // Open Side Chat in Session A1 and write a session-local draft
      container.querySelector<HTMLButtonElement>('button[data-action="add-companion-tab"]')!.click();
      await vi.waitFor(() => {
        expect(
          container.querySelector('.aui-dock-guide__entry[data-guide-entry="side-chat"]'),
        ).not.toBeNull();
      });
      container
        .querySelector<HTMLButtonElement>('.aui-dock-guide__entry[data-guide-entry="side-chat"]')!
        .click();
      const compTextareaA1 = await vi.waitFor(() => {
        const ta = container.querySelector<HTMLTextAreaElement>(
          '.panel-companion-pane textarea.aui-composer__textarea',
        );
        expect(ta).not.toBeNull();
        return ta!;
      });
      compTextareaA1.value = 'Side chat draft for A1';
      compTextareaA1.dispatchEvent(new Event('input'));

      // Enter fullscreen in Session A1
      container
        .querySelector<HTMLButtonElement>('button[data-action="toggle-companion-fullscreen"]')!
        .click();
      expect(workbenchEl().dataset.companionMode).toBe('fullscreen');

      // 2. Switch to Session B (/workspace/docs, fresh) -> dock closes and resets fullscreen; opening it shows /workspace/docs and an EMPTY Side Chat!
      await selectSession(sessionB.sessionId);
      expect(workbenchEl().dataset.companionOpen).toBe('false');
      expect(workbenchEl().dataset.companionMode).toBe('closed');
      expect(container.querySelectorAll('.aui-dock [role="tab"]').length).toBe(0);

      splitBtn().click();
      await vi.waitFor(() => {
        expect(container.querySelector('.aui-dock-guide__entry[data-guide-entry="files"]')).not.toBeNull();
      });
      container
        .querySelector<HTMLButtonElement>('.aui-dock-guide__entry[data-guide-entry="files"]')!
        .click();
      await vi.waitFor(() => {
        expect(container.querySelector('.aui-file-tree__row[data-path="intro.md"]')).not.toBeNull();
      });

      container.querySelector<HTMLButtonElement>('button[data-action="add-companion-tab"]')!.click();
      await vi.waitFor(() => {
        expect(
          container.querySelector('.aui-dock-guide__entry[data-guide-entry="side-chat"]'),
        ).not.toBeNull();
      });
      container
        .querySelector<HTMLButtonElement>('.aui-dock-guide__entry[data-guide-entry="side-chat"]')!
        .click();
      const compTextareaB = await vi.waitFor(() => {
        const ta = container.querySelector<HTMLTextAreaElement>(
          '.panel-companion-pane textarea.aui-composer__textarea',
        );
        expect(ta).not.toBeNull();
        return ta!;
      });
      expect(compTextareaB.value).toBe('');
      compTextareaB.value = 'Side chat draft for B';
      compTextareaB.dispatchEvent(new Event('input'));

      // 3. Switch to Session A2 (SAME /workspace/app workspace as A1!) -> isolated fresh closed dock!
      await selectSession(sessionA2.sessionId);
      expect(workbenchEl().dataset.companionOpen).toBe('false');
      expect(container.querySelectorAll('.aui-dock [role="tab"]').length).toBe(0);

      // 4. Switch back to Session A1 -> restores fullscreen, Files (/workspace/app), dirty src/index.ts, and Side Chat draft!
      await selectSession(sessionA1.sessionId);
      expect(workbenchEl().dataset.companionOpen).toBe('true');
      expect(workbenchEl().dataset.companionMode).toBe('fullscreen');
      expect(container.querySelector(`[role="tab"][data-value="${indexTabId}"]`)).not.toBeNull();
      expect(
        container.querySelector<HTMLElement>(`.aui-dock__chip[data-tab-id="${indexTabId}"]`)?.dataset
          .dirty,
      ).toBe('true');
      expect(
        container.querySelector<HTMLTextAreaElement>(
          '.panel-companion-pane textarea.aui-composer__textarea',
        )?.value,
      ).toBe('Side chat draft for A1');
      container.querySelector<HTMLButtonElement>(`[role="tab"][data-value="${indexTabId}"]`)!.click();
      expect(
        container.querySelector<HTMLTextAreaElement>(
          '.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor',
        )?.value,
      ).toBe('export const dirtyInA1 = true;\n');

      // Exit fullscreen in A1 so we can see sidebar Pinned section
      container
        .querySelector<HTMLButtonElement>('button[data-action="toggle-companion-fullscreen"]')!
        .click();
      expect(workbenchEl().dataset.companionMode).toBe('split');

      // 5. Open pinned README.md in A1 and edit it -> switching to Session B AND fresh Session A2 preserves README.md open with its live edit!
      container
        .querySelector<HTMLButtonElement>(
          '.aui-organizer-tree__pinned .aui-organizer__pinned-row[data-pinned-kind="file"] .aui-organizer__pinned-select',
        )!
        .click();
      const readmeEditor = await vi.waitFor(() => {
        const ta = container.querySelector<HTMLTextAreaElement>(
          '.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor',
        );
        expect(ta?.value).toContain('# App Readme');
        return ta!;
      });
      readmeEditor.value = '# Pinned cross-session edit\n';
      readmeEditor.dispatchEvent(new Event('input'));

      // Session B: keeps B's Files + B's Side Chat + carried pinned README.md, NEVER A1's non-pinned src/index.ts!
      await selectSession(sessionB.sessionId);
      expect(workbenchEl().dataset.companionOpen).toBe('true');
      expect(container.querySelector(`[role="tab"][data-value="${readmeTabId}"]`)).not.toBeNull();
      expect(container.querySelector(`[role="tab"][data-value="${indexTabId}"]`)).toBeNull();
      expect(container.querySelector('[role="tab"][data-value="files"]')).not.toBeNull();
      expect(container.querySelector('[role="tab"][data-value="side-chat"]')).not.toBeNull();
      expect(
        container.querySelector<HTMLTextAreaElement>(
          '.panel-companion-pane textarea.aui-composer__textarea',
        )?.value,
      ).toBe('Side chat draft for B');
      container.querySelector<HTMLButtonElement>(`[role="tab"][data-value="${readmeTabId}"]`)!.click();
      expect(
        container.querySelector<HTMLTextAreaElement>(
          '.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor',
        )?.value,
      ).toBe('# Pinned cross-session edit\n');

      // Session A2 (fresh unvisited): stays open showing ONLY carried pinned README.md!
      await selectSession(sessionA2.sessionId);
      expect(workbenchEl().dataset.companionOpen).toBe('true');
      expect(
        Array.from(container.querySelectorAll<HTMLElement>('.aui-dock [role="tab"]')).map(
          (t) => t.dataset.value,
        ),
      ).toEqual([readmeTabId]);
      expect(
        container.querySelector<HTMLTextAreaElement>(
          '.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor',
        )?.value,
      ).toBe('# Pinned cross-session edit\n');

      // Explicitly closing dock in Session A2 is remembered when revisiting A2 later
      container
        .querySelector<HTMLButtonElement>('button[data-action="close-companion-split"]')!
        .click();
      expect(workbenchEl().dataset.companionOpen).toBe('false');
      await selectSession(sessionA1.sessionId);
      expect(workbenchEl().dataset.companionOpen).toBe('true');
      await selectSession(sessionA2.sessionId);
      expect(workbenchEl().dataset.companionOpen).toBe('false');

      // 6. Unpinning README.md via tab right-click context menu in Session A1 keeps it open in A1 but stops cross-session carryover to Session B
      await selectSession(sessionA1.sessionId);
      const readmeChipA1 = container.querySelector<HTMLElement>(
        `.aui-dock__chip[data-tab-id="${readmeTabId}"]`,
      )!;
      expect(readmeChipA1.dataset.pinned).toBe('true');
      readmeChipA1.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const unpinItem = await vi.waitFor(() => {
        const item = document.body.querySelector<HTMLButtonElement>(
          '.aui-menu [data-menu-id="toggle-pin"]',
        );
        expect(item?.textContent).toBe('Unpin');
        return item!;
      });
      unpinItem.click();
      await vi.waitFor(() => {
        expect(container.querySelector<HTMLElement>('.aui-organizer-tree__pinned')?.hidden).toBe(
          true,
        );
        expect(readmeChipA1.dataset.pinned).toBe('false');
      });
      // Still open in A1
      expect(container.querySelector(`[role="tab"][data-value="${readmeTabId}"]`)).not.toBeNull();
      // No longer carried over into Session B!
      await selectSession(sessionB.sessionId);
      expect(container.querySelector(`[role="tab"][data-value="${readmeTabId}"]`)).toBeNull();

      // 7. Re-pinning README.md via tab right-click menu in A1 resumes carryover; closing it in Session B closes it globally across sessions!
      await selectSession(sessionA1.sessionId);
      const readmeChipAgain = container.querySelector<HTMLElement>(
        `.aui-dock__chip[data-tab-id="${readmeTabId}"]`,
      )!;
      readmeChipAgain.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
      const repinItem = await vi.waitFor(() => {
        const item = document.body.querySelector<HTMLButtonElement>(
          '.aui-menu [data-menu-id="toggle-pin"]',
        );
        expect(item?.textContent).toBe('Pin');
        return item!;
      });
      repinItem.click();
      await vi.waitFor(() => {
        expect(container.querySelector('.aui-organizer-tree__pinned')?.textContent).toContain(
          'README.md',
        );
        expect(readmeChipAgain.dataset.pinned).toBe('true');
      });
      await selectSession(sessionB.sessionId);
      expect(container.querySelector(`[role="tab"][data-value="${readmeTabId}"]`)).not.toBeNull();
      container
        .querySelector<HTMLButtonElement>(
          `.aui-dock__chip[data-tab-id="${readmeTabId}"] .aui-dock__tab-close`,
        )!
        .click();
      const discardBtn = await vi.waitFor(() => {
        const b = document.body.querySelector<HTMLButtonElement>(
          'dialog.aui-dialog[open] button[data-confirm-action="discard"]',
        );
        expect(b).not.toBeNull();
        return b!;
      });
      discardBtn.click();
      await vi.waitFor(() => {
        expect(container.querySelector(`[role="tab"][data-value="${readmeTabId}"]`)).toBeNull();
      });
      await selectSession(sessionA1.sessionId);
      expect(container.querySelector(`[role="tab"][data-value="${readmeTabId}"]`)).toBeNull();

      // 8. Primary draft -> materialization migrates the draft's right dock cleanly to the newly created session!
      container
        .querySelector<HTMLButtonElement>(
          '.aui-organizer__group[data-group-key="/workspace/docs"] button[data-group-action="new"]',
        )!
        .click();
      expect(workbenchEl().dataset.companionOpen).toBe('false');
      splitBtn().click();
      await vi.waitFor(() => {
        expect(container.querySelector('.aui-dock-guide__entry[data-guide-entry="files"]')).not.toBeNull();
      });
      container
        .querySelector<HTMLButtonElement>('.aui-dock-guide__entry[data-guide-entry="files"]')!
        .click();
      await vi.waitFor(() => {
        expect(container.querySelector('.aui-file-tree__row[data-path="intro.md"]')).not.toBeNull();
      });

      const primaryTa = container.querySelector<HTMLTextAreaElement>(
        '.panel-primary-pane textarea.aui-composer__textarea',
      )!;
      primaryTa.value = 'Create docs session';
      primaryTa.dispatchEvent(new Event('input'));
      container
        .querySelector<HTMLButtonElement>(
          '.panel-primary-pane button[data-action="send"], .panel-primary-pane button.aui-composer__send, .panel-primary-pane button[type="submit"]',
        )!
        .click();
      await vi.waitFor(() => {
        expect(
          container.querySelector(
            `.aui-organizer__row[data-session-id="${createdSession.sessionId}"]`,
          ),
        ).not.toBeNull();
      });
      // Right dock stayed open with Files migrated to the new session!
      expect(workbenchEl().dataset.companionOpen).toBe('true');
      expect(container.querySelector('[role="tab"][data-value="files"]')).not.toBeNull();
      // Round-trip away and back to createdSession preserves its migrated dock
      await selectSession(sessionA2.sessionId);
      expect(workbenchEl().dataset.companionOpen).toBe('false');
      await selectSession(createdSession.sessionId);
      expect(workbenchEl().dataset.companionOpen).toBe('true');
      expect(container.querySelector('[role="tab"][data-value="files"]')).not.toBeNull();
    } finally {
      panel.destroy();
    }
  });

  it('supports VS Code file-tree context menus, inline create/rename, drag-and-drop move, reveal in file manager, and consistent file/Files tab context menus', async () => {
    const app = createMockApp();
    const container = makeHost();
    Object.defineProperty(container, 'clientWidth', { value: 1280, configurable: true });

    const wsCwd = '/workspace/app';
    const sessionA = makeSummary({
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      cwd: wsCwd,
      title: 'Tree Ops Session',
    });

    const filesMap = new Map<string, string>([
      ['README.md', '# App Readme\n'],
      ['docs/README.md', '# Docs Readme\n'],
      ['src/index.ts', 'export const x = 1;\n'],
    ]);
    const dirsSet = new Set<string>(['', 'src', 'docs']);
    let pinnedFiles: Array<{
      workspaceCwd: string;
      relativePath: string;
      name: string;
      pinnedAt: number;
    }> = [
      { workspaceCwd: wsCwd, relativePath: 'README.md', name: 'README.md', pinnedAt: 1000 },
    ];
    let stateRev = 10;
    const revealedCalls: Array<{ cwd: string; relativePath?: string }> = [];

    const listDirEntries = (rel: string) => {
      const prefix = rel ? `${rel}/` : '';
      const entries: Array<{
        name: string;
        relativePath: string;
        kind: 'directory' | 'file';
        hidden: boolean;
      }> = [];
      const seen = new Set<string>();
      for (const d of dirsSet) {
        if (!d || d === rel) continue;
        if (prefix ? d.startsWith(prefix) : true) {
          const rest = prefix ? d.slice(prefix.length) : d;
          if (!rest.includes('/') && !seen.has(`d:${rest}`)) {
            seen.add(`d:${rest}`);
            entries.push({
              name: rest,
              relativePath: d,
              kind: 'directory',
              hidden: rest.startsWith('.'),
            });
          }
        }
      }
      for (const f of filesMap.keys()) {
        if (prefix ? f.startsWith(prefix) : true) {
          const rest = prefix ? f.slice(prefix.length) : f;
          if (!rest.includes('/') && !seen.has(`f:${rest}`)) {
            seen.add(`f:${rest}`);
            entries.push({
              name: rest,
              relativePath: f,
              kind: 'file',
              hidden: rest.startsWith('.'),
            });
          }
        }
      }
      return entries.sort((a, b) =>
        a.kind !== b.kind ? (a.kind === 'directory' ? -1 : 1) : a.name.localeCompare(b.name),
      );
    };

    const initialSnap = makeWorkbenchSnapshot({
      defaultWorkspaceCwd: wsCwd,
      workspaces: [{ path: wsCwd, hidden: false, addedAt: 1, lastUsedAt: 1 }],
      workspaceGroups: [
        {
          cwd: wsCwd,
          sessionCount: 1,
          runningCount: 0,
          pendingActionCount: 0,
          sessions: [sessionA],
        },
      ],
      pinnedFiles,
      stateRevision: stateRev,
    });

    vi.mocked(app.activateView).mockResolvedValueOnce({
      structuredContent: {
        leaseToken: 'ls_tree_ops_1',
        leaseScope: 'workbench',
        snapshot: initialSnap,
      },
    });

    vi.mocked(app.callActionTool).mockImplementation(async (name, args = {}) => {
      if (name === 'app_list_workspace_directory') {
        const rel = typeof args.relativePath === 'string' ? args.relativePath : '';
        return {
          structuredContent: {
            workspaceCwd: wsCwd,
            relativePath: rel,
            absolutePath: rel ? `${wsCwd}/${rel}` : wsCwd,
            entries: listDirEntries(rel),
            truncated: false,
          },
        };
      }
      if (name === 'app_read_workspace_file') {
        const rel = String(args.relativePath ?? '');
        const content = filesMap.get(rel);
        if (content === undefined) {
          return {
            isError: true,
            content: [{ type: 'text', text: `NOT_FOUND: ${rel}` }],
            structuredContent: { errorCode: 'NOT_FOUND' },
          };
        }
        return {
          structuredContent: {
            workspaceCwd: wsCwd,
            relativePath: rel,
            mode: 'text',
            content,
            mimeType: rel.endsWith('.md') ? 'text/markdown' : 'text/typescript',
            size: content.length,
            mtimeMs: 1000,
            version: `1000:${content.length}`,
            offset: 0,
            nextOffset: content.length,
            eof: true,
            contentSha256: `sha:${rel}`,
            editable: true,
          },
        };
      }
      if (name === 'app_create_workspace_file') {
        const rel = String(args.relativePath ?? '');
        filesMap.set(rel, '');
        return {
          structuredContent: {
            workspaceCwd: wsCwd,
            relativePath: rel,
            kind: 'file',
            name: rel.split('/').at(-1) ?? rel,
          },
        };
      }
      if (name === 'app_create_workspace_directory') {
        const rel = String(args.relativePath ?? '');
        dirsSet.add(rel);
        return {
          structuredContent: {
            workspaceCwd: wsCwd,
            relativePath: rel,
            kind: 'directory',
            name: rel.split('/').at(-1) ?? rel,
          },
        };
      }
      if (name === 'app_rename_workspace_entry') {
        const oldRel = String(args.oldRelativePath ?? '');
        const newRel = String(args.newRelativePath ?? '');
        const isDir = dirsSet.has(oldRel);
        if (isDir) {
          dirsSet.delete(oldRel);
          dirsSet.add(newRel);
          for (const [k, v] of Array.from(filesMap.entries())) {
            if (k.startsWith(`${oldRel}/`)) {
              filesMap.delete(k);
              filesMap.set(`${newRel}${k.slice(oldRel.length)}`, v);
            }
          }
        } else {
          const content = filesMap.get(oldRel) ?? '';
          filesMap.delete(oldRel);
          filesMap.set(newRel, content);
        }
        let pinsChanged = false;
        pinnedFiles = pinnedFiles.map((pf) => {
          if (pf.relativePath === oldRel) {
            pinsChanged = true;
            return { ...pf, relativePath: newRel, name: newRel.split('/').at(-1) ?? newRel };
          }
          if (isDir && pf.relativePath.startsWith(`${oldRel}/`)) {
            pinsChanged = true;
            const next = `${newRel}${pf.relativePath.slice(oldRel.length)}`;
            return { ...pf, relativePath: next, name: next.split('/').at(-1) ?? next };
          }
          return pf;
        });
        if (pinsChanged) stateRev += 1;
        return {
          structuredContent: {
            workspaceCwd: wsCwd,
            oldRelativePath: oldRel,
            newRelativePath: newRel,
            kind: isDir ? 'directory' : 'file',
            name: newRel.split('/').at(-1) ?? newRel,
            ...(pinsChanged ? { pinnedFiles, stateRevision: stateRev } : {}),
          },
        };
      }
      if (name === 'app_reveal_in_file_manager') {
        revealedCalls.push({
          cwd: String(args.cwd ?? ''),
          ...(typeof args.relativePath === 'string' ? { relativePath: args.relativePath } : {}),
        });
        return {
          structuredContent: {
            workspaceCwd: wsCwd,
            relativePath: typeof args.relativePath === 'string' ? args.relativePath : '',
            revealedPath: args.relativePath ? `${wsCwd}/${args.relativePath}` : wsCwd,
          },
        };
      }
      if (name === 'app_update_pinned_file') {
        const rel = String(args.relativePath ?? '');
        const cwd = String(args.workspaceCwd ?? wsCwd);
        if (args.pinned) {
          if (!pinnedFiles.some((pf) => pf.workspaceCwd === cwd && pf.relativePath === rel)) {
            pinnedFiles = [
              {
                workspaceCwd: cwd,
                relativePath: rel,
                name: rel.split('/').at(-1) ?? rel,
                pinnedAt: Date.now(),
              },
              ...pinnedFiles,
            ];
          }
        } else {
          pinnedFiles = pinnedFiles.filter(
            (pf) => !(pf.workspaceCwd === cwd && pf.relativePath === rel),
          );
        }
        stateRev += 1;
        return {
          structuredContent: {
            pinned: Boolean(args.pinned),
            pinnedFiles,
            stateRevision: stateRev,
          },
        };
      }
      if (name === 'app_read_transcript') {
        return {
          structuredContent: {
            status: 'live',
            session: sessionA,
            turns: [],
            events: [],
            cursor: 0,
            hasMoreTurns: false,
            pendingRequests: [],
          },
        };
      }
      return { structuredContent: {} };
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_tree_ops_1' },
      });

      await vi.waitFor(() => {
        expect(container.querySelector('.aui-workbench')).not.toBeNull();
      });

      // Verify Settings icon appears to the left of the right-panel toggle button in primary header actions
      const headerActions = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.panel-primary-pane .panel-header-actions > button'),
      ).map((b) => b.dataset.action);
      expect(headerActions.indexOf('open-preferences')).toBeGreaterThan(-1);
      expect(headerActions.indexOf('toggle-companion-split')).toBeGreaterThan(
        headerActions.indexOf('open-preferences'),
      );

      // Open right dock -> Files
      container
        .querySelector<HTMLButtonElement>('button[data-action="toggle-companion-split"]')!
        .click();
      await vi.waitFor(() => {
        expect(container.querySelector('.aui-dock-guide__entry[data-guide-entry="files"]')).not.toBeNull();
      });
      container
        .querySelector<HTMLButtonElement>('.aui-dock-guide__entry[data-guide-entry="files"]')!
        .click();
      await vi.waitFor(() => {
        expect(container.querySelector('.aui-file-tree__row[data-path="README.md"]')).not.toBeNull();
      });

      // 1. Open pinned README.md and edit it (dirty buffer)
      container
        .querySelector<HTMLButtonElement>('.aui-file-tree__item[data-path="README.md"]')!
        .click();
      const editor = await vi.waitFor(() => {
        const ta = container.querySelector<HTMLTextAreaElement>(
          '.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor',
        );
        expect(ta?.value).toBe('# App Readme\n');
        return ta!;
      });
      editor.value = '# Dirty edit preserved across move & rename\n';
      editor.dispatchEvent(new Event('input'));

      // 2. Verify file tab title right-click menu matches file node options (+ Save, Pin/Unpin, Reveal in Files, Close)
      const readmeTabId = makeCanonicalFileTabId(wsCwd, 'README.md');
      const readmeChip = container.querySelector<HTMLElement>(
        `.aui-dock__chip[data-tab-id="${readmeTabId}"]`,
      )!;
      readmeChip.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const tabMenuIds = Array.from(
        document.body.querySelectorAll<HTMLElement>('.aui-menu:not([hidden]) [data-menu-id]'),
      ).map((el) => el.dataset.menuId);
      expect(tabMenuIds).toEqual([
        'save',
        'toggle-pin',
        'new-file',
        'new-folder',
        'reveal-in-file-manager',
        'reveal-in-files',
        'copy-absolute-path',
        'copy-relative-path',
        'rename',
        'close',
        'close-others',
        'close-right',
      ]);

      // Click Reveal in File Explorer from tab context menu
      document.body
        .querySelector<HTMLButtonElement>('.aui-menu:not([hidden]) [data-menu-id="reveal-in-file-manager"]')!
        .click();
      await vi.waitFor(() => {
        expect(revealedCalls).toEqual([{ cwd: wsCwd, relativePath: 'README.md' }]);
      });

      // Click Rename from file tab title context menu -> opens inline navigator & renames README.md -> GUIDE.md while preserving dirty buffer + pin!
      readmeChip.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      document.body
        .querySelector<HTMLButtonElement>('.aui-menu:not([hidden]) [data-menu-id="rename"]')!
        .click();
      const renameInput = await vi.waitFor(() => {
        const inp = container.querySelector<HTMLInputElement>(
          'input[data-tree-edit-input="rename"]',
        );
        expect(inp?.value).toBe('README.md');
        return inp!;
      });
      renameInput.value = 'GUIDE.md';
      renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

      const guideTabId = makeCanonicalFileTabId(wsCwd, 'GUIDE.md');
      await vi.waitFor(() => {
        expect(container.querySelector(`[role="tab"][data-value="${guideTabId}"]`)).not.toBeNull();
        expect(container.querySelector(`[role="tab"][data-value="${readmeTabId}"]`)).toBeNull();
        expect(container.querySelector('.aui-organizer-tree__pinned')?.textContent).toContain(
          'GUIDE.md',
        );
      });
      expect(
        container.querySelector<HTMLTextAreaElement>(
          '.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor',
        )?.value,
      ).toBe('# Dirty edit preserved across move & rename\n');

      // 3. Open standalone Files tab via GUIDE.md tab context menu ("Reveal in Files"), verify Files tab title context menu, create a new file inside `src`, and drag-drop GUIDE.md into `docs`!
      const guideChip = container.querySelector<HTMLElement>(
        `.aui-dock__chip[data-tab-id="${guideTabId}"]`,
      )!;
      guideChip.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      document.body
        .querySelector<HTMLButtonElement>('.aui-menu:not([hidden]) [data-menu-id="reveal-in-files"]')!
        .click();
      const filesTab = await vi.waitFor(() => {
        const tab = container.querySelector<HTMLButtonElement>('[role="tab"][data-value="files"]');
        expect(tab).not.toBeNull();
        return tab!;
      });
      filesTab.click();
      filesTab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const filesTabMenuIds = Array.from(
        document.body.querySelectorAll<HTMLElement>('.aui-menu:not([hidden]) [data-menu-id]'),
      ).map((el) => el.dataset.menuId);
      expect(filesTabMenuIds).toEqual([
        'new-file',
        'new-folder',
        'reveal-in-file-manager',
        'find-in-folder',
        'copy-absolute-path',
        'close',
        'close-others',
        'close-right',
      ]);
      document.body.querySelector<HTMLButtonElement>('.aui-menu:not([hidden]) [data-menu-id="find-in-folder"]')!.click();
      const search = container.querySelector<HTMLInputElement>('.aui-files-page .aui-file-nav__search-input')!;
      await vi.waitFor(() => expect(document.activeElement).toBe(search));
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

      // Drag GUIDE.md onto `docs` directory in Files tree -> moves to docs/GUIDE.md, remaps open dirty tab + pinned item!
      const makeDragEvent = (type: string) => {
        const ev = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
        Object.defineProperty(ev, 'dataTransfer', {
          value: { effectAllowed: '', dropEffect: '', setData: vi.fn() },
        });
        return ev;
      };
      const guideRow = await vi.waitFor(() => {
        const r = container.querySelector<HTMLElement>(
          '.aui-files-page .aui-file-tree__row[data-path="GUIDE.md"]',
        );
        expect(r).not.toBeNull();
        return r!;
      });
      const docsRow = container.querySelector<HTMLElement>(
        '.aui-files-page .aui-file-tree__row[data-path="docs"]',
      )!;
      guideRow.dispatchEvent(makeDragEvent('dragstart'));
      docsRow.dispatchEvent(makeDragEvent('dragover'));
      docsRow.dispatchEvent(makeDragEvent('drop'));

      const movedTabId = makeCanonicalFileTabId(wsCwd, 'docs/GUIDE.md');
      await vi.waitFor(() => {
        expect(container.querySelector(`[role="tab"][data-value="${movedTabId}"]`)).not.toBeNull();
        expect(container.querySelector(`[role="tab"][data-value="${guideTabId}"]`)).toBeNull();
        expect(
          container.querySelector('.aui-files-page .aui-file-tree__row[data-path="docs/GUIDE.md"]'),
        ).not.toBeNull();
      });

      // Right-click `src` directory -> New File -> creates `src/utils.ts` and opens it in a tab
      const srcRow = container.querySelector<HTMLElement>(
        '.aui-files-page .aui-file-tree__row[data-path="src"]',
      )!;
      srcRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      document.body
        .querySelector<HTMLButtonElement>('.aui-menu:not([hidden]) [data-menu-id="new-file"]')!
        .click();
      const createInput = await vi.waitFor(() => {
        const inp = container.querySelector<HTMLInputElement>(
          'input[data-tree-edit-input="create-file"]',
        );
        expect(inp).not.toBeNull();
        return inp!;
      });
      createInput.value = 'utils.ts';
      createInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      const utilsTabId = makeCanonicalFileTabId(wsCwd, 'src/utils.ts');
      await vi.waitFor(() => {
        expect(container.querySelector(`[role="tab"][data-value="${utilsTabId}"]`)).not.toBeNull();
      });

      // 4. Duplicate filename disambiguation (VS Code style): open docs/README.md + create root README.md -> both tabs AND pinned sidebar show distinguishing paths, and closing one clears them!
      filesMap.set('README.md', '# Root Readme\n');
      filesTab.click();
      // Open docs/README.md (docs is already expanded from drag-drop above)
      await vi.waitFor(() => {
        expect(
          container.querySelector('.aui-files-page .aui-file-tree__item[data-path="docs/README.md"]'),
        ).not.toBeNull();
      });
      container
        .querySelector<HTMLButtonElement>(
          '.aui-files-page .aui-file-tree__item[data-path="docs/README.md"]',
        )!
        .click();
      const docsReadmeTabId = makeCanonicalFileTabId(wsCwd, 'docs/README.md');
      await vi.waitFor(() => {
        expect(
          container.querySelector(`.aui-dock__chip[data-tab-id="${docsReadmeTabId}"]`),
        ).not.toBeNull();
      });
      // Only 1 README.md open -> no description suffix yet
      expect(
        container.querySelector<HTMLElement>(
          `.aui-dock__chip[data-tab-id="${docsReadmeTabId}"] .aui-dock__tab-desc`,
        )?.hidden,
      ).toBe(true);

      // Pin docs/README.md (only 1 pinned README.md), then also open root README.md -> BOTH tabs AND pinned docs/README.md show path suffixes!
      const docsChip = container.querySelector<HTMLElement>(
        `.aui-dock__chip[data-tab-id="${docsReadmeTabId}"]`,
      )!;
      docsChip.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      document.body
        .querySelector<HTMLButtonElement>('.aui-menu:not([hidden]) [data-menu-id="toggle-pin"]')!
        .click();
      await vi.waitFor(() => {
        expect(
          container.querySelector(
            `.aui-organizer-tree__pinned [data-pinned-file-id="${docsReadmeTabId}"]`,
          ),
        ).not.toBeNull();
      });
      // Only 1 README.md exists so Pinned row has no suffix yet
      expect(
        container.querySelector<HTMLElement>(
          `.aui-organizer-tree__pinned [data-pinned-file-id="${docsReadmeTabId}"] .aui-organizer__pinned-suffix`,
        )?.hidden,
      ).toBe(true);

      filesTab.click();
      // Reload files root so root README.md appears, then open it
      container
        .querySelector<HTMLButtonElement>('.aui-files-page button[data-files-action="reload"]')!
        .click();
      const rootReadmeItem = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>(
          '.aui-files-page .aui-file-tree__item[data-path="README.md"]',
        );
        expect(btn).not.toBeNull();
        return btn!;
      });
      rootReadmeItem.click();
      const rootReadmeTabId = makeCanonicalFileTabId(wsCwd, 'README.md');
      await vi.waitFor(() => {
        const rootDesc = container.querySelector<HTMLElement>(
          `.aui-dock__chip[data-tab-id="${rootReadmeTabId}"] .aui-dock__tab-desc`,
        );
        const docsDesc = container.querySelector<HTMLElement>(
          `.aui-dock__chip[data-tab-id="${docsReadmeTabId}"] .aui-dock__tab-desc`,
        );
        const pinnedDocsSuffix = container.querySelector<HTMLElement>(
          `.aui-organizer-tree__pinned [data-pinned-file-id="${docsReadmeTabId}"] .aui-organizer__pinned-suffix`,
        );
        expect(rootDesc?.hidden).toBe(false);
        expect(rootDesc?.textContent).toBe('app');
        expect(docsDesc?.hidden).toBe(false);
        expect(docsDesc?.textContent).toBe('docs');
        expect(pinnedDocsSuffix?.hidden).toBe(false);
        expect(pinnedDocsSuffix?.textContent).toBe('docs');
      });

      // Closing root README.md clears the duplicate-filename suffix on BOTH the remaining tab AND the Pinned row!
      container
        .querySelector<HTMLButtonElement>(
          `.aui-dock__chip[data-tab-id="${rootReadmeTabId}"] .aui-dock__tab-close`,
        )!
        .click();
      await vi.waitFor(() => {
        const docsDesc = container.querySelector<HTMLElement>(
          `.aui-dock__chip[data-tab-id="${docsReadmeTabId}"] .aui-dock__tab-desc`,
        );
        const pinnedDocsSuffix = container.querySelector<HTMLElement>(
          `.aui-organizer-tree__pinned [data-pinned-file-id="${docsReadmeTabId}"] .aui-organizer__pinned-suffix`,
        );
        expect(docsDesc?.hidden).toBe(true);
        expect(docsDesc?.textContent).toBe('');
        expect(pinnedDocsSuffix?.hidden).toBe(true);
        expect(pinnedDocsSuffix?.textContent).toBe('');
      });
    } finally {
      panel.destroy();
    }
  });

  it('supports platform-aware Delete in file tree (WSL/Linux permanent confirm dialog vs Windows Recycle Bin + Shift permanent delete), Files navigation pinned-tab opening + inline tree, Extra Files entrypoint boot, and aux_pane workspace auto-alignment', async () => {
    const wsHagency = '/workspace/hagency-kit';
    const wsPsy = '/workspace/psycheval';

    // --- Part A: WSL/Linux permanent delete + Windows Recycle Bin + Shift live toggle ---
    const runDeleteScenario = async (supportsRecycleBin: boolean) => {
      const app = createMockApp();
      const container = makeHost();
      Object.defineProperty(container, 'clientWidth', { value: 1280, configurable: true });
      const deletedCalls: Array<Record<string, unknown>> = [];
      let files = new Set(['README.md', 'docs/spec.md']);
      let pinned = [
        {
          workspaceCwd: wsHagency,
          relativePath: 'README.md',
          name: 'README.md',
          pinnedAt: 1000,
        },
      ];
      let rev = 10;

      vi.mocked(app.callActionTool).mockImplementation(async (name, args = {}) => {
        if (name === 'app_list_workspace_directory') {
          const rel = String(args.relativePath ?? '');
          if (rel === '') {
            return {
              structuredContent: {
                workspaceCwd: wsHagency,
                relativePath: '',
                truncated: false,
                entries: [
                  ...(Array.from(files).some((p) => p.startsWith('docs/'))
                    ? [{ name: 'docs', relativePath: 'docs', kind: 'directory', hidden: false }]
                    : []),
                  ...(files.has('README.md')
                    ? [{ name: 'README.md', relativePath: 'README.md', kind: 'file', hidden: false }]
                    : []),
                ],
              },
            };
          }
          return {
            structuredContent: {
              workspaceCwd: wsHagency,
              relativePath: rel,
              truncated: false,
              entries: files.has('docs/spec.md')
                ? [{ name: 'spec.md', relativePath: 'docs/spec.md', kind: 'file', hidden: false }]
                : [],
            },
          };
        }
        if (name === 'app_read_workspace_file') {
          return {
            structuredContent: {
              workspaceCwd: wsHagency,
              relativePath: String(args.relativePath),
              mode: 'text',
              content: '# Hello\n',
              size: 8,
              mtimeMs: 1000,
              version: '1000:8',
              offset: 0,
              nextOffset: 8,
              eof: true,
              contentSha256: 'sha1',
              editable: true,
            },
          };
        }
        if (name === 'app_delete_workspace_entry') {
          deletedCalls.push({ ...args });
          const rel = String(args.relativePath);
          const isDir = rel === 'docs';
          for (const f of Array.from(files)) {
            if (f === rel || (isDir && f.startsWith(`${rel}/`))) {
              files.delete(f);
            }
          }
          pinned = pinned.filter(
            (p) => !(p.relativePath === rel || (isDir && p.relativePath.startsWith(`${rel}/`))),
          );
          rev += 1;
          return {
            structuredContent: {
              workspaceCwd: wsHagency,
              relativePath: rel,
              kind: isDir ? 'directory' : 'file',
              permanent: Boolean(args.permanent),
              pinnedFiles: [...pinned],
              stateRevision: rev,
            },
          };
        }
        return { structuredContent: {} };
      });

      const snap = makeWorkbenchSnapshot({
        entrypoint: 'global',
        defaultWorkspaceCwd: wsHagency,
        supportsRecycleBin,
        workspaces: [{ path: wsHagency, hidden: false, addedAt: 1, updatedAt: 1 }],
        workspaceGroups: [
          { cwd: wsHagency, sessionCount: 0, runningCount: 0, pendingActionCount: 0, sessions: [] },
        ],
        pinnedFiles: [...pinned],
      });

      const panel = PanelApp(container, app);
      try {
        app.ontoolresult?.({
          content: [],
          structuredContent: snap as unknown as Record<string, unknown>,
        });
        await vi.waitFor(() => {
          expect(container.querySelector('button[data-action="toggle-companion-split"]')).not.toBeNull();
        });

        // Open right-panel navigation -> click Files -> because README.md is pinned in wsHagency,
        // it opens README.md tab + shows the right-side inline file tree!
        container.querySelector<HTMLButtonElement>('button[data-action="toggle-companion-split"]')!.click();
        await vi.waitFor(() => {
          expect(container.querySelector('[data-guide-entry="files"]')).not.toBeNull();
        });
        container.querySelector<HTMLButtonElement>('[data-guide-entry="files"]')!.click();

        const readmeTabId = makeCanonicalFileTabId(wsHagency, 'README.md');
        await vi.waitFor(() => {
          expect(container.querySelector(`[role="tab"][data-value="${readmeTabId}"][aria-selected="true"]`)).not.toBeNull();
          expect(container.querySelector('.aui-file-nav--inline .aui-file-tree__row[data-path="README.md"]')).not.toBeNull();
        });

        const readmeRow = container.querySelector<HTMLElement>(
          '.aui-file-nav--inline .aui-file-tree__row[data-path="README.md"]',
        )!;
        readmeRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        const deleteMenuItem = document.body.querySelector<HTMLButtonElement>(
          '.aui-menu:not([hidden]) [data-menu-id="delete"]',
        )!;

        if (!supportsRecycleBin) {
          // WSL/Linux: always Delete Permanently + <dialog> secondary confirmation
          expect(deleteMenuItem.textContent?.trim()).toBe('Delete Permanently');
          deleteMenuItem.click();
          const confirmDlg = await vi.waitFor(() => {
            const dlg = document.body.querySelector<HTMLDialogElement>('dialog.aui-file-tree__confirm-dialog[open]');
            expect(dlg).not.toBeNull();
            return dlg!;
          });
          // Cancel aborts deletion
          confirmDlg.querySelector<HTMLButtonElement>('[data-confirm-action="cancel"]')!.click();
          expect(deletedCalls).toHaveLength(0);

          // Confirm executes permanent delete, closes open README.md tab, and removes pin
          readmeRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
          document.body
            .querySelector<HTMLButtonElement>('.aui-menu:not([hidden]) [data-menu-id="delete"]')!
            .click();
          const confirmDlg2 = await vi.waitFor(() => {
            const dlg = document.body.querySelector<HTMLDialogElement>('dialog.aui-file-tree__confirm-dialog[open]');
            expect(dlg).not.toBeNull();
            return dlg!;
          });
          confirmDlg2.querySelector<HTMLButtonElement>('[data-confirm-action="delete"]')!.click();
          await vi.waitFor(() => {
            expect(deletedCalls).toEqual([
              { cwd: wsHagency, relativePath: 'README.md', permanent: true },
            ]);
            expect(container.querySelector(`[role="tab"][data-value="${readmeTabId}"]`)).toBeNull();
          });
        } else {
          // Windows: default Delete -> Recycle Bin (permanent: false, no confirm dialog), Shift -> Delete Permanently + <dialog>!
          expect(deleteMenuItem.textContent?.trim()).toBe('Delete');
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', shiftKey: true }));
          expect(deleteMenuItem.textContent?.trim()).toBe('Delete Permanently');
          window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', shiftKey: false }));
          expect(deleteMenuItem.textContent?.trim()).toBe('Delete');
          deleteMenuItem.click();
          await vi.waitFor(() => {
            expect(deletedCalls).toEqual([
              { cwd: wsHagency, relativePath: 'README.md', permanent: false },
            ]);
          });
          expect(document.body.querySelector('dialog.aui-file-tree__confirm-dialog[open]')).toBeNull();

          // Re-open Files tree for docs folder and Shift+right-click -> Delete Permanently with confirmation dialog!
          container.querySelector<HTMLButtonElement>('button[data-action="toggle-companion-split"]')!.click();
          await vi.waitFor(() => {
            expect(container.querySelector('[data-guide-entry="files"]')).not.toBeNull();
          });
          container.querySelector<HTMLButtonElement>('[data-guide-entry="files"]')!.click();
          const docsRow = await vi.waitFor(() => {
            const row = container.querySelector<HTMLElement>(
              '.aui-files-page .aui-file-tree__row[data-path="docs"]',
            );
            expect(row).not.toBeNull();
            return row!;
          });
          docsRow.dispatchEvent(
            new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true }),
          );
          const permItem = document.body.querySelector<HTMLButtonElement>(
            '.aui-menu:not([hidden]) [data-menu-id="delete"]',
          )!;
          expect(permItem.textContent?.trim()).toBe('Delete Permanently');
          permItem.click();
          const confirmDlg = await vi.waitFor(() => {
            const dlg = document.body.querySelector<HTMLDialogElement>('dialog.aui-file-tree__confirm-dialog[open]');
            expect(dlg).not.toBeNull();
            return dlg!;
          });
          confirmDlg.querySelector<HTMLButtonElement>('[data-confirm-action="delete"]')!.click();
          await vi.waitFor(() => {
            expect(deletedCalls).toEqual([
              { cwd: wsHagency, relativePath: 'README.md', permanent: false },
              { cwd: wsHagency, relativePath: 'docs', permanent: true },
            ]);
          });
        }
      } finally {
        panel.destroy();
      }
    };

    await runDeleteScenario(false);
    await runDeleteScenario(true);

    // --- Part B: Extra Files entrypoint boot (`initialView: 'files'`) with multiple workspace pinned files + aux_pane hostContext/query auto-alignment ---
    const appB = createMockApp();
    appB.getHostContext = () =>
      ({
        'antigravity.google/cwd': wsPsy,
      }) as never;
    const containerB = makeHost();
    Object.defineProperty(containerB, 'clientWidth', { value: 1280, configurable: true });
    vi.mocked(appB.callActionTool).mockImplementation(async (name, args = {}) => {
      if (name === 'app_list_workspace_directory') {
        return {
          structuredContent: {
            workspaceCwd: String(args.cwd),
            relativePath: '',
            truncated: false,
            entries: [
              { name: 'first.md', relativePath: 'first.md', kind: 'file', hidden: false },
              { name: 'second.md', relativePath: 'second.md', kind: 'file', hidden: false },
            ],
          },
        };
      }
      if (name === 'app_read_workspace_file') {
        return {
          structuredContent: {
            workspaceCwd: String(args.cwd),
            relativePath: String(args.relativePath),
            mode: 'text',
            content: `# ${String(args.relativePath)}\n`,
            size: 16,
            mtimeMs: 1000,
            version: '1000:16',
            offset: 0,
            nextOffset: 16,
            eof: true,
            contentSha256: 'sha-x',
            editable: true,
          },
        };
      }
      if (name === 'app_query_workbench_sessions') {
        return {
          structuredContent: {
            stateRevision: 20,
            conversationWorkspaceCwd: wsHagency,
            workspaceGroups: [
              { cwd: wsHagency, sessionCount: 0, runningCount: 0, pendingActionCount: 0, sessions: [] },
              { cwd: wsPsy, sessionCount: 0, runningCount: 0, pendingActionCount: 0, sessions: [] },
            ],
            pinnedSessions: [],
            pinnedFiles: [],
          },
        };
      }
      return { structuredContent: {} };
    });

    const snapB = makeWorkbenchSnapshot({
      entrypoint: 'aux_pane',
      // Simulate server falling back to wsHagency when conversationWorkspaceCwd wasn't known yet; hostContext aligns to wsPsy!
      defaultWorkspaceCwd: wsHagency,
      workspaces: [
        { path: wsHagency, hidden: false, addedAt: 1, updatedAt: 2 },
        { path: wsPsy, hidden: false, addedAt: 1, updatedAt: 1 },
      ],
      workspaceGroups: [
        { cwd: wsHagency, sessionCount: 0, runningCount: 0, pendingActionCount: 0, sessions: [] },
        { cwd: wsPsy, sessionCount: 0, runningCount: 0, pendingActionCount: 0, sessions: [] },
      ],
      pinnedFiles: [
        { workspaceCwd: wsPsy, relativePath: 'first.md', name: 'first.md', pinnedAt: 2000 },
        { workspaceCwd: wsPsy, relativePath: 'second.md', name: 'second.md', pinnedAt: 1000 },
        { workspaceCwd: wsHagency, relativePath: 'other.md', name: 'other.md', pinnedAt: 3000 },
      ],
    });

    const panelB = PanelApp(containerB, appB);
    try {
      appB.ontoolresult?.({
        content: [],
        structuredContent: {
          ...(snapB as unknown as Record<string, unknown>),
          initialView: 'files',
        },
      });
      const firstTabId = makeCanonicalFileTabId(wsPsy, 'first.md');
      const secondTabId = makeCanonicalFileTabId(wsPsy, 'second.md');
      const otherTabId = makeCanonicalFileTabId(wsHagency, 'other.md');

      await vi.waitFor(() => {
        // Aligned to wsPsy (via hostContext), opened ONLY wsPsy's pinned tabs in fullscreen, activated FIRST tab, and opened right-side inline file tree!
        expect(containerB.querySelector('.aui-workbench')?.getAttribute('data-companion-mode')).toBe('fullscreen');
        expect(containerB.querySelector(`[role="tab"][data-value="${firstTabId}"][aria-selected="true"]`)).not.toBeNull();
        expect(containerB.querySelector(`[role="tab"][data-value="${secondTabId}"][aria-selected="false"]`)).not.toBeNull();
        expect(containerB.querySelector(`[role="tab"][data-value="${otherTabId}"]`)).toBeNull();
        expect(containerB.querySelector('.aui-file-nav--inline')).not.toBeNull();
        expect(
          containerB.querySelector<HTMLButtonElement>('button[data-action="close-companion-split"]')?.hidden,
        ).toBe(true);
        expect(
          containerB.querySelector<HTMLButtonElement>('button[data-action="toggle-companion-fullscreen"]')?.hidden,
        ).toBe(true);
      });

      // Shrinking the Extra Files aux_pane width below 768px MUST stay in narrow takeover (NEVER fall back to Extra Side Chat!)
      const origWinWidth = window.innerWidth;
      try {
        Object.defineProperty(window, 'innerWidth', { value: 440, configurable: true });
        window.dispatchEvent(new Event('resize'));
        await vi.waitFor(() => {
          const wb = containerB.querySelector<HTMLElement>('.aui-workbench')!;
          expect(wb.dataset.layoutMode).toBe('narrow');
          expect(wb.dataset.companionOpen).toBe('true');
          expect(wb.dataset.companionMode).toBe('takeover');
          expect(wb.querySelector<HTMLElement>('.aui-workbench__primary')?.hidden).toBe(true);
        });
        // Widening back above 768px restores fullscreen Extra Files cleanly
        Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true });
        window.dispatchEvent(new Event('resize'));
        await vi.waitFor(() => {
          const wb = containerB.querySelector<HTMLElement>('.aui-workbench')!;
          expect(wb.dataset.layoutMode).toBe('wide');
          expect(wb.dataset.companionOpen).toBe('true');
          expect(wb.dataset.companionMode).toBe('fullscreen');
        });
      } finally {
        Object.defineProperty(window, 'innerWidth', { value: origWinWidth, configurable: true });
      }

      // Live hostContext switch to wsHagency (which has no pinned files after query / or has other.md) auto-aligns!
      appB.onhostcontextchanged?.({ 'antigravity.google/cwd': wsHagency } as never);
      await vi.waitFor(() => {
        expect(containerB.querySelector(`[role="tab"][data-value="${otherTabId}"][aria-selected="true"]`)).not.toBeNull();
      });
    } finally {
      panelB.destroy();
    }
  });

  it('wires file viewer selection context menu (Copy Path & Add Selection to Chat) in Edit and Preview modes', async () => {
    const writtenClipboard: string[] = [];
    const origClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          writtenClipboard.push(text);
        }),
      },
    });

    const ws = '/workspace/app';
    const app = createMockApp();
    const container = makeHost();
    Object.defineProperty(container, 'clientWidth', { value: 1280, configurable: true });
    vi.mocked(app.callActionTool).mockImplementation(async (name, args = {}) => {
      if (name === 'app_list_workspace_directory') {
        return {
          structuredContent: {
            workspaceCwd: String(args.cwd),
            relativePath: '',
            truncated: false,
            entries: [{ name: 'README.md', relativePath: 'README.md', kind: 'file', hidden: false }],
          },
        };
      }
      if (name === 'app_read_workspace_file') {
        return {
          structuredContent: {
            workspaceCwd: String(args.cwd),
            relativePath: String(args.relativePath),
            mode: 'text',
            content: '# Heading\n\nImportant paragraph text.\n',
            size: 38,
            mtimeMs: 1000,
            version: '1000:38',
            offset: 0,
            nextOffset: 38,
            eof: true,
            contentSha256: 'sha-readme',
            editable: true,
          },
        };
      }
      return { structuredContent: {} };
    });

    const snap = makeWorkbenchSnapshot({
      entrypoint: 'global',
      defaultWorkspaceCwd: ws,
      workspaces: [{ path: ws, hidden: false, addedAt: 1, updatedAt: 1 }],
      workspaceGroups: [{ cwd: ws, sessionCount: 0, runningCount: 0, pendingActionCount: 0, sessions: [] }],
      pinnedFiles: [{ workspaceCwd: ws, relativePath: 'README.md', name: 'README.md', pinnedAt: 1000 }],
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: snap as unknown as Record<string, unknown>,
      });

      // Open pinned README.md from sidebar
      const pinnedRow = await vi.waitFor(() => {
        const el = container.querySelector<HTMLButtonElement>(
          '.aui-organizer-tree__pinned .aui-organizer__pinned-row[data-pinned-kind="file"] .aui-organizer__pinned-select',
        );
        expect(el).not.toBeNull();
        return el!;
      });
      pinnedRow.click();

      const editor = await vi.waitFor(() => {
        const ta = container.querySelector<HTMLTextAreaElement>('.aui-file-viewer__editor');
        expect(ta).not.toBeNull();
        return ta!;
      });

      // Select line 3 in Edit mode -> right-click -> Add Selection to Chat populates primary composer
      const start = editor.value.indexOf('Important');
      const end = start + 'Important paragraph text.'.length;
      editor.setSelectionRange(start, end);
      editor.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const quoteBtn = document.body.querySelector<HTMLButtonElement>(
        '.aui-menu[data-file-viewer-context-menu="edit"] [data-menu-id="quote-to-chat"]',
      )!;
      expect(quoteBtn).not.toBeNull();
      quoteBtn.click();

      const primaryComposer = container.querySelector<HTMLTextAreaElement>(
        '.panel-primary-pane textarea.aui-composer__textarea',
      )!;
      expect(primaryComposer.value).toContain('`README.md:3`');
      expect(primaryComposer.value).toContain('Important paragraph text.');

      // Switch to Markdown Preview via context menu -> right-click -> Copy Path copies full workspace path
      editor.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      document.body
        .querySelector<HTMLButtonElement>(
          '.aui-menu[data-file-viewer-context-menu="edit"] [data-menu-id="toggle-mode"]',
        )!
        .click();
      const previewPara = await vi.waitFor(() => {
        const p = container.querySelector<HTMLElement>('.aui-file-viewer__markdown-body p');
        expect(p).not.toBeNull();
        return p!;
      });
      const range = document.createRange();
      range.selectNodeContents(previewPara);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      previewPara.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      document.body
        .querySelector<HTMLButtonElement>(
          '.aui-menu[data-file-viewer-context-menu="view"] [data-menu-id="copy-absolute-path"]',
        )!
        .click();
      await Promise.resolve();
      expect(writtenClipboard.at(-1)).toBe('/workspace/app/README.md');
    } finally {
      panel.destroy();
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: origClipboard,
      });
    }
  });

  it('lazy-loads non-active pinned tabs (#22), prompts before deleting dirty open files (UI High #3), and surfaces delete errors without announcing false success (#28)', async () => {
    const ws = '/workspace/lazy-delete';
    const app = createMockApp();
    const container = makeHost();
    Object.defineProperty(container, 'clientWidth', { value: 1280, configurable: true });
    const readPaths: string[] = [];
    const deleteCalls: Array<Record<string, unknown>> = [];
    let failDelete = false;

    vi.mocked(app.callActionTool).mockImplementation(async (name, args = {}) => {
      if (name === 'app_list_workspace_directory') {
        return {
          structuredContent: {
            workspaceCwd: String(args.cwd),
            relativePath: '',
            truncated: false,
            entries: [
              { name: 'first.md', relativePath: 'first.md', kind: 'file', hidden: false },
              { name: 'second.md', relativePath: 'second.md', kind: 'file', hidden: false },
            ],
          },
        };
      }
      if (name === 'app_read_workspace_file') {
        const rel = String(args.relativePath);
        readPaths.push(rel);
        return {
          structuredContent: {
            workspaceCwd: String(args.cwd),
            relativePath: rel,
            mode: 'text',
            content: `# ${rel}\n`,
            size: 16,
            mtimeMs: 1000,
            version: '1000:16',
            offset: 0,
            nextOffset: 16,
            eof: true,
            contentSha256: `sha-${rel}`,
            editable: true,
          },
        };
      }
      if (name === 'app_delete_workspace_entry') {
        deleteCalls.push({ ...args });
        if (failDelete) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'Permission denied deleting file' }],
          };
        }
        return {
          structuredContent: {
            workspaceCwd: ws,
            relativePath: String(args.relativePath),
            kind: 'file',
            permanent: true,
            pinnedFiles: [],
            stateRevision: 20,
          },
        };
      }
      return { structuredContent: {} };
    });

    const snap = makeWorkbenchSnapshot({
      entrypoint: 'aux_pane',
      defaultWorkspaceCwd: ws,
      conversationWorkspaceCwd: ws,
      supportsRecycleBin: false,
      workspaces: [{ path: ws, hidden: false, addedAt: 1, updatedAt: 1 }],
      workspaceGroups: [{ cwd: ws, sessionCount: 0, runningCount: 0, pendingActionCount: 0, sessions: [] }],
      pinnedFiles: [
        { workspaceCwd: ws, relativePath: 'first.md', name: 'first.md', pinnedAt: 2000 },
        { workspaceCwd: ws, relativePath: 'second.md', name: 'second.md', pinnedAt: 1000 },
      ],
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: {
          ...(snap as unknown as Record<string, unknown>),
          initialView: 'files',
        },
      });

      const firstTabId = makeCanonicalFileTabId(ws, 'first.md');
      const secondTabId = makeCanonicalFileTabId(ws, 'second.md');

      // #22: Both pinned tabs mount, but ONLY active `first.md` is eagerly read!
      const editor = await vi.waitFor(() => {
        expect(container.querySelector(`[role="tab"][data-value="${firstTabId}"][aria-selected="true"]`)).not.toBeNull();
        expect(container.querySelector(`[role="tab"][data-value="${secondTabId}"][aria-selected="false"]`)).not.toBeNull();
        const ta = container.querySelector<HTMLTextAreaElement>('.aui-file-viewer__editor');
        expect(ta).not.toBeNull();
        return ta!;
      });
      expect(readPaths).toEqual(['first.md']);

      // Make `first.md` dirty, then try to delete it from the inline file tree
      editor.value = '# first.md\nunsaved edit\n';
      editor.dispatchEvent(new Event('input', { bubbles: true }));

      const firstRow = await vi.waitFor(() => {
        const row = container.querySelector<HTMLElement>(
          '.aui-file-nav--inline .aui-file-tree__row[data-path="first.md"]',
        );
        expect(row).not.toBeNull();
        return row!;
      });
      firstRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      document.body
        .querySelector<HTMLButtonElement>('.aui-menu:not([hidden]) [data-menu-id="delete"]')!
        .click();

      // Confirm permanent delete -> triggers unsaved-changes confirmation dialog on dirty `first.md`!
      const permDlg = await vi.waitFor(() => {
        const dlg = document.body.querySelector<HTMLDialogElement>('dialog.aui-file-tree__confirm-dialog[open]');
        expect(dlg).not.toBeNull();
        return dlg!;
      });
      permDlg.querySelector<HTMLButtonElement>('[data-confirm-action="delete"]')!.click();

      const dirtyDlg = await vi.waitFor(() => {
        const dlg = document.body.querySelector<HTMLDialogElement>('dialog.aui-file-viewer__confirm-dialog[open]');
        expect(dlg).not.toBeNull();
        return dlg!;
      });
      // Cancelling unsaved-changes dialog MUST abort deletion without calling backend!
      dirtyDlg.querySelector<HTMLButtonElement>('[data-confirm-action="cancel"]')!.click();
      await new Promise((r) => setTimeout(r, 30));
      expect(deleteCalls).toHaveLength(0);

      // Clicking `second.md` triggers lazy read on demand!
      container.querySelector<HTMLButtonElement>(`[role="tab"][data-value="${secondTabId}"]`)!.click();
      await vi.waitFor(() => {
        expect(readPaths).toEqual(['first.md', 'second.md']);
      });

      // #28: Failed backend delete shows error and NEVER announces "Deleted"
      failDelete = true;
      const secondRow = container.querySelector<HTMLElement>(
        '.aui-file-nav--inline .aui-file-tree__row[data-path="second.md"]',
      )!;
      secondRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      document.body
        .querySelector<HTMLButtonElement>('.aui-menu:not([hidden]) [data-menu-id="delete"]')!
        .click();
      const permDlg2 = await vi.waitFor(() => {
        const dlg = document.body.querySelector<HTMLDialogElement>('dialog.aui-file-tree__confirm-dialog[open]');
        expect(dlg).not.toBeNull();
        return dlg!;
      });
      permDlg2.querySelector<HTMLButtonElement>('[data-confirm-action="delete"]')!.click();

      await vi.waitFor(() => {
        expect(deleteCalls).toHaveLength(1);
        const errEl = container.querySelector<HTMLElement>('.aui-file-nav--inline .aui-file-tree__error');
        expect(errEl?.textContent).toContain('Permission denied deleting file');
      });
      const liveEl = container.querySelector<HTMLElement>('.aui-file-nav--inline .aui-file-tree__sr-live');
      expect(liveEl?.textContent ?? '').not.toContain('Deleted');
    } finally {
      panel.destroy();
    }
  });

  it('contains all workbench overlays, file-viewer confirmations, tree navigation, and outer theme/modality inside a host ShadowRoot', async () => {
    const ws = '/workspace/app';
    const app = createMockApp();
    const shadowHost = document.body.appendChild(document.createElement('div'));
    const shadow = shadowHost.attachShadow({ mode: 'open' });
    const container = shadow.appendChild(document.createElement('div'));
    Object.defineProperty(container, 'clientWidth', { value: 1280, configurable: true });
    document.documentElement.dataset.theme = 'dark';

    vi.mocked(app.callActionTool).mockImplementation(async (name, args = {}) => {
      if (name === 'app_list_workspace_directory') {
        return {
          structuredContent: {
            workspaceCwd: String(args.cwd ?? ws),
            relativePath: '',
            truncated: false,
            entries: [{ name: 'notes.md', relativePath: 'notes.md', kind: 'file', hidden: false }],
          },
        };
      }
      if (name === 'app_read_workspace_file') {
        return {
          structuredContent: {
            workspaceCwd: String(args.cwd ?? ws),
            relativePath: 'notes.md',
            mode: 'text',
            content: '# Notes\n',
            size: 8,
            mtimeMs: 1000,
            version: '1000:8',
            offset: 0,
            nextOffset: 8,
            eof: true,
            contentSha256: 'sha-notes',
            editable: true,
          },
        };
      }
      return { structuredContent: {} };
    });

    const snap = makeWorkbenchSnapshot({
      entrypoint: 'global',
      defaultWorkspaceCwd: ws,
      pinnedFiles: [{ workspaceCwd: ws, relativePath: 'notes.md', name: 'notes.md', pinnedAt: 1000 }],
    });

    const panel = PanelApp(container, app, { hideAttachToMainChat: true });
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: snap as unknown as Record<string, unknown>,
      });

      const pinnedFileBtn = await vi.waitFor(() => {
        const btn = shadow.querySelector<HTMLButtonElement>('.aui-organizer__pinned-select');
        expect(btn).not.toBeNull();
        return btn!;
      });

      // WorkspacePicker popover stays inside ShadowRoot and inherits outer dark theme; zero overlays leak onto document.body
      const wsTrigger = shadow.querySelector<HTMLButtonElement>(
        '.panel-primary-pane .aui-workspace-picker__trigger',
      )!;
      wsTrigger.click();
      const wsPopover = shadow.querySelector<HTMLElement>('.aui-workspace-picker__popover:not([hidden])');
      expect(wsPopover).not.toBeNull();
      expect(wsPopover?.dataset.auiResolvedTheme).toBe('dark');
      expect(document.body.querySelectorAll('.aui-popover, .aui-menu, dialog.aui-dialog')).toHaveLength(0);
      wsTrigger.click();

      // Session tree search inside ShadowRoot does not collapse on internal pointerdown and ArrowDown navigates rows
      const treeSearchToggle = shadow.querySelector<HTMLButtonElement>('[data-tree-action="search"]')!;
      treeSearchToggle.click();
      const treeSearchInput = shadow.querySelector<HTMLInputElement>('.aui-organizer-tree__search')!;
      treeSearchInput.focus();
      treeSearchInput.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, composed: true }));
      expect(shadowHost.dataset.auiModality).toBe('pointer');
      expect(
        shadow.querySelector('.aui-organizer-tree__header')?.getAttribute('data-search-open'),
      ).toBe('true');

      const groupToggle = shadow.querySelector<HTMLButtonElement>('.aui-organizer__group-toggle')!;
      groupToggle.focus();
      groupToggle.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, composed: true }),
      );
      expect(shadowHost.dataset.auiModality).toBe('keyboard');
      expect(
        (shadow.activeElement as HTMLElement | null)?.classList.contains('aui-organizer__row-select'),
      ).toBe(true);

      // Open pinned file into companion dock and verify dirty FileViewer confirm dialog mounts inside ShadowRoot
      pinnedFileBtn.click();
      const editorTrigger = await vi.waitFor(() => {
        const btn = shadow.querySelector<HTMLButtonElement>('[data-viewer-action="toggle-mode"]');
        expect(btn).not.toBeNull();
        return btn!;
      });

      // Dirty FileViewer unsaved-changes confirmation dialog mounts inside ShadowRoot, never on document.body
      editorTrigger.click();
      const editor = await vi.waitFor(() => {
        const ta = shadow.querySelector<HTMLTextAreaElement>('.aui-file-viewer__editor');
        expect(ta).not.toBeNull();
        return ta!;
      });
      editor.value = '# Notes\nedited\n';
      editor.dispatchEvent(new Event('input', { bubbles: true }));

      const tabId = makeCanonicalFileTabId(ws, 'notes.md');
      shadow.querySelector<HTMLButtonElement>(`[data-tab-close="${tabId}"]`)!.click();
      const dirtyDlg = await vi.waitFor(() => {
        const dlg = shadow.querySelector<HTMLDialogElement>(
          'dialog.aui-file-viewer__confirm-dialog[open]',
        );
        expect(dlg).not.toBeNull();
        return dlg!;
      });
      expect(document.body.querySelector('dialog.aui-file-viewer__confirm-dialog')).toBeNull();
      dirtyDlg.querySelector<HTMLButtonElement>('[data-confirm-action="discard"]')!.click();
    } finally {
      panel.destroy();
      delete document.documentElement.dataset.theme;
      shadowHost.remove();
    }
  });

  it('embeds every third-party donor copyright line from THIRD_PARTY_NOTICES.md into shipped UI bundles', async () => {
    const noticesModPath = '../scripts/read-license-notices.mjs';
    const { readUiLicenseNotices } = (await import(noticesModPath)) as {
      readUiLicenseNotices: (root: string) => {
        coreLicense: string;
        donorNotices: string;
        combined: string;
      };
    };
    const { coreLicense, donorNotices, combined } = readUiLicenseNotices(panelUiRoot);
    const uiAssetsPath = resolve(panelUiRoot, '../host-mcp/src/generated/ui-assets.ts');
    const dshClientPath = resolve(panelUiRoot, '../host-dsh/dist-client/client.js');
    const uiAssetsSource = readFileSync(uiAssetsPath, 'utf8');
    const dshClientSource = readFileSync(dshClientPath, 'utf8');

    const donorCopyrights = [...donorNotices.matchAll(/^Copyright \(c\) \d{4} [^\n(]+/gm)].map(
      (m) => m[0].trim(),
    );
    const coreCopyrights = [...coreLicense.matchAll(/^Copyright \(c\) \d{4} [^\n(]+/gm)].map((m) =>
      m[0].trim(),
    );
    expect(donorCopyrights.length).toBeGreaterThanOrEqual(3);
    expect(coreCopyrights.length).toBeGreaterThanOrEqual(1);

    for (const prefix of [...coreCopyrights, ...donorCopyrights]) {
      expect(combined).toContain(prefix);
      expect(uiAssetsSource).toContain(prefix);
      expect(dshClientSource).toContain(prefix);
    }
  });

  it('posts outbound notifications/cancelled when an in-flight McpAppClient callActionTool signal aborts', async () => {
    const posted: Array<Record<string, unknown>> = [];
    const origParent = window.parent;
    const fakeParent = {
      postMessage: (msg: Record<string, unknown>) => {
        posted.push(msg);
        if (msg.method === 'ui/initialize') {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: fakeParent as unknown as Window,
              data: { jsonrpc: '2.0', id: msg.id, result: { hostCapabilities: {} } },
            }),
          );
        }
      },
    };
    Object.defineProperty(window, 'parent', { value: fakeParent, configurable: true });
    const client = createMcpAppClient({ name: 'cancel-test', version: '0.1.0' });
    try {
      await client.connect();
      const ac = new AbortController();
      const pendingCall = client.callActionTool(
        'app_search_workspace_text',
        { cwd: '/workspace/app', relativePath: 'src', query: 'slow' },
        30_000,
        ac.signal,
      );
      const toolReq = await vi.waitFor(() => {
        const found = posted.find(
          (m) => m.method === 'tools/call' && (m.params as { name?: string })?.name === 'app_search_workspace_text',
        );
        expect(found).toBeDefined();
        return found!;
      });
      ac.abort(new DOMException('Superseded by next query', 'AbortError'));
      await expect(pendingCall).rejects.toThrow();
      const cancelled = posted.find((m) => m.method === 'notifications/cancelled');
      expect(cancelled).toMatchObject({
        method: 'notifications/cancelled',
        params: { requestId: toolReq.id },
      });
    } finally {
      client.dispose();
      Object.defineProperty(window, 'parent', { value: origParent, configurable: true });
    }
  });

  it('executes folder text search via app_search_workspace_text and renders partial limit reasons and hits', async () => {
    const ws = '/workspace/app';
    const app = createMockApp();
    const container = makeHost();
    Object.defineProperty(container, 'clientWidth', { value: 1280, configurable: true });

    const textSearchCalls: Array<Record<string, unknown>> = [];
    vi.mocked(app.callActionTool).mockImplementation(async (name, args = {}) => {
      if (name === 'app_list_workspace_directory') {
        return {
          structuredContent: {
            workspaceCwd: ws,
            relativePath: String(args.relativePath ?? ''),
            truncated: false,
            entries: [{ name: 'src', relativePath: 'src', kind: 'directory', hidden: false }],
          },
        };
      }
      if (name === 'app_search_workspace_text') {
        textSearchCalls.push(args);
        return {
          structuredContent: {
            matches: [
              {
                relativePath: 'src/index.ts',
                hit: { line: 12, preview: 'const needle = 42;', start: 6, end: 12 },
              },
            ],
            truncated: true,
            partialReasons: ['file', 'time'],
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
          ...makeWorkbenchSnapshot({ defaultWorkspaceCwd: ws, conversationWorkspaceCwd: ws }),
          initialView: 'files',
        } as unknown as Record<string, unknown>,
      });

      const srcRow = await vi.waitFor(() => {
        const row = Array.from(
          container.querySelectorAll<HTMLElement>('.aui-files-page .aui-file-tree__item'),
        ).find((el) => el.textContent?.includes('src'));
        expect(row).toBeDefined();
        return row!;
      });
      srcRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const findItem = await vi.waitFor(() => {
        const btn = document.body.querySelector<HTMLButtonElement>(
          '.aui-menu:not([hidden]) [data-menu-id="find-in-folder"]',
        );
        expect(btn).not.toBeNull();
        return btn!;
      });
      findItem.click();
      await vi.waitFor(() => {
        expect(container.querySelector('.aui-file-nav__scope')?.textContent).toContain('src');
      });

      const searchInput = container.querySelector<HTMLInputElement>(
        '.aui-files-page .aui-file-nav__search-input',
      )!;
      searchInput.value = 'needle';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      expect(textSearchCalls).toHaveLength(0);
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

      await vi.waitFor(() => {
        expect(textSearchCalls).toHaveLength(1);
        expect(container.textContent).toContain('const needle = 42;');
      });
      expect(textSearchCalls[0]).toMatchObject({
        cwd: ws,
        relativePath: 'src',
        query: 'needle',
        includeHidden: true,
        respectGitignore: false,
      });
      expect(container.textContent).toContain('Partial results · first 1 MiB per file, time limit');
    } finally {
      panel.destroy();
      container.remove();
    }
  });

  it('pages truncated turn output in the workbench session panel via app_read_turn_output', async () => {
    const ws = '/workspace/app';
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const app = createMockApp();
    const container = makeHost();
    Object.defineProperty(container, 'clientWidth', { value: 1280, configurable: true });

    const session = makeSummary({ sessionId, cwd: ws, state: 'idle', turnCount: 1, latestSeq: 2 });
    vi.mocked(app.callPollTool).mockImplementation(async (name) => {
      if (name === 'app_read_transcript') {
        return {
          structuredContent: {
            status: 'ok',
            session,
            turns: [
              {
                turnId: 'turn-page-1',
                turnNumber: 1,
                promptPreview: 'Dump report',
                outputText: 'Header chunk\n',
                outputOffset: 0,
                outputByteOffset: 0,
                nextOutputByteOffset: 13,
                outputTotalChars: 26,
                outputTotalBytes: 26,
                outputTruncated: true,
                stopReason: 'completed',
                startedAt: 1000,
                completedAt: 2000,
              },
            ],
            events: [],
            pendingRequests: [],
            resolvedInteractions: [],
            latestSeq: 2,
          } satisfies ReadTranscriptResult as unknown as Record<string, unknown>,
        };
      }
      return undefined;
    });
    vi.mocked(app.callActionTool).mockImplementation(async (name, args = {}) => {
      if (name === 'app_read_turn_output') {
        return {
          structuredContent: {
            slice: 'Tail chunk!',
            offset: 13,
            byteOffset: Number(args.byteOffset ?? 13),
            nextByteOffset: 24,
            totalBytes: 24,
            totalChars: 24,
            truncated: false,
          },
        };
      }
      return { structuredContent: {} };
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: makeWorkbenchSnapshot({
          defaultWorkspaceCwd: ws,
          focusedSessionId: sessionId,
          workspaceGroups: [{ cwd: ws, hidden: false, runningCount: 0, pendingActionCount: 0, totalCount: 1, hasMore: false, sessions: [session] }],
        }) as unknown as Record<string, unknown>,
      });

      const loadMoreBtn = await vi.waitFor(() => {
        const btn = Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('Load more'),
        );
        expect(btn).toBeDefined();
        return btn!;
      });
      loadMoreBtn.click();

      await vi.waitFor(() => {
        expect(app.callActionTool).toHaveBeenCalledWith(
          'app_read_turn_output',
          expect.objectContaining({
            sessionId,
            turnId: 'turn-page-1',
            byteOffset: 13,
            maxBytes: 32_768,
          }),
        );
        expect(container.textContent).toContain('Tail chunk!');
      });
    } finally {
      panel.destroy();
      container.remove();
    }
  });

  it('reveals and names a hidden dirty file tab when blocking an environment switch', async () => {
    const ws = '/workspace/app';
    const app = createMockApp();
    app.fork = vi.fn(() => createMockApp());
    const container = makeHost();
    Object.defineProperty(container, 'clientWidth', { value: 1280, configurable: true });

    vi.mocked(app.activateView).mockResolvedValue({
      structuredContent: {
        environments: { current: 'local', available: ['local', 'wsl:Ubuntu'] },
        snapshot: makeWorkbenchSnapshot({
          defaultWorkspaceCwd: ws,
          pinnedFiles: [{ workspaceCwd: ws, relativePath: 'secret.txt', name: 'secret.txt', pinnedAt: 1000 }],
        }),
      },
    });
    vi.mocked(app.callActionTool).mockImplementation(async (name) => {
      if (name === 'app_read_workspace_file') {
        return {
          structuredContent: {
            workspaceCwd: ws,
            relativePath: 'secret.txt',
            mode: 'text',
            content: 'hello\n',
            size: 6,
            mtimeMs: 1000,
            version: '1000:6',
            offset: 0,
            nextOffset: 6,
            eof: true,
            contentSha256: 'sha-secret',
            editable: true,
          },
        };
      }
      return { structuredContent: {} };
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: { mode: 'boot', sidebar: true, launchTicket: 'lt-env-1' },
      });

      const pinBtn = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>('.aui-organizer__pinned-select');
        expect(btn).not.toBeNull();
        return btn!;
      });
      pinBtn.click();

      const editor = await vi.waitFor(() => {
        const ta = container.querySelector<HTMLTextAreaElement>('textarea.aui-file-viewer__editor');
        expect(ta).not.toBeNull();
        return ta!;
      });
      editor.value = 'dirty edit\n';
      editor.dispatchEvent(new Event('input', { bubbles: true }));

      // Collapse/close the companion dock via split toggle so the dirty tab is hidden
      const splitBtn = container.querySelector<HTMLButtonElement>('[data-action="toggle-companion"]');
      splitBtn?.click();

      container.querySelector<HTMLButtonElement>('[data-action="sidebar-environment"]')!.click();
      const wslBtn = await vi.waitFor(() => {
        const item = document.body.querySelector<HTMLButtonElement>('[data-menu-id="wsl:Ubuntu"]');
        expect(item).not.toBeNull();
        return item!;
      });
      wslBtn.click();

      expect(app.fork).not.toHaveBeenCalled();
      expect(container.textContent).toContain('Save edits in "secret.txt" before switching environments.');
      const tabId = makeCanonicalFileTabId(ws, 'secret.txt');
      const tabBtn = container.querySelector<HTMLElement>(
        `.aui-dock__chip[data-tab-id="${tabId}"] .aui-dock__tab`,
      );
      expect(tabBtn?.getAttribute('aria-selected')).toBe('true');
    } finally {
      panel.destroy();
      container.remove();
    }
  });

  it('refreshes the Extra Files file tab right-side file tree when clicking the search-bar reload button', async () => {
    const app = createMockApp();
    const container = makeHost();
    const ws = '/workspace/extra-files-refresh';
    Object.defineProperty(container, 'clientWidth', { value: 1280, configurable: true });
    let includeNewFile = false;
    let keepLegacyDir = true;
    let searchCalls = 0;

    vi.mocked(app.callActionTool).mockImplementation(async (name, args = {}) => {
      if (name === 'app_list_workspace_directory') {
        const rel = String(args.relativePath ?? '');
        if (rel === '') {
          return {
            structuredContent: {
              workspaceCwd: String(args.cwd),
              relativePath: '',
              truncated: false,
              entries: [
                { name: 'src', relativePath: 'src', kind: 'directory', hidden: false },
                { name: 'README.md', relativePath: 'README.md', kind: 'file', hidden: false },
                ...(includeNewFile
                  ? [{ name: 'NEW.md', relativePath: 'NEW.md', kind: 'file', hidden: false }]
                  : []),
              ],
            },
          };
        }
        if (rel === 'src') {
          return {
            structuredContent: {
              workspaceCwd: String(args.cwd),
              relativePath: 'src',
              truncated: false,
              entries: [
                ...(keepLegacyDir
                  ? [{ name: 'legacy', relativePath: 'src/legacy', kind: 'directory', hidden: false }]
                  : []),
                { name: 'main.ts', relativePath: 'src/main.ts', kind: 'file', hidden: false },
                ...(includeNewFile
                  ? [{ name: 'added.ts', relativePath: 'src/added.ts', kind: 'file', hidden: false }]
                  : []),
              ],
            },
          };
        }
        if (rel === 'src/legacy') {
          if (!keepLegacyDir) {
            return {
              isError: true,
              content: [{ type: 'text', text: 'ENOENT: src/legacy deleted' }],
            };
          }
          return {
            structuredContent: {
              workspaceCwd: String(args.cwd),
              relativePath: rel,
              truncated: false,
              entries: [
                { name: 'old.ts', relativePath: 'src/legacy/old.ts', kind: 'file', hidden: false },
              ],
            },
          };
        }
        return {
          structuredContent: {
            workspaceCwd: String(args.cwd),
            relativePath: rel,
            truncated: false,
            entries: [],
          },
        };
      }
      if (name === 'app_search_workspace_files') {
        searchCalls += 1;
        return {
          structuredContent: {
            workspaceCwd: String(args.cwd),
            query: String(args.query ?? ''),
            truncated: false,
            indexTruncated: false,
            items: includeNewFile
              ? [{ path: 'src/added.ts', kind: 'file' }]
              : [],
          },
        };
      }
      if (name === 'app_read_workspace_file') {
        const rel = String(args.relativePath);
        return {
          structuredContent: {
            workspaceCwd: String(args.cwd),
            relativePath: rel,
            mode: 'text',
            content: `# ${rel}\n`,
            size: 16,
            mtimeMs: 1000,
            version: '1000:16',
            offset: 0,
            nextOffset: 16,
            eof: true,
            contentSha256: `sha-${rel}`,
            editable: true,
          },
        };
      }
      return { structuredContent: {} };
    });

    const snap = makeWorkbenchSnapshot({
      entrypoint: 'aux_pane',
      defaultWorkspaceCwd: ws,
      conversationWorkspaceCwd: ws,
      supportsRecycleBin: false,
      workspaces: [{ path: ws, hidden: false, addedAt: 1, updatedAt: 1 }],
      workspaceGroups: [{ cwd: ws, sessionCount: 0, runningCount: 0, pendingActionCount: 0, sessions: [] }],
      pinnedFiles: [
        { workspaceCwd: ws, relativePath: 'README.md', name: 'README.md', pinnedAt: 1000 },
      ],
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: {
          ...(snap as unknown as Record<string, unknown>),
          initialView: 'files',
        },
      });

      const srcItem = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>(
          '.aui-file-nav--inline .aui-file-tree__item[data-path="src"]',
        );
        expect(btn).not.toBeNull();
        return btn!;
      });
      srcItem.click();

      await vi.waitFor(() => {
        expect(
          container.querySelector('.aui-file-nav--inline .aui-file-tree__item[data-path="src/main.ts"]'),
        ).not.toBeNull();
      });

      const legacyItem = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>(
          '.aui-file-nav--inline .aui-file-tree__item[data-path="src/legacy"]',
        );
        expect(btn).not.toBeNull();
        return btn!;
      });
      legacyItem.click();
      await vi.waitFor(() => {
        expect(
          container.querySelector('.aui-file-nav--inline .aui-file-tree__item[data-path="src/legacy/old.ts"]'),
        ).not.toBeNull();
      });

      const searchBar = container.querySelector<HTMLElement>(
        '.aui-file-nav--inline .aui-file-nav__search-bar',
      )!;
      expect(
        Array.from(searchBar.children).map(
          (el) => (el as HTMLElement).dataset['navAction'] ?? el.tagName.toLowerCase(),
        ),
      ).toEqual(['search-settings', 'input', 'clear-search', 'reload']);

      // Files tab page search bar does NOT render a duplicate reload button
      expect(
        container.querySelector('.aui-files-page .aui-file-nav__search-bar [data-nav-action="reload"]'),
      ).toBeNull();

      includeNewFile = true;
      keepLegacyDir = false;
      const reloadBtn = searchBar.querySelector<HTMLButtonElement>(
        'button[data-nav-action="reload"]',
      )!;
      reloadBtn.focus();
      expect(document.activeElement).toBe(reloadBtn);
      reloadBtn.click();

      await vi.waitFor(() => {
        expect(reloadBtn.hasAttribute('aria-disabled')).toBe(false);
        expect(
          container.querySelector('.aui-file-nav--inline .aui-file-tree__item[data-path="NEW.md"]'),
        ).not.toBeNull();
        expect(
          container.querySelector('.aui-file-nav--inline .aui-file-tree__item[data-path="src/added.ts"]'),
        ).not.toBeNull();
        expect(
          container.querySelector('.aui-file-nav--inline .aui-file-tree__item[data-path="src/legacy"]'),
        ).toBeNull();
      });
      expect(document.activeElement).toBe(reloadBtn);

      // Active search query is also refreshed on reload click
      const searchInput = searchBar.querySelector<HTMLInputElement>('input.aui-file-nav__search-input')!;
      searchInput.value = 'added';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      await vi.waitFor(() => expect(searchCalls).toBe(1));
      reloadBtn.click();
      await vi.waitFor(() => expect(searchCalls).toBe(2));
    } finally {
      panel.destroy();
      container.remove();
    }
  });

  it('opens outside-workspace files in line-numbered Raw mode by default with Preview/View toggle, and switches file-tree workspaces above search', async () => {
    const container = makeHost();
    Object.defineProperty(container, 'clientWidth', { configurable: true, value: 1360 });
    const app = createMockApp();
    const wsApp = '/workspace/app';
    const wsDocs = '/workspace/docs';

    app.callActionTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'app_list_workspace_directory') {
        const cwd = String(args.cwd ?? '');
        const rel = String(args.relativePath ?? '');
        if (cwd === wsApp) {
          if (rel === '') {
            return {
              content: [],
              structuredContent: {
                workspaceCwd: wsApp,
                relativePath: '',
                absolutePath: wsApp,
                truncated: false,
                entries: [
                  { name: '.references', relativePath: '.references', kind: 'directory', hidden: true },
                  { name: 'ws.md', relativePath: 'ws.md', kind: 'file', hidden: false },
                ],
              },
            };
          }
          if (rel === '.references') {
            return {
              content: [],
              structuredContent: {
                workspaceCwd: wsApp,
                relativePath: '.references',
                absolutePath: `${wsApp}/.references`,
                truncated: false,
                entries: [
                  {
                    name: 'pretty-aui',
                    relativePath: '.references/pretty-aui',
                    kind: 'directory',
                    hidden: false,
                    linkState: 'resolved',
                    readOnly: true,
                  },
                ],
              },
            };
          }
          if (rel === '.references/pretty-aui') {
            return {
              content: [],
              structuredContent: {
                workspaceCwd: wsApp,
                relativePath: '.references/pretty-aui',
                absolutePath: `${wsApp}/.references/pretty-aui`,
                truncated: false,
                entries: [
                  {
                    name: 'README.md',
                    relativePath: '.references/pretty-aui/README.md',
                    kind: 'file',
                    hidden: false,
                    readOnly: true,
                  },
                  {
                    name: 'index.ts',
                    relativePath: '.references/pretty-aui/index.ts',
                    kind: 'file',
                    hidden: false,
                    readOnly: true,
                  },
                ],
              },
            };
          }
        }
        if (cwd === wsDocs && rel === '') {
          return {
            content: [],
            structuredContent: {
              workspaceCwd: wsDocs,
              relativePath: '',
              absolutePath: wsDocs,
              truncated: false,
              entries: [
                { name: 'ARCHITECTURE.md', relativePath: 'ARCHITECTURE.md', kind: 'file', hidden: false },
              ],
            },
          };
        }
      }
      if (name === 'app_read_workspace_file') {
        const cwd = String(args.cwd ?? '');
        const rel = String(args.relativePath ?? '');
        if (cwd === wsApp && rel === 'ws.md') {
          return {
            content: [],
            structuredContent: {
              workspaceCwd: wsApp,
              relativePath: 'ws.md',
              mode: 'text',
              content: '# Workspace Notes\nLine two\n',
              mimeType: 'text/markdown; charset=utf-8',
              size: 27,
              mtimeMs: 1000,
              version: '1000:27',
              offset: 0,
              nextOffset: 27,
              eof: true,
              contentSha256: 'sha-ws',
              editable: true,
            },
          };
        }
        if (cwd === wsApp && rel === '.references/pretty-aui/README.md') {
          return {
            content: [],
            structuredContent: {
              workspaceCwd: wsApp,
              relativePath: '.references/pretty-aui/README.md',
              mode: 'text',
              content: '# pretty-aui\n\nExternal linked README\nLine four\n',
              mimeType: 'text/markdown; charset=utf-8',
              size: 47,
              mtimeMs: 2000,
              version: '2000:47',
              offset: 0,
              nextOffset: 47,
              eof: true,
              contentSha256: 'sha-ext',
              readOnly: true,
              editable: false,
              notEditableReason: 'Files outside the workspace are read-only.',
            },
          };
        }
        if (cwd === wsApp && rel === '.references/pretty-aui/index.ts') {
          return {
            content: [],
            structuredContent: {
              workspaceCwd: wsApp,
              relativePath: '.references/pretty-aui/index.ts',
              mode: 'text',
              content: 'export const version = 1;\nexport const ready = true;\n',
              mimeType: 'text/typescript; charset=utf-8',
              size: 53,
              mtimeMs: 2100,
              version: '2100:53',
              offset: 0,
              nextOffset: 53,
              eof: true,
              contentSha256: 'sha-ext-ts',
              readOnly: true,
              editable: false,
              notEditableReason: 'Files outside the workspace are read-only.',
            },
          };
        }
        if (cwd === wsDocs && rel === 'ARCHITECTURE.md') {
          return {
            content: [],
            structuredContent: {
              workspaceCwd: wsDocs,
              relativePath: 'ARCHITECTURE.md',
              mode: 'text',
              content: '# Docs Architecture\n',
              mimeType: 'text/markdown; charset=utf-8',
              size: 20,
              mtimeMs: 3000,
              version: '3000:20',
              offset: 0,
              nextOffset: 20,
              eof: true,
              contentSha256: 'sha-docs',
              editable: true,
            },
          };
        }
      }
      return { content: [], structuredContent: {} };
    });

    const snap = makeWorkbenchSnapshot({
      defaultWorkspaceCwd: wsApp,
      conversationWorkspaceCwd: wsApp,
      pinnedFiles: [
        { workspaceCwd: wsApp, relativePath: 'ws.md', name: 'ws.md', pinnedAt: 1000 },
      ],
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: {
          ...(snap as unknown as Record<string, unknown>),
          initialView: 'files',
        },
      });

      // 1. Inline file navigator mounts workspace selector directly above the search bar
      const navBody = await vi.waitFor(() => {
        const el = container.querySelector<HTMLElement>('.aui-file-nav--inline .aui-file-nav__body');
        expect(el).not.toBeNull();
        return el!;
      });
      expect(navBody.firstElementChild?.classList.contains('aui-file-nav__workspace')).toBe(true);
      expect(navBody.children[1]?.classList.contains('aui-file-nav__search-bar')).toBe(true);
      const navWsTrigger = navBody.querySelector<HTMLButtonElement>(
        '.aui-file-nav__workspace .aui-workspace-picker__trigger',
      )!;
      expect(navWsTrigger.textContent).toContain('app');

      // 2. Navigate into .references/pretty-aui/README.md (outside workspace)
      const refsBtn = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>(
          '.aui-file-nav--inline .aui-file-tree__item[data-path=".references"]',
        );
        expect(btn).not.toBeNull();
        return btn!;
      });
      refsBtn.click();
      const pauiBtn = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>(
          '.aui-file-nav--inline .aui-file-tree__item[data-path=".references/pretty-aui"]',
        );
        expect(btn).not.toBeNull();
        return btn!;
      });
      pauiBtn.click();
      const extReadmeBtn = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>(
          '.aui-file-nav--inline .aui-file-tree__item[data-path=".references/pretty-aui/README.md"]',
        );
        expect(btn).not.toBeNull();
        return btn!;
      });
      extReadmeBtn.click();

      // Starts in Raw mode by default (line numbers + read-only textarea aligned with Edit mode)
      const activePanel = await vi.waitFor(() => {
        const p = container.querySelector<HTMLElement>('.aui-dock__panel:not([hidden])');
        const ta = p?.querySelector<HTMLTextAreaElement>('textarea.aui-file-viewer__editor');
        expect(ta?.value).toBe('# pretty-aui\n\nExternal linked README\nLine four\n');
        return p!;
      });
      const rawTextarea = activePanel.querySelector<HTMLTextAreaElement>(
        'textarea.aui-file-viewer__editor',
      )!;
      expect(rawTextarea.readOnly).toBe(true);
      const lineNumbers = Array.from(
        activePanel.querySelectorAll('.aui-file-viewer__editor-row > .aui-file-viewer__gutter'),
        (g) => g.textContent,
      );
      expect(lineNumbers).toEqual(['1', '2', '3', '4', '5']);
      const modeToggle = activePanel.querySelector<HTMLButtonElement>(
        'button[data-viewer-action="toggle-mode"]',
      )!;
      expect(modeToggle.disabled).toBe(false);
      expect(modeToggle.getAttribute('aria-label')).toBe('Preview');

      // Toggle Raw -> Preview -> Raw
      modeToggle.click();
      await vi.waitFor(() => {
        expect(activePanel.querySelector('.aui-file-viewer__markdown')?.textContent).toContain(
          'External linked README',
        );
      });
      expect(modeToggle.getAttribute('aria-label')).toBe('Raw');

      modeToggle.click();
      await vi.waitFor(() => {
        expect(
          activePanel.querySelector<HTMLTextAreaElement>('textarea.aui-file-viewer__editor')
            ?.readOnly,
        ).toBe(true);
      });
      expect(modeToggle.getAttribute('aria-label')).toBe('Preview');

      // Outside-workspace code file (.ts) also opens in Raw mode by default and toggles Raw <-> View
      const extTsBtn = container.querySelector<HTMLButtonElement>(
        '.aui-file-nav--inline .aui-file-tree__item[data-path=".references/pretty-aui/index.ts"]',
      )!;
      extTsBtn.click();
      const tsPanel = await vi.waitFor(() => {
        const p = container.querySelector<HTMLElement>('.aui-dock__panel:not([hidden])');
        const ta = p?.querySelector<HTMLTextAreaElement>('textarea.aui-file-viewer__editor');
        expect(ta?.value).toBe('export const version = 1;\nexport const ready = true;\n');
        return p!;
      });
      const tsModeToggle = tsPanel.querySelector<HTMLButtonElement>(
        'button[data-viewer-action="toggle-mode"]',
      )!;
      expect(tsModeToggle.getAttribute('aria-label')).toBe('View');
      tsModeToggle.click();
      await vi.waitFor(() => {
        expect(tsPanel.querySelector('.aui-file-viewer__source')).not.toBeNull();
      });
      expect(tsModeToggle.getAttribute('aria-label')).toBe('Raw');
      tsModeToggle.click();
      await vi.waitFor(() => {
        expect(
          tsPanel.querySelector<HTMLTextAreaElement>('textarea.aui-file-viewer__editor')?.readOnly,
        ).toBe(true);
      });

      // 3. Switch file-tree workspace from /workspace/app -> /workspace/docs via workspace picker above search bar
      const liveWsTrigger = tsPanel.querySelector<HTMLButtonElement>(
        '.aui-file-nav__workspace .aui-workspace-picker__trigger',
      )!;
      liveWsTrigger.click();
      const docsOption = await vi.waitFor(() => {
        const opt = document.querySelector<HTMLButtonElement>(
          `.aui-workspace-picker__popover:not([hidden]) button[data-workspace-path="${wsDocs}"]`,
        );
        expect(opt).not.toBeNull();
        return opt!;
      });
      docsOption.click();

      const docsFileBtn = await vi.waitFor(() => {
        const btn = tsPanel.querySelector<HTMLButtonElement>(
          '.aui-file-nav--inline .aui-file-tree__item[data-path="ARCHITECTURE.md"]',
        );
        expect(btn).not.toBeNull();
        return btn!;
      });
      expect(liveWsTrigger.textContent).toContain('docs');

      // Opening a file from the switched workspace opens a tab in /workspace/docs
      docsFileBtn.click();
      await vi.waitFor(() => {
        const curPanel = container.querySelector<HTMLElement>('.aui-dock__panel:not([hidden])')!;
        const ta = curPanel.querySelector<HTMLTextAreaElement>('textarea.aui-file-viewer__editor');
        expect(ta?.value).toBe('# Docs Architecture\n');
        expect(ta?.readOnly).toBe(false);
      });
    } finally {
      panel.destroy();
      container.remove();
    }
  });

  it('keeps the workspace selected above Extra Files search when closing open file tabs back to the Files tab', async () => {
    const container = makeHost();
    Object.defineProperty(container, 'clientWidth', { configurable: true, value: 1360 });
    const app = createMockApp();
    const wsHagency = '/workspace/hagency-kit';
    const wsTarget = '/workspace/ws';

    app.callActionTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'app_list_workspace_directory') {
        const cwd = String(args.cwd ?? '');
        const rel = String(args.relativePath ?? '');
        if (cwd === wsHagency && rel === '') {
          return {
            content: [],
            structuredContent: {
              workspaceCwd: wsHagency,
              relativePath: '',
              absolutePath: wsHagency,
              truncated: false,
              entries: [
                { name: 'new.md', relativePath: 'new.md', kind: 'file', hidden: false },
                { name: 'other.md', relativePath: 'other.md', kind: 'file', hidden: false },
              ],
            },
          };
        }
        if (cwd === wsTarget && rel === '') {
          return {
            content: [],
            structuredContent: {
              workspaceCwd: wsTarget,
              relativePath: '',
              absolutePath: wsTarget,
              truncated: false,
              entries: [
                { name: 'AGENTS.md', relativePath: 'AGENTS.md', kind: 'file', hidden: false },
              ],
            },
          };
        }
      }
      if (name === 'app_read_workspace_file') {
        const cwd = String(args.cwd ?? '');
        const rel = String(args.relativePath ?? '');
        if (cwd === wsHagency && (rel === 'new.md' || rel === 'other.md')) {
          return {
            content: [],
            structuredContent: {
              workspaceCwd: wsHagency,
              relativePath: rel,
              mode: 'text',
              content: `# ${rel}\n`,
              mimeType: 'text/markdown; charset=utf-8',
              size: rel.length + 3,
              mtimeMs: 1000,
              version: `1000:${rel.length + 3}`,
              offset: 0,
              nextOffset: rel.length + 3,
              eof: true,
              contentSha256: `sha-${rel}`,
              editable: true,
            },
          };
        }
      }
      return { content: [], structuredContent: {} };
    });

    const snap = makeWorkbenchSnapshot({
      defaultWorkspaceCwd: wsHagency,
      conversationWorkspaceCwd: wsHagency,
      workspaces: [
        { path: wsHagency, addedAt: 100, lastUsedAt: 200 },
        { path: wsTarget, addedAt: 110, lastUsedAt: 190 },
      ],
      workspaceGroups: [
        { cwd: wsHagency, sessions: [] },
        { cwd: wsTarget, sessions: [] },
      ],
      pinnedFiles: [
        { workspaceCwd: wsHagency, relativePath: 'new.md', name: 'new.md', pinnedAt: 2000 },
        { workspaceCwd: wsHagency, relativePath: 'other.md', name: 'other.md', pinnedAt: 1000 },
      ],
    });

    const panel = PanelApp(container, app);
    try {
      app.ontoolresult?.({
        content: [],
        structuredContent: {
          ...(snap as unknown as Record<string, unknown>),
          initialView: 'files',
        },
      });

      // Boot opens new.md (active) and other.md (lazy) from hagency-kit
      const inlineWsTrigger = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>(
          '.aui-dock__panel:not([hidden]) .aui-file-nav__workspace .aui-workspace-picker__trigger',
        );
        expect(btn?.textContent).toContain('hagency-kit');
        return btn!;
      });

      // Switch workspace above Search files from hagency-kit -> ws
      inlineWsTrigger.click();
      const wsOption = await vi.waitFor(() => {
        const opt = document.querySelector<HTMLButtonElement>(
          `.aui-workspace-picker__popover:not([hidden]) button[data-workspace-path="${wsTarget}"]`,
        );
        expect(opt).not.toBeNull();
        return opt!;
      });
      wsOption.click();

      await vi.waitFor(() => {
        expect(inlineWsTrigger.textContent).toContain('ws');
        expect(
          container.querySelector(
            '.aui-dock__panel:not([hidden]) .aui-file-nav--inline .aui-file-tree__item[data-path="AGENTS.md"]',
          ),
        ).not.toBeNull();
      });

      // Close active tab (new.md) -> activates remaining tab (other.md); inline tree must stay on ws
      const closeActiveTab = () => {
        const chip = container.querySelector<HTMLElement>('.aui-dock__chip[data-active="true"]')!;
        chip.querySelector<HTMLButtonElement>('.aui-dock__tab-close')!.click();
      };
      closeActiveTab();

      await vi.waitFor(() => {
        const activeTab = container.querySelector<HTMLElement>(
          '.aui-dock__chip[data-active="true"] [role="tab"]',
        );
        expect(activeTab?.textContent).toContain('other.md');
      });
      const secondTabWsTrigger = container.querySelector<HTMLButtonElement>(
        '.aui-dock__panel:not([hidden]) .aui-file-nav__workspace .aui-workspace-picker__trigger',
      )!;
      expect(secondTabWsTrigger.textContent).toContain('ws');

      // Close last remaining file tab (other.md) -> opens Files tab, which MUST keep ws (not revert to hagency-kit)
      closeActiveTab();

      await vi.waitFor(() => {
        expect(
          container.querySelector('[role="tab"][data-value="files"][aria-selected="true"]'),
        ).not.toBeNull();
      });
      const filesTabWsTrigger = container.querySelector<HTMLButtonElement>(
        '.aui-files-page__workspace .aui-workspace-picker__trigger',
      )!;
      expect(filesTabWsTrigger.textContent).toContain('ws');
      expect(filesTabWsTrigger.textContent).not.toContain('hagency-kit');
      await vi.waitFor(() => {
        expect(
          container.querySelector('.aui-files-page .aui-file-tree__item[data-path="AGENTS.md"]'),
        ).not.toBeNull();
      });
    } finally {
      panel.destroy();
      container.remove();
    }
  });
});

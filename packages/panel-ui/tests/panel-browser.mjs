import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import {
  deleteWorkspaceEntry,
  listWorkspaceDirectory,
  readWorkspaceFile,
  writeWorkspaceFile,
} from '../../extra-core/dist/state/workspace-files.js';
import { searchWorkspaceText } from '../../extra-core/dist/state/workspace-text-search.js';
import { CARD_HTML, VIEWER_HTML, WORKBENCH_HTML } from '../../host-mcp/dist/generated/ui-assets.js';

const screenshotDir = process.env.AUDIT_SCREENSHOT_DIR
  ? resolve(process.env.AUDIT_SCREENSHOT_DIR)
  : '';
if (screenshotDir) {
  mkdirSync(screenshotDir, { recursive: true });
}

function injectBootNonce(html, bootNonce) {
  const tag = `<meta name="extra-view-boot" content="${bootNonce}">`;
  return html.replace(/<meta\s+name="extra-view-boot"\s+content="[^"]*">/i, tag);
}

function relativeLuminance([r, g, b]) {
  const chan = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
}

function contrastRatio(rgbA, rgbB) {
  const l1 = relativeLuminance(rgbA);
  const l2 = relativeLuminance(rgbB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function parseRgb(str) {
  const m = /rgba?\(([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(str);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  const ok = /oklab\(([-+eE\d.]+)\s+([-+eE\d.]+)\s+([-+eE\d.]+)/.exec(str);
  if (ok) {
    const L = Number(ok[1]);
    const a = Number(ok[2]);
    const b = Number(ok[3]);
    const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = L - 0.0894841775 * a - 1.291485548 * b;
    const l = l_ * l_ * l_;
    const mLin = m_ * m_ * m_;
    const s = s_ * s_ * s_;
    const toByte = (x) => {
      const c = Math.max(0, Math.min(1, x));
      const v = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
      return Math.round(v * 255);
    };
    return [
      toByte(4.0767416621 * l - 3.3077115913 * mLin + 0.2309699292 * s),
      toByte(-1.2684380046 * l + 2.6097574011 * mLin - 0.3413193965 * s),
      toByte(-0.0041960863 * l - 0.7034186147 * mLin + 1.707614701 * s),
    ];
  }
  return [0, 0, 0];
}

let browser;

before(async () => {
  browser = await chromium.launch();
});

after(() => browser?.close());

/**
 * Mounts real built `WORKBENCH_HTML`, `VIEWER_HTML`, or `CARD_HTML` inside a real sandboxed
 * `<iframe srcdoc="...">` and drives it through authentic MCP Apps JSON-RPC `postMessage`
 * with two-legged `(bootNonce, launchTicket) -> app_activate_view` lease verification!
 */
async function mountIframeApp(
  t,
  {
    rawHtml,
    codex = false,
    bootNonce,
    launchTicket,
    expectedViewClass,
    leaseScope,
    entrypoint = 'global',
    viewport = { width: 1280, height: 800 },
    hasTouch = false,
    theme = 'dark',
    hostStyleVars = {},
    initialResultPayload,
    onToolCall,
  },
) {
  const page = await browser.newPage({
    viewport,
    hasTouch,
    colorScheme: theme,
  });
  t.after(() => page.close());

  const consoleLogs = [];
  const secretTokens = [bootNonce, launchTicket, `ls_secret_${expectedViewClass}_999`];
  page.on('console', (msg) => {
    consoleLogs.push(msg.text());
  });

  const html = codex ? rawHtml.replace('<html ', '<html data-host="codex" ') : rawHtml;
  const stampedHtml = injectBootNonce(html, bootNonce);
  const toolResult = (payload) => codex
    ? { content: [], _meta: { 'extra.hagency/bootstrap': payload } }
    : { content: [], structuredContent: payload };
  const hostRequests = [];
  await page.setContent(
    '<!doctype html><html><head><style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;display:block;}</style></head><body><iframe id="app-frame" sandbox="allow-scripts allow-forms"></iframe></body></html>',
  );

  let leaseExpiredSim = false;
  const leaseToken = `ls_secret_${expectedViewClass}_999`;
  const rpcCalls = [];

  await page.exposeFunction('__hostHandleFrameRpc', async (msg) => {
    if (!msg || msg.jsonrpc !== '2.0') return null;
    if (codex && msg.method?.startsWith('ui/')) hostRequests.push(msg);
    if (msg.method === 'ui/request-display-mode') return { id: msg.id, result: { mode: msg.params.mode } };
    if (msg.method === 'ui/initialize') {
      const hasConvCaps = entrypoint === 'aux_pane' || entrypoint === 'card' || leaseScope === 'session_scoped';
      return {
        id: msg.id,
        result: {
          hostCapabilities: hasConvCaps
            ? { message: {}, updateModelContext: {}, openLinks: {} }
            : { openLinks: {} },
          hostContext: {
            ...(codex && { displayMode: 'inline', availableDisplayModes: ['inline', 'fullscreen'] }),
            theme,
            styles: { variables: hostStyleVars },
          },
        },
      };
    }
    if (msg.method === 'ui/notifications/initialized') {
      setTimeout(() => {
        page
          .evaluate((payload) => {
            const frame = document.getElementById('app-frame');
            frame.contentWindow.postMessage(
              {
                jsonrpc: '2.0',
                method: 'ui/notifications/tool-result',
                params: payload,
              },
              '*',
            );
          }, toolResult(initialResultPayload))
          .catch(() => {});
      }, 10);
      return null;
    }
    if (msg.method === 'ui/update-model-context' || msg.method === 'ui/message') {
      return { id: msg.id, result: {} };
    }
    if (msg.method === 'com.google.antigravity/toggle-aux-pane') {
      return { id: msg.id, result: {} };
    }
    if (msg.method === 'tools/call') {
      const p = msg.params || {};
      rpcCalls.push(p);
      const name = p.name;
      // Exact Antigravity host bridge behavior: iframe-supplied `params._meta` is NEVER forwarded;
      // `__viewAuth` is consumed and stripped from `arguments` at server ingress.
      const rawArgs = p.arguments || {};
      const { __viewAuth: viewAuth, ...args } = rawArgs;
      const hostMeta = {};

      // Enforce zero bare tokens in tool arguments
      for (const forbidden of ['leaseToken', 'bootNonce', 'launchTicket']) {
        if (forbidden in args) {
          return {
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: `AUTH_POLICY_VIOLATION: ${forbidden} in arguments` }],
            },
          };
        }
      }

      if (name === (codex ? 'open_workbench' : 'open_side_chat') ||
          (codex && ['open_side_chat', 'open_files'].includes(name))) {
        return { id: msg.id, result: toolResult({ mode: 'boot', protocolVersion: 2, launchTicket }) };
      }

      if (name === 'app_activate_view') {
        const act = viewAuth || {};
        if (act.bootNonce !== bootNonce || act.launchTicket !== launchTicket) {
          return {
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'UI_BOOT_INVALID: Handshake mismatch' }],
            },
          };
        }
        leaseExpiredSim = false;
        const activatedBody = await onToolCall(name, args, act);
        if (activatedBody?.isError) return { id: msg.id, result: activatedBody };
        return {
          id: msg.id,
          result: {
            structuredContent: {
              viewClass: expectedViewClass,
              leaseScope,
              entrypoint,
              leaseToken,
              ...activatedBody,
            },
          },
        };
      }

      if (name.startsWith('app_')) {
        if (leaseExpiredSim || !viewAuth || viewAuth.leaseToken !== leaseToken) {
          return {
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'UI_LEASE_EXPIRED: Lease token expired' }],
            },
          };
        }
      }

      const out = await onToolCall(name, args, hostMeta);
      return {
        id: msg.id,
        result: out?.isError ? out : { structuredContent: out },
      };
    }
    return { id: msg.id, result: {} };
  });

  await page.evaluate((srcdoc) => {
    const frame = document.getElementById('app-frame');
    window.addEventListener('message', async (ev) => {
      if (ev.source !== frame.contentWindow) return;
      const reply = await window.__hostHandleFrameRpc(ev.data);
      if (reply && reply.id !== undefined) {
        frame.contentWindow.postMessage({ jsonrpc: '2.0', ...reply }, '*');
      }
    });
    frame.srcdoc = srcdoc;
  }, stampedHtml);

  const frame = page.frameLocator('#app-frame');
  const assertZeroTokenConsoleLeak = () => {
    const combined = consoleLogs.join('\n');
    for (const secret of secretTokens) {
      assert.equal(
        combined.includes(secret),
        false,
        `Console leaked secret token "${secret}": ${combined}`,
      );
    }
  };

  return {
    page,
    frame,
    rpcCalls,
    hostRequests,
    expireLease() {
      leaseExpiredSim = true;
    },
    assertZeroTokenConsoleLeak,
  };
}

function buildSampleWorkbenchFixture({ entrypoint = 'global', approval = false } = {}) {
  const now = Date.now();
  const sessionA = {
    sessionId: '11111111-1111-4111-8111-111111111111',
    role: 'side_chat',
    sideChatAccess: 'ui_private',
    title: 'Refactor Extra Harness UI',
    revision: 1,
    agentId: 'dsh',
    driver: 'acp',
    targetId: 'dsh',
    nativeSessionId: 'ses-dsh-1',
    activeGeneration: 1,
    resolvedRuntime: 'linux',
    cwd: '/mnt/d/Projects/pretty-aui',
    reviewLocked: false,
    permissionTier: 'full-access',
    model: 'deepseek-reasoner',
    effort: 'high',
    state: approval ? 'requires_action' : 'idle',
    activeTurnId: approval ? 'turn-1' : undefined,
    canSend: !approval,
    capabilities: { steer: true, resume: true },
    allowedActions: {
      canSend: !approval,
      canSteer: approval,
      canInterrupt: approval,
      canRespond: approval,
      canClose: true,
      canDelete: true,
      canEditChoices: true,
      canEditMetadata: true,
      canAckWake: false,
    },
    turnCount: 1,
    latestSeq: 3,
    pendingRequestCount: approval ? 1 : 0,
    createdAt: now - 300_000,
    updatedAt: now - 120_000,
  };

  const subSession = {
    sessionId: '22222222-2222-4222-8222-222222222222',
    role: 'subagent',
    name: 'security-auditor',
    title: 'Audit Lease Tombstones',
    revision: 1,
    agentId: 'codex',
    driver: 'codex',
    targetId: 'codex',
    nativeSessionId: 'thr-sub-1',
    activeGeneration: 1,
    resolvedRuntime: 'linux',
    cwd: '/mnt/d/Projects/alpha/client',
    reviewLocked: true,
    permissionTier: 'read-only',
    model: 'gpt-5.4',
    effort: 'high',
    state: 'idle',
    canSend: false,
    capabilities: { steer: true, resume: true },
    allowedActions: {
      canSend: false,
      canSteer: false,
      canInterrupt: false,
      canRespond: false,
      canClose: false,
      canDelete: false,
      canEditChoices: false,
      canEditMetadata: false,
      canAckWake: false,
    },
    turnCount: 1,
    latestSeq: 2,
    pendingRequestCount: 0,
    createdAt: now - 600_000,
    updatedAt: now - 240_000,
  };

  const snapshot = {
    scopeMode: 'workbench',
    protocolVersion: 2,
    stateRevision: 1,
    entrypoint,
    ...(entrypoint === 'aux_pane' ? { ownerConversationId: 'conv-host-1' } : {}),
    defaultWorkspaceCwd: '/mnt/d/Projects/pretty-aui',
    globalConfigPath: '/home/dev/.config/hagency/harness-plugins.json',
    globalConfigFileUri: 'file:///home/dev/.config/hagency/harness-plugins.json',
    workspaces: [
      { path: '/mnt/d/Projects/pretty-aui', hidden: false, addedAt: 1000, updatedAt: 3000 },
      { path: '/mnt/d/Projects/alpha/client', hidden: false, addedAt: 1000, updatedAt: 2500 },
      { path: '/mnt/d/Projects/beta/client', hidden: false, addedAt: 1000, updatedAt: 2000 },
    ],
    workspaceGroups: [
      {
        cwd: '/mnt/d/Projects/pretty-aui',
        sessionCount: 1,
        runningCount: 0,
        pendingActionCount: approval ? 1 : 0,
        sessions: [sessionA],
      },
      {
        cwd: '/mnt/d/Projects/alpha/client',
        sessionCount: 1,
        runningCount: 0,
        pendingActionCount: 0,
        sessions: [subSession],
      },
      {
        cwd: '/mnt/d/Projects/beta/client',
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
      { id: 'dsh', driver: 'acp', label: 'DeepSeek Harness', available: true, runtime: 'linux' },
      { id: 'opencode', driver: 'acp', label: 'OpenCode (ACP)', available: true, runtime: 'linux' },
      { id: 'codex', driver: 'codex', label: 'OpenAI Codex', available: true, runtime: 'linux' },
    ],
    activeAgentId: 'dsh',
    catalog: {
      driver: 'acp',
      targetId: 'dsh',
      origin: 'probed',
      supportsModelSelection: true,
      supportsEffortSelection: true,
      models: [
        {
          id: 'deepseek-reasoner',
          label: 'DeepSeek / DeepSeek Reasoner',
          isDefault: true,
          efforts: [
            { id: 'low', label: 'low' },
            { id: 'medium', label: 'medium' },
            { id: 'high', label: 'high' },
            { id: 'xhigh', label: 'xhigh' },
          ],
          defaultEffort: 'high',
        },
        {
          id: 'deepseek-chat',
          label: 'DeepSeek / DeepSeek V4 Chat',
          efforts: [{ id: 'medium', label: 'medium' }, { id: 'high', label: 'high' }],
        },
        { id: 'openai/gpt-5.4', label: 'OpenAI / GPT-5.4', efforts: [{ id: 'high', label: 'high' }] },
        { id: 'anthropic/claude-4.5', label: 'Anthropic / Claude 4.5', efforts: [{ id: 'high', label: 'high' }] },
        { id: 'google/gemini-2.5-pro', label: 'Google / Gemini 2.5 Pro', efforts: [{ id: 'high', label: 'high' }] },
      ],
    },
    effectiveGlobal: {
      agentId: 'dsh',
      driverId: 'acp',
      targetId: 'dsh',
      targetProvenance: 'global',
      runtime: 'auto',
      runtimeProvenance: 'global',
      effectiveTier: 'full-access',
      tierProvenance: 'global',
      model: 'deepseek-reasoner',
      effort: 'high',
    },
    effectiveSubagent: {
      agentId: 'dsh',
      driverId: 'acp',
      targetId: 'dsh',
      targetProvenance: 'global',
      runtime: 'auto',
      runtimeProvenance: 'global',
      effectiveTier: 'workspace-write',
      tierProvenance: 'global',
      model: 'deepseek-reasoner',
      effort: 'high',
    },
    preferences: {
      global: {
        scope: 'global',
        defaultAgent: 'dsh',
        agentOverridden: true,
        effectiveDefaultAgent: 'dsh',
        defaultPermissionTier: 'full-access',
        permissionTierOverridden: true,
        workspaceNarrowedPermissionTier: 'workspace-write',
        runtime: 'auto',
        defaultModel: 'deepseek-reasoner',
        modelOverridden: true,
        defaultEffort: 'high',
        effortOverridden: true,
        targetDefaults: {
          dsh: { defaultModel: 'deepseek-reasoner', defaultEffort: 'high' },
        },
      },
      subagent: {
        scope: 'subagent',
        agentOverridden: false,
        effectiveDefaultAgent: 'dsh',
        defaultPermissionTier: 'full-access',
        permissionTierOverridden: false,
        workspaceNarrowedPermissionTier: 'workspace-write',
        runtime: 'auto',
        defaultModel: 'deepseek-reasoner',
        modelOverridden: false,
        defaultEffort: 'high',
        effortOverridden: false,
      },
      general: {
        retainTranscripts: true,
        acpRuntime: 'auto',
        codexRuntime: 'auto',
      },
    },
    ...(entrypoint === 'aux_pane'
      ? {
          mainContextPreview: {
            source: 'main_chat',
            ownerConversationId: 'conv-host-1',
            throughByteOffset: 4096,
            digest: 'sha256-main-4096',
            messageCount: 6,
            byteLength: 1420,
          },
        }
      : {}),
  };

  const sentSessions = new Map();
  let pendingRequests = approval
    ? [
        {
          requestId: 'req-1',
          sessionId: sessionA.sessionId,
          turnId: 'turn-1',
          kind: 'permission',
          title: 'Execute Playwright visual suite',
          detailsPreview: 'node --test packages/panel-ui/tests/panel-browser.mjs',
          options: [
            { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', label: 'Deny', kind: 'reject_once' },
          ],
        },
      ]
    : [];

  return {
    sessionA,
    subSession,
    snapshot,
    handleCall(name, args) {
      if (name === 'app_activate_view') {
        return { snapshot };
      }
      if (name === 'app_get_workbench_state') {
        return snapshot;
      }
      if (name === 'app_query_workbench_sessions') {
        if (args.includeSubagents !== false) {
          return {
            stateRevision: 2,
            workspaceGroups: snapshot.workspaceGroups,
            pinnedSessions: snapshot.pinnedSessions,
            pinnedFiles: snapshot.pinnedFiles,
          };
        }
        return {
          stateRevision: 2,
          workspaceGroups: [
            snapshot.workspaceGroups[0],
            {
              ...snapshot.workspaceGroups[1],
              sessionCount: 0,
              sessions: [],
            },
            snapshot.workspaceGroups[2],
          ],
          pinnedSessions: snapshot.pinnedSessions,
          pinnedFiles: snapshot.pinnedFiles,
        };
      }
      if (name === 'app_preview_context_seed') {
        return {
          preview: {
            source: args.source,
            sourceSessionId: args.sourceSessionId,
            ownerConversationId: 'conv-host-1',
            throughSeq: 3,
            throughByteOffset: 4096,
            digest: 'sha256-peer-3',
            messageCount: 3,
            byteLength: 620,
          },
        };
      }
      if (name === 'app_read_transcript') {
        const sentSess = sentSessions.get(args.sessionId);
        if (sentSess) {
          return {
            status: 'live',
            epochId: 'ep-sent',
            stateRevision: snapshot.stateRevision,
            session: sentSess.summary,
            cursor: 2,
            baseline: { epochId: 'ep-sent', scopeKey: 'recent:50', turnsRevision: 1 },
            events: [],
            pendingRequests: [],
            turns: sentSess.turns,
          };
        }
        const target = args.sessionId === subSession.sessionId ? subSession : sessionA;
        return {
          status: 'live',
          epochId: 'ep1',
          stateRevision: snapshot.stateRevision,
          session: target,
          cursor: 3,
          baseline: {
            epochId: 'ep1',
            scopeKey: args.scope === 'card' ? `pinned_turn:${args.focusTurnId || 'turn-1'}` : 'recent:50',
            turnsRevision: 1,
          },
          events: [
            {
              seq: 1,
              timestamp: 1200,
              turnId: 'turn-1',
              payload: {
                type: 'tool_call',
                toolCallId: 'call-1',
                title: 'Read packages/cli/DESIGN.md',
                kind: 'read',
                status: 'completed',
              },
            },
          ],
          pendingRequests: target.sessionId === sessionA.sessionId ? pendingRequests : [],
          turns: [
            {
              turnId: 'turn-1',
              turnNumber: 1,
              origin: target.role === 'subagent' ? 'parent' : 'user_side',
              promptText: 'Verify unified Extra Harness workbench geometry and lease isolation.',
              permissionTier: target.permissionTier,
              model: target.model,
              effort: target.effort,
              startedAt: 1000,
              ...(approval && target.sessionId === sessionA.sessionId
                ? {}
                : { completedAt: 2800, stopReason: 'completed' }),
              outputText:
                'Unified Extra Harness and Extra Side Chat share one responsive 3-column workbench with two-legged _meta leases and native privacy tombstones.',
            },
          ],
        };
      }
      if (name === 'app_list_directory') {
        const cur = args.path || '/mnt/d/Projects';
        return {
          path: cur,
          parentPath: cur === '/' ? undefined : '/mnt/d',
          home: '/home/dev',
          crumbs: [
            { label: '/', path: '/' },
            { label: 'mnt', path: '/mnt' },
            { label: 'd', path: '/mnt/d' },
            { label: 'Projects', path: cur },
          ],
          entries: [
            { name: 'pretty-aui', path: '/mnt/d/Projects/pretty-aui', hidden: false },
            { name: 'deepseek-harness', path: '/mnt/d/Projects/deepseek-harness', hidden: false },
            { name: '.local', path: '/mnt/d/Projects/.local', hidden: true },
          ],
          truncated: false,
        };
      }
      if (name === 'app_register_workspace') {
        const added = { path: args.path, hidden: false, addedAt: 4000, updatedAt: 4000 };
        if (!snapshot.workspaces.some((w) => w.path === args.path)) {
          snapshot.workspaces.push(added);
          snapshot.workspaceGroups.push({
            cwd: args.path,
            sessionCount: 0,
            runningCount: 0,
            pendingActionCount: 0,
            sessions: [],
          });
        }
        snapshot.stateRevision += 1;
        return { stateRevision: snapshot.stateRevision, workspace: added };
      }
      if (name === 'app_probe_catalog') {
        return snapshot.catalog;
      }
      if (name === 'app_set_global_preferences') {
        const patch = args.patch || {};
        if (typeof patch.defaultAgent === 'string' && patch.defaultAgent) {
          snapshot.preferences.global.defaultAgent = patch.defaultAgent;
          snapshot.preferences.global.effectiveDefaultAgent = patch.defaultAgent;
          snapshot.preferences.global.agentOverridden = true;
          snapshot.activeAgentId = patch.defaultAgent;
          snapshot.effectiveGlobal.agentId = patch.defaultAgent;
          snapshot.effectiveGlobal.targetId = patch.defaultAgent;
          snapshot.effectiveGlobal.driverId = patch.defaultAgent === 'codex' ? 'codex' : 'acp';
          if (!snapshot.preferences.subagent.agentOverridden) {
            snapshot.preferences.subagent.effectiveDefaultAgent = patch.defaultAgent;
            snapshot.effectiveSubagent.agentId = patch.defaultAgent;
            snapshot.effectiveSubagent.targetId = patch.defaultAgent;
            snapshot.effectiveSubagent.driverId = patch.defaultAgent === 'codex' ? 'codex' : 'acp';
          }
        }
        if (typeof patch.defaultPermissionTier === 'string') {
          snapshot.preferences.global.defaultPermissionTier = patch.defaultPermissionTier;
          snapshot.preferences.global.permissionTierOverridden = true;
          snapshot.effectiveGlobal.effectiveTier = patch.defaultPermissionTier;
        }
        if (patch.codex) {
          snapshot.preferences.global.codexDefaults = {
            ...(snapshot.preferences.global.codexDefaults || {}),
          };
          if ('defaultModel' in patch.codex) {
            if (patch.codex.defaultModel) {
              snapshot.preferences.global.codexDefaults.defaultModel = patch.codex.defaultModel;
            } else {
              delete snapshot.preferences.global.codexDefaults.defaultModel;
            }
          }
          if ('defaultEffort' in patch.codex) {
            if (patch.codex.defaultEffort) {
              snapshot.preferences.global.codexDefaults.defaultEffort = patch.codex.defaultEffort;
            } else {
              delete snapshot.preferences.global.codexDefaults.defaultEffort;
            }
          }
        }
        if (patch.acp && patch.acp.targetDefaults) {
          snapshot.preferences.global.targetDefaults = {
            ...(snapshot.preferences.global.targetDefaults || {}),
          };
          for (const [tid, tpatch] of Object.entries(patch.acp.targetDefaults)) {
            if (!tpatch) {
              delete snapshot.preferences.global.targetDefaults[tid];
              continue;
            }
            const cur = { ...(snapshot.preferences.global.targetDefaults[tid] || {}) };
            if ('defaultModel' in tpatch) {
              if (tpatch.defaultModel) cur.defaultModel = tpatch.defaultModel;
              else delete cur.defaultModel;
            }
            if ('defaultEffort' in tpatch) {
              if (tpatch.defaultEffort) cur.defaultEffort = tpatch.defaultEffort;
              else delete cur.defaultEffort;
            }
            snapshot.preferences.global.targetDefaults[tid] = cur;
          }
        }
        const curAg = snapshot.preferences.global.effectiveDefaultAgent;
        const curDefaults =
          curAg === 'codex'
            ? snapshot.preferences.global.codexDefaults
            : snapshot.preferences.global.targetDefaults?.[curAg];
        snapshot.preferences.global.defaultModel = curDefaults?.defaultModel;
        snapshot.preferences.global.defaultEffort = curDefaults?.defaultEffort;
        snapshot.effectiveGlobal.model = curDefaults?.defaultModel;
        snapshot.effectiveGlobal.effort = curDefaults?.defaultEffort;
        snapshot.stateRevision += 1;
        return snapshot;
      }
      if (name === 'app_respond_session') {
        pendingRequests = [];
        sessionA.state = 'idle';
        sessionA.pendingRequestCount = 0;
        return { session: sessionA };
      }
      if (name === 'app_delete_session') {
        snapshot.stateRevision += 1;
        for (const grp of snapshot.workspaceGroups) {
          grp.sessions = grp.sessions.filter((s) => s.sessionId !== args.sessionId);
          grp.sessionCount = grp.sessions.length;
          grp.runningCount = 0;
          grp.pendingActionCount = 0;
        }
        return {
          deleted: true,
          sessionId: args.sessionId,
          stateRevision: snapshot.stateRevision,
        };
      }
      if (name === 'app_send_session_message') {
        const sid = args.sessionId || `33333333-3333-4333-8333-${String(sentSessions.size + 1).padStart(12, '0')}`;
        const summary = {
          ...sessionA,
          sessionId: sid,
          cwd: args.cwd || sessionA.cwd,
          title: String(args.message || 'New session'),
          state: 'idle',
          canSend: true,
          turnCount: 1,
          latestSeq: 2,
          pendingRequestCount: 0,
        };
        sentSessions.set(sid, {
          summary,
          turns: [
            {
              turnId: 'turn-1',
              turnNumber: 1,
              origin: 'user_side',
              promptText: String(args.message || ''),
              permissionTier: args.permissionTier || 'workspace-write',
              model: sessionA.model,
              effort: sessionA.effort,
              startedAt: 3000,
              completedAt: 3500,
              stopReason: 'completed',
              outputText: 'Verified destination workspace defaults.',
            },
          ],
        });
        snapshot.stateRevision += 1;
        return { status: 'settled', turnId: 'turn-1', session: summary };
      }
      return {};
    },
  };
}

test('Wide 3-column Extra Harness workbench (1280x800 -> 900x800 -> 440x640 -> 1280x800): lossless CSS parking, dual-pane Extra Side Chat split, pending approval card preservation, lease reconnect, and zero console token leak', async (t) => {
  const fixture = buildSampleWorkbenchFixture({ entrypoint: 'global', approval: true });
  const env = await mountIframeApp(t, {
    rawHtml: WORKBENCH_HTML,
    bootNonce: 'bn_wb_wide_1',
    launchTicket: 'lt_wb_wide_1',
    expectedViewClass: 'workbench',
    leaseScope: 'workbench',
    entrypoint: 'global',
    viewport: { width: 1280, height: 800 },
    theme: 'dark',
    initialResultPayload: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_wb_wide_1' },
    onToolCall: (name, args) => fixture.handleCall(name, args),
  });

  const { page, frame } = env;
  await frame.locator('.aui-workbench[data-layout-mode="wide"]').waitFor();

  // Verify wide 1280px geometry: Left Sidebar open (280px), topbar redundant buttons hidden, Extra Side Chat button visible,WorkspacePicker left of AgentPicker
  const wideMetrics = await frame.locator('.aui-workbench').evaluate((wb) => {
    const sidebar = wb.querySelector('.aui-workbench__sidebar');
    const primary = wb.querySelector('.aui-workbench__primary');
    const headerActions = primary.querySelector('.aui-composer__header-actions');
    const wsBtn = headerActions.querySelector('.aui-workspace-picker__trigger');
    const agentBtn = headerActions.querySelectorAll('.aui-composer__select-trigger')[1];
    const splitBtn = primary.querySelector('button[data-action="toggle-companion-split"]');
    const prefsBtn = primary.querySelector('button[data-action="open-preferences"]');
    const attachBtn = primary.querySelector('button[data-action="attach-context"]');
    const collapseBtn = sidebar.querySelector('button[data-action="collapse-sidebar"]');
    const newSessionBtn = sidebar.querySelector('button[data-action="sidebar-new-session"]');
    const wsHeading = sidebar.querySelector('.aui-organizer-tree__heading');
    const searchBtn = sidebar.querySelector('button[data-tree-action="search"]');
    const viewOptsBtn = sidebar.querySelector('button[data-tree-action="view-options"]');
    const addWsBtn = sidebar.querySelector('button[data-tree-action="add-workspace"]');
    const firstGroupLabel = sidebar.querySelector('.aui-organizer__group-label');
    const firstRowTitle = sidebar.querySelector('.aui-organizer__title-clip > span');
    return {
      sidebarHidden: sidebar.hidden,
      sidebarWidth: Math.round(sidebar.getBoundingClientRect().width),
      primaryWidth: Math.round(primary.getBoundingClientRect().width),
      collapseAboveNewSession:
        collapseBtn.getBoundingClientRect().bottom <= newSessionBtn.getBoundingClientRect().top + 2,
      newSessionFullWidth: Math.round(newSessionBtn.getBoundingClientRect().width) >= 240,
      wsHeadingText: wsHeading?.textContent?.trim(),
      headerIconsOrdered:
        searchBtn.getBoundingClientRect().right <= viewOptsBtn.getBoundingClientRect().left + 4 &&
        viewOptsBtn.getBoundingClientRect().right <= addWsBtn.getBoundingClientRect().left + 4,
      rowAlignedWithGroupLabel:
        Math.abs(
          firstRowTitle.getBoundingClientRect().left - firstGroupLabel.getBoundingClientRect().left,
        ) <= 2,
      wsLeftOfAgent: wsBtn.getBoundingClientRect().right <= agentBtn.getBoundingClientRect().left + 2,
      splitVisible: !splitBtn.hidden,
      splitTextEmpty: (splitBtn.textContent ?? '').trim() === '',
      prefsHiddenWhenSidebarOpen: prefsBtn.hidden,
      attachHiddenOnGlobal: attachBtn.hidden,
      horizontalOverflow:
        wb.ownerDocument.documentElement.scrollWidth - wb.ownerDocument.documentElement.clientWidth,
    };
  });
  assert.equal(wideMetrics.sidebarHidden, false);
  assert.equal(wideMetrics.sidebarWidth, 280);
  assert.ok(wideMetrics.primaryWidth >= 380);
  assert.equal(wideMetrics.collapseAboveNewSession, true);
  assert.equal(wideMetrics.newSessionFullWidth, true);
  assert.equal(wideMetrics.wsHeadingText, 'Workspaces');
  assert.equal(wideMetrics.headerIconsOrdered, true);
  assert.equal(wideMetrics.rowAlignedWithGroupLabel, true);
  assert.equal(wideMetrics.wsLeftOfAgent, true);
  assert.equal(wideMetrics.splitVisible, true);
  assert.equal(wideMetrics.splitTextEmpty, true, 'Right-panel toggle button must be icon-only (zero label text)');
  assert.equal(wideMetrics.prefsHiddenWhenSidebarOpen, true);
  assert.equal(wideMetrics.attachHiddenOnGlobal, true);
  assert.equal(wideMetrics.horizontalOverflow, 0);
  assert.equal(
    await frame.locator('.panel-primary-pane button[data-aui-new-session]').isVisible(),
    false,
    'Primary topbar New button must be deduplicated when left sidebar is open',
  );

  // Select sessionA in left-rail tree so pending approval card mounts in primary pane
  await frame.locator('.aui-organizer-tree .aui-organizer__row-select').first().click();
  await frame.getByRole('button', { name: 'Allow once' }).waitFor();

  // Click top-right icon-only right-panel toggle -> opens dedicated Start guide (NOT auto-opening Side Chat + Files), then picking Side Chat replaces Start with Side Chat + Left chat context · 3 messages pill!
  await frame.locator('button[data-action="toggle-companion-split"]').click();
  await frame.locator('.aui-dock__tab[data-value="guide"][aria-selected="true"]').waitFor();
  assert.equal(await frame.locator('.aui-dock__tab[data-value="side-chat"]').count(), 0);
  assert.equal(await frame.locator('.aui-dock__tab[data-value="files"]').count(), 0);
  await frame.locator('.aui-dock-guide__entry[data-guide-entry="side-chat"]').click();
  await frame.locator('.aui-dock__tab[data-value="side-chat"][aria-selected="true"]').waitFor();
  assert.equal(await frame.locator('.aui-dock__tab[data-value="guide"]').count(), 0);
  await frame.locator('.panel-companion-pane .seeded-context-pill').waitFor();
  const pillText = await frame.locator('.panel-companion-pane .seeded-context-pill').textContent();
  assert.ok(pillText.includes('Left chat context · 3 messages'), pillText);

  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, 'workbench-3col-dark.png') });
  }

  // Type unsent drafts into BOTH primary (steer/input) and companion composers + stage a file in companion
  const compTextarea = frame.locator('.panel-companion-pane textarea.aui-composer__textarea');
  await compTextarea.fill('Companion split unsent draft across breakpoints');
  await frame.locator('.panel-companion-pane').evaluate((pane) => {
    const inputs = [...pane.querySelectorAll('.aui-composer input[type="file"]')];
    const fileInp = inputs.find((i) => !i.accept);
    const f = new File(['notes'], 'notes.txt', { type: 'text/plain' });
    Object.defineProperty(fileInp, 'files', { value: [f], configurable: true });
    fileInp.dispatchEvent(new Event('change'));
  });
  await frame.locator('.panel-companion-pane .aui-composer__file-name').waitFor();

  // Continuous resize: 1280x800 -> 900x800 (<1024 auto-collapses sidebar, keeps companion open) -> 440x640 (<768 parks sidebar & companion) -> 1280x800
  await page.setViewportSize({ width: 900, height: 800 });
  await frame
    .locator('.aui-workbench[data-sidebar-open="false"][data-companion-open="true"]')
    .waitFor();
  assert.equal(
    await frame.locator('.panel-primary-pane button[data-aui-new-session]').isVisible(),
    true,
    'Primary topbar New button must reappear when left sidebar collapses',
  );

  await page.setViewportSize({ width: 440, height: 640 });
  await frame.locator('.aui-workbench[data-layout-mode="narrow"]').waitFor();
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, 'extra-side-chat-narrow-dark.png') });
  }

  await page.setViewportSize({ width: 1280, height: 800 });
  await frame
    .locator('.aui-workbench[data-layout-mode="wide"][data-sidebar-open="true"][data-companion-open="true"]')
    .waitFor();

  // Verify ZERO loss of companion draft, staged file attachment, and primary pending approval card!
  assert.equal(await compTextarea.inputValue(), 'Companion split unsent draft across breakpoints');
  assert.equal(
    await frame.locator('.panel-companion-pane .aui-composer__file-name').textContent(),
    'notes.txt',
  );
  await frame.getByRole('button', { name: 'Allow once' }).waitFor();

  // Simulate UI_LEASE_EXPIRED while Settings modal is open -> verify ZERO lease banner is rendered, open modal & draft stay undisturbed, and background RPC silently reconnects + retries!
  await frame.locator('button[data-action="sidebar-open-settings"]').click();
  await frame.locator('dialog.aui-settings[open]').waitFor();
  const prevActivateCount = env.rpcCalls.filter((c) => c.name === 'app_activate_view').length;
  const prevOpenSideChatCount = env.rpcCalls.filter((c) => c.name === 'open_side_chat').length;
  env.expireLease();

  const deadline = Date.now() + 5_000;
  while (
    env.rpcCalls.filter((c) => c.name === 'app_activate_view').length <= prevActivateCount &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(
    env.rpcCalls.filter((c) => c.name === 'open_side_chat').length > prevOpenSideChatCount,
    'Expected silent open_side_chat ticket refresh after UI_LEASE_EXPIRED',
  );
  assert.ok(
    env.rpcCalls.filter((c) => c.name === 'app_activate_view').length > prevActivateCount,
    'Expected silent app_activate_view lease renewal after UI_LEASE_EXPIRED',
  );
  assert.equal(
    await frame.locator('[data-lease-expired="true"]').count(),
    0,
    'Lease expiry must reconnect silently without displaying a lease-expired banner',
  );
  assert.equal(
    await frame.locator('button[data-action="reconnect-lease"]').count(),
    0,
    'Manual Reconnect lease button must never render',
  );
  assert.equal(
    await frame.locator('dialog.aui-settings[open]').isVisible(),
    true,
    'Open Settings modal must remain undisturbed across silent background lease reconnect',
  );
  assert.equal(await compTextarea.inputValue(), 'Companion split unsent draft across breakpoints');
  await frame.locator('dialog.aui-settings[open] button[aria-label="Close"]').click();
  await frame.locator('dialog.aui-settings[open]').waitFor({ state: 'hidden' });

  env.assertZeroTokenConsoleLeak();
});

test('Keyboard & ARIA accessibility + Light & Pure-Black (#000000) themes: WorkspacePicker suffixes, DirectoryPicker modal, 3-section SettingsDialog (0 <select>), Subagents filter, and zero focus borders', async (t) => {
  const lightFixture = buildSampleWorkbenchFixture({ entrypoint: 'aux_pane' });
  const lightEnv = await mountIframeApp(t, {
    rawHtml: WORKBENCH_HTML,
    bootNonce: 'bn_wb_light_1',
    launchTicket: 'lt_wb_light_1',
    expectedViewClass: 'workbench',
    leaseScope: 'workbench',
    entrypoint: 'aux_pane',
    viewport: { width: 1280, height: 800 },
    theme: 'light',
    initialResultPayload: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_wb_light_1' },
    onToolCall: (name, args) => lightFixture.handleCall(name, args),
  });

  const { page: lightPage, frame: lightFrame } = lightEnv;
  await lightFrame.locator('.aui-workbench[data-layout-mode="wide"]').waitFor();
  await lightFrame.locator('.seeded-context-pill').waitFor();

  if (screenshotDir) {
    await lightPage.screenshot({ path: join(screenshotDir, 'workbench-3col-light.png') });
  }

  // 1. Open WorkspacePicker in primary pane -> verify distinguishingPathSuffixes (alpha/client vs beta/client), borderless search focus, keyboard ArrowDown & Escape
  const wsTrigger = lightFrame.locator('.panel-primary-pane .aui-workspace-picker__trigger');
  await wsTrigger.click();
  const wsSearch = lightFrame.locator('.aui-workspace-picker__popover input.aui-picker-search');
  await wsSearch.waitFor();
  await wsSearch.fill('client');
  const suffixes = await lightFrame
    .locator('.aui-workspace-picker__option .aui-workspace-picker__suffix')
    .allTextContents();
  assert.deepEqual(suffixes, ['alpha/client', 'beta/client']);
  const wsSearchOutline = await wsSearch.evaluate((el) => getComputedStyle(el).outlineStyle);
  assert.equal(wsSearchOutline, 'none');
  await lightPage.keyboard.press('Escape');

  // 2. Open DirectoryPicker via Workspaces header Add workspace button -> verify modal dialog, breadcrumbs, folder list, Escape close
  await lightFrame.locator('button[data-tree-action="add-workspace"]').click();
  const dirDialog = lightFrame.locator('dialog.aui-directory-picker[open]');
  await dirDialog.waitFor();
  await lightFrame.locator('.aui-directory-picker__entry').first().waitFor();
  if (screenshotDir) {
    await lightPage.screenshot({ path: join(screenshotDir, 'directory-picker-light.png') });
  }
  const location = dirDialog.locator('[aria-current="location"]');
  assert.equal(await location.getAttribute('title'), '/mnt/d/Projects/pretty-aui');
  const pathInput = dirDialog.getByRole('textbox', { name: 'Directory path' });
  const editPath = dirDialog.getByRole('button', { name: 'Edit path', exact: true });
  const separators = dirDialog.locator('.aui-directory-picker__crumb-sep');
  assert.deepEqual(await separators.allTextContents(), ['>', '>', '>']);
  assert.equal(await editPath.textContent(), '');
  assert.equal(await editPath.locator('svg').count(), 1);
  const originalCalls = lightEnv.rpcCalls.filter(c => c.name === 'app_list_directory').length;
  for (const target of [location, separators.first(), editPath]) {
    await target.click();
    await pathInput.waitFor({ timeout: 3000 });
    assert.equal(await pathInput.evaluate(el => el.matches(':focus') && el.value.slice(el.selectionStart, el.selectionEnd)),
      '/mnt/d/Projects/pretty-aui');
    await pathInput.press('Escape');
    assert.ok(await (target === location ? location : editPath).evaluate(el => el.matches(':focus')));
  }
  assert.equal(lightEnv.rpcCalls.filter(c => c.name === 'app_list_directory').length, originalCalls);
  const row = dirDialog.getByRole('button', { name: 'deepseek-harness', exact: true });
  const box = await row.boundingBox();
  const before = lightEnv.rpcCalls.filter(c => c.name === 'app_list_directory').length;
  await row.click();
  await dirDialog.locator('[aria-current="location"][title="/mnt/d/Projects/deepseek-harness"]').waitFor({ timeout: 3000 });
  // Playwright defaults separate click calls to detail=1. Send the second press after the new rows mount.
  await lightPage.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await lightPage.mouse.down({ clickCount: 2 });
  await lightPage.mouse.up({ clickCount: 2 });
  await lightPage.waitForTimeout(80);
  assert.equal(lightEnv.rpcCalls.filter(c => c.name === 'app_list_directory').length, before + 1);
  await lightPage.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await lightPage.waitForTimeout(80);
  assert.equal(lightEnv.rpcCalls.filter(c => c.name === 'app_list_directory').length, before + 2);
  assert.equal(await dirDialog.getByRole('button', { name: 'Open', exact: true }).isEnabled(), true);
  await lightPage.keyboard.press('Escape');
  await dirDialog.waitFor({ state: 'hidden' });

  // 3. Expand inline search in Workspaces header (borderless input, visible container focus-visible ring) -> Escape collapses -> open View options menu (Subagents + Archived)
  await lightFrame.locator('button[data-tree-action="search"]').click();
  const treeSearch = lightFrame.locator('.aui-organizer-tree__search');
  await treeSearch.waitFor();
  assert.equal(await treeSearch.evaluate((el) => getComputedStyle(el).outlineStyle), 'none');
  await lightPage.keyboard.press('Shift+Tab');
  await lightPage.keyboard.press('Tab');
  assert.equal(
    await lightFrame
      .locator('.aui-organizer-tree__search-box')
      .evaluate((el) => getComputedStyle(el).outlineStyle),
    'solid',
  );
  await lightPage.keyboard.press('Escape');
  await lightFrame.locator('.aui-organizer-tree__header[data-search-open="false"]').waitFor();

  // Subagent session is listed by default; toggling Subagents off hides it, toggling back on restores it, and clicking switches directly to it
  await lightFrame.locator('.aui-organizer__row-select', { hasText: 'Audit Lease Tombstones' }).waitFor();
  await lightFrame.locator('button[data-tree-action="view-options"]').click();
  await lightFrame.locator('.aui-menu__item[data-menu-id="archived"]').waitFor();
  if (screenshotDir) {
    await lightPage.screenshot({ path: join(screenshotDir, 'sidebar-view-options-light.png') });
  }
  await lightFrame.locator('.aui-menu__item[data-menu-id="filter-toggle"]').click();
  await lightFrame
    .locator('.aui-organizer__row-select', { hasText: 'Audit Lease Tombstones' })
    .waitFor({ state: 'hidden' });
  await lightFrame.locator('button[data-tree-action="view-options"]').click();
  await lightFrame.locator('.aui-menu__item[data-menu-id="filter-toggle"]').click();
  await lightFrame.locator('.aui-organizer__row-select', { hasText: 'Audit Lease Tombstones' }).waitFor();
  await lightFrame.locator('.aui-organizer__row-select', { hasText: 'Audit Lease Tombstones' }).click();
  await lightFrame.locator('.panel-primary-pane .aui-composer__readonly-pill').first().waitFor();
  lightEnv.assertZeroTokenConsoleLeak();

  // 4. Pure-black (#000000) theme + 3-section SettingsDialog (0 native <select>) + WCAG AA contrast >= 4.5
  const blackFixture = buildSampleWorkbenchFixture({ entrypoint: 'aux_pane' });
  const blackEnv = await mountIframeApp(t, {
    rawHtml: WORKBENCH_HTML,
    bootNonce: 'bn_wb_black_1',
    launchTicket: 'lt_wb_black_1',
    expectedViewClass: 'workbench',
    leaseScope: 'workbench',
    entrypoint: 'aux_pane',
    viewport: { width: 1280, height: 800 },
    theme: 'dark',
    hostStyleVars: {
      '--color-background-primary': '#000000',
      '--color-text-primary': '#f1f5f9',
    },
    initialResultPayload: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_wb_black_1' },
    onToolCall: (name, args) => blackFixture.handleCall(name, args),
  });

  const { page: blackPage, frame: blackFrame } = blackEnv;
  await blackFrame.locator('.aui-workbench').waitFor();

  await blackFrame.locator('button[data-action="sidebar-open-settings"]').click();
  const settingsDlg = blackFrame.locator('dialog.aui-settings[open]');
  await settingsDlg.waitFor();

  // Verify General opens first, then click Agent tab below General
  await settingsDlg.locator('button[data-section="agent"]').click();
  await settingsDlg.locator('[data-section-pane="agent"]:not([hidden])').waitFor();

  const settingsMetrics = await settingsDlg.evaluate((dlg) => {
    const bodyBg = getComputedStyle(dlg.ownerDocument.body).backgroundColor;
    const dlgStyle = getComputedStyle(dlg);
    const agentPane = dlg.querySelector('[data-section-pane="agent"]');
    const labelColor = getComputedStyle(agentPane.querySelector('.aui-settings__label')).color;
    const unselectedChoice = agentPane.querySelector(
      '[data-scope-pane="subagent"] .aui-choice-grid__item[aria-checked="false"]',
    );
    const choiceDesc = unselectedChoice.querySelector('.aui-choice-grid__desc');
    const choiceBg = getComputedStyle(unselectedChoice).backgroundColor;
    const choiceDescColor = getComputedStyle(choiceDesc).color;
    return {
      nativeSelectCount: dlg.querySelectorAll('select').length,
      tabs: [...dlg.querySelectorAll('[role="tab"]')].map((t) => t.textContent.trim()),
      hasCeilingText: dlg.textContent.includes('Permission ceiling'),
      hasWorkspaceCeilingBadge: agentPane.textContent.includes('Workspace default: workspace-write'),
      hasGlobalTier: Boolean(agentPane.querySelector('[data-scope-pane="global"]')),
      hasSubagentTier: Boolean(agentPane.querySelector('[data-scope-pane="subagent"]')),
      hasRuntimeControls:
        agentPane.textContent.includes('Codex runtime') &&
        agentPane.textContent.includes('ACP runtime') &&
        agentPane.textContent.includes('Retain session transcripts on disk'),
      bodyBg,
      dlgBg: dlgStyle.backgroundColor,
      labelColor,
      choiceBg,
      choiceDescColor,
    };
  });
  assert.equal(settingsMetrics.nativeSelectCount, 0);
  assert.deepEqual(settingsMetrics.tabs, ['General', 'Agent']);
  assert.equal(settingsMetrics.hasCeilingText, false);
  assert.equal(settingsMetrics.hasWorkspaceCeilingBadge, true);
  assert.equal(settingsMetrics.hasGlobalTier, false);
  assert.equal(settingsMetrics.hasSubagentTier, true);
  assert.equal(settingsMetrics.hasRuntimeControls, true);
  assert.deepEqual(parseRgb(settingsMetrics.bodyBg), [0, 0, 0]);
  assert.ok(
    contrastRatio(parseRgb(settingsMetrics.labelColor), parseRgb(settingsMetrics.dlgBg)) >= 4.5,
  );
  // #36: Unselected 12px permission description on pure-black surface MUST meet WCAG AA >= 4.5:1!
  const choiceBgRgb =
    settingsMetrics.choiceBg === 'rgba(0, 0, 0, 0)'
      ? parseRgb(settingsMetrics.dlgBg)
      : parseRgb(settingsMetrics.choiceBg);
  assert.ok(
    contrastRatio(parseRgb(settingsMetrics.choiceDescColor), choiceBgRgb) >= 4.5,
    `Expected unselected choice description contrast >= 4.5:1, got ${contrastRatio(parseRgb(settingsMetrics.choiceDescColor), choiceBgRgb).toFixed(2)}`,
  );

  if (screenshotDir) {
    await blackPage.screenshot({ path: join(screenshotDir, 'settings-scoped-pure-black.png') });
  }
  await blackPage.keyboard.press('Escape');
  await settingsDlg.waitFor({ state: 'hidden' });

  // #14: In `aux_pane`, type draft, dismiss Main chat pill, switch workspace to `beta/client`, and press Enter:
  // pill count stays 0, `contextSeed.mode === 'none'`, and un-overridden `permissionTier` is omitted!
  const blackTextarea = blackFrame.locator('.panel-primary-pane textarea.aui-composer__textarea');
  await blackTextarea.fill('Verify destination workspace defaults');
  const dismissSeedBtn = blackFrame.locator(
    '.panel-primary-pane button[data-action="dismiss-context-seed"]',
  );
  if ((await dismissSeedBtn.count()) > 0) {
    await dismissSeedBtn.click();
  }
  assert.equal(
    await blackFrame.locator('.panel-primary-pane .seeded-context-pill').count(),
    0,
  );
  await blackFrame.locator('.panel-primary-pane .aui-workspace-picker__trigger').click();
  const betaWsItem = blackFrame.locator(
    '.aui-workspace-picker__option[data-workspace-path="/mnt/d/Projects/beta/client"]',
  );
  await betaWsItem.waitFor();
  await betaWsItem.click();
  assert.equal(
    await blackFrame.locator('.panel-primary-pane .seeded-context-pill').count(),
    0,
  );
  await blackTextarea.press('Enter');
  await blackFrame
    .locator('.panel-primary-pane', {
      hasText: 'Verified destination workspace defaults.',
    })
    .waitFor();
  const movedDraftSendCall = blackEnv.rpcCalls.find(
    (c) =>
      c.name === 'app_send_session_message' &&
      c.arguments?.message === 'Verify destination workspace defaults',
  );
  assert.ok(movedDraftSendCall, 'Expected app_send_session_message call after moving draft');
  assert.equal(movedDraftSendCall.arguments.cwd, '/mnt/d/Projects/beta/client');
  assert.deepEqual(movedDraftSendCall.arguments.contextSeed, { mode: 'none' });
  assert.equal('permissionTier' in movedDraftSendCall.arguments, false);

  // Narrow Extra Side Chat (`aux_pane`, 440x640): open Sessions dialog -> verify subagent session is listed by default -> click to switch directly to subagent session
  await blackPage.setViewportSize({ width: 440, height: 640 });
  await blackFrame.locator('.aui-workbench[data-layout-mode="narrow"]').waitFor();
  await blackFrame.locator('.panel-primary-pane button[aria-label="Sessions"]').click();
  const narrowSessionsDlg = blackFrame.locator('dialog.aui-organizer[open]');
  await narrowSessionsDlg.waitFor();
  const narrowSubRow = narrowSessionsDlg.locator('.aui-organizer__row-select', {
    hasText: 'Audit Lease Tombstones',
  });
  await narrowSubRow.waitFor();
  await narrowSubRow.click();
  await narrowSessionsDlg.waitFor({ state: 'hidden' });
  await blackFrame.locator('.panel-primary-pane .aui-composer__readonly-pill').first().waitFor();

  blackEnv.assertZeroTokenConsoleLeak();
});

test('Isolated VIEWER_HTML (readonly_viewer) and CARD_HTML (card_scoped) activate with distinct view leases and zero token leak', async (t) => {
  const fixture = buildSampleWorkbenchFixture();
  const viewerEnv = await mountIframeApp(t, {
    rawHtml: VIEWER_HTML,
    bootNonce: 'bn_viewer_1',
    launchTicket: 'lt_viewer_1',
    expectedViewClass: 'viewer',
    leaseScope: 'readonly_viewer',
    entrypoint: 'viewer',
    viewport: { width: 720, height: 560 },
    theme: 'light',
    initialResultPayload: {
      mode: 'transcript_boot',
      protocolVersion: 2,
      launchTicket: 'lt_viewer_1',
      sessionId: fixture.subSession.sessionId,
    },
    onToolCall: (name, args) => {
      if (name === 'app_activate_view') {
        return {
          boundSessionId: fixture.subSession.sessionId,
          transcript: fixture.handleCall('app_read_transcript', {
            sessionId: fixture.subSession.sessionId,
          }),
        };
      }
      return fixture.handleCall(name, args);
    },
  });

  await viewerEnv.frame.locator('.panel-shell[data-readonly-token="true"]').waitFor();
  const viewerHasWorkbench = await viewerEnv.frame.locator('.aui-workbench').count();
  assert.equal(viewerHasWorkbench, 0);
  assert.equal(
    viewerEnv.rpcCalls.some((c) => c.name === 'app_probe_catalog'),
    false,
    'readonly_viewer must never call app_probe_catalog',
  );
  viewerEnv.assertZeroTokenConsoleLeak();

  const cardEnv = await mountIframeApp(t, {
    rawHtml: CARD_HTML,
    bootNonce: 'bn_card_1',
    launchTicket: 'lt_card_1',
    expectedViewClass: 'card',
    leaseScope: 'card_scoped',
    entrypoint: 'card',
    viewport: { width: 520, height: 320 },
    theme: 'light',
    initialResultPayload: {
      sessionId: fixture.subSession.sessionId,
      turnId: 'turn-1',
      launchTicket: 'lt_card_1',
      status: 'completed',
      agentId: 'codex',
      name: 'security-auditor',
      permissionTier: 'read-only',
      reviewLocked: true,
      model: 'gpt-5.4',
      transcriptFileUri: 'file:///tmp/session-22222222-2222-4222-8222-222222222222.extra-agent',
    },
    onToolCall: (name, args) => {
      if (name === 'app_activate_view') {
        return {
          boundSessionId: fixture.subSession.sessionId,
          turnId: 'turn-1',
          transcript: fixture.handleCall('app_read_transcript', {
            sessionId: fixture.subSession.sessionId,
          }),
        };
      }
      return fixture.handleCall(name, args);
    },
  });

  await cardEnv.frame.getByRole('button', { name: 'Open Live Transcript' }).waitFor();
  cardEnv.assertZeroTokenConsoleLeak();
});

test('DSH composer height rhythm (52px hero / 36px docked / 336px 14-line cap) and <50ms zero-lag optimistic send UX under 650ms simulated cold startup', async (t) => {
  const fixture = buildSampleWorkbenchFixture({ entrypoint: 'aux_pane' });
  fixture.snapshot.workspaceGroups[0].sessions = [];
  fixture.snapshot.workspaceGroups[0].sessionCount = 0;

  let resolveColdSend;
  const coldSendDone = new Promise((res) => {
    resolveColdSend = res;
  });

  const env = await mountIframeApp(t, {
    rawHtml: WORKBENCH_HTML,
    bootNonce: 'bn_send_ux_1',
    launchTicket: 'lt_send_ux_1',
    expectedViewClass: 'workbench',
    leaseScope: 'workbench',
    entrypoint: 'aux_pane',
    viewport: { width: 460, height: 740 },
    theme: 'dark',
    initialResultPayload: {
      mode: 'boot',
      protocolVersion: 2,
      launchTicket: 'lt_send_ux_1',
    },
    onToolCall: async (name, args) => {
      if (name === 'app_send_session_message') {
        await new Promise((r) => setTimeout(r, 650));
        const created = {
          ...fixture.sessionA,
          sessionId: '99999999-9999-4999-8999-999999999999',
          state: 'running',
          activeTurnId: 'turn-1',
          canSend: false,
          allowedActions: {
            ...fixture.sessionA.allowedActions,
            canSend: false,
            canInterrupt: true,
            canSteer: true,
          },
          turnCount: 1,
          latestSeq: 1,
        };
        const reply = {
          session: created,
          transcript: {
            status: 'live',
            epochId: 'ep9',
            stateRevision: 2,
            session: created,
            cursor: 1,
            baseline: {
              epochId: 'ep9',
              scopeKey: 'recent:50',
              turnsRevision: 1,
            },
            events: [
              {
                seq: 1,
                timestamp: 2000,
                turnId: 'turn-1',
                payload: {
                  type: 'turn_started',
                  turnId: 'turn-1',
                  origin: 'user_side',
                  promptPreview: String(args.message ?? '').slice(0, 120),
                },
              },
            ],
            pendingRequests: [],
            turns: [
              {
                turnId: 'turn-1',
                turnNumber: 1,
                origin: 'user_side',
                promptText: String(args.message ?? ''),
                startedAt: 2000,
                outputText: '',
              },
            ],
          },
        };
        resolveColdSend();
        return reply;
      }
      return fixture.handleCall(name, args);
    },
  });

  const textarea = env.frame.locator('.panel-primary-pane textarea.aui-composer__textarea');
  await textarea.waitFor();

  // 1. Empty-hero floor: 52px (2 lines) with overflow-y: hidden
  const heroMetrics = await textarea.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      height: Math.round(el.getBoundingClientRect().height),
      overflowY: cs.overflowY,
    };
  });
  assert.equal(heroMetrics.height, 52, `Expected 52px empty-hero floor, got ${heroMetrics.height}px`);
  assert.equal(heroMetrics.overflowY, 'hidden');

  // 2. 18-line draft caps at 336px (14 lines * 24px) and switches to overflow-y: auto
  const eighteenLines = Array.from({ length: 18 }, (_, i) => `Line ${i + 1}: verify DSH rhythm`).join(
    '\n',
  );
  await textarea.fill(eighteenLines);
  const cappedMetrics = await textarea.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      height: Math.round(el.getBoundingClientRect().height),
      overflowY: cs.overflowY,
      scrollable: el.scrollHeight > el.clientHeight,
    };
  });
  assert.equal(cappedMetrics.height, 336, `Expected 336px 14-line cap, got ${cappedMetrics.height}px`);
  assert.equal(cappedMetrics.overflowY, 'auto');
  assert.equal(cappedMetrics.scrollable, true);

  // 3. Focus and press Enter: within <50ms (well before 650ms cold-start RPC finishes!),
  // user bubble + 3-dot pulse appear, textarea clears & collapses to 36px docked floor while keeping focus,
  // and primary circle shows full-opacity rotating sending spinner!
  await textarea.focus();
  const t0 = performance.now();
  await textarea.press('Enter');
  await env.frame.locator('.panel-primary-pane .aui-msg--user').waitFor({ timeout: 250 });
  const paintMs = performance.now() - t0;

  const inflightState = await env.frame.locator('.panel-primary-pane').evaluate((pane) => {
    const ta = pane.querySelector('textarea.aui-composer__textarea');
    const btn = pane.querySelector('button.aui-composer__send');
    const hero = pane.querySelector('.aui-empty-hero');
    const dots = pane.querySelectorAll('.aui-turn__thinking > .aui-turn__thinking-dot');
    return {
      taHeight: Math.round(ta.getBoundingClientRect().height),
      taValue: ta.value,
      taReadOnly: ta.readOnly,
      taFocused: pane.ownerDocument.activeElement === ta,
      btnMode: btn.dataset.mode,
      btnSending: btn.dataset.sending,
      btnOpacity: getComputedStyle(btn).opacity,
      hasSpinner: Boolean(btn.querySelector('.aui-icon--spinner')),
      heroHidden: hero.hidden,
      dotCount: dots.length,
    };
  });

  assert.equal(inflightState.heroHidden, true);
  assert.equal(inflightState.taValue, '');
  assert.equal(inflightState.taReadOnly, true);
  assert.equal(inflightState.taFocused, true, 'Textarea must preserve keyboard focus during send');
  assert.equal(
    inflightState.taHeight,
    36,
    `Expected immediate collapse to 36px docked floor, got ${inflightState.taHeight}px (paintMs=${Math.round(paintMs)}ms)`,
  );
  assert.equal(inflightState.btnMode, 'sending');
  assert.equal(inflightState.btnSending, 'true');
  assert.equal(inflightState.btnOpacity, '1');
  assert.equal(inflightState.hasSpinner, true);
  assert.equal(inflightState.dotCount, 3);

  // 4. Wait for 650ms simulated cold startup to settle -> transitions seamlessly to Stop without duplicate user bubble
  await coldSendDone;
  await env.frame
    .locator('.panel-primary-pane button.aui-composer__send[data-mode="stop"]')
    .waitFor({ timeout: 1000 });
  const userBubbleCount = await env.frame.locator('.panel-primary-pane .aui-msg--user').count();
  assert.equal(userBubbleCount, 1);
  env.assertZeroTokenConsoleLeak();
});

test('Transcript code fences keep Copy beside plain text and outside horizontal scrolling', async (t) => {
  const fixture = buildSampleWorkbenchFixture();
  const sessionId = fixture.subSession.sessionId;
  const subject = 'feat(web): show counts in table filter options';
  const transcript = fixture.handleCall('app_read_transcript', { sessionId });
  transcript.events = [];
  transcript.turns[0].outputText = [
    'Committed as `eda5f8e`.', '', '~~~', subject, '~~~', '',
    '~~~ts', 'const count = filteredRows.length;', '~~~', '',
    '~~~', 'git log --oneline ' + 'src/'.repeat(50), '~~~',
  ].join('\n');
  for (const hasTouch of [false, true]) {
    const env = await mountIframeApp(t, {
      rawHtml: VIEWER_HTML,
      bootNonce: 'bn_fences',
      launchTicket: 'lt_fences',
      expectedViewClass: 'viewer',
      leaseScope: 'readonly_viewer',
      entrypoint: 'viewer',
      viewport: { width: hasTouch ? 360 : 740, height: 560 },
      hasTouch,
      theme: hasTouch ? 'light' : 'dark',
      initialResultPayload: { mode: 'transcript_boot', protocolVersion: 2, launchTicket: 'lt_fences', sessionId },
      onToolCall: (name, args) => {
        if (name === 'app_activate_view') return { boundSessionId: sessionId, transcript };
        if (name === 'app_read_transcript') return transcript;
        return fixture.handleCall(name, args);
      },
    });
    const { frame, page } = env;
    page.setDefaultTimeout(6000);
    const blocks = frame.locator('.aui-code-block');
    await blocks.nth(2).waitFor();
    const first = blocks.first();
    const copy = first.getByRole('button', { name: 'Copy', exact: true });
    const icon = await copy.boundingBox();
    const line = await first.locator('code').boundingBox();
    assert.ok(Math.abs(icon.y + icon.height / 2 - line.y - line.height / 2) < 4);
    assert.ok((await first.boundingBox()).height < 54);
    if (hasTouch) assert.ok(icon.width >= 44 && icon.height >= 44);
    assert.equal(await blocks.nth(1).locator('.aui-code-block__lang').textContent(), 'ts');
    const wide = blocks.last();
    const scroll = wide.locator('pre');
    const fixed = wide.getByRole('button', { name: 'Copy', exact: true });
    const before = await fixed.boundingBox();
    assert.ok(await scroll.evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
      return el.scrollLeft > 0;
    }));
    assert.deepEqual(await fixed.boundingBox(), before);
    const scroller = await scroll.boundingBox();
    assert.ok(scroller.x + scroller.width <= before.x);
    assert.ok(before.x + before.width <= page.viewportSize().width);
    await first.evaluate(() => {
      document.execCommand = (command) => {
        if (command !== 'copy') return false;
        window.__copiedCode = document.activeElement.value;
        return true;
      };
    });
    if (screenshotDir && !hasTouch) {
      const top = await first.boundingBox();
      const end = await blocks.nth(1).boundingBox();
      await page.screenshot({
        path: join(screenshotDir, 'transcript-code.png'),
        clip: { x: 0, y: top.y - 40, width: page.viewportSize().width, height: end.y + end.height - top.y + 48 },
      });
    }
    if (hasTouch) await copy.tap();
    else await copy.press('Enter');
    const copied = first.getByRole('button', { name: 'Copied', exact: true });
    await copied.waitFor();
    assert.deepEqual(await copied.boundingBox(), icon);
    assert.equal(await first.evaluate(() => window.__copiedCode), subject + '\n');
    env.assertZeroTokenConsoleLeak();
  }
});

test('DSH transcript tool blocks: collapsed ToolRow chrome and independent scrollable command/IN + output/OUT viewports showing 100% of content', async (t) => {
  const fixture = buildSampleWorkbenchFixture({ entrypoint: 'global' });
  const multiLineCmd = Array.from(
    { length: 16 },
    (_, i) => `echo "cmd-step-${i + 1}: verifying independent horizontal & vertical command scroll"`,
  ).join('\n');
  const multiLineOut = Array.from(
    { length: 42 },
    (_, i) =>
      `out-row-${i + 1}: complete untruncated execution result line ${'X'.repeat(180)}`,
  ).join('\n');
  const veryLongStandaloneTitle =
    'rg -n "MutationObserver|ResizeObserver|IntersectionObserver|createHash|fingerprint|budget" packages/session/src/store.ts packages/cli/registry/targets/web-dom/ui/tool-blocks.ts scripts/check-package.mjs';
  const mcpInObj = Object.fromEntries(
    Array.from({ length: 22 }, (_, i) => [`param_${i + 1}`, `value_${i + 1}_full_payload`]),
  );
  const mcpOutLines = Array.from(
    { length: 36 },
    (_, i) => `mcp-result-line-${i + 1}: beyond old 20-line slice`,
  ).join('\n');

  const env = await mountIframeApp(t, {
    rawHtml: WORKBENCH_HTML,
    bootNonce: 'bn_tools_dsh_1',
    launchTicket: 'lt_tools_dsh_1',
    expectedViewClass: 'workbench',
    leaseScope: 'workbench',
    entrypoint: 'global',
    viewport: { width: 1080, height: 820 },
    theme: 'dark',
    initialResultPayload: {
      mode: 'boot',
      protocolVersion: 2,
      launchTicket: 'lt_tools_dsh_1',
    },
    onToolCall: (name, args) => {
      if (name === 'app_read_transcript') {
        return {
          status: 'live',
          epochId: 'ep2',
          stateRevision: 2,
          session: fixture.sessionA,
          cursor: 3,
          baseline: {
            epochId: 'ep2',
            scopeKey: 'recent:50',
            turnsRevision: 1,
          },
          events: [
            {
              seq: 1,
              timestamp: 1100,
              turnId: 'turn-1',
              payload: {
                type: 'tool_call',
                toolCallId: 'call-term-1',
                title: multiLineCmd,
                kind: 'execute',
                status: 'failed',
                presentation: {
                  kind: 'terminal',
                  command: multiLineCmd,
                  cwd: '/mnt/d/Projects/pretty-aui',
                  exitCode: 2,
                },
                outputSnapshot: multiLineOut,
              },
            },
            {
              seq: 2,
              timestamp: 1200,
              turnId: 'turn-1',
              payload: {
                type: 'tool_call',
                toolCallId: 'call-mcp-1',
                title: veryLongStandaloneTitle,
                kind: 'other',
                status: 'completed',
                inputText: JSON.stringify(mcpInObj, null, 2),
                outputSnapshot: mcpOutLines,
              },
            },
            {
              seq: 3,
              timestamp: 1300,
              turnId: 'turn-1',
              payload: {
                type: 'tool_call',
                toolCallId: 'call-diff-1',
                title: 'Edit tool-blocks.ts',
                kind: 'edit',
                status: 'completed',
                presentation: {
                  kind: 'diff',
                  path: 'packages/cli/registry/targets/web-dom/ui/tool-blocks.ts',
                  oldText: 'const limit = 20;\n',
                  newText: `const maxCmd = 150;\nconst maxOut = 224; // ${'W'.repeat(180)}\n`,
                },
              },
            },
          ],
          pendingRequests: [],
          turns: [
            {
              turnId: 'turn-1',
              turnNumber: 1,
              origin: 'user_side',
              promptText: 'Run full tool block verification.',
              permissionTier: 'full-access',
              startedAt: 1000,
              completedAt: 1500,
              stopReason: 'completed',
              outputText: 'Verified terminal, MCP IN/OUT, and diff tool cards.',
            },
          ],
        };
      }
      return fixture.handleCall(name, args);
    },
  });

  await env.frame.locator('.aui-organizer-tree .aui-organizer__row-select').first().click();

  const pane = env.frame.locator('.panel-primary-pane');
  // Normal completion with post-tool closing reply folds intermediate tools behind DSH `.aui-turn__process` (even with exit 2 intermediate error!)
  const processToggle = pane.locator('button.aui-turn__process');
  await processToggle.waitFor();
  assert.equal(await processToggle.getAttribute('aria-expanded'), 'false');
  assert.match((await processToggle.textContent()) ?? '', /Completed in/);
  await processToggle.click();
  assert.equal(await processToggle.getAttribute('aria-expanded'), 'true');
  await pane.locator('details.aui-process-group > summary.aui-process-group__bar').click();

  const termCard = pane.locator('details.aui-tool[data-tool-block="terminal"]');
  const mcpCard = pane.locator('details.aui-tool[data-tool-block="generic"]');
  await termCard.waitFor();

  // 1. Verify collapsed DSH ToolRow chrome + single-line ellipsis without horizontal overflow
  const rowChrome = await pane.evaluate((root) => {
    const procViewport = root.querySelector('.aui-process-group__viewport');
    const term = root.querySelector('details.aui-tool[data-tool-block="terminal"]');
    const mcp = root.querySelector('details.aui-tool[data-tool-block="generic"]');
    const mcpSummary = mcp.querySelector('.aui-tool__summary');
    const mcpTitleEl = mcp.querySelector('.aui-tool__title');
    const diff = root.querySelector('details.aui-tool[data-tool-block="diff"]');
    return {
      procOverflowX: getComputedStyle(procViewport).overflowX,
      procNoHorizScroll: procViewport.scrollWidth <= procViewport.clientWidth + 1,
      mcpTitleEllipsis: getComputedStyle(mcpTitleEl).textOverflow,
      mcpTitleTruncatedInRow:
        mcpTitleEl.scrollWidth > mcpTitleEl.clientWidth &&
        mcpSummary.scrollWidth <= mcpSummary.clientWidth + 1,
      termTitle: term.querySelector('.aui-tool__title').textContent,
      termSubject: term.querySelector('.aui-tool__subject').textContent,
      termBadge: term.querySelector('.aui-badge').textContent,
      mcpBadgeHidden: mcp.querySelector('.aui-badge').hidden,
      diffAdd: diff.querySelector('.aui-tool__delta-add').textContent,
      diffDel: diff.querySelector('.aui-tool__delta-del').textContent,
    };
  });
  assert.equal(rowChrome.procOverflowX, 'hidden');
  assert.equal(rowChrome.procNoHorizScroll, true, 'Process group viewport must never horizontally scroll');
  assert.equal(rowChrome.mcpTitleEllipsis, 'ellipsis');
  assert.equal(
    rowChrome.mcpTitleTruncatedInRow,
    true,
    'Long standalone ToolRow title must ellipsize inside summary width',
  );
  assert.equal(rowChrome.termTitle, 'Bash');
  assert.ok(rowChrome.termSubject.startsWith('echo "cmd-step-1:'));
  assert.equal(rowChrome.termBadge, 'exit 2');
  assert.equal(rowChrome.mcpBadgeHidden, true, 'Clean completed row must omit redundant badge');
  assert.equal(rowChrome.diffAdd, '+2');
  assert.equal(rowChrome.diffDel, '-1');

  // 2. Expand TerminalBlock, IoCard & DiffBlock and verify vertical-only scrolling with ZERO horizontal scrollbars!
  await termCard.locator('summary.aui-tool__summary').click();
  await mcpCard.locator('summary.aui-tool__summary').click();
  await pane
    .locator('details.aui-tool[data-tool-block="diff"] > summary.aui-tool__summary')
    .click();

  const scrollProof = await pane.evaluate((root) => {
    const termHeader = root.querySelector(
      'details.aui-tool[data-tool-block="terminal"] .aui-tool-block__header',
    );
    const termViewport = root.querySelector(
      'details.aui-tool[data-tool-block="terminal"] .aui-tool-block__viewport',
    );
    const diffViewport = root.querySelector(
      'details.aui-tool[data-tool-block="diff"] .aui-tool-block__viewport',
    );
    termHeader.scrollTop = termHeader.scrollHeight;
    termViewport.scrollTop = termViewport.scrollHeight;

    const ioIn = root.querySelector(
      'details.aui-tool[data-tool-block="generic"] .aui-io-card__section[data-section="in"]',
    );
    const ioOut = root.querySelector(
      'details.aui-tool[data-tool-block="generic"] .aui-io-card__section[data-section="out"]',
    );
    ioIn.scrollTop = ioIn.scrollHeight;
    ioOut.scrollTop = ioOut.scrollHeight;

    return {
      termCmdMaxH: getComputedStyle(termHeader).maxBlockSize,
      termCmdOverflowX: getComputedStyle(termHeader).overflowX,
      termCmdNoHoriz: termHeader.scrollWidth <= termHeader.clientWidth + 1,
      termCmdClientH: termHeader.clientHeight,
      termCmdScrollH: termHeader.scrollHeight,
      termCmdScrollTop: termHeader.scrollTop,
      termFirstPromptCwd: termHeader.querySelector('.aui-terminal__cwd').textContent,
      termHasLastCmdLine: termHeader.textContent.includes('cmd-step-16:'),
      termOutMaxH: getComputedStyle(termViewport).maxBlockSize,
      termOutOverflowX: getComputedStyle(termViewport).overflowX,
      termOutNoHoriz: termViewport.scrollWidth <= termViewport.clientWidth + 1,
      termOutClientH: termViewport.clientHeight,
      termOutScrollH: termViewport.scrollHeight,
      termOutScrollTop: termViewport.scrollTop,
      termHasFirstOutLine: termViewport.textContent.includes('out-row-1:'),
      termHasLastOutLine: termViewport.textContent.includes('out-row-42:'),
      ioInMaxH: getComputedStyle(ioIn).maxBlockSize,
      ioInOverflowX: getComputedStyle(ioIn).overflowX,
      ioInNoHoriz: ioIn.scrollWidth <= ioIn.clientWidth + 1,
      ioInScrollable: ioIn.scrollHeight > ioIn.clientHeight,
      ioInScrollTop: ioIn.scrollTop,
      ioHasParam22: ioIn.textContent.includes('"param_22"'),
      ioOutMaxH: getComputedStyle(ioOut).maxBlockSize,
      ioOutOverflowX: getComputedStyle(ioOut).overflowX,
      ioOutNoHoriz: ioOut.scrollWidth <= ioOut.clientWidth + 1,
      ioOutScrollable: ioOut.scrollHeight > ioOut.clientHeight,
      ioOutScrollTop: ioOut.scrollTop,
      ioHasLine36: ioOut.textContent.includes('mcp-result-line-36:'),
      diffOverflowX: getComputedStyle(diffViewport).overflowX,
      diffNoHoriz: diffViewport.scrollWidth <= diffViewport.clientWidth + 1,
    };
  });

  assert.equal(scrollProof.termCmdMaxH, '150px');
  assert.equal(scrollProof.termCmdOverflowX, 'hidden');
  assert.equal(scrollProof.termCmdNoHoriz, true);
  assert.ok(scrollProof.termCmdScrollH > scrollProof.termCmdClientH);
  assert.ok(scrollProof.termCmdScrollTop > 0);
  assert.equal(scrollProof.termFirstPromptCwd, 'pretty-aui $');
  assert.equal(scrollProof.termHasLastCmdLine, true);

  assert.equal(scrollProof.termOutMaxH, '224px');
  assert.equal(scrollProof.termOutOverflowX, 'hidden');
  assert.equal(scrollProof.termOutNoHoriz, true);
  assert.ok(scrollProof.termOutScrollH > scrollProof.termOutClientH);
  assert.ok(scrollProof.termOutScrollTop > 0);
  assert.equal(scrollProof.termHasFirstOutLine, true);
  assert.equal(scrollProof.termHasLastOutLine, true);

  assert.equal(scrollProof.ioInMaxH, '150px');
  assert.equal(scrollProof.ioInOverflowX, 'hidden');
  assert.equal(scrollProof.ioInNoHoriz, true);
  assert.equal(scrollProof.ioInScrollable, true);
  assert.ok(scrollProof.ioInScrollTop > 0);
  assert.equal(scrollProof.ioHasParam22, true);

  assert.equal(scrollProof.ioOutMaxH, '224px');
  assert.equal(scrollProof.ioOutOverflowX, 'hidden');
  assert.equal(scrollProof.ioOutNoHoriz, true);
  assert.equal(scrollProof.ioOutScrollable, true);
  assert.ok(scrollProof.ioOutScrollTop > 0);
  assert.equal(scrollProof.ioHasLine36, true);

  assert.equal(scrollProof.diffOverflowX, 'hidden');
  assert.equal(scrollProof.diffNoHoriz, true);
  env.assertZeroTokenConsoleLeak();
});

test('Sandboxed Extra Harness session deletion (no allow-modals): row menu -> modal <dialog> Cancel / Confirm Delete -> app_delete_session -> instant tree & active pane cleanup', async (t) => {
  const fixture = buildSampleWorkbenchFixture({ entrypoint: 'global', approval: true });
  const deletedSessionCalls = [];
  const env = await mountIframeApp(t, {
    rawHtml: WORKBENCH_HTML,
    bootNonce: 'bn_wb_del_1',
    launchTicket: 'lt_wb_del_1',
    expectedViewClass: 'workbench',
    leaseScope: 'workbench',
    entrypoint: 'global',
    viewport: { width: 1280, height: 800 },
    theme: 'dark',
    initialResultPayload: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_wb_del_1' },
    onToolCall: (name, args) => {
      if (name === 'app_delete_session') {
        deletedSessionCalls.push(args.sessionId);
      }
      return fixture.handleCall(name, args);
    },
  });

  const { frame } = env;
  await frame.locator('.aui-workbench[data-layout-mode="wide"]').waitFor();

  // Prove Chromium's iframe sandbox actively blocks window.confirm() (returns false without allow-modals)
  const nativeConfirmResult = await frame
    .locator('.aui-workbench')
    .evaluate(() => window.confirm('probe'));
  assert.equal(nativeConfirmResult, false);

  // Open sessionA in primary pane
  const rowSelector = `.aui-organizer-tree .aui-organizer__row[data-session-id="${fixture.sessionA.sessionId}"]`;
  await frame.locator(`${rowSelector} .aui-organizer__row-select`).click();
  await frame.getByRole('button', { name: 'Allow once' }).waitFor();

  // Hover row -> open More menu -> click Delete session -> Cancel keeps session intact
  await frame.locator(rowSelector).hover();
  await frame.locator(`${rowSelector} [data-row-action="more"]`).click();
  await frame.locator('.aui-menu__item[data-menu-id="delete"]').click();

  const confirmDialog = frame.locator('dialog.aui-organizer-confirm[open]');
  await confirmDialog.waitFor();
  await confirmDialog.locator('[data-confirm-action="cancel"]').click();
  await confirmDialog.waitFor({ state: 'hidden' });
  assert.equal(deletedSessionCalls.length, 0);
  assert.equal(await frame.locator(rowSelector).count(), 1);

  // Hover row -> open More menu -> click Delete session -> Confirm Delete deletes session immediately!
  await frame.locator(rowSelector).hover();
  await frame.locator(`${rowSelector} [data-row-action="more"]`).click();
  await frame.locator('.aui-menu__item[data-menu-id="delete"]').click();
  await confirmDialog.waitFor();
  await confirmDialog.locator('[data-confirm-action="delete"]').click();

  await frame.locator(rowSelector).waitFor({ state: 'detached' });
  assert.deepEqual(deletedSessionCalls, [fixture.sessionA.sessionId]);

  // Verify primary pane cleanly reset to fresh local draft ("New session") and workspace group status dot cleared
  const identityText = await frame
    .locator('.panel-primary-pane .aui-organizer-identity')
    .textContent();
  assert.equal(identityText?.trim(), 'New session');
  assert.equal(
    await frame
      .locator(
        '.aui-organizer__group[data-group-key="/mnt/d/Projects/alpha/client"] .aui-state-dot:not([hidden])',
      )
      .count(),
    0,
  );
  env.assertZeroTokenConsoleLeak();
});

test('DSH sidebar OngoingLoader & brand folder visuals (0 DOM replacements during streaming), real-time thinking/message long-poll streaming, post-completion folding, and composer "/" + "@" drilldown', async (t) => {
  const fixture = buildSampleWorkbenchFixture({ entrypoint: 'global' });
  const runningSess = {
    ...fixture.sessionA,
    sessionId: '77777777-7777-4777-8777-777777777777',
    title: 'Stream DSH UX Parity',
    state: 'running',
    activeTurnId: 'turn-stream-1',
    canSend: false,
    allowedActions: {
      ...fixture.sessionA.allowedActions,
      canSend: false,
      canSteer: true,
      canInterrupt: true,
    },
    turnCount: 1,
    latestSeq: 1,
  };
  const idleSess = {
    ...fixture.sessionA,
    sessionId: '66666666-6666-4666-8666-666666666666',
    nativeSessionId: 'ses_d8b67cf98ffekuuB3c4K0r6o0Y',
    title: 'Resting Idle Session',
    state: 'idle',
    activeTurnId: undefined,
  };
  // Second workspace with 6 sessions where the 6th (oldest) is in `requires_action`:
  // verifies collapsed group shows `requires_action` dot AND expanding pins it into the visible 5-row slice!
  const secondaryCwd = '/mnt/d/Projects/alpha/client';
  const secondarySessions = Array.from({ length: 6 }, (_, idx) => ({
    ...fixture.sessionA,
    sessionId: `88888888-8888-4888-8888-00000000000${idx + 1}`,
    cwd: secondaryCwd,
    title: idx === 5 ? 'Pinned Pending Approval' : `Recent Idle #${idx + 1}`,
    state: idx === 5 ? 'requires_action' : 'idle',
    pendingRequestCount: idx === 5 ? 1 : 0,
    updatedAt: Date.now() - idx * 60_000,
  }));

  fixture.snapshot.workspaceGroups[0].sessions = [runningSess, idleSess];
  fixture.snapshot.workspaceGroups[0].sessionCount = 2;
  fixture.snapshot.workspaceGroups[0].runningCount = 1;
  fixture.snapshot.workspaceGroups[0].pendingActionCount = 0;

  fixture.snapshot.workspaceGroups[1].cwd = secondaryCwd;
  fixture.snapshot.workspaceGroups[1].sessions = secondarySessions;
  fixture.snapshot.workspaceGroups[1].sessionCount = 6;
  fixture.snapshot.workspaceGroups[1].runningCount = 0;
  fixture.snapshot.workspaceGroups[1].pendingActionCount = 1;

  let seq = 1;
  let turnsRevision = 1;
  let stateRevision = 3;
  let sessionState = 'running';
  const liveEvents = [
    {
      seq: 1,
      timestamp: 1000,
      turnId: 'turn-stream-1',
      payload: {
        type: 'turn_started',
        turnId: 'turn-stream-1',
        origin: 'user_side',
        promptPreview: 'Explain the streaming and folding architecture',
        startedAt: 1000,
      },
    },
  ];
  let settledTurnRecord = null;
  const parkedWaiters = [];
  const deltaPayloadBytes = [];

  const pushServerEvents = (payloads, settleRecord = null) => {
    for (const payload of payloads) {
      seq += 1;
      liveEvents.push({
        seq,
        timestamp: 1000 + seq * 20,
        turnId: 'turn-stream-1',
        payload,
      });
    }
    if (settleRecord) {
      settledTurnRecord = settleRecord;
      sessionState = 'idle';
      turnsRevision += 1;
    }
    stateRevision += 1;
    while (parkedWaiters.length > 0) {
      const wake = parkedWaiters.shift();
      wake();
    }
  };

  const env = await mountIframeApp(t, {
    rawHtml: WORKBENCH_HTML,
    bootNonce: 'bn_stream_dsh_1',
    launchTicket: 'lt_stream_dsh_1',
    expectedViewClass: 'workbench',
    leaseScope: 'workbench',
    entrypoint: 'global',
    viewport: { width: 1280, height: 820 },
    theme: 'dark',
    initialResultPayload: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_stream_dsh_1' },
    onToolCall: async (name, args) => {
      if (name === 'app_read_transcript' && args.sessionId === runningSess.sessionId) {
        const afterSeq = Number(args.afterSeq ?? 0);
        const waitMs = Number(args.waitMs ?? 0);
        let waited = false;
        if (afterSeq >= seq && waitMs > 0 && sessionState === 'running') {
          waited = true;
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, waitMs);
            parkedWaiters.push(() => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        const kb = args.knownBaseline;
        const omitsTurns = Boolean(
          kb &&
            kb.epochId === 'ep-stream' &&
            kb.scopeKey === 'recent:50' &&
            kb.turnsRevision === turnsRevision &&
            afterSeq > 0,
        );
        const curSummary = {
          ...runningSess,
          state: sessionState,
          activeTurnId: sessionState === 'running' ? 'turn-stream-1' : undefined,
          canSend: sessionState === 'idle',
          latestSeq: seq,
        };
        const resp = {
          status: 'live',
          epochId: 'ep-stream',
          stateRevision,
          session: curSummary,
          cursor: seq,
          ...(waited ? { waited: true } : {}),
          baseline: { epochId: 'ep-stream', scopeKey: 'recent:50', turnsRevision },
          ...(omitsTurns
            ? { turnsOmitted: true, turns: [] }
            : {
                turnsSnapshotSeq: seq,
                turns: [
                  settledTurnRecord ?? {
                    turnId: 'turn-stream-1',
                    turnNumber: 1,
                    origin: 'user_side',
                    promptText: 'Explain the streaming and folding architecture',
                    startedAt: 1000,
                    timingProvenance: 'measured',
                    outputText: '',
                  },
                ],
              }),
          commands: [{ name: 'compact', description: 'Compact conversation history' }],
          events: afterSeq <= 0 ? [...liveEvents] : liveEvents.filter((e) => e.seq > afterSeq),
          pendingRequests: [],
        };
        if (omitsTurns && resp.events.length > 0) {
          deltaPayloadBytes.push(Buffer.byteLength(JSON.stringify(resp), 'utf8'));
        }
        return resp;
      }
      if (name === 'app_list_slash_items') {
        return {
          commands: [{ name: 'compact', description: 'Compact conversation history' }],
          skills: [{ name: 'codebase-design', description: 'Deep module seams', source: 'workspace' }],
          truncated: false,
        };
      }
      if (name === 'app_search_workspace_files') {
        const q = String(args.query ?? '');
        if (q === 'packages/') {
          return {
            items: [
              { path: 'packages/panel-ui', kind: 'directory' },
              { path: 'packages/session/README.md', kind: 'file' },
            ],
            truncated: false,
          };
        }
        return {
          items: [
            { path: 'packages', kind: 'directory' },
            { path: 'DESIGN.md', kind: 'file' },
          ],
          truncated: false,
        };
      }
      return fixture.handleCall(name, args);
    },
  });

  const { page, frame } = env;
  await frame.locator('.aui-workbench[data-layout-mode="wide"]').waitFor();

  // Select the running session in the primary workspace
  const runRowSel = `.aui-organizer__row[data-session-id="${runningSess.sessionId}"]`;
  await frame.locator(`${runRowSel} .aui-organizer__row-select`).click();

  // 1. Verify Sidebar Visuals:
  // - Running workspace header has ZERO `.aui-state-dot`!
  // - Active expanded workspace header has `data-active="true"` (`--aui-accent-brand`) and `folder-open` visible!
  // - Running session row has `14px` `OngoingLoader` ring (`data-state="running"`), resting `idle` row has NO `.aui-state-dot`!
  // - Secondary workspace pins `Pinned Pending Approval` (6th row) into the visible 5-row slice when expanded, and shows `requires_action` dot when collapsed!
  const sidebarCheck = await frame.locator('.aui-organizer-tree').evaluate((tree) => {
    const g1 = tree.querySelector('.aui-organizer__group[data-group-key="/mnt/d/Projects/pretty-aui"]');
    const g1Header = g1.querySelector('.aui-organizer__group-header');
    const g2 = tree.querySelector('.aui-organizer__group[data-group-key="/mnt/d/Projects/alpha/client"]');
    const runRow = tree.querySelector('.aui-organizer__row[data-session-id="77777777-7777-4777-8777-777777777777"]');
    const idleRow = tree.querySelector('.aui-organizer__row[data-session-id="66666666-6666-4666-8666-666666666666"]');
    const ringEl = runRow.querySelector('.aui-state-dot[data-ongoing="true"]');
    const g2VisibleTitles = [...g2.querySelectorAll('.aui-organizer__row .aui-organizer__title-clip')].map((n) =>
      n.textContent.trim(),
    );
    const g1Folders = g1Header.querySelectorAll('.aui-organizer__group-folder');
    return {
      g1DotsCount: g1Header.querySelectorAll('.aui-state-dot:not([hidden])').length,
      g1Active: g1Header.querySelector('.aui-organizer__group-icon').dataset.active,
      g1FolderOpenVisible: !g1Folders[0].hasAttribute('hidden'),
      g1FolderClosedHidden: g1Folders[1].hasAttribute('hidden'),
      hasOngoingRing: Boolean(ringEl),
      ringWidth: ringEl ? Math.round(ringEl.getBoundingClientRect().width) : 0,
      idleDotsCount: idleRow.querySelectorAll('.aui-state-dot:not([hidden])').length,
      g2ExpandedDotsCount: g2
        .querySelector('.aui-organizer__group-header')
        .querySelectorAll('.aui-state-dot:not([hidden])').length,
      g2PinnedApprovalVisible: g2VisibleTitles.includes('Pinned Pending Approval'),
    };
  });
  assert.equal(sidebarCheck.g1DotsCount, 0, 'Workspace header must NOT render running blue dot');
  assert.equal(sidebarCheck.g1Active, 'true');
  assert.equal(sidebarCheck.g1FolderOpenVisible, true);
  assert.equal(sidebarCheck.g1FolderClosedHidden, true);
  assert.equal(sidebarCheck.hasOngoingRing, true);
  assert.equal(sidebarCheck.ringWidth, 14);
  assert.equal(sidebarCheck.idleDotsCount, 0, 'Idle session row leading slot must remain blank');
  assert.equal(sidebarCheck.g2ExpandedDotsCount, 0);
  assert.equal(sidebarCheck.g2PinnedApprovalVisible, true, 'requires_action row must be pinned above 5-row pagination fold');

  // 1a-motion. Verify ongoing ring rotor actively rotates in Chromium under BOTH no-preference AND prefers-reduced-motion: reduce (e.g. Windows with OS Animation effects off)
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const normalMotionCheck = await frame
    .locator('.aui-organizer__row[data-session-id="77777777-7777-4777-8777-777777777777"] .aui-state-dot[data-ongoing="true"]')
    .evaluate(async (dot) => {
      const rotor = dot.querySelector('.aui-state-dot__rotor');
      const leftArc = dot.querySelector('.aui-state-dot__clip[data-side="left"] > .aui-state-dot__arc');
      const t0 = getComputedStyle(rotor).transform;
      await new Promise((r) => setTimeout(r, 120));
      const t1 = getComputedStyle(rotor).transform;
      const cs = getComputedStyle(rotor);
      return {
        animationName: cs.animationName,
        animationDuration: cs.animationDuration,
        playState: rotor.getAnimations()[0]?.playState ?? 'missing',
        breatheName: getComputedStyle(leftArc).animationName,
        transformAdvanced: t0 !== t1 && t1 !== 'none',
      };
    });
  assert.equal(normalMotionCheck.animationName, 'aui-state-dot-rotate');
  assert.equal(normalMotionCheck.animationDuration, '1.5s');
  assert.equal(normalMotionCheck.playState, 'running');
  assert.equal(normalMotionCheck.breatheName, 'aui-state-dot-breathe-left');
  assert.equal(normalMotionCheck.transformAdvanced, true, 'Rotor transform must advance over time under normal motion');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reducedMotionCheck = await frame
    .locator('.aui-organizer__row[data-session-id="77777777-7777-4777-8777-777777777777"] .aui-state-dot[data-ongoing="true"]')
    .evaluate(async (dot) => {
      const rotor = dot.querySelector('.aui-state-dot__rotor');
      const leftArc = dot.querySelector('.aui-state-dot__clip[data-side="left"] > .aui-state-dot__arc');
      const t0 = getComputedStyle(rotor).transform;
      await new Promise((r) => setTimeout(r, 120));
      const t1 = getComputedStyle(rotor).transform;
      const cs = getComputedStyle(rotor);
      return {
        animationName: cs.animationName,
        animationDuration: cs.animationDuration,
        playState: rotor.getAnimations()[0]?.playState ?? 'missing',
        breatheName: getComputedStyle(leftArc).animationName,
        transformAdvanced: t0 !== t1 && t1 !== 'none',
      };
    });
  assert.equal(reducedMotionCheck.animationName, 'aui-state-dot-rotate');
  assert.equal(reducedMotionCheck.animationDuration, '3s');
  assert.equal(reducedMotionCheck.playState, 'running');
  assert.equal(reducedMotionCheck.breatheName, 'none');
  assert.equal(reducedMotionCheck.transformAdvanced, true, 'Rotor transform must keep rotating gently under prefers-reduced-motion: reduce');
  await page.emulateMedia({ reducedMotion: null });

  // 1b. Verify `Copy session ID` inside sandboxed `<iframe sandbox="allow-scripts allow-forms">` (`execCommand("copy")` fallback) + search by `nativeSessionId`!
  await frame.locator('body').evaluate(() => {
    window.__lastExecCopied = null;
    const origExec = document.execCommand?.bind(document);
    document.execCommand = (cmd, ...rest) => {
      if (cmd === 'copy') {
        window.__lastExecCopied = window.getSelection?.()?.toString() || document.activeElement?.value || '';
      }
      return origExec ? origExec(cmd, ...rest) || true : true;
    };
  });
  const idleMoreBtn = frame.locator(
    `.aui-organizer__row[data-session-id="${idleSess.sessionId}"] [data-row-action="more"]`,
  );
  await frame.locator(`.aui-organizer__row[data-session-id="${idleSess.sessionId}"]`).hover();
  await idleMoreBtn.click();
  const copyIdItem = frame.locator('.aui-menu__item[data-menu-id="copy-id"]');
  await copyIdItem.waitFor({ timeout: 1000 });
  assert.equal((await copyIdItem.textContent()).trim(), 'Copy session ID');
  await copyIdItem.click();
  await frame
    .locator(
      `.aui-organizer__row[data-session-id="${idleSess.sessionId}"] [data-row-action="more"][data-copied="true"]`,
    )
    .waitFor({ timeout: 1000 });
  await frame
    .locator('.aui-sr-only[aria-live="polite"]', { hasText: 'Session ID copied.' })
    .waitFor({ state: 'attached', timeout: 1000 });
  assert.equal(
    await frame.locator('.aui-banner:not([hidden])', { hasText: 'Session ID copied.' }).count(),
    0,
    'copy-id must use local check-icon feedback + aria-live announcement without rendering a full-width page banner',
  );
  const copiedSessionId = await frame.locator('body').evaluate(() => window.__lastExecCopied);
  assert.equal(copiedSessionId, 'ses_d8b67cf98ffekuuB3c4K0r6o0Y');
  await frame
    .locator(
      `.aui-organizer__row[data-session-id="${idleSess.sessionId}"] [data-row-action="more"]:not([data-copied])`,
    )
    .waitFor({ timeout: 2500 });

  // Collapse secondary workspace -> `requires_action` dot appears on collapsed header with accessible label, and folder icon switches to closed `folder`!
  await frame
    .locator('.aui-organizer__group[data-group-key="/mnt/d/Projects/alpha/client"] .aui-organizer__group-header')
    .click();
  const collapsedG2 = await frame
    .locator('.aui-organizer__group[data-group-key="/mnt/d/Projects/alpha/client"] .aui-organizer__group-header')
    .evaluate((hdr) => {
      const dot = hdr.querySelector('.aui-state-dot[data-state="requires_action"]:not([hidden])');
      const folders = hdr.querySelectorAll('.aui-organizer__group-folder');
      return {
        hasRequiresActionDot: Boolean(dot),
        ariaLabel: dot?.getAttribute('aria-label') ?? '',
        folderClosedVisible: !folders[1].hasAttribute('hidden'),
      };
    });
  assert.equal(collapsedG2.hasRequiresActionDot, true);
  assert.match(collapsedG2.ariaLabel, /Awaiting user|Action required/i);
  assert.equal(collapsedG2.folderClosedVisible, true);

  // Wait for initial long-poll to park (`parkedWaiters.length >= 1`)
  const waitUntilParked = async () => {
    const deadline = Date.now() + 3_000;
    while (parkedWaiters.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(parkedWaiters.length >= 1, 'Expected active long-poll waiter to be parked');
  };
  await waitUntilParked();

  // Attach MutationObserver to `.aui-organizer-tree` and save OngoingLoader element identity BEFORE streaming 18 chunks!
  await frame.locator('.aui-organizer-tree').evaluate((tree) => {
    window.__sidebarMutations = 0;
    window.__initialRingEl = tree.querySelector('.aui-state-dot[data-ongoing="true"]');
    const obs = new MutationObserver((records) => {
      for (const r of records) {
        window.__sidebarMutations += r.addedNodes.length + r.removedNodes.length;
      }
    });
    obs.observe(tree, { childList: true, subtree: true });
    window.__sidebarObs = obs;
  });

  // 2. Simulate > 1.2s silent model thinking pause, then emit first thought chunk -> measure post-silence first-chunk latency (< 150ms vs old 1,400ms)!
  await new Promise((r) => setTimeout(r, 1_250));
  const tSilenceWake0 = performance.now();
  pushServerEvents([
    {
      type: 'message_segment',
      segmentId: 'seg-thought-1',
      role: 'thought',
      mode: 'append',
      text: 'Inspecting DSH ProcessSummary and OngoingLoader keyframes... ',
    },
  ]);
  const thoughtDetails = frame.locator('.panel-primary-pane details.aui-msg--thought');
  await thoughtDetails.waitFor({ timeout: 500 });
  const postSilenceFirstChunkMs = Math.round(performance.now() - tSilenceWake0);
  assert.ok(
    postSilenceFirstChunkMs < 250,
    `Expected <250ms post-silence first-chunk wake via long-poll, got ${postSilenceFirstChunkMs}ms`,
  );
  // Active streaming thought block MUST stay collapsed by default (DSH ReasoningRow contract: 24px row, active 15deg TextShimmer)!
  const initialThoughtState = await thoughtDetails.evaluate((el) => {
    const shimmer = el.querySelector('.aui-shimmer');
    const sweep = el.querySelector('.aui-shimmer__sweep');
    return {
      open: el.open,
      running: el.dataset.running,
      height: Math.round(el.getBoundingClientRect().height),
      shimmerActive: shimmer?.dataset.active,
      sweepAnim: sweep ? getComputedStyle(sweep).animationName : '',
    };
  });
  assert.equal(initialThoughtState.open, false, 'Active thinking row must stay collapsed by default');
  assert.equal(initialThoughtState.running, 'true');
  assert.equal(initialThoughtState.height, 24);
  assert.equal(initialThoughtState.shimmerActive, 'true');
  assert.equal(initialThoughtState.sweepAnim, 'aui-row-shimmer-sweep');

  // Stream 5 more completed-paragraph thought headings + real-time subagent (`kind: "agent"` + nested `parentCallId` subCall) + 12 assistant chunks!
  const chunkLatenciesMs = [];
  for (let i = 1; i <= 5; i += 1) {
    await waitUntilParked();
    const t0 = performance.now();
    pushServerEvents([
      {
        type: 'message_segment',
        segmentId: 'seg-thought-1',
        role: 'thought',
        mode: 'append',
        text: `\n\n**step-${i}**\nAnalyzing step ${i}...`,
      },
    ]);
    await frame
      .locator('.panel-primary-pane details.aui-msg--thought .aui-reasoning__preview', {
        hasText: `step-${i}`,
      })
      .waitFor({ timeout: 500 });
    chunkLatenciesMs.push(performance.now() - t0);
  }
  // Still collapsed after streaming 5 thought paragraphs unless clicked by user!
  assert.equal(await thoughtDetails.evaluate((el) => el.open), false);
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, 'thinking-shimmer-live-dark.png') });
  }
  await waitUntilParked();
  pushServerEvents([
    {
      type: 'message_segment',
      segmentId: 'seg-thought-1',
      role: 'thought',
      mode: 'append',
      text: '',
      final: true,
    },
  ]);
  await frame
    .locator('.panel-primary-pane details.aui-msg--thought[data-running="false"]')
    .waitFor({ timeout: 500 });

  await waitUntilParked();
  pushServerEvents([
    {
      type: 'tool_call',
      toolCallId: 'tc-sub-1',
      title: 'explore · Review core daemon pool',
      kind: 'agent',
      status: 'in_progress',
    },
    {
      type: 'tool_call',
      toolCallId: 'ses_child_1:read-1',
      parentCallId: 'tc-sub-1',
      title: 'read',
      kind: 'read',
      status: 'in_progress',
      locations: ['packages/core/src/pool/session-pool.ts'],
    },
  ]);
  const subCard = frame.locator('.panel-primary-pane details.aui-tool[data-tool-kind="agent"]');
  await subCard.waitFor({ timeout: 500 });
  const subCardState = await subCard.evaluate((el) => ({
    title: el.querySelector('.aui-tool__title')?.textContent?.trim(),
    subject: el.querySelector('.aui-tool__subject')?.textContent?.trim(),
    badge: el.querySelector('.aui-badge')?.textContent?.trim(),
  }));
  assert.equal(subCardState.title, 'explore · Review core daemon pool');
  assert.equal(subCardState.subject, 'read: packages/core/src/pool/session-pool.ts');
  assert.equal(subCardState.badge, '1 tool');

  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, 'thinking-shimmer-and-subagent-dark.png') });
  }

  await waitUntilParked();
  pushServerEvents([
    {
      type: 'tool_call',
      toolCallId: 'ses_child_1:read-1',
      parentCallId: 'tc-sub-1',
      title: 'read',
      kind: 'read',
      status: 'completed',
      locations: ['packages/core/src/pool/session-pool.ts'],
    },
    {
      type: 'tool_call',
      toolCallId: 'tc-sub-1',
      title: 'explore · Review core daemon pool',
      kind: 'agent',
      status: 'completed',
      outputSnapshot: 'Verified 0 blockers in session-pool.ts.',
    },
  ]);

  for (let i = 1; i <= 12; i += 1) {
    await waitUntilParked();
    const t0 = performance.now();
    pushServerEvents([
      {
        type: 'message_segment',
        segmentId: 'seg-ans-1',
        role: 'assistant',
        mode: 'append',
        text: `TokenChunk_${i} `,
        ...(i === 12 ? { final: true } : {}),
      },
    ]);
    await frame
      .locator('.panel-primary-pane .aui-msg--assistant', { hasText: `TokenChunk_${i}` })
      .waitFor({ timeout: 500 });
    chunkLatenciesMs.push(performance.now() - t0);
  }

  // Once thought segment finalized and assistant began streaming, thought block MUST auto-collapse (`open === false`)!
  assert.equal(await thoughtDetails.evaluate((el) => el.open), false);

  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, 'sidebar-and-streaming-dark.png') });
  }

  // Verify ZERO sidebar DOM node replacements across all 18 streamed chunks!
  const sidebarIntegrity = await frame.locator('.aui-organizer-tree').evaluate((tree) => {
    window.__sidebarObs.disconnect();
    return {
      mutations: window.__sidebarMutations,
      sameRingSvg: tree.querySelector('.aui-state-dot[data-ongoing="true"]') === window.__initialRingEl,
    };
  });
  assert.equal(sidebarIntegrity.mutations, 0, 'Streaming chunks must cause 0 sidebar DOM node replacements');
  assert.equal(sidebarIntegrity.sameRingSvg, true, 'OngoingLoader SVG element identity must remain intact');

  // Verify `turnsOmitted: true` delta responses stayed tiny (< 2 KiB)!
  assert.ok(deltaPayloadBytes.length >= 15);
  const maxDeltaBytes = Math.max(...deltaPayloadBytes);
  assert.ok(maxDeltaBytes < 2048, `Expected <2 KiB turnsOmitted delta payload, got ${maxDeltaBytes} B`);

  const sortedLat = [...chunkLatenciesMs].sort((a, b) => a - b);
  const p50Ms = Math.round(sortedLat[Math.floor(sortedLat.length * 0.5)]);
  const p95Ms = Math.round(sortedLat[Math.min(sortedLat.length - 1, Math.floor(sortedLat.length * 0.95))]);
  assert.ok(p50Ms < 150 && p95Ms < 250, `Streaming latency out of bounds: p50=${p50Ms}ms p95=${p95Ms}ms`);

  // 3. Complete the turn -> intermediate thought + tool fold cleanly behind `Completed in 12s` (`.aui-turn__process`)!
  const finalAnsText = Array.from({ length: 12 }, (_, i) => `TokenChunk_${i + 1} `).join('');
  await waitUntilParked();
  pushServerEvents(
    [
      {
        type: 'turn_completed',
        turnId: 'turn-stream-1',
        stopReason: 'completed',
        startedAt: 1000,
        completedAt: 13_200,
        closingSegmentId: 'seg-ans-1',
        outputPreview: finalAnsText.slice(0, 80),
      },
    ],
    {
      turnId: 'turn-stream-1',
      turnNumber: 1,
      origin: 'user_side',
      promptText: 'Explain the streaming and folding architecture',
      startedAt: 1000,
      completedAt: 13_200,
      timingProvenance: 'measured',
      stopReason: 'completed',
      closingSegmentId: 'seg-ans-1',
      segments: [
        {
          segmentId: 'seg-ans-1',
          firstSeq: 9,
          charOffset: 0,
          charLength: finalAnsText.length,
          byteOffset: 0,
          byteLength: Buffer.byteLength(finalAnsText, 'utf8'),
          afterTool: true,
          isClosing: true,
        },
      ],
      segmentsComplete: true,
      outputText: finalAnsText,
    },
  );

  const foldedBtn = frame.locator('.panel-primary-pane button.aui-turn__process');
  await foldedBtn.waitFor({ timeout: 1000 });
  const foldedMetrics = await frame.locator('.panel-primary-pane .aui-turn').evaluate((turnEl) => {
    const btn = turnEl.querySelector('button.aui-turn__process');
    const procGroup = turnEl.querySelector('details.aui-process-group');
    const ans = turnEl.querySelector('.aui-msg--assistant');
    return {
      btnText: btn.textContent.trim(),
      btnExpanded: btn.getAttribute('aria-expanded'),
      btnHeight: Math.round(btn.getBoundingClientRect().height),
      thoughtHidden: procGroup.hidden,
      toolHidden: procGroup.hidden,
      ansVisible: !ans.hidden && ans.textContent.includes('TokenChunk_12'),
    };
  });
  assert.equal(foldedMetrics.btnText, 'Completed in 12s');
  assert.equal(foldedMetrics.btnExpanded, 'false');
  assert.equal(foldedMetrics.btnHeight, 33);
  assert.equal(foldedMetrics.thoughtHidden, true);
  assert.equal(foldedMetrics.toolHidden, true);
  assert.equal(foldedMetrics.ansVisible, true);

  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, 'post-completion-folded-dark.png') });
  }

  // 4. Verify Composer `/` and `@` drilldown popups!
  const textarea = frame.locator('.panel-primary-pane textarea.aui-composer__textarea');
  await textarea.focus();
  await textarea.fill('/');
  const popup = frame.locator('.panel-primary-pane .aui-composer__popup:not([hidden])');
  await popup.waitFor();
  const slashText = await popup.textContent();
  assert.ok(
    slashText.includes('/new') &&
      slashText.includes('/model') &&
      slashText.includes('/plan') &&
      slashText.includes('/compact') &&
      slashText.includes('/codebase-design'),
  );
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, 'composer-slash-popup-dark.png') });
  }

  // Verify `$` skill trigger shows `$codebase-design` without actions/commands!
  await textarea.fill('$code');
  await frame
    .locator('.panel-primary-pane .aui-composer__popup-item', { hasText: '$codebase-design' })
    .waitFor();
  const dollarText = await popup.textContent();
  assert.ok(dollarText.includes('$codebase-design') && !dollarText.includes('/new'));

  // Type `@` -> Tab drills into `@packages/` -> Enter selects `@packages/session/README.md `!
  await textarea.fill('@');
  await frame
    .locator('.panel-primary-pane .aui-composer__popup-item', { hasText: '@packages/' })
    .waitFor();
  await textarea.press('Tab');
  assert.equal(await textarea.inputValue(), '@packages/');

  await frame
    .locator('.panel-primary-pane .aui-composer__popup-item', { hasText: '@packages/session/README.md' })
    .waitFor();
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, 'composer-at-drilldown-dark.png') });
  }
  await page.keyboard.press('ArrowDown');
  await textarea.press('Enter');
  assert.equal(await textarea.inputValue(), '@packages/session/README.md ');

  if (process.env.AUDIT_METRICS_OUT) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      resolve(process.env.AUDIT_METRICS_OUT),
      JSON.stringify(
        {
          postSilenceFirstChunkMs,
          streamChunkLatencyP50Ms: p50Ms,
          streamChunkLatencyP95Ms: p95Ms,
          maxTurnsOmittedDeltaBytes: maxDeltaBytes,
          sidebarDomReplacementsDuring18Chunks: sidebarIntegrity.mutations,
          foldedRowHeightPx: foldedMetrics.btnHeight,
          foldedRowLabel: foldedMetrics.btnText,
        },
        null,
        2,
      ),
    );
  }
  env.assertZeroTokenConsoleLeak();
});

test('Auto-fetches model catalog on demand when opening an empty Model picker ("Default model") and populates options in place', async (t) => {
  const fixture = buildSampleWorkbenchFixture({ entrypoint: 'aux_pane' });
  const probedCatalog = structuredClone(fixture.snapshot.catalog);
  // Start with an unprobed empty catalog (`origin: 'unknown', models: []`) so composer shows `Default model`
  fixture.snapshot.catalog = {
    driver: 'acp',
    targetId: 'dsh',
    origin: 'unknown',
    supportsModelSelection: true,
    supportsEffortSelection: true,
    models: [],
  };
  fixture.snapshot.effectiveGlobal.model = undefined;
  fixture.snapshot.effectiveGlobal.effort = undefined;
  fixture.snapshot.preferences.global.defaultModel = undefined;
  fixture.snapshot.preferences.global.defaultEffort = undefined;
  fixture.snapshot.workspaceGroups[0].sessions = [];
  fixture.snapshot.workspaceGroups[0].sessionCount = 0;

  let forceProbeCount = 0;
  const env = await mountIframeApp(t, {
    rawHtml: WORKBENCH_HTML,
    bootNonce: 'bn_wb_lazymodel_1',
    launchTicket: 'lt_wb_lazymodel_1',
    expectedViewClass: 'workbench',
    leaseScope: 'workbench',
    entrypoint: 'aux_pane',
    viewport: { width: 920, height: 700 },
    theme: 'dark',
    initialResultPayload: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_wb_lazymodel_1' },
    onToolCall: async (name, args) => {
      if (name === 'app_probe_catalog') {
        if (!args?.force) {
          return fixture.snapshot.catalog;
        }
        forceProbeCount += 1;
        await new Promise((r) => setTimeout(r, 80));
        return probedCatalog;
      }
      return fixture.handleCall(name, args);
    },
  });

  const { frame } = env;
  const modelTrigger = frame.locator('.panel-primary-pane .aui-composer__model > button');
  await modelTrigger.waitFor();
  assert.match(await modelTrigger.textContent(), /Default model/);
  assert.equal(forceProbeCount, 0);

  // User clicks Model picker trigger -> automatically triggers `app_probe_catalog({ force: true })`
  await modelTrigger.click();
  const modelRowBtn = frame.locator(
    '.panel-primary-pane .aui-composer__model-fields button[data-field="model"]',
  );
  await modelRowBtn.waitFor();
  await modelRowBtn.click();

  // Models arrive and populate `< Model` in place without closing the popover!
  const chatOption = frame.locator(
    '.panel-primary-pane .aui-composer__model-fields [role="option"][data-value="deepseek-chat"]',
  );
  await chatOption.waitFor({ timeout: 3000 });
  assert.equal(forceProbeCount, 1);
  const headings = await frame
    .locator(
      '.panel-primary-pane .aui-composer__model-fields .aui-picker-choices [role="group"] > .aui-picker-provider',
    )
    .evaluateAll((els) => els.map((el) => el.textContent?.trim()));
  const options = await frame
    .locator(
      '.panel-primary-pane .aui-composer__model-fields [role="option"] .aui-picker-name',
    )
    .evaluateAll((els) => els.map((el) => el.textContent?.trim()));
  assert.deepEqual(headings, ['DeepSeek', 'OpenAI', 'Anthropic', 'Google']);
  assert.deepEqual(options, [
    'DeepSeek Reasoner',
    'DeepSeek V4 Chat',
    'GPT-5.4',
    'Claude 4.5',
    'Gemini 2.5 Pro',
  ]);

  await chatOption.press('ArrowDown');
  const focusedOption = frame.locator(
    '.panel-primary-pane .aui-composer__model-fields [role="option"]:focus-visible',
  );
  assert.deepEqual(await focusedOption.evaluate((option) => {
    const style = getComputedStyle(option);
    return [style.outlineStyle, style.outlineWidth, style.outlineOffset];
  }), ['solid', '2px', '-2px']);
  await chatOption.click();
  await frame
    .locator('.panel-primary-pane .aui-composer__model > button', { hasText: 'DeepSeek V4 Chat' })
    .waitFor();
  assert.doesNotMatch((await modelTrigger.textContent()) ?? '', /DeepSeek\s*\//);

  const assertRightSideMenuCheckmark = async (optionSelector) => {
    const metrics = await frame.locator(optionSelector).evaluate((el) => {
      const menu = el.closest('.aui-menu');
      const checked = menu?.querySelector('.aui-menu__item[aria-checked="true"]');
      const unchecked = menu?.querySelector('.aui-menu__item[aria-checked="false"]');
      const label = checked?.querySelector('.aui-menu__label');
      const icon = checked?.querySelector('svg.aui-icon');
      const uncheckedIcon = unchecked?.querySelector('svg.aui-icon');
      if (!checked || !label || !icon) return null;
      const itemRect = checked.getBoundingClientRect();
      const labelRect = label.getBoundingClientRect();
      const iconRect = icon.getBoundingClientRect();
      const rowGaps = Array.from(menu.querySelectorAll('.aui-menu__item[aria-checked]')).map((row) => {
        const l = row.querySelector('.aui-menu__label')?.getBoundingClientRect();
        const ic = row.querySelector('svg.aui-icon')?.getBoundingClientRect();
        return l && ic ? ic.left - l.right : Infinity;
      });
      return {
        beforeContent: getComputedStyle(checked, '::before').content,
        iconVisibility: getComputedStyle(icon).visibility,
        uncheckedIconVisibility: uncheckedIcon ? getComputedStyle(uncheckedIcon).visibility : null,
        labelStartOffset: labelRect.left - itemRect.left,
        iconAfterLabel: iconRect.left - labelRect.right,
        minIconGap: Math.min(...rowGaps),
        iconEndOffset: itemRect.right - iconRect.right,
      };
    });
    assert.ok(metrics, `Expected checked .aui-menu__item with .aui-menu__label + svg for ${optionSelector}`);
    assert.equal(metrics.beforeContent, 'none');
    assert.equal(metrics.iconVisibility, 'visible');
    assert.equal(metrics.uncheckedIconVisibility, 'hidden');
    assert.ok(metrics.labelStartOffset <= 10, `Expected compact start-aligned label without left gutter, got ${metrics.labelStartOffset}`);
    assert.ok(metrics.iconAfterLabel >= 3, `Expected right-side check icon after label, got ${metrics.iconAfterLabel}`);
    assert.ok(metrics.minIconGap <= 6, `Expected tight <=6px gap before check icon on widest option, got ${metrics.minIconGap}`);
    assert.ok(metrics.iconEndOffset <= 8, `Expected compact trailing right-aligned check icon padding, got ${metrics.iconEndOffset}`);
  };

  // Switch Agent -> OpenAI Codex and Permissions -> Read-only (Plan) in Extra Side Chat; verify right-side checkmark geometry & persistence across New session and Extra Harness remount!
  await frame
    .locator('.panel-primary-pane .aui-composer__select-trigger[aria-label^="Agent"]')
    .click();
  await frame.locator('.panel-primary-pane .aui-menu__item[data-value="codex"]').waitFor();
  await assertRightSideMenuCheckmark('.panel-primary-pane .aui-menu__item[data-value="codex"]');
  await frame.locator('.panel-primary-pane .aui-menu__item[data-value="codex"]').click();
  await frame
    .locator('.panel-primary-pane .aui-composer__select-trigger[aria-label^="Agent"]', {
      hasText: 'OpenAI Codex',
    })
    .waitFor();
  await frame
    .locator('.panel-primary-pane .aui-composer__select-trigger[aria-label^="Permissions"]')
    .click();
  await frame.locator('.panel-primary-pane .aui-menu__item[data-value="read-only"]').waitFor();
  await assertRightSideMenuCheckmark('.panel-primary-pane .aui-menu__item[data-value="read-only"]');
  await frame.locator('.panel-primary-pane .aui-menu__item[data-value="read-only"]').click();
  await frame
    .locator('.panel-primary-pane .aui-composer__select-trigger[aria-label^="Permissions"]', {
      hasText: 'Read-only',
    })
    .waitFor();
  for (let i = 0; i < 40 && fixture.snapshot.preferences.global.defaultPermissionTier !== 'read-only'; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(fixture.snapshot.preferences.global.effectiveDefaultAgent, 'codex');
  assert.equal(fixture.snapshot.preferences.global.defaultPermissionTier, 'read-only');
  assert.equal(fixture.snapshot.preferences.global.targetDefaults.dsh.defaultModel, 'deepseek-chat');

  // Switch back to DeepSeek Harness -> restores persisted `DeepSeek V4 Chat` + `Read-only (Plan)` on New session and across fresh Extra Harness mount!
  await frame
    .locator('.panel-primary-pane .aui-composer__select-trigger[aria-label^="Agent"]')
    .click();
  await frame.locator('.panel-primary-pane .aui-menu__item[data-value="dsh"]').click();
  await frame
    .locator('.panel-primary-pane .aui-composer__model > button', { hasText: 'DeepSeek V4 Chat' })
    .waitFor();

  fixture.snapshot.entrypoint = 'global';
  // Simulate cold remount where `snapshot.catalog` has `origin: 'unknown'` + 1 persisted `isCustom: true` placeholder!
  fixture.snapshot.catalog = {
    driver: 'acp',
    targetId: 'dsh',
    origin: 'unknown',
    supportsModelSelection: true,
    supportsEffortSelection: true,
    models: [
      {
        id: 'deepseek-chat',
        label: 'deepseek-chat',
        isCustom: true,
        status: 'custom',
        efforts: [],
      },
    ],
  };
  const harnessEnv = await mountIframeApp(t, {
    rawHtml: WORKBENCH_HTML,
    bootNonce: 'bn_wb_persisted_global_1',
    launchTicket: 'lt_wb_persisted_global_1',
    expectedViewClass: 'workbench',
    leaseScope: 'workbench',
    entrypoint: 'global',
    viewport: { width: 1280, height: 800 },
    theme: 'dark',
    initialResultPayload: {
      mode: 'boot',
      protocolVersion: 2,
      launchTicket: 'lt_wb_persisted_global_1',
    },
    onToolCall: async (name, args) => {
      if (name === 'app_probe_catalog') {
        if (!args?.force) {
          return {
            driver: 'acp',
            targetId: 'dsh',
            origin: 'unknown',
            supportsModelSelection: true,
            supportsEffortSelection: true,
            models: [],
          };
        }
        forceProbeCount += 1;
        await new Promise((r) => setTimeout(r, 60));
        return probedCatalog;
      }
      return fixture.handleCall(name, args);
    },
  });
  const harnessModelBtn = harnessEnv.frame.locator(
    '.panel-primary-pane .aui-composer__model > button',
    { hasText: 'deepseek-chat' },
  );
  await harnessModelBtn.waitFor();
  await harnessEnv.frame
    .locator('.panel-primary-pane .aui-composer__select-trigger[aria-label^="Permissions"]', {
      hasText: 'Read-only',
    })
    .waitFor();
  assert.equal(forceProbeCount, 1);

  // Opening Model picker when only the persisted placeholder is present STILL auto-fetches the full model list!
  await harnessModelBtn.click();
  await harnessEnv.frame
    .locator('.panel-primary-pane .aui-composer__model-fields button[data-field="model"]')
    .click();
  await harnessEnv.frame
    .locator(
      '.panel-primary-pane .aui-composer__model-fields [role="option"][data-value="deepseek-reasoner"]',
    )
    .waitFor({ timeout: 3000 });
  assert.equal(forceProbeCount, 2);
  await harnessEnv.frame
    .locator('.panel-primary-pane .aui-composer__model > button', { hasText: 'DeepSeek V4 Chat' })
    .waitFor();
  harnessEnv.assertZeroTokenConsoleLeak();
  env.assertZeroTokenConsoleLeak();
});

test('Right-dock CompanionDock (Side Chat + Files + per-file tabs), Pinned sessions & files, Markdown links & IS_DIRECTORY handoff, PNG Blob preview, plain-text Edit/Save/Conflict/<dialog> dirty-close, inline FileNavigator, narrow <768px takeover, and Pure-Black AA contrast', async (t) => {
  const fixture = buildSampleWorkbenchFixture({ entrypoint: 'global' });
  fixture.sessionA.pinned = true;
  fixture.snapshot.pinnedSessions = [fixture.sessionA];
  let pinnedFiles = [
    {
      workspaceCwd: '/mnt/d/Projects/alpha/client',
      relativePath: 'README.md',
      name: 'README.md',
      pinnedAt: Date.now() - 1_000,
    },
    {
      workspaceCwd: '/mnt/d/Projects/beta/client',
      relativePath: 'README.md',
      name: 'README.md',
      pinnedAt: Date.now() - 2_000,
    },
  ];
  fixture.snapshot.pinnedFiles = [...pinnedFiles];

  const ONE_PX_PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  const fileStore = new Map([
    [
      '/mnt/d/Projects/pretty-aui::README.md',
      {
        content: '# Pretty AUI\n\nInspect [App Source](src/app.ts#L2) or browse [Source Dir](src).\n\n## Details\n\nAll tokens are OKLCH.\n',
        sha: 'sha-readme-1',
      },
    ],
    [
      '/mnt/d/Projects/pretty-aui::src/app.ts',
      {
        content: 'export const alpha = 1;\nexport const beta = 2;\nexport const gamma = 3;\n',
        sha: 'sha-app-1',
      },
    ],
    [
      '/mnt/d/Projects/alpha/client::README.md',
      { content: '# Alpha Client\n\nAlpha notes.\n', sha: 'sha-alpha-1' },
    ],
    [
      '/mnt/d/Projects/beta/client::README.md',
      { content: '# Beta Client\n\nBeta notes.\n', sha: 'sha-beta-1' },
    ],
  ]);

  let simulateConflict = false;
  const savedWrites = [];
  const revealedItems = [];
  const prettyDirs = new Set(['', 'src']);
  const prettyExtraFiles = new Set(['logo.png', '.env']);

  const listPrettyDir = (rel) => {
    const prefix = rel ? `${rel}/` : '';
    const entries = [];
    const seen = new Set();
    for (const d of prettyDirs) {
      if (!d || d === rel) continue;
      if (!prefix || d.startsWith(prefix)) {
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
    const fileRels = new Set(prettyExtraFiles);
    for (const key of fileStore.keys()) {
      if (key.startsWith('/mnt/d/Projects/pretty-aui::')) {
        fileRels.add(key.slice('/mnt/d/Projects/pretty-aui::'.length));
      }
    }
    for (const f of fileRels) {
      if (!prefix || f.startsWith(prefix)) {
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

  const env = await mountIframeApp(t, {
    rawHtml: WORKBENCH_HTML,
    bootNonce: 'bn_wb_files_1',
    launchTicket: 'lt_wb_files_1',
    expectedViewClass: 'workbench',
    leaseScope: 'workbench',
    entrypoint: 'global',
    viewport: { width: 1280, height: 800 },
    theme: 'dark',
    hostStyleVars: {
      '--color-background-primary': '#000000',
      '--color-text-primary': '#f1f5f9',
    },
    initialResultPayload: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_wb_files_1' },
    onToolCall: async (name, args) => {
      if (name === 'app_list_workspace_directory') {
        const cwd = args.cwd;
        const rel = args.relativePath || '';
        if (cwd === '/mnt/d/Projects/pretty-aui') {
          return {
            workspaceCwd: cwd,
            relativePath: rel,
            absolutePath: rel ? `${cwd}/${rel}` : cwd,
            truncated: false,
            entries: listPrettyDir(rel),
          };
        }
        return {
          workspaceCwd: cwd,
          relativePath: rel,
          absolutePath: rel ? `${cwd}/${rel}` : cwd,
          truncated: false,
          entries: [
            { name: 'README.md', relativePath: 'README.md', kind: 'file', hidden: false },
          ],
        };
      }
      if (name === 'app_create_workspace_file') {
        const rel = args.relativePath;
        fileStore.set(`${args.cwd}::${rel}`, { content: args.content || '', sha: `sha-new-${rel}` });
        return {
          workspaceCwd: args.cwd,
          relativePath: rel,
          kind: 'file',
          name: rel.split('/').at(-1) || rel,
        };
      }
      if (name === 'app_create_workspace_directory') {
        const rel = args.relativePath;
        if (args.cwd === '/mnt/d/Projects/pretty-aui') prettyDirs.add(rel);
        return {
          workspaceCwd: args.cwd,
          relativePath: rel,
          kind: 'directory',
          name: rel.split('/').at(-1) || rel,
        };
      }
      if (name === 'app_rename_workspace_entry') {
        const oldRel = args.oldRelativePath;
        const newRel = args.newRelativePath;
        const isDir = args.cwd === '/mnt/d/Projects/pretty-aui' && prettyDirs.has(oldRel);
        if (isDir) {
          prettyDirs.delete(oldRel);
          prettyDirs.add(newRel);
        } else {
          const oldKey = `${args.cwd}::${oldRel}`;
          const existing = fileStore.get(oldKey);
          if (existing) {
            fileStore.delete(oldKey);
            fileStore.set(`${args.cwd}::${newRel}`, existing);
          }
        }
        return {
          workspaceCwd: args.cwd,
          oldRelativePath: oldRel,
          newRelativePath: newRel,
          kind: isDir ? 'directory' : 'file',
          name: newRel.split('/').at(-1) || newRel,
        };
      }
      if (name === 'app_reveal_in_file_manager') {
        revealedItems.push({ cwd: args.cwd, relativePath: args.relativePath || '' });
        return {
          workspaceCwd: args.cwd,
          relativePath: args.relativePath || '',
          revealedPath: args.relativePath ? `${args.cwd}/${args.relativePath}` : args.cwd,
        };
      }
      if (name === 'app_delete_workspace_entry') {
        const rel = args.relativePath;
        const isDir = args.cwd === '/mnt/d/Projects/pretty-aui' && prettyDirs.has(rel);
        if (isDir) {
          prettyDirs.delete(rel);
          for (const k of Array.from(fileStore.keys())) {
            if (k.startsWith(`${args.cwd}::${rel}/`)) fileStore.delete(k);
          }
        } else {
          fileStore.delete(`${args.cwd}::${rel}`);
        }
        pinnedFiles = pinnedFiles.filter(
          (f) =>
            !(
              f.workspaceCwd === args.cwd &&
              (f.relativePath === rel || (isDir && f.relativePath.startsWith(`${rel}/`)))
            ),
        );
        fixture.snapshot.pinnedFiles = [...pinnedFiles];
        fixture.snapshot.stateRevision += 1;
        return {
          workspaceCwd: args.cwd,
          relativePath: rel,
          kind: isDir ? 'directory' : 'file',
          permanent: Boolean(args.permanent),
          pinnedFiles: [...pinnedFiles],
          stateRevision: fixture.snapshot.stateRevision,
        };
      }
      if (name === 'app_search_workspace_files') {
        const q = String(args.query || '').toLowerCase();
        const all = [
          { path: 'README.md', kind: 'file' },
          { path: 'src/app.ts', kind: 'file' },
          ...(args.includeHidden ? [{ path: '.env', kind: 'file' }] : []),
          ...(!args.respectGitignore ? [{ path: 'ignored.log', kind: 'file' }] : []),
        ];
        return {
          cwd: args.cwd,
          items: all.filter((i) => i.path.toLowerCase().includes(q)),
          truncated: false,
          indexTruncated: false,
        };
      }
      if (name === 'app_read_workspace_file') {
        const cwd = args.cwd;
        const rel = args.relativePath;
        if (cwd === '/mnt/d/Projects/pretty-aui' && rel === 'src') {
          return {
            isError: true,
            content: [{ type: 'text', text: 'IS_DIRECTORY: Target is a directory.' }],
            structuredContent: { errorCode: 'IS_DIRECTORY' },
          };
        }
        if (cwd === '/mnt/d/Projects/pretty-aui' && rel === 'logo.png') {
          return {
            workspaceCwd: cwd,
            relativePath: rel,
            mode: 'bytes',
            base64: ONE_PX_PNG_BASE64,
            mimeType: 'image/png',
            size: 68,
            mtimeMs: 1000,
            version: '1000:68',
            offset: 0,
            nextOffset: 68,
            eof: true,
            editable: false,
          };
        }
        const entry = fileStore.get(`${cwd}::${rel}`);
        if (!entry) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'NOT_FOUND: File not found.' }],
            structuredContent: { errorCode: 'NOT_FOUND' },
          };
        }
        const size = Buffer.byteLength(entry.content, 'utf8');
        return {
          workspaceCwd: cwd,
          relativePath: rel,
          mode: 'text',
          content: entry.content,
          mimeType: rel.endsWith('.md') ? 'text/markdown' : 'text/typescript',
          size,
          mtimeMs: 1000,
          version: `1000:${size}`,
          offset: 0,
          nextOffset: size,
          eof: true,
          contentSha256: entry.sha,
          editable: true,
        };
      }
      if (name === 'app_write_workspace_file') {
        savedWrites.push({ ...args });
        if (simulateConflict && !args.force) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'CONFLICT_FILE_MODIFIED: File modified externally.' }],
            structuredContent: {
              errorCode: 'CONFLICT_FILE_MODIFIED',
              details: { currentSha256: 'sha-ext' },
            },
          };
        }
        const key = `${args.cwd}::${args.relativePath}`;
        const nextSha = `sha-saved-${savedWrites.length}`;
        fileStore.set(key, { content: args.content, sha: nextSha });
        const size = Buffer.byteLength(args.content, 'utf8');
        return {
          workspaceCwd: args.cwd,
          relativePath: args.relativePath,
          size,
          mtimeMs: 2000 + savedWrites.length,
          version: `${2000 + savedWrites.length}:${size}`,
          contentSha256: nextSha,
        };
      }
      if (name === 'app_update_pinned_file') {
        const cwd = args.workspaceCwd;
        const rel = args.relativePath;
        if (args.pinned) {
          if (!pinnedFiles.some((f) => f.workspaceCwd === cwd && f.relativePath === rel)) {
            pinnedFiles = [
              {
                workspaceCwd: cwd,
                relativePath: rel,
                name: rel.split('/').at(-1) || rel,
                pinnedAt: Date.now(),
              },
              ...pinnedFiles,
            ];
          }
        } else {
          pinnedFiles = pinnedFiles.filter(
            (f) => !(f.workspaceCwd === cwd && f.relativePath === rel),
          );
        }
        fixture.snapshot.pinnedFiles = [...pinnedFiles];
        fixture.snapshot.stateRevision += 1;
        return {
          pinned: args.pinned,
          pinnedFiles: [...pinnedFiles],
          stateRevision: fixture.snapshot.stateRevision,
        };
      }
      return fixture.handleCall(name, args);
    },
  });

  const { page, frame } = env;
  await frame.locator('.aui-workbench[data-layout-mode="wide"]').waitFor();

  // 1. Pinned section renders ABOVE Workspaces with BOTH pinned session (dual display) & collision-suffixed pinned files!
  const pinnedSection = frame.locator('.aui-organizer-tree__pinned');
  await pinnedSection.waitFor();
  const pinnedLayout = await frame.locator('.aui-organizer-tree').evaluate((tree) => {
    const pinned = tree.querySelector('.aui-organizer-tree__pinned');
    const wsHeading = tree.querySelector('.aui-organizer-tree__heading');
    const pinnedSessions = pinned.querySelectorAll('[data-pinned-kind="session"]');
    const pinnedFileEls = pinned.querySelectorAll('[data-pinned-kind="file"]');
    const suffixes = [...pinnedFileEls]
      .map((el) => el.querySelector('.aui-organizer__pinned-suffix')?.textContent?.trim())
      .filter(Boolean);
    return {
      pinnedAboveWorkspaces:
        pinned.getBoundingClientRect().bottom <= wsHeading.getBoundingClientRect().top + 4,
      pinnedSessionCount: pinnedSessions.length,
      pinnedFileCount: pinnedFileEls.length,
      suffixes,
      dualSessionCount: tree.querySelectorAll('.aui-organizer__row-select').length,
    };
  });
  assert.equal(pinnedLayout.pinnedAboveWorkspaces, true);
  assert.equal(pinnedLayout.pinnedSessionCount, 1);
  assert.equal(pinnedLayout.pinnedFileCount, 2);
  assert.deepEqual(pinnedLayout.suffixes, ['alpha/client', 'beta/client']);
  assert.ok(pinnedLayout.dualSessionCount >= 3);

  // 2. Verify NO workspace [Files] buttons exist beside workspace names; click top-right icon button -> opens dedicated Start guide -> pick Files!
  assert.equal(
    await frame.locator('button[data-group-action="files"]').count(),
    0,
    'Workspace rows must not render per-workspace Files icon buttons',
  );
  await frame.locator('button[data-action="toggle-companion-split"]').click();
  await frame.locator('.aui-dock__tab[data-value="guide"][aria-selected="true"]').waitFor();
  await frame.locator('.aui-dock-guide__entry[data-guide-entry="side-chat"]').waitFor();
  await frame.locator('.aui-dock-guide__entry[data-guide-entry="files"]').click();
  await frame.locator('.aui-dock__tab[data-value="files"][aria-selected="true"]').waitFor();
  assert.equal(await frame.locator('.aui-dock__tab[data-value="guide"]').count(), 0);
  await frame.locator('.aui-file-tree__item[data-path="README.md"]').waitFor();
  await frame.locator('.aui-file-tree__item[data-path=".env"]').waitFor();

  // Verify file-tree search includes gitignored files (respectGitignore: false) by default
  await frame.locator('.aui-files-page button[data-files-action="toggle-search"]').click();
  const filesSearchInput = frame.locator('.aui-files-page .aui-file-nav__search-input');
  await filesSearchInput.fill('ignored');
  await frame.locator('.aui-files-page .aui-file-tree__item[data-path="ignored.log"]').waitFor();
  await filesSearchInput.fill('');
  await frame.locator('.aui-files-page button[data-files-action="toggle-search"]').click();

  // Verify desktop fullscreen button expands right dock to full width (hiding sidebar + primary) and restores split cleanly
  const fsBtn = frame.locator('button[data-action="toggle-companion-fullscreen"]');
  await fsBtn.waitFor();
  await fsBtn.click();
  await frame
    .locator('.aui-workbench[data-layout-mode="wide"][data-companion-mode="fullscreen"]')
    .waitFor();
  const fsMetrics = await frame.locator('.aui-workbench').evaluate((wb) => ({
    sidebarHidden: wb.querySelector('.aui-workbench__sidebar').hidden,
    primaryHidden: wb.querySelector('.aui-workbench__primary').hidden,
    dockWidth: Math.round(wb.querySelector('.aui-workbench__companion').getBoundingClientRect().width),
    horizontalOverflow:
      wb.ownerDocument.documentElement.scrollWidth - wb.ownerDocument.documentElement.clientWidth,
  }));
  assert.equal(fsMetrics.sidebarHidden, true);
  assert.equal(fsMetrics.primaryHidden, true);
  assert.ok(fsMetrics.dockWidth >= 1200, `Expected full-width dock in fullscreen, got ${fsMetrics.dockWidth}`);
  assert.equal(fsMetrics.horizontalOverflow, 0);
  await fsBtn.click();
  await frame
    .locator('.aui-workbench[data-layout-mode="wide"][data-companion-mode="split"][data-sidebar-open="true"]')
    .waitFor();

  // Verify Pure-Black (#000000) theme contrast >= 4.5:1 on active dock tab and file tree item, 0 native <select>, 0 horizontal overflow
  const dockMetrics = await frame.locator('.aui-workbench').evaluate((wb) => {
    const doc = wb.ownerDocument;
    const dock = wb.querySelector('.aui-dock');
    const activeTab = dock.querySelector('.aui-dock__tab[aria-selected="true"]');
    const treeItem = dock.querySelector('.aui-file-tree__item[data-path="README.md"]');
    const dockBg = getComputedStyle(dock).backgroundColor;
    const tabColor = getComputedStyle(activeTab).color;
    const itemColor = getComputedStyle(treeItem).color;
    return {
      nativeSelects: dock.querySelectorAll('select').length,
      horizontalOverflow: doc.documentElement.scrollWidth - doc.documentElement.clientWidth,
      dockBg,
      tabColor,
      itemColor,
    };
  });
  assert.equal(dockMetrics.nativeSelects, 0);
  assert.equal(dockMetrics.horizontalOverflow, 0);
  assert.ok(
    contrastRatio(parseRgb(dockMetrics.tabColor), parseRgb(dockMetrics.dockBg)) >= 4.5,
    'Active dock tab must meet WCAG AA contrast >= 4.5:1 on Pure-Black theme',
  );
  assert.ok(
    contrastRatio(parseRgb(dockMetrics.itemColor), parseRgb(dockMetrics.dockBg)) >= 4.5,
    'FileTree row text must meet WCAG AA contrast >= 4.5:1 on Pure-Black theme',
  );

  // 3. Open README.md -> opens directly in Edit mode with ZERO focus border, NO Save/Pin header buttons, and single icon-swapping Preview <-> Edit toggle!
  await frame.locator('.aui-file-tree__item[data-path="README.md"]').click();
  const readmeEditor = frame.locator(
    '.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor',
  );
  await readmeEditor.waitFor();
  await readmeEditor.focus();
  const editorFocusStyles = await readmeEditor.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      outlineStyle: cs.outlineStyle,
      boxShadow: cs.boxShadow,
      focusSuppress: el.dataset.auiFocusSuppress,
    };
  });
  assert.equal(editorFocusStyles.outlineStyle, 'none', 'File editor must have zero focus outline');
  assert.equal(editorFocusStyles.boxShadow, 'none', 'File editor must have zero focus box-shadow');
  assert.equal(editorFocusStyles.focusSuppress, 'true');

  assert.equal(
    await frame
      .locator('.aui-dock__panel:not([hidden]) button[data-viewer-action="save"]')
      .count(),
    0,
    'Save button must live in tab context menu, not file viewer header',
  );
  assert.equal(
    await frame
      .locator('.aui-dock__panel:not([hidden]) button[data-viewer-action="pin"]')
      .count(),
    0,
    'Pin button must live in tab context menu, not file viewer header',
  );

  const modeToggleBtn = frame.locator(
    '.aui-dock__panel:not([hidden]) button[data-viewer-action="toggle-mode"]',
  );
  assert.equal(await modeToggleBtn.getAttribute('data-icon'), 'preview');
  await modeToggleBtn.click();
  await frame.locator('.aui-dock__panel:not([hidden]) .aui-file-viewer .aui-md').waitFor();
  assert.equal(await modeToggleBtn.getAttribute('data-icon'), 'file-code');

  await frame
    .locator('.aui-dock__panel:not([hidden]) .aui-md__file-link', { hasText: 'App Source' })
    .click();
  const editor = frame.locator('.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor');
  await editor.waitFor();

  // 4. Open inline FileNavigator inside active FileViewer -> Escape closes & returns focus to toggle button
  const navToggle = frame.locator(
    '.aui-dock__panel:not([hidden]) button[data-files-navigator-toggle="true"]',
  );
  await navToggle.click();
  await frame.locator('.aui-dock__panel:not([hidden]) .aui-file-nav').waitFor();
  await frame.locator('.aui-dock__panel:not([hidden]) .aui-file-nav__search-input').focus();
  await page.keyboard.press('Escape');
  await frame.locator('.aui-dock__panel:not([hidden]) .aui-file-nav').waitFor({ state: 'hidden' });

  // 5. Already in Edit mode -> type -> circular dirty dot on tab right -> Save & Pin/Unpin via tab right-click context menu -> conflict banner -> Overwrite anyway -> dirty <dialog> Cancel & Discard
  await editor.fill('export const alpha = 100;\nexport const beta = 200;\n');
  const activeChip = frame.locator('.aui-dock__chip[data-active="true"]');
  await activeChip.locator('[role="img"].aui-dock__tab-dirty').waitFor();
  // Move pointer away from tab chip so we verify resting VS Code dirty dot (dot visible, close hidden)
  await page.mouse.move(10, 400);
  await frame
    .locator('.aui-dock__chip[data-active="true"]')
    .evaluate(
      (chip) =>
        new Promise((resolve) => {
          const check = () => {
            const dot = chip.querySelector('.aui-dock__tab-dirty');
            const close = chip.querySelector('.aui-dock__tab-close');
            if (getComputedStyle(dot).opacity === '1' && getComputedStyle(close).opacity === '0') {
              resolve(true);
            } else {
              requestAnimationFrame(check);
            }
          };
          check();
        }),
    );
  const dirtyTabStyles = await activeChip.evaluate((chip) => {
    const dot = chip.querySelector('.aui-dock__tab-dirty');
    const close = chip.querySelector('.aui-dock__tab-close');
    return {
      dirty: chip.dataset.dirty,
      dotHidden: dot.hidden,
      dotOpacity: getComputedStyle(dot).opacity,
      closeOpacity: getComputedStyle(close).opacity,
    };
  });
  assert.equal(dirtyTabStyles.dirty, 'true');
  assert.equal(dirtyTabStyles.dotHidden, false);
  assert.equal(dirtyTabStyles.dotOpacity, '1');
  assert.equal(dirtyTabStyles.closeOpacity, '0');

  // Right-click tab title -> Save via context menu clears dirty dot
  await activeChip.click({ button: 'right' });
  const ctxSaveBtn = frame.locator('.aui-menu [data-menu-id="save"]');
  await ctxSaveBtn.waitFor();
  await ctxSaveBtn.click();
  await frame.locator('.aui-dock__chip[data-active="true"][data-dirty="false"]').waitFor();
  assert.equal(savedWrites.length, 1);

  // Verify left sidebar workspace session rows omit the inline quick split button while keeping open-split in '...' overflow menu
  const sidebarQuickBtns = await frame
    .locator('.aui-organizer__group-rows .aui-organizer__row .aui-organizer__quick')
    .count();
  assert.equal(sidebarQuickBtns, 0, 'Workspace session rows must not show inline quick split button');

  // Verify VS Code-style line numbers in FileViewer Edit mode (including soft-wrap vertical alignment in real Chromium)
  const wrappedProbeText = [
    'const first = "short";',
    `const wrapped = "${'long_segment_'.repeat(16)}";`,
    'const third = "after wrap";',
  ].join('\n');
  await editor.fill(wrappedProbeText);
  const editorGutterMetrics = await frame
    .locator('.aui-dock__panel:not([hidden]) .aui-file-viewer__editor-wrap')
    .evaluate((wrapEl) => {
      const rows = Array.from(wrapEl.querySelectorAll('.aui-file-viewer__editor-row'));
      const gutters = rows.map((r) => r.querySelector('.aui-file-viewer__gutter')?.textContent ?? '');
      const rowHeights = rows.map((r) => r.getBoundingClientRect().height);
      const activeLine = rows.find((r) => r.dataset.active === 'true')?.dataset.line ?? null;
      const lines = wrapEl.querySelector('.aui-file-viewer__editor-lines');
      const textarea = wrapEl.querySelector('textarea.aui-file-viewer__editor');
      const linesRect = lines.getBoundingClientRect();
      const textareaRect = textarea.getBoundingClientRect();
      const firstRowTop = rows[0].getBoundingClientRect().top;
      return {
        wrapAttr: wrapEl.dataset.wrap,
        gutters,
        rowHeights,
        activeLine,
        linesTop: linesRect.top,
        linesHeight: linesRect.height,
        firstRowTop,
        textareaTop: textareaRect.top,
        textareaHeight: textareaRect.height,
      };
    });
  assert.equal(editorGutterMetrics.wrapAttr, 'true');
  assert.deepEqual(editorGutterMetrics.gutters, ['1', '2', '3']);
  assert.equal(editorGutterMetrics.activeLine, '3');
  assert.ok(
    editorGutterMetrics.rowHeights[1] > editorGutterMetrics.rowHeights[0] * 1.4,
    `Expected wrapped line 2 gutter row (${editorGutterMetrics.rowHeights[1]}px) to expand taller than single line 1 (${editorGutterMetrics.rowHeights[0]}px) with zero drift`,
  );
  assert.ok(
    Math.abs(editorGutterMetrics.firstRowTop - editorGutterMetrics.textareaTop) <= 1,
    `Expected line 1 gutter top (${editorGutterMetrics.firstRowTop}px) to align with textarea top (${editorGutterMetrics.textareaTop}px)`,
  );
  assert.ok(
    Math.abs(editorGutterMetrics.linesHeight - editorGutterMetrics.textareaHeight) <= 1,
    `Expected editor lines height (${editorGutterMetrics.linesHeight}px) to match textarea height (${editorGutterMetrics.textareaHeight}px)`,
  );
  // Save wrapped probe before continuing conflict/pin checks
  await activeChip.click({ button: 'right' });
  await frame.locator('.aui-menu [data-menu-id="save"]').click();
  await frame.locator('.aui-dock__chip[data-active="true"][data-dirty="false"]').waitFor();
  assert.equal(savedWrites.length, 2);

  // VS Code-style selection context menu in BOTH Edit mode and View/Preview mode (cursor-anchored, Add Selection to Chat + mode switch)
  await editor.evaluate((el) => {
    const idx = el.value.indexOf('const wrapped');
    el.focus();
    el.setSelectionRange(idx, idx + 'const wrapped'.length);
    const rect = el.getBoundingClientRect();
    el.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: Math.round(rect.left + 48),
        clientY: Math.round(rect.top + 32),
      }),
    );
  });
  const editCtxMenu = frame.locator('.aui-menu[data-file-viewer-context-menu="edit"]:not([hidden])');
  await editCtxMenu.waitFor();
  const editCtxIds = await editCtxMenu
    .locator('[data-menu-id]')
    .evaluateAll((els) => els.map((el) => el.dataset.menuId));
  assert.ok(editCtxIds.includes('cut') && editCtxIds.includes('copy') && editCtxIds.includes('paste'));
  assert.ok(editCtxIds.includes('duplicate') && editCtxIds.includes('copy-reference') && editCtxIds.includes('quote-to-chat'));
  await editCtxMenu.locator('[data-menu-id="quote-to-chat"]').click();
  const primaryComposerVal = await frame
    .locator('.panel-primary-pane textarea.aui-composer__textarea')
    .inputValue();
  assert.ok(primaryComposerVal.includes('`src/app.ts:2`'), `Expected line reference in composer, got: ${primaryComposerVal}`);
  assert.ok(primaryComposerVal.includes('const wrapped'), `Expected quoted selection in composer, got: ${primaryComposerVal}`);
  await frame.locator('.panel-primary-pane textarea.aui-composer__textarea').fill('');

  // Switch to Source View via context menu -> select code line -> right-click -> verify View context menu & return to Edit mode
  await editor.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    el.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: Math.round(rect.left + 48),
        clientY: Math.round(rect.top + 32),
      }),
    );
  });
  await frame
    .locator('.aui-menu[data-file-viewer-context-menu="edit"]:not([hidden]) [data-menu-id="toggle-mode"]')
    .click();
  const sourceLine1 = frame.locator(
    '.aui-dock__panel:not([hidden]) .aui-file-viewer__line[data-line="1"] .aui-file-viewer__code',
  );
  await sourceLine1.waitFor();
  await sourceLine1.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    const rect = el.getBoundingClientRect();
    el.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: Math.round(rect.left + 24),
        clientY: Math.round(rect.top + 10),
      }),
    );
  });
  const viewCtxMenu = frame.locator('.aui-menu[data-file-viewer-context-menu="view"]:not([hidden])');
  await viewCtxMenu.waitFor();
  const viewCopyDisabled = await viewCtxMenu.locator('[data-menu-id="copy"]').isDisabled();
  assert.equal(viewCopyDisabled, false);
  await viewCtxMenu.locator('[data-menu-id="toggle-mode"]').click();
  await editor.waitFor();

  // Right-click tab title -> Pin shows pin icon on right of file tab title (hiding close at rest), then Unpin clears it
  await activeChip.click({ button: 'right' });
  await frame.locator('.aui-menu [data-menu-id="toggle-pin"]', { hasText: 'Pin' }).click();
  await frame.locator('.aui-dock__chip[data-active="true"][data-pinned="true"]').waitFor();
  await page.mouse.move(10, 400);
  await frame
    .locator('.aui-dock__chip[data-active="true"]')
    .evaluate(
      (chip) =>
        new Promise((resolve) => {
          const check = () => {
            const pin = chip.querySelector('.aui-dock__tab-pin');
            const close = chip.querySelector('.aui-dock__tab-close');
            if (getComputedStyle(pin).opacity === '1' && getComputedStyle(close).opacity === '0') {
              resolve(true);
            } else {
              requestAnimationFrame(check);
            }
          };
          check();
        }),
    );
  const pinnedTabStyles = await activeChip.evaluate((chip) => {
    const pin = chip.querySelector('.aui-dock__tab-pin');
    const close = chip.querySelector('.aui-dock__tab-close');
    return {
      pinHidden: pin.hidden,
      pinOpacity: getComputedStyle(pin).opacity,
      closeOpacity: getComputedStyle(close).opacity,
    };
  });
  assert.equal(pinnedTabStyles.pinHidden, false);
  assert.equal(pinnedTabStyles.pinOpacity, '1');
  assert.equal(pinnedTabStyles.closeOpacity, '0');

  // Editing a pinned file adds a corner dot without widening the tab.
  const pinnedWidth = await activeChip.evaluate((chip) => chip.getBoundingClientRect().width);
  await editor.fill('export const conflict = true;\n');
  const dirtyDot = activeChip.locator('.aui-dock__tab-dirty');
  await dirtyDot.waitFor();
  const dirtyPin = await activeChip.evaluate((chip) => {
    const pin = chip.querySelector('.aui-dock__tab-pin').getBoundingClientRect();
    const dot = chip.querySelector('.aui-dock__tab-dirty').getBoundingClientRect();
    return {
      width: chip.getBoundingClientRect().width,
      insidePin: dot.right <= pin.right && dot.bottom <= pin.bottom,
      lowerRight: dot.left >= pin.left + pin.width / 2 && dot.top >= pin.top + pin.height / 2,
    };
  });
  assert.equal(dirtyPin.width, pinnedWidth);
  assert.ok(dirtyPin.insidePin && dirtyPin.lowerRight);
  if (screenshotDir) await activeChip.screenshot({ path: join(screenshotDir, 'pinned-dirty.png') });
  await activeChip.hover();
  const hovered = await activeChip.locator('.aui-dock__tab-end').evaluate(async (end) => {
    await Promise.all(end.getAnimations({ subtree: true }).map((animation) => animation.finished));
    return ['pin', 'dirty', 'close'].map((part) =>
      getComputedStyle(end.querySelector(`.aui-dock__tab-${part}`)).opacity,
    );
  });
  assert.deepEqual(hovered, ['0', '0', '1']);
  await page.mouse.move(10, 400);

  simulateConflict = true;
  await editor.press('ControlOrMeta+s');
  const overwriteBtn = frame.locator(
    '.aui-dock__panel:not([hidden]) .aui-file-viewer__conflict:not([hidden]) button[data-conflict-action="overwrite"]',
  );
  await overwriteBtn.waitFor();
  await overwriteBtn.click();
  await frame.locator('.aui-dock__chip[data-active="true"][data-dirty="false"]').waitFor();
  assert.equal(savedWrites.length, 4);
  assert.equal(savedWrites[3].force, true);
  await dirtyDot.waitFor({ state: 'hidden' });
  await activeChip.locator('.aui-dock__tab-pin').waitFor();
  assert.equal(await activeChip.evaluate((chip) => chip.getBoundingClientRect().width), pinnedWidth);

  await activeChip.click({ button: 'right' });
  await frame.locator('.aui-menu [data-menu-id="toggle-pin"]', { hasText: 'Unpin' }).click();
  await frame.locator('.aui-dock__chip[data-active="true"][data-pinned="false"]').waitFor();

  await editor.fill('unsaved edit before close');
  await frame.locator('.aui-dock__chip[data-active="true"] .aui-dock__tab-close').click();
  const confirmDlg = frame.locator('dialog.aui-dialog[open]');
  await confirmDlg.waitFor();
  await confirmDlg.locator('button[data-confirm-action="cancel"]').click();
  await confirmDlg.waitFor({ state: 'hidden' });
  await frame.locator('.aui-dock__chip[data-active="true"] .aui-dock__tab-close').click();
  await confirmDlg.waitFor();
  await confirmDlg.locator('button[data-confirm-action="discard"]').click();
  await confirmDlg.waitFor({ state: 'hidden' });

  // 6. Open PNG image from Files tab -> verifies safe Blob URL (never data: URI) & zoom controls
  await frame.locator('.aui-dock__tab[data-value="files"]').click();
  await frame.locator('.aui-file-tree__item[data-path="logo.png"]').click();
  const imgSrc = await frame
    .locator('.aui-dock__panel:not([hidden]) img.aui-file-viewer__img')
    .getAttribute('src');
  assert.ok(imgSrc && imgSrc.startsWith('blob:'), `Expected blob: URL for PNG preview, got ${imgSrc}`);

  // 6a. VS Code file-tree context menu (directory -> New File), consistent tab title right-click menu (Reveal in File Explorer + Rename), and drag-and-drop move in real Chromium!
  await frame.locator('.aui-dock__tab[data-value="files"]').click();
  const srcDirRow = frame.locator('.aui-files-page .aui-file-tree__row[data-path="src"]');
  await srcDirRow.click({ button: 'right' });
  const dirMenuIds = await frame
    .locator('.aui-menu:not([hidden]) [data-menu-id]')
    .evaluateAll((els) => els.map((el) => el.dataset.menuId));
  assert.deepEqual(dirMenuIds, [
    'new-file',
    'new-folder',
    'reveal-in-file-manager',
    'find-in-folder',
    'copy-absolute-path',
    'copy-relative-path',
    'rename',
    'delete',
  ]);
  await frame.locator('.aui-menu:not([hidden]) [data-menu-id="new-file"]').click();
  const newFileInput = frame.locator('input[data-tree-edit-input="create-file"]');
  await newFileInput.waitFor();
  await newFileInput.fill('notes.md');
  await newFileInput.press('Enter');
  const notesEditor = frame.locator(
    '.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor',
  );
  await notesEditor.waitFor();
  await notesEditor.fill('# Live notes before rename & drag\n');

  // Right-click notes.md tab title -> verify consistent menu, trigger Reveal in File Explorer, then Rename via inline navigator!
  const notesChip = frame.locator('.aui-dock__chip[data-active="true"]');
  await notesChip.click({ button: 'right' });
  const fileTabMenuIds = await frame
    .locator('.aui-menu:not([hidden]) [data-menu-id]')
    .evaluateAll((els) => els.map((el) => el.dataset.menuId));
  assert.deepEqual(fileTabMenuIds, [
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
  await frame.locator('.aui-menu:not([hidden]) [data-menu-id="reveal-in-file-manager"]').click();
  assert.deepEqual(revealedItems, [
    { cwd: '/mnt/d/Projects/pretty-aui', relativePath: 'src/notes.md' },
  ]);

  await notesChip.click({ button: 'right' });
  await frame.locator('.aui-menu:not([hidden]) [data-menu-id="rename"]').click();
  const inlineRenameInput = frame.locator('input[data-tree-edit-input="rename"]');
  await inlineRenameInput.waitFor();
  await inlineRenameInput.fill('spec.md');
  await inlineRenameInput.press('Enter');
  await frame.locator('.aui-dock__chip[data-active="true"] .aui-dock__tab-label', {
    hasText: 'spec.md',
  }).waitFor();
  assert.equal(await notesEditor.inputValue(), '# Live notes before rename & drag\n');

  // Switch back to Files tab -> drag src/spec.md onto root canvas -> moves to spec.md and keeps tab + dirty content intact!
  await frame.locator('.aui-dock__tab[data-value="files"]').click();
  const specRow = frame.locator('.aui-files-page .aui-file-tree__row[data-path="src/spec.md"]');
  await specRow.waitFor();
  await frame.locator('.aui-files-page .aui-file-tree').evaluate((treeEl) => {
    const srcEl = treeEl.querySelector('.aui-file-tree__row[data-path="src/spec.md"]');
    const dt = new DataTransfer();
    srcEl.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    treeEl.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    treeEl.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    srcEl.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await frame.locator('.aui-files-page .aui-file-tree__row[data-path="spec.md"]').waitFor();
  // Delete spec.md from Files tree -> Cancel keeps it, Confirm permanently deletes it and closes its open tab!
  await frame.locator('.aui-files-page .aui-file-tree__row[data-path="spec.md"]').click({ button: 'right' });
  const deleteMenuItem = frame.locator('.aui-menu:not([hidden]) [data-menu-id="delete"]');
  await deleteMenuItem.waitFor();
  assert.equal((await deleteMenuItem.textContent())?.trim(), 'Delete Permanently');
  await deleteMenuItem.click();
  const deleteConfirmDlg = frame.locator('dialog.aui-file-tree__confirm-dialog[open]');
  await deleteConfirmDlg.waitFor();
  await deleteConfirmDlg.locator('button[data-confirm-action="cancel"]').click();
  await deleteConfirmDlg.waitFor({ state: 'hidden' });
  await frame.locator('.aui-files-page .aui-file-tree__row[data-path="spec.md"]').waitFor();

  await frame.locator('.aui-files-page .aui-file-tree__row[data-path="spec.md"]').click({ button: 'right' });
  await frame.locator('.aui-menu:not([hidden]) [data-menu-id="delete"]').click();
  await deleteConfirmDlg.waitFor();
  await deleteConfirmDlg.locator('button[data-confirm-action="delete"]').click();
  await deleteConfirmDlg.waitFor({ state: 'hidden' });
  // Because spec.md has unsaved edits, deleting it prompts unsaved-changes confirmation first (UI High #3)!
  const dirtyDeleteDlg = frame.locator('dialog.aui-file-viewer__confirm-dialog[open]');
  await dirtyDeleteDlg.waitFor();
  await dirtyDeleteDlg.locator('button[data-confirm-action="cancel"]').click();
  await dirtyDeleteDlg.waitFor({ state: 'hidden' });
  assert.equal(await frame.locator('.aui-dock__chip', { hasText: 'spec.md' }).count(), 1);

  // Switch back to Files tab -> Delete Permanently -> confirm both permanent delete and discard unsaved edits!
  await frame.locator('.aui-dock__tab[data-value="files"]').click();
  await frame.locator('.aui-files-page .aui-file-tree__row[data-path="spec.md"]').click({ button: 'right' });
  await frame.locator('.aui-menu:not([hidden]) [data-menu-id="delete"]').click();
  await deleteConfirmDlg.waitFor();
  await deleteConfirmDlg.locator('button[data-confirm-action="delete"]').click();
  await deleteConfirmDlg.waitFor({ state: 'hidden' });
  await dirtyDeleteDlg.waitFor();
  await dirtyDeleteDlg.locator('button[data-confirm-action="discard"]').click();
  await dirtyDeleteDlg.waitFor({ state: 'hidden' });
  await frame.locator('.aui-files-page .aui-file-tree__row[data-path="spec.md"]').waitFor({ state: 'detached' });
  assert.equal(await frame.locator('.aui-dock__chip', { hasText: 'spec.md' }).count(), 0);

  await frame.locator('.aui-dock__tab', { hasText: 'logo.png' }).click();
  await frame.locator('.aui-dock__panel:not([hidden]) img.aui-file-viewer__img').waitFor();

  // 6b. Cross-session & cross-workspace right-dock isolation + pinned file cross-session persistence!
  // Steps 2-6 ran in /mnt/d/Projects/pretty-aui's primary draft. Switching to sessionA (same workspace) OR subSession (other workspace) starts with an isolated closed right dock!
  await frame
    .locator(
      `.aui-organizer-tree .aui-organizer__group[data-group-key="/mnt/d/Projects/pretty-aui"] .aui-organizer__row[data-session-id="${fixture.sessionA.sessionId}"] .aui-organizer__row-select`,
    )
    .click();
  await frame.locator('.aui-workbench[data-companion-open="false"]').waitFor();
  assert.equal(await frame.locator('.aui-dock__tab').count(), 0);

  await frame
    .locator(
      `.aui-organizer-tree .aui-organizer__row[data-session-id="${fixture.subSession.sessionId}"] .aui-organizer__row-select`,
    )
    .click();
  await frame.locator('.aui-workbench[data-companion-open="false"]').waitFor();
  assert.equal(await frame.locator('.aui-dock__tab').count(), 0);

  // Switch back to /mnt/d/Projects/pretty-aui's draft: restores its open dock & logo.png tab!
  const prettyGroupHeader = frame.locator(
    '.aui-organizer-tree .aui-organizer__group[data-group-key="/mnt/d/Projects/pretty-aui"] .aui-organizer__group-header',
  );
  await prettyGroupHeader.hover();
  await prettyGroupHeader.locator('button[data-group-action="new"]').click();
  await frame.locator('.aui-workbench[data-companion-open="true"]').waitFor();
  await frame.locator('.aui-dock__panel:not([hidden]) img.aui-file-viewer__img').waitFor();

  // Open pinned README.md (/mnt/d/Projects/alpha/client) from Pinned section and type an unsaved edit ->
  // notice /mnt/d/Projects/pretty-aui's README.md is ALSO open in this draft, so BOTH README.md tabs display their distinguishing workspace paths (`pretty-aui` vs `alpha/client`)!
  await frame
    .locator(
      '.aui-organizer-tree__pinned .aui-organizer__pinned-row[data-pinned-kind="file"] .aui-organizer__pinned-select',
    )
    .first()
    .click();
  const alphaPinnedEditor = frame.locator(
    '.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor',
  );
  await alphaPinnedEditor.waitFor();
  const duplicateTabDescs = await frame
    .locator('.aui-dock__chip[data-has-description="true"] .aui-dock__tab-desc')
    .evaluateAll((els) => els.map((el) => el.textContent?.trim()).sort());
  assert.deepEqual(duplicateTabDescs, ['alpha/client', 'pretty-aui']);
  await alphaPinnedEditor.fill('# Alpha Client\n\nPinned cross-session edit\n');
  await frame.locator('.aui-dock__chip[data-active="true"][data-dirty="true"]').waitFor();

  await frame
    .locator(
      `.aui-organizer-tree .aui-organizer__row[data-session-id="${fixture.subSession.sessionId}"] .aui-organizer__row-select`,
    )
    .click();
  await frame.locator('.aui-workbench[data-companion-open="true"]').waitFor();
  assert.equal(await frame.locator('.aui-dock__tab').count(), 1);
  // In subSession only alpha/client's README.md is open -> duplicate path suffix automatically clears!
  assert.equal(
    await frame.locator('.aui-dock__chip[data-has-description="true"]').count(),
    0,
  );
  assert.equal(
    await frame
      .locator('.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor')
      .inputValue(),
    '# Alpha Client\n\nPinned cross-session edit\n',
  );

  // Switching to sessionA also carries pinned README.md while keeping sessionA isolated from the draft's non-pinned tabs
  await frame
    .locator(
      `.aui-organizer-tree .aui-organizer__group[data-group-key="/mnt/d/Projects/pretty-aui"] .aui-organizer__row[data-session-id="${fixture.sessionA.sessionId}"] .aui-organizer__row-select`,
    )
    .click();
  await frame.locator('.aui-workbench[data-companion-open="true"]').waitFor();
  assert.equal(await frame.locator('.aui-dock__tab').count(), 1);

  // 7. Narrow <768px (440x640) Takeover: wide->narrow parks companion cleanly, then top-right icon button enters takeover, Back to conversation exits!
  await page.setViewportSize({ width: 440, height: 640 });
  await frame
    .locator('.aui-workbench[data-layout-mode="narrow"][data-companion-mode="closed"]')
    .waitFor();
  await frame.locator('.panel-primary-pane button[data-action="toggle-companion-split"]').click();
  await frame
    .locator('.aui-workbench[data-layout-mode="narrow"][data-companion-mode="takeover"]')
    .waitFor();
  const backBtn = frame.locator('button[data-action="close-companion-split"]');
  assert.equal(await backBtn.getAttribute('aria-label'), 'Back to conversation');
  assert.equal(
    await frame.locator('button[data-action="toggle-companion-fullscreen"]').isVisible(),
    false,
    'Fullscreen button must be hidden in narrow takeover mode (already full width)',
  );
  await backBtn.click();
  await frame
    .locator('.aui-workbench[data-layout-mode="narrow"][data-companion-mode="closed"]')
    .waitFor();

  env.assertZeroTokenConsoleLeak();
});

test('Start selects the right panel workspace for Files and Side Chat without moving the main draft', async (t) => {
  const fixture = buildSampleWorkbenchFixture();
  const main = fixture.snapshot.defaultWorkspaceCwd;
  const other = '/mnt/d/Projects/beta/client';
  const { frame, page, rpcCalls } = await mountIframeApp(t, {
    rawHtml: WORKBENCH_HTML,
    bootNonce: 'bn_start_workspace',
    launchTicket: 'lt_start_workspace',
    expectedViewClass: 'workbench',
    leaseScope: 'workbench',
    initialResultPayload: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_start_workspace' },
    onToolCall(name, args) {
      if (name === 'app_list_workspace_directory') {
        return {
          workspaceCwd: args.cwd, relativePath: '', truncated: false,
          entries: [{ name: '.env', relativePath: '.env', kind: 'file', hidden: true }],
        };
      }
      if (name === 'app_search_workspace_files') {
        return { cwd: args.cwd, items: args.includeHidden ? [{ path: '.env', kind: 'file' }] : [] };
      }
      return fixture.handleCall(name, args);
    },
  });
  page.setDefaultTimeout(6000);
  const guide = frame.locator('.aui-dock-guide');
  const trigger = guide.locator('.aui-workspace-picker__trigger');
  const addTab = frame.locator('[data-action="add-companion-tab"]');
  const choose = async (cwd) => {
    await trigger.click();
    await frame.locator(`.aui-workspace-picker__option[data-workspace-path="${cwd}"]:visible`).click();
    assert.equal(await trigger.getAttribute('title'), cwd);
  };
  const primary = frame.locator('.panel-primary-pane textarea.aui-composer__textarea');
  await primary.fill('Main stays here');
  await frame.locator('[data-action="toggle-companion-split"]').click();
  assert.equal(await trigger.getAttribute('title'), main);
  await choose(other);
  if (screenshotDir) await guide.screenshot({ path: join(screenshotDir, 'start-workspace.png') });
  await guide.locator('[data-guide-entry="files"]').click();
  await frame.locator('.aui-files-page [data-path=".env"]').first().waitFor();
  assert.equal(rpcCalls.find(call => call.name === 'app_list_workspace_directory').arguments.cwd, other);
  await frame.locator('[data-files-action="toggle-search"]').click();
  const search = frame.locator('.aui-files-page .aui-file-nav__search-bar');
  await search.waitFor();
  assert.equal(await search.locator('[data-nav-action="toggle-hidden"]').count(), 0);
  assert.ok(await search.locator('[data-nav-action="search-settings"]').isVisible());
  if (screenshotDir) await search.screenshot({ path: join(screenshotDir, 'files-search.png') });
  await search.getByRole('textbox').fill('env');
  await frame.locator('.aui-files-page [data-path=".env"] mark').first().waitFor();
  const request = rpcCalls.find(call => call.name === 'app_search_workspace_files').arguments;
  assert.equal(request.includeHidden, true);
  assert.equal(request.cwd, other);
  await search.locator('[data-nav-action="clear-search"]').click();

  const side = frame.locator('.panel-companion-pane textarea.aui-composer__textarea');
  const openChat = async (cwd) => {
    await guide.locator('[data-guide-entry="side-chat"]').click();
    await side.waitFor();
    assert.equal(await frame.locator('.panel-companion-pane .aui-workspace-picker__trigger').getAttribute('title'), cwd);
  };
  await addTab.click();
  assert.equal(await trigger.getAttribute('title'), other);
  await openChat(other);
  await side.fill('Beta draft');
  await addTab.click();
  await choose(main);
  await openChat(main);
  assert.equal(await side.inputValue(), '');
  await addTab.click();
  await choose(other);
  await openChat(other);
  assert.equal(await side.inputValue(), 'Beta draft');
  await addTab.click();
  await trigger.click();
  await frame.locator('.aui-workspace-picker__add:visible').click();
  const directory = frame.locator('dialog.aui-directory-picker[open]');
  await directory.locator(`[aria-current="location"][title="${other}"]`).waitFor();
  await directory.getByRole('button', { name: 'deepseek-harness', exact: true }).click();
  const added = '/mnt/d/Projects/deepseek-harness';
  await directory.locator(`[aria-current="location"][title="${added}"]`).waitFor();
  await directory.getByRole('button', { name: 'Open', exact: true }).click();
  await directory.waitFor({ state: 'hidden' });
  assert.equal(await trigger.getAttribute('title'), added);
  await guide.locator('[data-guide-entry="files"]').click();
  await frame.locator('.aui-files-page [data-path=".env"]').first().waitFor();
  assert.equal(rpcCalls.filter(call => call.name === 'app_list_workspace_directory').at(-1).arguments.cwd, added);
  assert.equal(await primary.inputValue(), 'Main stays here');
  assert.equal(await frame.locator('.panel-primary-pane .aui-workspace-picker__trigger').getAttribute('title'), main);
});

async function mountLinkedFiles(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'agy-linked-tree-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const ws = join(base, 'work');
  const outside = join(base, 'library');
  const linked = '.references/pretty-aui';
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  mkdirSync(join(ws, '.references', 'docs'), { recursive: true });
  mkdirSync(join(ws, '.references', 'tools'));
  const longName = 'example-'.repeat(16) + 'notes.md';
  writeFileSync(join(ws, '.references', 'docs', longName), '# Example');
  mkdirSync(join(ws, 'src'));
  mkdirSync(outside);
  mkdirSync(join(outside, 'packages'));
  writeFileSync(join(outside, 'CONTRIBUTING.md'), '# Contributing');
  writeFileSync(join(outside, 'package.json'), '{}');
  writeFileSync(join(outside, 'README.md'), '# Linked project\n');
  writeFileSync(join(ws, 'src', 'note.txt'), 'Original');
  writeFileSync(join(ws, 'src', 'task #2.txt'), 'Next task');
  symlinkSync(outside, join(ws, linked), kind);
  symlinkSync(ws, join(outside, 'back'), kind);
  symlinkSync(join(ws, 'src'), join(ws, 'alias'), kind);
  mkdirSync(join(ws, 'routes'));
  symlinkSync(join(ws, 'src'), join(ws, 'routes', 'source'), kind);
  const fixture = buildSampleWorkbenchFixture({ entrypoint: 'aux_pane' });
  fixture.snapshot.defaultWorkspaceCwd = ws;
  fixture.snapshot.conversationWorkspaceCwd = ws;
  fixture.snapshot.workspaces[0].path = ws;
  fixture.snapshot.workspaceGroups[0].cwd = ws;
  const env = await mountIframeApp(t, {
    rawHtml: WORKBENCH_HTML,
    bootNonce: 'bn_linked',
    launchTicket: 'lt_linked',
    expectedViewClass: 'workbench',
    leaseScope: 'workbench',
    entrypoint: 'aux_pane',
    viewport: { width: 720, height: 720 },
    theme: 'dark',
    initialResultPayload: {
      mode: 'boot', protocolVersion: 2, launchTicket: 'lt_linked', initialView: 'files',
    },
    onToolCall: (name, args) => {
      const options = { canonicalRoot: ws, relativePath: args.relativePath, followWorkspaceLinks: true };
      if (name === 'app_list_workspace_directory') return listWorkspaceDirectory(options);
      if (name === 'app_search_workspace_text') return searchWorkspaceText(ws, args);
      if (name === 'app_read_workspace_file') return readWorkspaceFile({ ...options, mode: args.mode, offset: args.offset, maxBytes: args.maxBytes });
      if (name === 'app_write_workspace_file') {
        return writeWorkspaceFile({ ...options, content: args.content, expectedSha256: args.expectedSha256 });
      }
      if (name === 'app_delete_workspace_entry') {
        assert.equal(args.permanent, true);
        const linkOnly = args.relativePath === linked || args.relativePath === 'alias';
        assert.ok(linkOnly || args.relativePath === 'routes');
        assert.equal(Boolean(args.linkOnly), linkOnly);
        return deleteWorkspaceEntry({ ...options, permanent: true, linkOnly });
      }
      return fixture.handleCall(name, args);
    },
  });
  const { frame, page } = env;
  page.setDefaultTimeout(8000);
  const row = (rel) => frame.locator(`.aui-file-tree__item[data-path="${rel}"]:visible`);
  const active = frame.locator('.aui-dock__panel:not([hidden])');
  const crumbs = active.locator('nav.aui-file-viewer__breadcrumbs button');
  const picker = frame.locator('.aui-file-breadcrumb-picker:visible');
  const item = (rel) => picker.locator(`[role="treeitem"][data-path="${rel}"]`);
  return { ...env, ws, linked, outside, longName, active, crumbs, picker, item, row };
}

test('Extra Files finds text within the chosen folder and opens the matching line', async (t) => {
  const { frame, ws, active, row, linked, page, rpcCalls } = await mountLinkedFiles(t);
  mkdirSync(join(ws, 'src', 'dev'));
  writeFileSync(join(ws, 'src', '.config'), 'private setting');
  writeFileSync(join(ws, 'src', 'dev', 'example.md'), '# Example\nFirst match\nSecond match\n');
  writeFileSync(join(ws, 'outside.md'), 'Other match');
  writeFileSync(join(ws, 'src', 'large.md'), 'x'.repeat(140_000) + '\nLarge prefix\n' + ('x'.repeat(1024) + '\n').repeat(1024));
  await row('.references').click();
  await row(linked).click({ button: 'right' });
  const find = frame.locator('.aui-menu:visible [data-menu-id="find-in-folder"]');
  await frame.locator('.aui-menu:visible [data-menu-id="copy-relative-path"]').waitFor();
  assert.equal(await find.count(), 0);
  await page.keyboard.press('Escape');
  await row('src').click({ button: 'right' });
  assert.equal(await find.getAttribute('aria-keyshortcuts'), 'Shift+Alt+F');
  await find.click();
  const input = active.getByRole('textbox', { name: 'Search file contents' });
  await input.waitFor();
  assert.ok(await input.evaluate((el) => el.matches(':focus')));
  assert.equal(await active.locator('.aui-file-nav__scope bdi').textContent(), 'src');
  await input.fill('MATCH');
  await input.press('Enter');
  const hits = active.locator('.aui-file-nav__hit');
  await hits.first().waitFor();
  assert.deepEqual(await hits.locator('mark').allTextContents(), ['match', 'match']);
  await active.getByText(/Partial results · first 1 MiB per file/).waitFor();
  assert.equal(await active.locator('.aui-file-nav__results details').count(), 1);
  assert.equal(rpcCalls.find((c) => c.name === 'app_search_workspace_text').arguments.relativePath, 'src');
  if (screenshotDir) await active.screenshot({ path: join(screenshotDir, 'find-in-folder.png') });
  await input.press('ArrowDown');
  assert.ok(await hits.first().evaluate((el) => el.matches(':focus')));
  await page.keyboard.press('ArrowDown');
  assert.ok(await hits.last().evaluate((el) => el.matches(':focus')));
  assert.equal(await active.locator('.aui-file-nav__results [tabindex="0"]').count(), 1);
  await page.keyboard.press('Enter');
  const editor = active.locator('textarea.aui-file-viewer__editor');
  await editor.waitFor();
  assert.equal(await editor.evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd)), 'Second match');
  await active.locator('[data-viewer-action="toggle-mode"]').click();
  await active.locator('.aui-md').waitFor();
  await active.locator('[data-files-navigator-toggle="true"]').click();
  await hits.first().click();
  await editor.waitFor();
  assert.equal(await editor.evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd)), 'First match');
  await frame.locator('[role="tab"][data-value="files"]').click();
  await hits.first().press('Escape');
  assert.ok(await row('src').evaluate((el) => el.matches(':focus')));
  await row('src').press('Shift+Alt+F');
  await input.fill('Large prefix');
  await input.press('Enter');
  await hits.filter({ hasText: 'Large prefix' }).click();
  const line = active.locator('.aui-file-viewer__line[data-line="2"]');
  await line.locator('.aui-file-viewer__code', { hasText: 'Large prefix' }).waitFor();
  assert.equal(await line.getAttribute('data-flash'), 'true');
  assert.equal(await editor.count(), 0);
  await frame.locator('[role="tab"][data-value="files"]').click();
  await input.fill('missing text');
  await input.press('Enter');
  await active.locator('.aui-file-nav__status', { hasText: 'No matching lines' }).waitFor();
  await input.fill('private setting');
  await input.press('Enter');
  await hits.first().waitFor();
  assert.equal(await hits.first().getAttribute('data-path'), 'src/.config');
  await input.press('Escape');
  await active.locator('.aui-file-nav__tree-host:visible').click({ button: 'right', position: { x: 10, y: 420 } });
  await find.click();
  await input.fill('Other match');
  await input.press('Enter');
  await hits.first().waitFor();
  assert.equal(await hits.first().getAttribute('data-path'), 'outside.md');
  await input.press('Escape');
  assert.ok(await active.locator('.aui-file-tree__item:focus').isVisible());
  await row('src').press('Shift+Alt+F');
  await active.locator('[data-files-action="toggle-search"]').click();
  assert.ok(await row('src').isVisible());
  assert.ok(await active.locator('.aui-file-nav__search-input:focus').isVisible());
});

test('Extra Files follows directory links, keeps external previews read-only and removes only the link', async (t) => {
  const { frame, page, rpcCalls, ws, linked, outside, longName, active, crumbs, picker, item, row, assertZeroTokenConsoleLeak } =
    await mountLinkedFiles(t);
  await row('.references').click();
  const link = row(linked);
  await link.locator('.aui-file-tree__link').waitFor();
  await link.click();
  await row(linked + '/back').waitFor();
  assert.equal(await row(linked + '/back').getAttribute('aria-disabled'), 'true');
  assert.ok(!rpcCalls.some((call) => call.name === 'app_read_workspace_file'));
  await row(linked + '/README.md').locator('.aui-file-tree__readonly').waitFor();
  const [depth0Pad, depth1Pad, depth2Pad] = await Promise.all([
    row('.references').evaluate((el) => parseFloat(getComputedStyle(el.closest('.aui-file-tree__row')).paddingInlineStart)),
    row(linked).evaluate((el) => parseFloat(getComputedStyle(el.closest('.aui-file-tree__row')).paddingInlineStart)),
    row(linked + '/README.md').evaluate((el) => parseFloat(getComputedStyle(el.closest('.aui-file-tree__row')).paddingInlineStart)),
  ]);
  assert.equal(depth1Pad - depth0Pad, 8);
  assert.equal(depth2Pad - depth1Pad, 8);
  await row(linked + '/README.md').click();
  const rawEditor = active.locator('textarea.aui-file-viewer__editor');
  await rawEditor.waitFor();
  assert.equal(await rawEditor.evaluate((el) => el.readOnly), true);
  assert.equal(await rawEditor.inputValue(), '# Linked project\n');
  assert.ok((await active.locator('.aui-file-viewer__editor-row > .aui-file-viewer__gutter').count()) >= 1);
  assert.equal(await active.locator('.aui-file-viewer__path-label').getAttribute('title'), linked + '/README.md');
  const toggleModeBtn = active.locator('[data-viewer-action="toggle-mode"]');
  assert.equal(await toggleModeBtn.isDisabled(), false);
  assert.equal(await toggleModeBtn.getAttribute('aria-label'), 'Preview');
  await toggleModeBtn.click();
  await active.locator('.aui-md', { hasText: 'Linked project' }).waitFor();
  assert.equal(await toggleModeBtn.getAttribute('aria-label'), 'Raw');
  await toggleModeBtn.click();
  await rawEditor.waitFor();
  await toggleModeBtn.click();
  await active.locator('.aui-md', { hasText: 'Linked project' }).waitFor();
  await active.locator('[data-files-navigator-toggle="true"]').click();
  await active.locator('.aui-file-nav__workspace .aui-workspace-picker__trigger').waitFor();
  await active.locator('[data-files-navigator-toggle="true"]').click();
  assert.deepEqual(await crumbs.allTextContents(), ['.references', 'pretty-aui', 'README.md']);
  assert.deepEqual(await crumbs.evaluateAll((buttons) => buttons.map((b) => b.tabIndex)), [-1, -1, 0]);
  await crumbs.nth(1).click();
  await item(linked + '/README.md').locator('.aui-file-tree__readonly').waitFor();
  assert.equal(await item(linked + '/back').getAttribute('aria-disabled'), 'true');
  assert.equal(await item(linked).getAttribute('aria-expanded'), 'true');
  assert.ok(await item(linked).evaluate((button) => button.matches(':focus')));
  assert.ok(await item(linked + '/CONTRIBUTING.md').locator('.aui-file-tree__name')
    .evaluate((el) => el.scrollWidth === el.clientWidth));
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'breadcrumbs.png') });
  const expandedWidth = (await picker.boundingBox()).width;
  await page.keyboard.press('ArrowLeft');
  await item(linked + '/README.md').waitFor({ state: 'hidden' });
  assert.ok((await picker.boundingBox()).width < expandedWidth);
  await item('.references/docs').click();
  const longItem = item('.references/docs/' + longName);
  await longItem.waitFor();
  await picker.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.ok(await picker.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return box.width > 360 && box.left >= 0 && box.right <= innerWidth && el.scrollWidth === el.clientWidth;
  }));
  assert.ok(await longItem.locator('.aui-file-tree__name').evaluate((el) => el.scrollWidth > el.clientWidth));
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'hidden' });
  assert.ok(await crumbs.nth(1).evaluate((button) => button.matches(':focus')));
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  await item(linked + '/README.md').waitFor();
  assert.equal(await item(linked + '/README.md').getAttribute('aria-current'), 'page');
  await active.locator('.aui-md').click({ position: { x: 10, y: 10 } });
  await picker.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 330, height: 600 });
  assert.ok(await crumbs.last().evaluate((button) => {
    const nav = button.closest('nav');
    const bounds = nav.getBoundingClientRect();
    const file = button.getBoundingClientRect();
    return nav.scrollWidth > nav.clientWidth && file.left >= bounds.left && file.right <= bounds.right;
  }));
  await crumbs.last().focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Enter');
  await item('.references').waitFor();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 720, height: 720 });
  await frame.locator('.aui-dock__chip[data-active="true"]').click({ button: 'right' });
  const menu = frame.locator('.aui-menu:visible');
  await menu.locator('[data-menu-id="reveal-in-files"]').waitFor();
  assert.equal(await menu.locator('[data-menu-id="toggle-pin"], [data-menu-id="rename"], [data-menu-id="save"]').count(), 0);
  await page.keyboard.press('Escape');
  if (!(await link.isVisible())) await active.locator('[data-files-navigator-toggle]').click();
  await link.waitFor();
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'linked-tree.png') });
  await link.click({ button: 'right' });
  await menu.locator('[data-menu-id="delete"]').click();
  await frame.locator('dialog.aui-file-tree__confirm-dialog[open] [data-confirm-action="delete"]').click();
  await link.waitFor({ state: 'hidden' });
  assert.equal(existsSync(join(ws, linked)), false);
  assert.equal(readFileSync(join(outside, 'README.md'), 'utf8'), '# Linked project\n');
  assertZeroTokenConsoleLeak();
});

test('Extra Files preserves shared dirty and clean editors after removing their directory alias', async (t) => {
  const { frame, rpcCalls, ws, active, crumbs, item, row, assertZeroTokenConsoleLeak } = await mountLinkedFiles(t);
  await row('alias').click();
  await row('alias/note.txt').click();
  const editor = active.locator('textarea.aui-file-viewer__editor');
  await editor.fill('Through alias');
  await frame.locator('.aui-dock__chip[data-active="true"][data-dirty="true"]').waitFor();
  const pathLabel = active.locator('.aui-file-viewer__path-label');
  assert.equal(await pathLabel.getAttribute('title'), 'alias/note.txt');
  await crumbs.last().click();
  await item('alias/task #2.txt').click();
  await active.locator('.aui-file-viewer__path-label[title="alias/task #2.txt"]').waitFor();
  assert.equal(await editor.inputValue(), 'Next task');
  assert.ok(await crumbs.last().evaluate((button) => button.matches(':focus')));
  await crumbs.last().click();
  await item('alias/note.txt').click();
  await active.locator('.aui-file-viewer__path-label[title="alias/note.txt"]').waitFor();
  assert.equal(await editor.inputValue(), 'Through alias');
  assert.ok(await crumbs.last().evaluate((button) => button.matches(':focus')));
  await frame.locator('[role="tab"][data-value="files"]').click();
  await row('src').click();
  await row('src/note.txt').click();
  await active.locator('.aui-file-viewer__path-label[title="src/note.txt"]').waitFor();
  assert.equal(await editor.inputValue(), 'Through alias');
  await frame.locator('[role="tab"][data-value="files"]').click();
  await row('alias/note.txt').click();
  await active.locator('.aui-file-viewer__path-label[title="alias/note.txt"]').waitFor();
  assert.equal(await frame.locator('.aui-dock__chip', { hasText: 'note.txt' }).count(), 1);
  assert.equal(await editor.inputValue(), 'Through alias');
  assert.equal(rpcCalls.filter((call) => call.name === 'app_read_workspace_file').length, 2);
  await frame.locator('[role="tab"][data-value="files"]').click();
  await row('alias').click({ button: 'right' });
  await frame.locator('.aui-menu:visible [data-menu-id="delete"]').click();
  await frame.locator('.aui-file-tree__confirm-dialog[open] [data-confirm-action="delete"]').click();
  await row('alias').waitFor({ state: 'hidden' });
  assert.equal(existsSync(join(ws, 'alias')), false);
  assert.equal(await frame.locator('dialog[open]').count(), 0);
  const chip = (name) => frame.locator('.aui-dock__chip', { hasText: name });
  await chip('task #2.txt').click();
  assert.equal(await pathLabel.getAttribute('title'), 'src/task #2.txt');
  assert.equal(await editor.inputValue(), 'Next task');
  await chip('note.txt').click();
  assert.equal(await pathLabel.getAttribute('title'), 'src/note.txt');
  assert.equal(await editor.inputValue(), 'Through alias');
  await editor.press('ControlOrMeta+s');
  await frame.locator('.aui-dock__chip[data-active="true"][data-dirty="false"]').waitFor();
  assert.equal(readFileSync(join(ws, 'src', 'note.txt'), 'utf8'), 'Through alias');
  assertZeroTokenConsoleLeak();
});

test('Extra Files keeps a dirty target outside a deleted directory containing its alias', async (t) => {
  const { frame, ws, active, row } = await mountLinkedFiles(t);
  await row('routes').click();
  await row('routes/source').click();
  await row('routes/source/note.txt').click();
  const editor = active.locator('textarea.aui-file-viewer__editor');
  await editor.fill('Keep this change');
  await frame.locator('[role="tab"][data-value="files"]').click();
  await row('routes').click({ button: 'right' });
  await frame.locator('.aui-menu:visible [data-menu-id="delete"]').click();
  await frame.locator('.aui-file-tree__confirm-dialog[open] [data-confirm-action="delete"]').click();
  await row('routes').waitFor({ state: 'hidden' });
  assert.equal(existsSync(join(ws, 'routes')), false);
  assert.equal(readFileSync(join(ws, 'src', 'note.txt'), 'utf8'), 'Original');
  await frame.locator('.aui-dock__chip[data-dirty="true"]', { hasText: 'note.txt' }).click();
  assert.equal(await active.locator('.aui-file-viewer__path-label').getAttribute('title'), 'src/note.txt');
  assert.equal(await editor.inputValue(), 'Keep this change');
});

test('Extra Files entrypoint (initialView="files"): opens workspace pinned files + inline tree and stays on Files when resized from wide to narrow (<768px) and back', async (t) => {
  const fixture = buildSampleWorkbenchFixture({ entrypoint: 'aux_pane', approval: false });
  const ws = '/mnt/d/Projects/pretty-aui';
  fixture.snapshot.defaultWorkspaceCwd = ws;
  fixture.snapshot.conversationWorkspaceCwd = ws;
  fixture.snapshot.pinnedFiles = [
    { workspaceCwd: ws, relativePath: 'README.md', name: 'README.md', pinnedAt: 2000 },
    { workspaceCwd: ws, relativePath: 'src/app.ts', name: 'app.ts', pinnedAt: 1000 },
  ];

  const env = await mountIframeApp(t, {
    rawHtml: WORKBENCH_HTML,
    bootNonce: 'bn_extra_files_1',
    launchTicket: 'lt_extra_files_1',
    expectedViewClass: 'workbench',
    leaseScope: 'workbench',
    entrypoint: 'aux_pane',
    viewport: { width: 640, height: 760 },
    theme: 'dark',
    initialResultPayload: {
      mode: 'boot',
      protocolVersion: 2,
      launchTicket: 'lt_extra_files_1',
      initialView: 'files',
    },
    onToolCall: (name, args) => {
      if (name === 'app_list_workspace_directory') {
        return {
          workspaceCwd: ws,
          relativePath: args.relativePath || '',
          truncated: false,
          entries: [
            { name: 'src', relativePath: 'src', kind: 'directory', hidden: false },
            { name: 'README.md', relativePath: 'README.md', kind: 'file', hidden: false },
          ],
        };
      }
      if (name === 'app_read_workspace_file') {
        return {
          workspaceCwd: ws,
          relativePath: args.relativePath,
          mode: 'text',
          content: `# ${args.relativePath}\n`,
          size: 20,
          mtimeMs: 1000,
          version: '1000:20',
          offset: 0,
          nextOffset: 20,
          eof: true,
          contentSha256: 'sha-ef',
          editable: true,
        };
      }
      return fixture.handleCall(name, args);
    },
  });

  const { page, frame } = env;
  // At 640px (typical Antigravity aux_pane width < 768px): Extra Files opens in takeover with BOTH pinned README.md editor AND side-by-side right file tree (`data-mode="push"`), NOT obscured by fill!
  await frame
    .locator('.aui-workbench[data-layout-mode="narrow"][data-companion-mode="takeover"][data-companion-open="true"]')
    .waitFor();
  await frame.locator('.aui-dock__chip[data-active="true"] .aui-dock__tab-label', {
    hasText: 'README.md',
  }).waitFor();
  assert.equal(await frame.locator('.aui-dock__chip').count(), 2);
  await frame.locator('.aui-file-nav--inline[data-mode="push"]').waitFor();
  assert.equal(await frame.locator('.aui-file-nav--inline [data-nav-action="toggle-hidden"]').count(), 0);
  assert.ok(await frame.locator('.aui-file-nav--inline [data-nav-action="reload"]').isVisible());
  await frame.locator('.aui-dock__panel:not([hidden]) textarea.aui-file-viewer__editor').waitFor();
  const sideBySide = await frame.locator('.aui-dock__panel:not([hidden]) .aui-file-viewer__row').evaluate((row) => {
    const body = row.querySelector('.aui-file-viewer__body');
    const editor = row.querySelector('textarea.aui-file-viewer__editor');
    const nav = row.querySelector('.aui-file-nav--inline');
    const edRect = editor.getBoundingClientRect();
    const navRect = nav.getBoundingClientRect();
    return {
      bodyInert: Boolean(body.inert),
      navMode: nav.dataset.mode,
      editorWidth: Math.round(edRect.width),
      navWidth: Math.round(navRect.width),
      sideBySide: edRect.right <= navRect.left + 2,
    };
  });
  assert.equal(sideBySide.bodyInert, false);
  assert.equal(sideBySide.navMode, 'push');
  assert.ok(sideBySide.editorWidth >= 280, `Expected visible editor width >= 280px, got ${sideBySide.editorWidth}`);
  assert.ok(sideBySide.navWidth >= 180, `Expected visible file tree width >= 180px, got ${sideBySide.navWidth}`);
  assert.equal(sideBySide.sideBySide, true);

  // Widen above 768px -> fullscreen Extra Files, then shrink back to 460px -> MUST stay in takeover (NEVER flip to Extra Side Chat!)
  await page.setViewportSize({ width: 1000, height: 760 });
  await frame
    .locator('.aui-workbench[data-layout-mode="wide"][data-companion-mode="fullscreen"]')
    .waitFor();

  await page.setViewportSize({ width: 460, height: 760 });
  await frame
    .locator('.aui-workbench[data-layout-mode="narrow"][data-companion-mode="takeover"][data-companion-open="true"]')
    .waitFor();
  assert.equal(
    await frame.locator('.aui-workbench__primary').isVisible(),
    false,
    'Primary chat pane must stay hidden when Extra Files is narrowed',
  );
  assert.equal(
    await frame.locator('button[data-action="close-companion-split"]').isVisible(),
    false,
  );

  // Widen back above 768px -> stays fullscreen Extra Files
  await page.setViewportSize({ width: 1000, height: 760 });
  await frame
    .locator('.aui-workbench[data-layout-mode="wide"][data-companion-mode="fullscreen"]')
    .waitFor();

  env.assertZeroTokenConsoleLeak();
});

test('Codex thread panels prefer the transcript over a previously focused project at narrow widths', async (t) => {
  for (const mode of ['chat', 'files', 'unresolved-files', 'unresolved-chat']) {
    const fixture = buildSampleWorkbenchFixture({ entrypoint: 'aux_pane' });
    const files = mode.endsWith('files');
    const unresolved = mode.startsWith('unresolved');
    const cwd = '/mnt/d/Projects/pretty-aui';
    const previous = '/mnt/d/Projects/alpha/client';
    fixture.snapshot.focusedSessionId = fixture.snapshot.workspaceGroups[1].sessions[0].sessionId;
    if (unresolved) fixture.snapshot.defaultWorkspaceCwd = previous;
    else fixture.snapshot.conversationWorkspaceCwd = cwd;
    const env = await mountIframeApp(t, {
      rawHtml: WORKBENCH_HTML.replace('<html ', '<html data-thread-panel="true" '),
      codex: true,
      bootNonce: 'bn_thread',
      launchTicket: 'lt_thread',
      expectedViewClass: 'workbench',
      leaseScope: 'workbench',
      entrypoint: 'aux_pane',
      viewport: { width: 490, height: 740 },
      initialResultPayload: {
        mode: 'boot', protocolVersion: 2, launchTicket: 'lt_thread',
        ...(files ? { initialView: 'files' } : {}),
      },
      onToolCall: (name, args) => name === 'app_list_workspace_directory' ? {
        workspaceCwd: args.cwd, absolutePath: args.cwd, relativePath: '', truncated: false,
        entries: [{ name: 'visible.txt', relativePath: 'visible.txt', kind: 'file', hidden: false }],
      } : fixture.handleCall(name, args),
    });
    if (unresolved) {
      const chooser = env.frame.getByRole('button', { name: 'Workspace: Choose workspace' });
      await chooser.waitFor({ timeout: 5000 });
      assert.ok(!env.rpcCalls.some(c => c.name === 'app_list_workspace_directory'));
      if (files) {
        await chooser.click();
        await env.frame.locator(`[data-workspace-path="${cwd}"]`).click();
      } else {
        fixture.snapshot.defaultWorkspaceCwd = cwd;
        fixture.snapshot.conversationWorkspaceCwd = cwd;
        await env.frame.getByRole('button', { name: 'Retry' }).click();
      }
    }
    if (files) {
      await env.frame.getByText('visible.txt', {exact: true}).first().waitFor({ timeout: 5000 });
      assert.equal(env.rpcCalls.find(c => c.name === 'app_list_workspace_directory').arguments.cwd, cwd);
    } else {
      await env.frame.locator('.panel-primary-pane .seeded-context-pill').waitFor({ timeout: 5000 });
      assert.equal(await env.frame.getByRole('button', { name: 'Workspace: pretty-aui' }).getAttribute('title'), cwd);
    }
    assert.equal(await env.frame.locator('[data-action="sidebar-environment"]').count(), 0);
    assert.equal(env.hostRequests.some(m => m.method === 'ui/request-display-mode'), false);
    env.assertZeroTokenConsoleLeak();
  }
});

test('Codex sidebar environment preserves drafts, recovers failed launches and pins reconnects', async (t) => {
  const fixture = buildSampleWorkbenchFixture({ entrypoint: 'global' });
  const distro = 'wsl:Ubuntu-26.04';
  const choices = [];
  let fail = true;
  const env = await mountIframeApp(t, {
    codex: true,
    rawHtml: WORKBENCH_HTML,
    bootNonce: 'bn_sidebar',
    launchTicket: 'lt_sidebar',
    expectedViewClass: 'workbench',
    leaseScope: 'workbench',
    entrypoint: 'global',
    initialResultPayload: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_sidebar' },
    onToolCall: (name, args, auth) => {
      if (name === 'app_release_view') return {};
      if (name !== 'app_activate_view') return fixture.handleCall(name, args);
      const current = auth.environment ?? distro;
      choices.push([auth.environment, auth.rememberEnvironment]);
      const environments = { current, available: ['local', distro] };
      if (current === distro && fail) {
        return { isError: true, content: [{ type: 'text', text: 'WSL unavailable' }], structuredContent: { environments } };
      }
      return { snapshot: fixture.snapshot, environments };
    },
  });
  const selector = env.frame.locator('[data-action="sidebar-environment"]');
  await env.frame.getByText(/WSL unavailable/).waitFor({ timeout: 5000 });
  await env.frame.getByRole('button', { name: 'Windows Local' }).click({ timeout: 3000 });
  await selector.waitFor({ timeout: 5000 });
  assert.equal(await selector.textContent(), 'Windows Local');
  const input = env.frame.locator('.panel-primary-pane textarea.aui-composer__textarea');
  const chooseLinux = async () => {
    await selector.click({ timeout: 3000 });
    await env.frame.getByText('WSL: Ubuntu-26.04', { exact: true }).click({ timeout: 3000 });
  };
  await input.fill('Draft for local workspace', { timeout: 3000 });
  await chooseLinux();
  await env.frame.getByText(/send or clear unsent drafts/i).waitFor({ timeout: 3000 });
  assert.equal(await input.inputValue(), 'Draft for local workspace');
  assert.equal(choices.length, 2);
  await input.fill('');
  await chooseLinux();
  await env.frame.getByText(/WSL unavailable/).waitFor({ timeout: 3000 });
  assert.equal(await selector.textContent(), 'Windows Local');
  fail = false;
  await env.frame.getByRole('button', { name: 'Retry', exact: true }).click({ timeout: 3000 });
  await selector.filter({ hasText: 'WSL: Ubuntu-26.04' }).waitFor({ timeout: 3000 });
  assert.deepEqual(choices.at(-1), [distro, true]);
  env.expireLease();
  await input.fill('/');
  const deadline = Date.now() + 5000;
  while (choices.length < 5 && Date.now() < deadline) await env.page.waitForTimeout(30);
  assert.deepEqual(choices.at(-1), [distro, undefined]);
  assert.deepEqual(env.rpcCalls.find(c => c.name === 'open_workbench').arguments, { entrypoint: 'global' });
  assert.ok(env.rpcCalls.some(c => c.name === 'app_release_view'));
  env.assertZeroTokenConsoleLeak();
});

test('Codex Apps recover private bootstrap metadata, dismiss main context and renew the workbench lease', async (t) => {
  const fixture = buildSampleWorkbenchFixture({ entrypoint: 'aux_pane' });
  const env = await mountIframeApp(t, {
    codex: true,
    rawHtml: WORKBENCH_HTML,
    bootNonce: 'bn_codex_wb',
    launchTicket: 'lt_codex_wb',
    expectedViewClass: 'workbench',
    leaseScope: 'workbench',
    entrypoint: 'aux_pane',
    initialResultPayload: { mode: 'boot', protocolVersion: 2, launchTicket: 'lt_codex_wb' },
    onToolCall: (name, args) => fixture.handleCall(name, args),
  });
  const pill = env.frame.locator('.panel-primary-pane .seeded-context-pill');
  await pill.waitFor({ timeout: 5000 });
  assert.match(await pill.textContent(), /Main chat context · 6 messages/);
  await env.frame.locator('.panel-primary-pane [data-action="dismiss-context-seed"]').click();
  await pill.waitFor({ state: 'hidden' });
  assert.ok(env.hostRequests.some((m) => m.method === 'ui/request-display-mode' && m.params.mode === 'fullscreen'));
  env.expireLease();
  await env.frame.locator('.panel-primary-pane textarea.aui-composer__textarea').fill('/');
  const deadline = Date.now() + 5000;
  while (env.rpcCalls.filter((call) => call.name === 'app_activate_view').length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(env.rpcCalls.find(call => call.name === 'open_workbench').arguments.entrypoint, 'thread');
  assert.ok(env.rpcCalls.filter((call) => call.name === 'app_activate_view').length >= 2);
  assert.equal(env.rpcCalls.some((call) => call.name === 'open_side_chat'), false);
  assert.equal(await pill.isVisible(), false);
  env.assertZeroTokenConsoleLeak();

  const sessionId = fixture.subSession.sessionId;
  const card = await mountIframeApp(t, {
    codex: true,
    rawHtml: CARD_HTML,
    bootNonce: 'bn_codex_card',
    launchTicket: 'lt_codex_card',
    expectedViewClass: 'card',
    leaseScope: 'card_scoped',
    entrypoint: 'card',
    viewport: { width: 440, height: 320 },
    initialResultPayload: { sessionId, turnId: 'turn-1', launchTicket: 'lt_codex_card' },
    onToolCall: (name, args) => name === 'app_activate_view'
      ? { boundSessionId: sessionId, turnId: 'turn-1', transcript: fixture.handleCall('app_read_transcript', { sessionId }) }
      : fixture.handleCall(name, args),
  });
  await card.frame.getByRole('button', { name: 'Request transcript in chat' }).click({ timeout: 5000 });
  await card.page.waitForTimeout(50);
  const request = card.hostRequests.find((msg) => msg.method === 'ui/message');
  assert.ok(request.params.content[0].text.includes(sessionId));
  assert.equal(card.hostRequests.some((msg) => msg.method === 'ui/request-display-mode'), false);
  assert.equal(card.rpcCalls.some((call) => call.name === 'app_focus_transcript'), false);
  card.assertZeroTokenConsoleLeak();
});

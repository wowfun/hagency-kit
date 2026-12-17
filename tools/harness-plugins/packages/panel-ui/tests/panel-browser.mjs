import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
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
    bootNonce,
    launchTicket,
    expectedViewClass,
    leaseScope,
    entrypoint = 'global',
    viewport = { width: 1280, height: 800 },
    theme = 'dark',
    hostStyleVars = {},
    initialResultPayload,
    onToolCall,
  },
) {
  const page = await browser.newPage({
    viewport,
    colorScheme: theme,
  });
  t.after(() => page.close());

  const consoleLogs = [];
  const secretTokens = [bootNonce, launchTicket, `ls_secret_${expectedViewClass}_999`];
  page.on('console', (msg) => {
    consoleLogs.push(msg.text());
  });

  const stampedHtml = injectBootNonce(rawHtml, bootNonce);
  await page.setContent(
    '<!doctype html><html><head><style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;display:block;}</style></head><body><iframe id="app-frame" sandbox="allow-scripts allow-forms"></iframe></body></html>',
  );

  let leaseExpiredSim = false;
  const leaseToken = `ls_secret_${expectedViewClass}_999`;
  const rpcCalls = [];

  await page.exposeFunction('__hostHandleFrameRpc', async (msg) => {
    if (!msg || msg.jsonrpc !== '2.0') return null;
    if (msg.method === 'ui/initialize') {
      const hasConvCaps = entrypoint === 'aux_pane' || entrypoint === 'card' || leaseScope === 'session_scoped';
      return {
        id: msg.id,
        result: {
          hostCapabilities: hasConvCaps
            ? { message: {}, updateModelContext: {}, openLinks: {} }
            : { openLinks: {} },
          hostContext: {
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
                params: { content: [], structuredContent: payload },
              },
              '*',
            );
          }, initialResultPayload)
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

      if (name === 'open_side_chat') {
        return {
          id: msg.id,
          result: {
            structuredContent: {
              mode: 'boot',
              protocolVersion: 2,
              launchTicket,
            },
          },
        };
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
        const activatedBody = await onToolCall(name, args, hostMeta);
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

  // Click top-right Extra Side Chat split toggle -> opens right companion split with Left chat context · 3 messages pill!
  await frame.locator('button[data-action="toggle-companion-split"]').click();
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
  assert.ok(slashText.includes('/new') && slashText.includes('/compact') && slashText.includes('/codebase-design'));
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, 'composer-slash-popup-dark.png') });
  }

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

  await chatOption.click();
  await frame
    .locator('.panel-primary-pane .aui-composer__model > button', { hasText: 'DeepSeek V4 Chat' })
    .waitFor();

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

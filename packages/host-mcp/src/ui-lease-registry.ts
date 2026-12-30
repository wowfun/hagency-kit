import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  AuthorizationError,
  tokensMatchConstantTime,
  type CallerPrincipalPayload,
  type WorkbenchEntrypoint,
} from '@hagency/extra-core';
import type { Host } from './hosts.js';

export type ViewClass = 'workbench' | 'viewer' | 'card';
export type ViewLeaseScope = 'workbench' | 'session_scoped' | 'readonly_viewer' | 'card_scoped';

export type UiLeaseErrorCode =
  | 'UI_LEASE_REQUIRED'
  | 'UI_LEASE_EXPIRED'
  | 'UI_BOOT_INVALID'
  | 'UI_TICKET_INVALID';

export class UiLeaseError extends Error {
  readonly code: UiLeaseErrorCode;

  constructor(code: UiLeaseErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'UiLeaseError';
    this.code = code;
  }
}

export interface HostSurfaceCapabilities {
  readonly message?: boolean;
  readonly updateModelContext?: boolean;
  readonly openLink?: boolean;
}

interface VerifiedLaunchTicket {
  readonly sidebar?: boolean;
  readonly owner?: string;
  readonly ticketClass: ViewClass;
  readonly boundSessionId?: string;
  readonly viewToken?: string;
  readonly turnId?: string;
  readonly defaultWorkspaceCwd?: string;
  readonly rawUri?: string;
}

interface ActiveLeaseRecord {
  readonly owner?: string;
  readonly leaseId: string;
  readonly tokenHash: string;
  readonly viewClass: ViewClass;
  readonly leaseScope: ViewLeaseScope;
  readonly hasConversationSurface: boolean;
  readonly boundSessionId?: string;
  readonly viewToken?: string;
  readonly defaultWorkspaceCwd?: string;
  readonly issuedAt: number;
  lastUsedAt: number;
  idleExpiresAt: number;
  readonly maxExpiresAt: number;
}

export interface MintLaunchTicketInput {
  readonly sidebar?: boolean;
  readonly owner?: string;
  readonly ticketClass: ViewClass;
  readonly boundSessionId?: string;
  readonly viewToken?: string;
  readonly turnId?: string;
  readonly defaultWorkspaceCwd?: string;
  readonly rawUri?: string;
}

export interface ViewerAccessResolution {
  readonly leaseScope: 'session_scoped' | 'readonly_viewer';
  readonly viewToken?: string;
}

export interface ActivateViewInput {
  readonly callMeta: Record<string, unknown> | undefined;
  readonly toolArgs: Record<string, unknown>;
  readonly viewAuth?: Record<string, unknown>;
  readonly currentCallOwnerId: string | undefined;
  readonly resolveViewerAccess: (params: {
    readonly boundSessionId: string;
    readonly viewToken?: string;
    readonly currentCallOwnerId?: string;
  }) => Promise<ViewerAccessResolution>;
}

export interface ActivatedViewLease {
  readonly sidebar?: boolean;
  readonly leaseId: string;
  readonly leaseToken: string;
  readonly viewClass: ViewClass;
  readonly leaseScope: ViewLeaseScope;
  readonly entrypoint: WorkbenchEntrypoint | 'viewer' | 'card';
  readonly hasConversationSurface: boolean;
  readonly boundSessionId?: string;
  readonly turnId?: string;
  readonly defaultWorkspaceCwd?: string;
  readonly rawUri?: string;
  readonly principal: CallerPrincipalPayload;
}

export interface HostViewLeaseInput {
  /** A host that owns an in-process UI surface may mint a workbench lease without a browser boot handshake. */
  readonly hasConversationSurface?: boolean;
  readonly owner?: string;
  readonly defaultWorkspaceCwd?: string;
}

export interface AuthenticatedAppCall {
  readonly leaseId: string;
  readonly viewClass: ViewClass;
  readonly leaseScope: ViewLeaseScope;
  readonly hasConversationSurface: boolean;
  readonly entrypoint: WorkbenchEntrypoint | 'viewer' | 'card';
  readonly boundSessionId?: string;
  readonly defaultWorkspaceCwd?: string;
  readonly principal: CallerPrincipalPayload;
}

export interface UiLeaseRegistryOptions {
  readonly host?: Host;
  readonly onRelease?: (leaseId: string) => void;
  readonly bootSecretKeyPath?: string;
  readonly bootNonceMaxTtlMs?: number;
  readonly launchTicketTtlMs?: number;
  readonly leaseIdleTtlMs?: number;
  readonly leaseMaxTtlMs?: number;
  readonly maxActiveLeases?: number;
  readonly now?: () => number;
}

const DEFAULT_BOOT_NONCE_MAX_TTL_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_LAUNCH_TICKET_TTL_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_LEASE_IDLE_TTL_MS = 30 * 60_000;
const DEFAULT_LEASE_MAX_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_MAX_ACTIVE_LEASES = 128;

export const VIEW_AUTH_ARG_KEY = '__viewAuth';
export const META_ACTIVATE_KEY = 'extra.hagency/activate';
export const META_LEASE_TOKEN_KEY = 'extra.hagency/leaseToken';
export const META_BOOTSTRAP_KEY = 'extra.hagency/bootstrap';

const FORBIDDEN_ARG_TOKEN_KEYS = ['leaseToken', 'bootNonce', 'launchTicket'] as const;

const READONLY_VIEWER_ALLOWED_TOOLS = new Set(['app_read_transcript', 'app_read_turn_output']);

const CARD_SCOPED_ALLOWED_TOOLS = new Set([
  'app_read_transcript',
  'app_respond_session',
  'app_session_action',
  'app_focus_transcript',
]);

const SESSION_SCOPED_ALLOWED_TOOLS = new Set([
  'app_read_transcript',
  'app_read_turn_output',
  'app_probe_catalog',
  'app_send_session_message',
  'app_respond_session',
  'app_session_action',
  'app_focus_transcript',
  'app_search_workspace_files',
  'app_list_slash_items',
]);

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function loadOrCreateBootSecretKey(secretKeyPath: string | undefined): Buffer {
  if (!secretKeyPath) {
    return randomBytes(32);
  }
  try {
    if (existsSync(secretKeyPath)) {
      const existing = readFileSync(secretKeyPath);
      if (existing.length === 32) {
        return existing;
      }
    }
    const dir = dirname(secretKeyPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const generated = randomBytes(32);
    try {
      writeFileSync(secretKeyPath, generated, { mode: 0o600, flag: 'wx' });
      if (process.platform !== 'win32') {
        try {
          chmodSync(secretKeyPath, 0o600);
        } catch {}
      }
      return generated;
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST') {
        const raced = readFileSync(secretKeyPath);
        if (raced.length === 32) {
          return raced;
        }
      } else {
        throw err;
      }
    }
    const tmpPath = `${secretKeyPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    try {
      writeFileSync(tmpPath, generated, { mode: 0o600 });
      if (process.platform !== 'win32') {
        try {
          chmodSync(tmpPath, 0o600);
        } catch {}
      }
      renameSync(tmpPath, secretKeyPath);
      return generated;
    } finally {
      try {
        if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
      } catch {}
    }
  } catch {
    return randomBytes(32);
  }
}

export function consumeViewAuthEnvelope(
  rawArgs: Record<string, unknown> | undefined,
): {
  readonly cleanArgs: Record<string, unknown>;
  readonly viewAuth: Record<string, unknown> | undefined;
} {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return { cleanArgs: {}, viewAuth: undefined };
  }
  if (!(VIEW_AUTH_ARG_KEY in rawArgs)) {
    return { cleanArgs: rawArgs, viewAuth: undefined };
  }
  const { [VIEW_AUTH_ARG_KEY]: rawEnv, ...cleanArgs } = rawArgs;
  const viewAuth =
    rawEnv && typeof rawEnv === 'object' && !Array.isArray(rawEnv)
      ? (rawEnv as Record<string, unknown>)
      : undefined;
  return { cleanArgs, viewAuth };
}

export function isModelToolCallMeta(meta: Record<string, unknown> | undefined, host: Host = 'agy'): boolean {
  // Codex Desktop attaches a progress token to resource reads and app calls too.
  if (host === 'codex') return meta?.callId !== undefined;
  if (!meta) return false;
  if (meta.progressToken !== undefined) {
    return true;
  }
  const rootId =
    typeof meta['antigravity.google/root_conversation_id'] === 'string'
      ? meta['antigravity.google/root_conversation_id'].trim()
      : typeof meta.rootConversationId === 'string'
        ? meta.rootConversationId.trim()
        : '';
  const activeId =
    typeof meta['antigravity.google/conversation_id'] === 'string'
      ? meta['antigravity.google/conversation_id'].trim()
      : typeof meta.conversationId === 'string'
        ? meta.conversationId.trim()
        : '';
  if (rootId && activeId && rootId !== activeId) {
    return true;
  }
  return false;
}

export function assertNoTokenInToolArguments(args: Record<string, unknown>): void {
  for (const key of FORBIDDEN_ARG_TOKEN_KEYS) {
    if (key in args && args[key] !== undefined) {
      throw new AuthorizationError(
        'AUTH_POLICY_VIOLATION',
        `Bare credential field "${key}" is forbidden in tool arguments; pass inside "${VIEW_AUTH_ARG_KEY}" envelope only.`,
      );
    }
  }
}

const BOOT_META_PLACEHOLDER = '<meta name="extra-view-boot" content="">';

export function injectBootNonceIntoHtml(html: string, bootNonce: string): string {
  const safeAttr = bootNonce.replace(/[^a-zA-Z0-9_-]/g, '');
  const tag = `<meta name="extra-view-boot" content="${safeAttr}">`;
  const placeholderIdx = html.indexOf(BOOT_META_PLACEHOLDER);
  if (placeholderIdx >= 0) {
    return `${html.slice(0, placeholderIdx)}${tag}${html.slice(placeholderIdx + BOOT_META_PLACEHOLDER.length)}`;
  }
  if (/<meta\s+name="extra-view-boot"\s+content="[^"]*">/i.test(html)) {
    return html.replace(/<meta\s+name="extra-view-boot"\s+content="[^"]*">/i, tag);
  }
  const headIdx = html.indexOf('<head>');
  if (headIdx >= 0) {
    return `${html.slice(0, headIdx + '<head>'.length)}${tag}${html.slice(headIdx + '<head>'.length)}`;
  }
  return `${tag}${html}`;
}

export class UiLeaseRegistry {
  private readonly host: Host;
  private readonly bootSecretKey: Buffer;
  private readonly bootMaxTtlMs: number;
  private readonly ticketTtlMs: number;
  private readonly leaseIdleTtlMs: number;
  private readonly leaseMaxTtlMs: number;
  private readonly maxActiveLeases: number;
  private readonly now: () => number;

  private readonly activeLeases = new Map<string, ActiveLeaseRecord>();

  private readonly onRelease?: (leaseId: string) => void;

  constructor(options: UiLeaseRegistryOptions = {}) {
    this.onRelease = options.onRelease;
    this.host = options.host ?? 'agy';
    this.bootSecretKey = loadOrCreateBootSecretKey(options.bootSecretKeyPath);
    this.bootMaxTtlMs = options.bootNonceMaxTtlMs ?? DEFAULT_BOOT_NONCE_MAX_TTL_MS;
    this.ticketTtlMs = options.launchTicketTtlMs ?? DEFAULT_LAUNCH_TICKET_TTL_MS;
    this.leaseIdleTtlMs = options.leaseIdleTtlMs ?? DEFAULT_LEASE_IDLE_TTL_MS;
    this.leaseMaxTtlMs = options.leaseMaxTtlMs ?? DEFAULT_LEASE_MAX_TTL_MS;
    this.maxActiveLeases = options.maxActiveLeases ?? DEFAULT_MAX_ACTIVE_LEASES;
    this.now = options.now ?? Date.now;
  }

  mintBootNonce(viewClass: ViewClass, readResourceMeta?: Record<string, unknown>): string {
    if (isModelToolCallMeta(readResourceMeta, this.host)) {
      throw new AuthorizationError(
        'AUTH_DENIED',
        'Model tool calls cannot read MCP App UI resources.',
      );
    }
    const ts = this.now();
    const tsBase36 = Math.max(1, Math.floor(ts)).toString(36);
    const nonceHex = randomBytes(12).toString('hex');
    const payload = `bn1_${viewClass}_${tsBase36}_${nonceHex}`;
    const sigHex = createHmac('sha256', this.bootSecretKey).update(payload, 'utf8').digest('hex');
    return `${payload}_${sigHex}`;
  }

  private verifyBootNonce(rawBootNonce: string, ts: number): ViewClass {
    const match = /^bn1_(workbench|viewer|card)_([0-9a-z]+)_([0-9a-f]{24})_([0-9a-f]{64})$/.exec(
      rawBootNonce,
    );
    if (!match) {
      throw new UiLeaseError('UI_BOOT_INVALID', 'Unknown or malformed view boot nonce.');
    }
    const viewClass = match[1] as ViewClass;
    const tsBase36 = match[2]!;
    const nonceHex = match[3]!;
    const providedSigHex = match[4]!;
    const payload = `bn1_${viewClass}_${tsBase36}_${nonceHex}`;
    const expectedSigHex = createHmac('sha256', this.bootSecretKey)
      .update(payload, 'utf8')
      .digest('hex');
    if (!tokensMatchConstantTime(expectedSigHex, providedSigHex)) {
      throw new UiLeaseError('UI_BOOT_INVALID', 'Unknown or expired view boot nonce.');
    }
    const issuedAt = Number.parseInt(tsBase36, 36);
    if (
      !Number.isFinite(issuedAt) ||
      issuedAt <= 0 ||
      ts - issuedAt > this.bootMaxTtlMs ||
      issuedAt > ts + 60_000
    ) {
      throw new UiLeaseError('UI_BOOT_INVALID', 'View boot nonce expired; reopen the panel.');
    }
    return viewClass;
  }

  mintLaunchTicket(
    input: MintLaunchTicketInput,
    entrypointCallMeta?: Record<string, unknown>,
  ): string {
    if (isModelToolCallMeta(entrypointCallMeta, this.host)) {
      throw new AuthorizationError(
        'AUTH_DENIED',
        'Model tool calls cannot invoke UI entrypoint tools.',
      );
    }
    const ts = this.now();
    const wireObj = {
      c: input.ticketClass,
      ...(input.sidebar ? { sidebar: true } : {}),
      ...(input.owner ? { o: input.owner } : {}),
      i: Math.max(1, Math.floor(ts)),
      ...(input.boundSessionId ? { s: input.boundSessionId } : {}),
      ...(input.viewToken ? { v: input.viewToken } : {}),
      ...(input.turnId ? { u: input.turnId } : {}),
      ...(input.defaultWorkspaceCwd ? { w: input.defaultWorkspaceCwd } : {}),
      ...(input.rawUri ? { r: input.rawUri } : {}),
    };
    const payloadB64 = Buffer.from(JSON.stringify(wireObj), 'utf8').toString('base64url');
    const signedInput = `lt1_${payloadB64}`;
    const sigB64 = createHmac('sha256', this.bootSecretKey)
      .update(signedInput, 'utf8')
      .digest('base64url');
    return `${signedInput}.${sigB64}`;
  }

  private verifyLaunchTicket(rawLaunchTicket: string, ts: number): VerifiedLaunchTicket {
    const match = /^lt1_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(rawLaunchTicket);
    if (!match) {
      throw new UiLeaseError('UI_TICKET_INVALID', 'Invalid or expired launch ticket.');
    }
    const payloadB64 = match[1]!;
    const providedSigB64 = match[2]!;
    const signedInput = `lt1_${payloadB64}`;
    const expectedSigB64 = createHmac('sha256', this.bootSecretKey)
      .update(signedInput, 'utf8')
      .digest('base64url');
    if (!tokensMatchConstantTime(expectedSigB64, providedSigB64)) {
      throw new UiLeaseError('UI_TICKET_INVALID', 'Invalid or expired launch ticket.');
    }
    let parsed: Record<string, unknown>;
    try {
      const obj = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        throw new Error('Malformed launch ticket payload');
      }
      parsed = obj as Record<string, unknown>;
    } catch {
      throw new UiLeaseError('UI_TICKET_INVALID', 'Invalid or expired launch ticket.');
    }
    const ticketClass = parsed.c;
    const issuedAt = parsed.i;
    if (
      (ticketClass !== 'workbench' && ticketClass !== 'viewer' && ticketClass !== 'card') ||
      typeof issuedAt !== 'number' ||
      !Number.isFinite(issuedAt) ||
      issuedAt <= 0 ||
      ts - issuedAt > this.ticketTtlMs ||
      issuedAt > ts + 60_000
    ) {
      throw new UiLeaseError('UI_TICKET_INVALID', 'Invalid or expired launch ticket.');
    }
    return {
      ticketClass,
      sidebar: parsed.sidebar === true,
      ...(typeof parsed.o === 'string' ? { owner: parsed.o } : {}),
      ...(typeof parsed.s === 'string' && parsed.s ? { boundSessionId: parsed.s } : {}),
      ...(typeof parsed.v === 'string' && parsed.v ? { viewToken: parsed.v } : {}),
      ...(typeof parsed.u === 'string' && parsed.u ? { turnId: parsed.u } : {}),
      ...(typeof parsed.w === 'string' && parsed.w ? { defaultWorkspaceCwd: parsed.w } : {}),
      ...(typeof parsed.r === 'string' && parsed.r ? { rawUri: parsed.r } : {}),
    };
  }

  async activateView(input: ActivateViewInput): Promise<ActivatedViewLease> {
    if (isModelToolCallMeta(input.callMeta, this.host)) {
      throw new AuthorizationError(
        'AUTH_DENIED',
        'Model tool calls cannot activate MCP App views.',
      );
    }
    assertNoTokenInToolArguments(input.toolArgs);

    const rawActivate = input.viewAuth ?? input.callMeta?.[META_ACTIVATE_KEY];
    if (!rawActivate || typeof rawActivate !== 'object' || Array.isArray(rawActivate)) {
      throw new UiLeaseError(
        'UI_BOOT_INVALID',
        `Missing activation handshake in arguments.${VIEW_AUTH_ARG_KEY} (or _meta["${META_ACTIVATE_KEY}"]).`,
      );
    }
    const activateObj = rawActivate as Record<string, unknown>;
    const rawBootNonce =
      typeof activateObj.bootNonce === 'string' ? activateObj.bootNonce.trim() : '';
    const rawLaunchTicket =
      typeof activateObj.launchTicket === 'string' ? activateObj.launchTicket.trim() : '';
    if (!rawBootNonce || !rawLaunchTicket) {
      throw new UiLeaseError(
        'UI_BOOT_INVALID',
        'Both bootNonce and launchTicket are required for view activation.',
      );
    }

    const ts = this.now();
    const bootViewClass = this.verifyBootNonce(rawBootNonce, ts);
    const ticket = this.verifyLaunchTicket(rawLaunchTicket, ts);

    if (ticket.owner && ticket.owner !== input.currentCallOwnerId) {
      throw new AuthorizationError('AUTH_OWNER_MISMATCH', 'View ticket belongs to another thread.');
    }
    if (bootViewClass !== ticket.ticketClass) {
      throw new AuthorizationError(
        'AUTH_ROLE_MISMATCH',
        `Cross-view escalation denied: "${bootViewClass}" resource cannot activate a "${ticket.ticketClass}" launch ticket.`,
      );
    }

    const rawCaps =
      activateObj.hostSurfaceCaps &&
      typeof activateObj.hostSurfaceCaps === 'object' &&
      !Array.isArray(activateObj.hostSurfaceCaps)
        ? (activateObj.hostSurfaceCaps as Record<string, unknown>)
        : undefined;
    const hostCaps: HostSurfaceCapabilities = {
      message: Boolean(rawCaps?.message),
      updateModelContext: Boolean(rawCaps?.updateModelContext),
      openLink: Boolean(rawCaps?.openLink),
    };
    const hasConversationSurface = Boolean(
      !ticket.sidebar && (ticket.owner || hostCaps.message || hostCaps.updateModelContext) && input.currentCallOwnerId,
    );

    let leaseScope: ViewLeaseScope;
    let entrypoint: WorkbenchEntrypoint | 'viewer' | 'card';
    let boundSessionId: string | undefined;
    let storedViewToken: string | undefined;

    if (bootViewClass === 'workbench') {
      leaseScope = 'workbench';
      entrypoint = hasConversationSurface ? 'aux_pane' : 'global';
    } else if (bootViewClass === 'card') {
      if (!ticket.boundSessionId) {
        throw new AuthorizationError(
          'AUTH_TOKEN_INVALID',
          'Inline card launch ticket is missing boundSessionId.',
        );
      }
      leaseScope = 'card_scoped';
      entrypoint = 'card';
      boundSessionId = ticket.boundSessionId;
    } else {
      if (!ticket.boundSessionId) {
        throw new AuthorizationError(
          'AUTH_TOKEN_INVALID',
          'Transcript viewer launch ticket is missing target sessionId.',
        );
      }
      const viewerAccess = await input.resolveViewerAccess({
        boundSessionId: ticket.boundSessionId,
        viewToken: ticket.viewToken,
        currentCallOwnerId: input.currentCallOwnerId,
      });
      leaseScope = viewerAccess.leaseScope;
      entrypoint = 'viewer';
      boundSessionId = ticket.boundSessionId;
      storedViewToken = viewerAccess.viewToken;
    }

    this.pruneExpiredLeases(ts);
    while (this.activeLeases.size >= this.maxActiveLeases) {
      let lruKey: string | undefined;
      let lruTime = Infinity;
      for (const [k, rec] of this.activeLeases.entries()) {
        if (rec.lastUsedAt < lruTime) {
          lruTime = rec.lastUsedAt;
          lruKey = k;
        }
      }
      if (!lruKey) break;
      this.release(lruKey);
    }

    const leaseId = `lease_${randomBytes(9).toString('base64url')}`;
    const leaseToken = `ls_${randomBytes(24).toString('base64url')}`;
    const tokenHash = sha256Hex(leaseToken);

    const record: ActiveLeaseRecord = {
      owner: ticket.owner,
      leaseId,
      tokenHash,
      viewClass: bootViewClass,
      leaseScope,
      hasConversationSurface,
      ...(boundSessionId ? { boundSessionId } : {}),
      ...(storedViewToken ? { viewToken: storedViewToken } : {}),
      ...(ticket.defaultWorkspaceCwd ? { defaultWorkspaceCwd: ticket.defaultWorkspaceCwd } : {}),
      issuedAt: ts,
      lastUsedAt: ts,
      idleExpiresAt: ts + this.leaseIdleTtlMs,
      maxExpiresAt: ts + this.leaseMaxTtlMs,
    };
    this.activeLeases.set(tokenHash, record);

    return {
      leaseId,
      sidebar: ticket.sidebar,
      leaseToken,
      viewClass: bootViewClass,
      leaseScope,
      entrypoint,
      hasConversationSurface,
      ...(boundSessionId ? { boundSessionId } : {}),
      ...(ticket.turnId ? { turnId: ticket.turnId } : {}),
      ...(ticket.defaultWorkspaceCwd ? { defaultWorkspaceCwd: ticket.defaultWorkspaceCwd } : {}),
      ...(ticket.rawUri ? { rawUri: ticket.rawUri } : {}),
      principal: this.buildDynamicPrincipal(record, input.currentCallOwnerId),
    };
  }

  /**
   * Mint a workbench lease for a host-owned surface (DSH or another in-process
   * client) that has already authenticated its own user. The caller owns the
   * returned token and must release it with `releaseToken` when the call ends.
   */
  mintHostLease(input: HostViewLeaseInput = {}): {
    readonly leaseId: string;
    readonly leaseToken: string;
  } {
    const ts = this.now();
    this.pruneExpiredLeases(ts);
    while (this.activeLeases.size >= this.maxActiveLeases) {
      let lruKey: string | undefined;
      let lruTime = Infinity;
      for (const [k, rec] of this.activeLeases.entries()) {
        if (rec.lastUsedAt < lruTime) {
          lruTime = rec.lastUsedAt;
          lruKey = k;
        }
      }
      if (!lruKey) break;
      this.release(lruKey);
    }

    const leaseId = `lease_${randomBytes(9).toString('base64url')}`;
    const leaseToken = `ls_${randomBytes(24).toString('base64url')}`;
    const tokenHash = sha256Hex(leaseToken);
    const owner = input.owner?.trim() || undefined;
    this.activeLeases.set(tokenHash, {
      ...(owner ? { owner } : {}),
      leaseId,
      tokenHash,
      viewClass: 'workbench',
      leaseScope: 'workbench',
      hasConversationSurface: Boolean(input.hasConversationSurface && owner),
      ...(input.defaultWorkspaceCwd ? { defaultWorkspaceCwd: input.defaultWorkspaceCwd } : {}),
      issuedAt: ts,
      lastUsedAt: ts,
      idleExpiresAt: ts + this.leaseIdleTtlMs,
      maxExpiresAt: ts + this.leaseMaxTtlMs,
    });
    return { leaseId, leaseToken };
  }

  authenticateAppCall(
    toolName: string,
    toolArgs: Record<string, unknown>,
    callMeta: Record<string, unknown> | undefined,
    currentCallOwnerId: string | undefined,
    viewAuth?: Record<string, unknown>,
  ): AuthenticatedAppCall {
    if (isModelToolCallMeta(callMeta, this.host)) {
      throw new AuthorizationError(
        'AUTH_DENIED',
        `Model tool calls cannot invoke MCP App tool "${toolName}".`,
      );
    }
    assertNoTokenInToolArguments(toolArgs);

    const envToken =
      typeof viewAuth?.leaseToken === 'string' ? viewAuth.leaseToken.trim() : '';
    const metaToken =
      typeof callMeta?.[META_LEASE_TOKEN_KEY] === 'string'
        ? callMeta[META_LEASE_TOKEN_KEY].trim()
        : '';
    const rawToken = envToken || metaToken;
    if (!rawToken) {
      throw new UiLeaseError(
        'UI_LEASE_REQUIRED',
        `Tool "${toolName}" requires an active view lease in arguments.${VIEW_AUTH_ARG_KEY}.leaseToken.`,
      );
    }

    const ts = this.now();
    const lookupHash = sha256Hex(rawToken);
    const lease = this.activeLeases.get(lookupHash);
    if (!lease) {
      throw new UiLeaseError(
        'UI_LEASE_EXPIRED',
        'View lease expired or invalidated; re-activate view lease.',
      );
    }
    if (ts > lease.idleExpiresAt || ts > lease.maxExpiresAt) {
      this.release(lookupHash);
      throw new UiLeaseError(
        'UI_LEASE_EXPIRED',
        'View lease expired; re-activate view lease.',
      );
    }

    if (lease.owner && lease.owner !== currentCallOwnerId) {
      throw new AuthorizationError('AUTH_OWNER_MISMATCH', 'View lease belongs to another thread.');
    }
    this.assertToolAllowedForLeaseScope(lease, toolName, toolArgs);

    lease.lastUsedAt = ts;
    lease.idleExpiresAt = Math.min(lease.maxExpiresAt, ts + this.leaseIdleTtlMs);

    const entrypoint: WorkbenchEntrypoint | 'viewer' | 'card' =
      lease.viewClass === 'workbench'
        ? lease.hasConversationSurface && currentCallOwnerId
          ? 'aux_pane'
          : 'global'
        : lease.viewClass;

    return {
      leaseId: lease.leaseId,
      viewClass: lease.viewClass,
      leaseScope: lease.leaseScope,
      hasConversationSurface: lease.hasConversationSurface,
      entrypoint,
      ...(lease.boundSessionId ? { boundSessionId: lease.boundSessionId } : {}),
      ...(lease.defaultWorkspaceCwd ? { defaultWorkspaceCwd: lease.defaultWorkspaceCwd } : {}),
      principal: this.buildDynamicPrincipal(lease, currentCallOwnerId),
    };
  }

  private assertToolAllowedForLeaseScope(
    lease: ActiveLeaseRecord,
    toolName: string,
    toolArgs: Record<string, unknown>,
  ): void {
    if (lease.leaseScope === 'readonly_viewer') {
      if (!READONLY_VIEWER_ALLOWED_TOOLS.has(toolName)) {
        throw new AuthorizationError(
          'AUTH_READONLY_TOKEN',
          `Read-only transcript viewer cannot invoke "${toolName}".`,
        );
      }
      return;
    }

    if (lease.leaseScope === 'card_scoped') {
      if (!CARD_SCOPED_ALLOWED_TOOLS.has(toolName)) {
        throw new AuthorizationError(
          'AUTH_ROLE_MISMATCH',
          `Inline card view cannot invoke "${toolName}".`,
        );
      }
      if (toolName === 'app_session_action') {
        const action = String(toolArgs.action ?? '');
        if (action !== 'interrupt' && action !== 'ack_wake') {
          throw new AuthorizationError(
            'AUTH_ROLE_MISMATCH',
            `Inline card view cannot execute session action "${action}".`,
          );
        }
      }
      return;
    }

    if (lease.leaseScope === 'session_scoped') {
      if (!SESSION_SCOPED_ALLOWED_TOOLS.has(toolName)) {
        throw new AuthorizationError(
          'AUTH_ROLE_MISMATCH',
          `Single-session transcript viewer cannot invoke "${toolName}".`,
        );
      }
      if (toolName === 'app_session_action') {
        const action = String(toolArgs.action ?? '');
        if (
          action !== 'interrupt' &&
          action !== 'ack_wake' &&
          action !== 'dismiss_stale_wake'
        ) {
          throw new AuthorizationError(
            'AUTH_ROLE_MISMATCH',
            `Single-session transcript viewer cannot execute session action "${action}".`,
          );
        }
      }
    }
  }

  private buildDynamicPrincipal(
    lease: ActiveLeaseRecord,
    currentCallOwnerId: string | undefined,
  ): CallerPrincipalPayload {
    if (lease.leaseScope === 'readonly_viewer') {
      return {
        kind: 'file_token_readonly',
        boundSessionId: lease.boundSessionId!,
        viewToken: lease.viewToken!,
      };
    }
    return {
      kind: 'mcp_app',
      appScope: lease.leaseScope,
      ...(currentCallOwnerId ? { verifiedOwnerConversationId: currentCallOwnerId } : {}),
      ...(lease.boundSessionId ? { boundSessionId: lease.boundSessionId } : {}),
    };
  }

  releaseToken(token: string): void {
    this.release(sha256Hex(token));
  }

  private release(hash: string): void {
    const lease = this.activeLeases.get(hash);
    if (lease && this.activeLeases.delete(hash)) this.onRelease?.(lease.leaseId);
  }

  private pruneExpiredLeases(ts: number): void {
    for (const [k, rec] of this.activeLeases.entries()) {
      if (ts > rec.idleExpiresAt || ts > rec.maxExpiresAt) {
        this.release(k);
      }
    }
  }
}

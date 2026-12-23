import { createHash, timingSafeEqual } from 'node:crypto';
import type {
  SessionAllowedActions,
  SessionRole,
  SessionSummary,
  SideChatAccess,
} from '../types.js';

const PRINCIPAL_BRAND = Symbol('OpaqueCallerPrincipal');

export type AuthorizationErrorCode =
  | 'AUTH_DENIED'
  | 'AUTH_WORKER_FORBIDDEN'
  | 'AUTH_READONLY_TOKEN'
  | 'AUTH_ROLE_MISMATCH'
  | 'AUTH_OWNER_MISMATCH'
  | 'AUTH_TOKEN_INVALID'
  | 'AUTH_POLICY_VIOLATION';

export class AuthorizationError extends Error {
  readonly code: AuthorizationErrorCode;

  constructor(code: AuthorizationErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'AuthorizationError';
    this.code = code;
  }
}

export type McpAppLeaseScope = 'workbench' | 'session_scoped' | 'card_scoped';

export type CallerPrincipalPayload =
  | {
      readonly kind: 'mcp_model';
      readonly ownerConversationId: string;
      readonly workerConversationId?: string;
      readonly uiNegotiated: boolean;
    }
  | {
      readonly kind: 'mcp_app';
      readonly appScope?: McpAppLeaseScope;
      readonly verifiedOwnerConversationId?: string;
      readonly boundSessionId?: string;
    }
  | {
      readonly kind: 'file_token_readonly';
      readonly boundSessionId: string;
      readonly viewToken: string;
    }
  | {
      readonly kind: 'waiter';
      readonly boundSessionId: string;
      readonly waitToken: string;
    }
  | {
      readonly kind: 'direct_cli';
      readonly cliWorkspaceScopeId: string;
      readonly allowUiPrivateAccess?: boolean;
    }
  | {
      readonly kind: 'owner_interrupt';
      readonly ownerConversationId: string;
    };

export type NormalizedCallerPrincipalPayload =
  | {
      readonly kind: 'mcp_model';
      readonly ownerConversationId: string;
      readonly workerConversationId?: string;
      readonly uiNegotiated: boolean;
    }
  | {
      readonly kind: 'mcp_app';
      readonly appScope: McpAppLeaseScope;
      readonly verifiedOwnerConversationId?: string;
      readonly boundSessionId?: string;
    }
  | {
      readonly kind: 'file_token_readonly';
      readonly boundSessionId: string;
      readonly viewToken: string;
    }
  | {
      readonly kind: 'waiter';
      readonly boundSessionId: string;
      readonly waitToken: string;
    }
  | {
      readonly kind: 'direct_cli';
      readonly cliWorkspaceScopeId: string;
      readonly allowUiPrivateAccess: boolean;
    }
  | {
      readonly kind: 'owner_interrupt';
      readonly ownerConversationId: string;
    };

export type OpaqueCallerPrincipal = NormalizedCallerPrincipalPayload & {
  readonly [PRINCIPAL_BRAND]: true;
};

export function mintCallerPrincipal(payload: CallerPrincipalPayload): OpaqueCallerPrincipal {
  switch (payload.kind) {
    case 'mcp_model': {
      const owner = payload.ownerConversationId.trim();
      if (!owner) {
        throw new AuthorizationError('AUTH_DENIED', 'mcp_model requires non-empty ownerConversationId.');
      }
      const rawWorker = payload.workerConversationId?.trim();
      const worker = rawWorker && rawWorker !== owner ? rawWorker : undefined;
      return Object.freeze({
        kind: 'mcp_model' as const,
        ownerConversationId: owner,
        ...(worker ? { workerConversationId: worker } : {}),
        uiNegotiated: Boolean(payload.uiNegotiated),
        [PRINCIPAL_BRAND]: true as const,
      });
    }

    case 'mcp_app': {
      const appScope: McpAppLeaseScope = payload.appScope ?? 'workbench';
      if (
        appScope !== 'workbench' &&
        appScope !== 'session_scoped' &&
        appScope !== 'card_scoped'
      ) {
        throw new AuthorizationError('AUTH_DENIED', `Invalid mcp_app scope "${String(appScope)}".`);
      }
      const boundSessionId = payload.boundSessionId?.trim() || undefined;
      if ((appScope === 'session_scoped' || appScope === 'card_scoped') && !boundSessionId) {
        throw new AuthorizationError(
          'AUTH_TOKEN_INVALID',
          `mcp_app scope "${appScope}" requires a non-empty boundSessionId.`,
        );
      }
      const verifiedOwner = payload.verifiedOwnerConversationId?.trim() || undefined;
      return Object.freeze({
        kind: 'mcp_app' as const,
        appScope,
        ...(verifiedOwner ? { verifiedOwnerConversationId: verifiedOwner } : {}),
        ...(boundSessionId ? { boundSessionId } : {}),
        [PRINCIPAL_BRAND]: true as const,
      });
    }

    case 'file_token_readonly': {
      const boundSessionId = payload.boundSessionId.trim();
      const viewToken = payload.viewToken.trim();
      if (!boundSessionId || !viewToken) {
        throw new AuthorizationError(
          'AUTH_TOKEN_INVALID',
          'file_token_readonly requires boundSessionId and viewToken.',
        );
      }
      return Object.freeze({
        kind: 'file_token_readonly' as const,
        boundSessionId,
        viewToken,
        [PRINCIPAL_BRAND]: true as const,
      });
    }

    case 'waiter': {
      const boundSessionId = payload.boundSessionId.trim();
      const waitToken = payload.waitToken.trim();
      if (!boundSessionId || !waitToken) {
        throw new AuthorizationError('AUTH_TOKEN_INVALID', 'waiter requires boundSessionId and waitToken.');
      }
      return Object.freeze({
        kind: 'waiter' as const,
        boundSessionId,
        waitToken,
        [PRINCIPAL_BRAND]: true as const,
      });
    }

    case 'direct_cli': {
      const scopeId = payload.cliWorkspaceScopeId.trim();
      if (!scopeId) {
        throw new AuthorizationError('AUTH_DENIED', 'direct_cli requires cliWorkspaceScopeId.');
      }
      return Object.freeze({
        kind: 'direct_cli' as const,
        cliWorkspaceScopeId: scopeId,
        allowUiPrivateAccess: Boolean(payload.allowUiPrivateAccess),
        [PRINCIPAL_BRAND]: true as const,
      });
    }

    case 'owner_interrupt': {
      const owner = payload.ownerConversationId.trim();
      if (!owner) {
        throw new AuthorizationError('AUTH_DENIED', 'owner_interrupt requires ownerConversationId.');
      }
      return Object.freeze({
        kind: 'owner_interrupt' as const,
        ownerConversationId: owner,
        [PRINCIPAL_BRAND]: true as const,
      });
    }
  }
}

export function assertCallerPrincipal(value: unknown): OpaqueCallerPrincipal {
  if (
    !value ||
    typeof value !== 'object' ||
    (value as Record<symbol, unknown>)[PRINCIPAL_BRAND] !== true
  ) {
    throw new AuthorizationError(
      'AUTH_DENIED',
      'Forged or unbranded caller principal rejected at SessionPool boundary.',
    );
  }
  return value as OpaqueCallerPrincipal;
}

export function getPrincipalOwnerId(principal: OpaqueCallerPrincipal): string | undefined {
  switch (principal.kind) {
    case 'mcp_model':
    case 'owner_interrupt':
      return principal.ownerConversationId;
    case 'mcp_app':
      return principal.verifiedOwnerConversationId;
    case 'direct_cli':
      return principal.cliWorkspaceScopeId;
    case 'file_token_readonly':
    case 'waiter':
      return undefined;
  }
}

export function buildPrincipalIdempotencyScopeKey(principal: OpaqueCallerPrincipal): string {
  switch (principal.kind) {
    case 'mcp_model':
      return `model:${principal.ownerConversationId}:${principal.workerConversationId ?? ''}`;
    case 'mcp_app':
      return `app:${principal.appScope}:${principal.verifiedOwnerConversationId ?? 'global'}:${principal.boundSessionId ?? ''}`;
    case 'direct_cli':
      return `cli:${principal.cliWorkspaceScopeId}:${principal.allowUiPrivateAccess ? 'ui' : 'local'}`;
    case 'file_token_readonly':
      return `ro:${principal.boundSessionId}`;
    case 'waiter':
      return `waiter:${principal.boundSessionId}`;
    case 'owner_interrupt':
      return `interrupt:${principal.ownerConversationId}`;
  }
}

export function isWorkerModelPrincipal(
  principal: OpaqueCallerPrincipal,
): principal is Extract<OpaqueCallerPrincipal, { readonly kind: 'mcp_model' }> & {
  readonly workerConversationId: string;
} {
  return (
    principal.kind === 'mcp_model' &&
    typeof principal.workerConversationId === 'string' &&
    principal.workerConversationId !== principal.ownerConversationId
  );
}

export function hashCapabilityToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function tokensMatchConstantTime(
  expected: string | undefined,
  provided: string | undefined,
): boolean {
  if (!expected || !provided || expected.length !== provided.length) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export type GlobalOperation =
  | 'inspect_agents'
  | 'app_get_workbench_state'
  | 'app_query_workbench_sessions'
  | 'app_manage_workspaces'
  | 'app_browse_workspace_files'
  | 'app_write_workspace_file'
  | 'app_manage_pinned_files'
  | 'app_set_global_preferences'
  | 'app_probe_catalog'
  | 'create_subagent'
  | 'list_subagents'
  | 'list_native_sessions'
  | 'create_side_chat'
  | 'list_side_chats';

export function authorizeGlobalOperation(
  rawPrincipal: OpaqueCallerPrincipal,
  operation: GlobalOperation,
): void {
  const principal = assertCallerPrincipal(rawPrincipal);

  switch (principal.kind) {
    case 'file_token_readonly':
      throw new AuthorizationError(
        'AUTH_READONLY_TOKEN',
        `Read-only file capability principal cannot execute global operation "${operation}".`,
      );

    case 'waiter':
    case 'owner_interrupt':
      throw new AuthorizationError(
        'AUTH_DENIED',
        `Principal "${principal.kind}" cannot execute global operation "${operation}".`,
      );

    case 'mcp_model': {
      if (isWorkerModelPrincipal(principal)) {
        if (operation === 'create_side_chat' || operation === 'list_side_chats') {
          throw new AuthorizationError(
            'AUTH_WORKER_FORBIDDEN',
            'Worker subagents cannot create or access side_chat sessions.',
          );
        }
      }
      if (
        operation === 'inspect_agents' ||
        operation === 'create_subagent' ||
        operation === 'list_subagents' ||
        operation === 'list_native_sessions'
      ) {
        return;
      }
      throw new AuthorizationError(
        'AUTH_DENIED',
        `Model principal cannot invoke app/side-chat operation "${operation}".`,
      );
    }

    case 'mcp_app':
      if (operation === 'create_subagent') {
        throw new AuthorizationError(
          'AUTH_DENIED',
          `mcp_app principal cannot execute model-only "${operation}".`,
        );
      }
      if (principal.appScope === 'card_scoped' || principal.appScope === 'session_scoped') {
        if (principal.appScope === 'session_scoped' && operation === 'app_probe_catalog') {
          return;
        }
        throw new AuthorizationError(
          'AUTH_ROLE_MISMATCH',
          `mcp_app scope "${principal.appScope}" is locked to its bound session and cannot execute global operation "${operation}".`,
        );
      }
      return;

    case 'direct_cli':
      if (
        operation === 'create_subagent' ||
        operation === 'list_subagents' ||
        operation === 'app_set_global_preferences' ||
        operation === 'app_get_workbench_state' ||
        operation === 'app_query_workbench_sessions' ||
        operation === 'app_manage_workspaces' ||
        operation === 'app_browse_workspace_files' ||
        operation === 'app_write_workspace_file' ||
        operation === 'app_manage_pinned_files'
      ) {
        throw new AuthorizationError(
          'AUTH_DENIED',
          `direct_cli principal cannot execute "${operation}".`,
        );
      }
      return;
  }
}

export function resolveEffectiveSideChatAccess(
  role: SessionRole,
  sideChatAccess?: SideChatAccess,
): SideChatAccess | undefined {
  if (role !== 'side_chat') return undefined;
  return sideChatAccess === 'ui_private' ? 'ui_private' : 'local_cli';
}

export interface SessionAuthorizationTarget {
  readonly sessionId: string;
  readonly ownerConversationId: string;
  readonly delegationOwnerId?: string;
  readonly role: SessionRole;
  readonly sideChatAccess?: SideChatAccess;
  readonly authorizedWorkerIds: ReadonlySet<string> | readonly string[];
  readonly viewToken?: string;
  readonly waitToken?: string;
  readonly waitTokenHash?: string;
}

function hasAuthorizedWorker(
  ids: ReadonlySet<string> | readonly string[],
  workerId: string,
): boolean {
  return 'has' in ids ? ids.has(workerId) : ids.includes(workerId);
}

export type SessionOperation =
  | 'read_transcript'
  | 'read_turn_output'
  | 'inspect'
  | 'wait'
  | 'ack_delivery'
  | 'ack_wake'
  | 'dismiss_stale_wake'
  | 'subagent_send'
  | 'ui_followup_send'
  | 'side_send'
  | 'steer'
  | 'respond'
  | 'interrupt'
  | 'close'
  | 'delete'
  | 'update_choices'
  | 'update_metadata';

interface SessionAuthDenial {
  readonly code: AuthorizationErrorCode;
  readonly message: string;
}

function evaluateSessionOperationDenial(
  principal: OpaqueCallerPrincipal,
  target: SessionAuthorizationTarget,
  operation: SessionOperation,
): SessionAuthDenial | null {
  const effectiveDelegationOwner = target.delegationOwnerId ?? target.ownerConversationId;
  const effectiveSideChatAccess = resolveEffectiveSideChatAccess(target.role, target.sideChatAccess);

  switch (principal.kind) {
    case 'file_token_readonly':
      if (target.role !== 'subagent') {
        return {
          code: 'AUTH_ROLE_MISMATCH',
          message: 'File view tokens are issued strictly for subagent sessions.',
        };
      }
      if (
        principal.boundSessionId !== target.sessionId ||
        !tokensMatchConstantTime(target.viewToken, principal.viewToken)
      ) {
        return { code: 'AUTH_TOKEN_INVALID', message: 'Invalid or mismatched session viewToken.' };
      }
      if (operation !== 'read_transcript' && operation !== 'read_turn_output') {
        return {
          code: 'AUTH_READONLY_TOKEN',
          message: `file_token_readonly principal is strictly read-only (denied "${operation}").`,
        };
      }
      return null;

    case 'waiter': {
      if (target.role !== 'subagent') {
        return {
          code: 'AUTH_ROLE_MISMATCH',
          message: 'Background wait tokens apply strictly to subagent sessions.',
        };
      }
      const tokenValid =
        tokensMatchConstantTime(target.waitToken, principal.waitToken) ||
        (target.waitTokenHash !== undefined &&
          tokensMatchConstantTime(target.waitTokenHash, hashCapabilityToken(principal.waitToken)));
      if (principal.boundSessionId !== target.sessionId || !tokenValid) {
        return { code: 'AUTH_TOKEN_INVALID', message: 'Invalid or mismatched session waitToken.' };
      }
      if (
        operation !== 'wait' &&
        operation !== 'inspect' &&
        operation !== 'ack_delivery' &&
        operation !== 'read_turn_output'
      ) {
        return {
          code: 'AUTH_DENIED',
          message: `waiter principal cannot execute "${operation}".`,
        };
      }
      return null;
    }

    case 'owner_interrupt':
      if (target.role !== 'subagent') {
        return {
          code: 'AUTH_ROLE_MISMATCH',
          message: 'Stop-hook owner_interrupt applies strictly to subagent sessions.',
        };
      }
      if (effectiveDelegationOwner !== principal.ownerConversationId) {
        return { code: 'AUTH_OWNER_MISMATCH', message: 'Owner mismatch on owner_interrupt.' };
      }
      if (operation !== 'interrupt') {
        return { code: 'AUTH_DENIED', message: 'owner_interrupt can only interrupt turns.' };
      }
      return null;

    case 'mcp_model':
      if (target.role === 'subagent') {
        if (effectiveDelegationOwner !== principal.ownerConversationId) {
          return {
            code: 'AUTH_OWNER_MISMATCH',
            message: 'Session belongs to another conversation.',
          };
        }
        if (
          isWorkerModelPrincipal(principal) &&
          !hasAuthorizedWorker(target.authorizedWorkerIds, principal.workerConversationId)
        ) {
          return {
            code: 'AUTH_WORKER_FORBIDDEN',
            message: `Worker "${principal.workerConversationId}" is not authorized on subagent session "${target.sessionId}".`,
          };
        }
        if (
          operation === 'side_send' ||
          operation === 'ui_followup_send' ||
          operation === 'update_choices' ||
          operation === 'update_metadata' ||
          operation === 'delete' ||
          operation === 'dismiss_stale_wake'
        ) {
          return {
            code: 'AUTH_DENIED',
            message: `mcp_model cannot execute UI/side-chat operation "${operation}" on a subagent.`,
          };
        }
        return null;
      }

      if (isWorkerModelPrincipal(principal)) {
        return {
          code: 'AUTH_WORKER_FORBIDDEN',
          message: 'Worker subagents cannot access side_chat sessions.',
        };
      }
      return {
        code: 'AUTH_DENIED',
        message: 'Main agent cannot read, send, or mutate side_chat sessions.',
      };

    case 'mcp_app':
      if (target.role === 'side_chat' && effectiveSideChatAccess !== 'ui_private') {
        return {
          code: 'AUTH_OWNER_MISMATCH',
          message: 'mcp_app cannot access local_cli terminal sessions.',
        };
      }

      if (principal.appScope === 'session_scoped' || principal.appScope === 'card_scoped') {
        if (target.role !== 'subagent') {
          return {
            code: 'AUTH_ROLE_MISMATCH',
            message: `mcp_app scope "${principal.appScope}" applies strictly to subagent sessions.`,
          };
        }
        if (principal.boundSessionId !== target.sessionId) {
          return {
            code: 'AUTH_OWNER_MISMATCH',
            message: `mcp_app scope "${principal.appScope}" is locked to session "${principal.boundSessionId}".`,
          };
        }
        if (principal.appScope === 'card_scoped') {
          if (
            operation === 'read_transcript' ||
            operation === 'respond' ||
            operation === 'interrupt'
          ) {
            return null;
          }
          if (operation === 'ack_wake') {
            if (
              principal.verifiedOwnerConversationId &&
              principal.verifiedOwnerConversationId === effectiveDelegationOwner
            ) {
              return null;
            }
            return {
              code: 'AUTH_OWNER_MISMATCH',
              message: 'ack_wake requires current call owner to match delegationOwnerId.',
            };
          }
          return {
            code: 'AUTH_ROLE_MISMATCH',
            message: `Inline card view cannot execute "${operation}".`,
          };
        }
      }

      if (target.role === 'subagent') {
        if (
          operation === 'read_transcript' ||
          operation === 'read_turn_output' ||
          operation === 'steer' ||
          operation === 'respond' ||
          operation === 'interrupt' ||
          operation === 'dismiss_stale_wake' ||
          operation === 'wait'
        ) {
          return null;
        }
        if (operation === 'ack_wake' || operation === 'ui_followup_send') {
          if (
            principal.verifiedOwnerConversationId &&
            principal.verifiedOwnerConversationId === effectiveDelegationOwner
          ) {
            return null;
          }
          return {
            code: 'AUTH_OWNER_MISMATCH',
            message: `Cross-conversation or global UI cannot execute "${operation}" on a delegated subagent owned by "${effectiveDelegationOwner}".`,
          };
        }
        return {
          code: 'AUTH_ROLE_MISMATCH',
          message: `Delegated subagent controls and lifecycle are owned by the delegating agent (mcp_app denied "${operation}").`,
        };
      }

      if (
        operation === 'subagent_send' ||
        operation === 'ui_followup_send' ||
        operation === 'ack_wake' ||
        operation === 'dismiss_stale_wake' ||
        operation === 'ack_delivery'
      ) {
        return {
          code: 'AUTH_ROLE_MISMATCH',
          message: `Invalid subagent operation "${operation}" on side_chat session.`,
        };
      }
      return null;

    case 'direct_cli':
      if (target.role !== 'side_chat') {
        return {
          code: 'AUTH_ROLE_MISMATCH',
          message: 'direct_cli accesses side_chat sessions only.',
        };
      }
      if (effectiveSideChatAccess === 'ui_private') {
        if (!principal.allowUiPrivateAccess) {
          return {
            code: 'AUTH_OWNER_MISMATCH',
            message: 'Accessing ui_private side_chat from CLI requires explicit --ui or --session <id>.',
          };
        }
      } else if (target.ownerConversationId !== principal.cliWorkspaceScopeId) {
        return {
          code: 'AUTH_OWNER_MISMATCH',
          message: 'local_cli session belongs to a different workspace scope.',
        };
      }
      if (
        operation === 'subagent_send' ||
        operation === 'ui_followup_send' ||
        operation === 'ack_wake' ||
        operation === 'dismiss_stale_wake' ||
        operation === 'ack_delivery'
      ) {
        return { code: 'AUTH_ROLE_MISMATCH', message: `Invalid "${operation}" on side_chat.` };
      }
      return null;
  }
}

export function authorizeSessionOperation(
  rawPrincipal: OpaqueCallerPrincipal,
  target: SessionAuthorizationTarget,
  operation: SessionOperation,
): void {
  const principal = assertCallerPrincipal(rawPrincipal);
  const denied = evaluateSessionOperationDenial(principal, target, operation);
  if (denied !== null) {
    throw new AuthorizationError(denied.code, denied.message);
  }
}

export function canPrincipalExecuteSessionOp(
  rawPrincipal: OpaqueCallerPrincipal,
  target: SessionAuthorizationTarget,
  operation: SessionOperation,
): boolean {
  const principal = assertCallerPrincipal(rawPrincipal);
  return evaluateSessionOperationDenial(principal, target, operation) === null;
}

export function canPrincipalViewSessionInList(
  rawPrincipal: OpaqueCallerPrincipal,
  target: SessionAuthorizationTarget,
  requestedRole: SessionRole,
): boolean {
  if (target.role !== requestedRole) return false;
  return canPrincipalExecuteSessionOp(rawPrincipal, target, 'read_transcript');
}

export function computeSessionAllowedActions(
  rawPrincipal: OpaqueCallerPrincipal,
  target: SessionAuthorizationTarget,
  summary: Pick<
    SessionSummary,
    'role' | 'state' | 'canSend' | 'capabilities' | 'pendingRequestCount' | 'reviewLocked' | 'staleWake'
  >,
): SessionAllowedActions {
  const principal = assertCallerPrincipal(rawPrincipal);
  const canOp = (op: SessionOperation): boolean =>
    evaluateSessionOperationDenial(principal, target, op) === null;
  const sendOp: SessionOperation = summary.role === 'subagent' ? 'ui_followup_send' : 'side_send';
  const isActive =
    summary.state === 'running' ||
    summary.state === 'starting' ||
    summary.state === 'requires_action';
  return {
    canSend: summary.canSend && canOp(sendOp),
    canSteer: summary.capabilities.steer && canOp('steer'),
    canInterrupt: isActive && canOp('interrupt'),
    canRespond: summary.pendingRequestCount > 0 && canOp('respond'),
    canClose: isActive && canOp('close'),
    canDelete: canOp('delete'),
    canEditChoices: !isActive && !summary.reviewLocked && canOp('update_choices'),
    canEditMetadata: canOp('update_metadata'),
    canAckWake: canOp('ack_wake'),
    ...(summary.staleWake
      ? {
          canDismissStaleWake: canOp('dismiss_stale_wake'),
        }
      : {}),
  };
}

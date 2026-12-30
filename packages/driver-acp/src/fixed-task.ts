import type {
  HarnessRuntimeCache,
  HostEnvironment,
  ResolvedProgramInvocation,
  TokenUsage,
} from '@hagency/harness-core';
import {
  executeHermeticAcpEngine,
  type AcpConfirmedSelection,
  type AcpMcpServerSpec,
  type AcpNotificationAudit,
  type AcpSelectionRequest,
} from './engine.js';

export type {
  AcpConfirmedSelection,
  AcpMcpServerSpec,
  AcpNotificationAudit,
  AcpSelectionRequest,
};

export interface AcpProbeSpec {
  readonly invocation: ResolvedProgramInvocation;
  readonly cwd: string;
  readonly expectedAgentName?: string;
  readonly targetLabel?: string;
  readonly selection: AcpSelectionRequest;
  readonly deadlineAtMs: number;
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly cache?: HarnessRuntimeCache;
  readonly ledgerDir?: string;
  readonly hostEnv?: HostEnvironment;
}

export interface AcpFixedTaskSpec extends AcpProbeSpec {
  readonly prompt: string;
  readonly mcpServers?: readonly AcpMcpServerSpec[];
  /**
   * Executed after `session/new` and strict selection readback confirmation,
   * immediately before `session/prompt`. If any `config_option_update` drift arrives
   * while awaiting readiness, selections are re-verified and rejected with 0 prompts sent.
   */
  awaitReady?(confirmed: AcpConfirmedSelection, signal: AbortSignal): Promise<void>;
}

export interface AcpFixedTaskResult {
  readonly stopReason:
    | 'end_turn'
    | 'max_tokens'
    | 'max_turn_requests'
    | 'refusal'
    | 'cancelled'
    | string;
  readonly finalText: string;
  readonly confirmedSelection: AcpConfirmedSelection;
  readonly tokenUsage?: TokenUsage;
  readonly notifications: AcpNotificationAudit;
}

export async function probeAcpTarget(
  spec: AcpProbeSpec,
  signal?: AbortSignal,
): Promise<AcpConfirmedSelection> {
  const out = await executeHermeticAcpEngine({
    mode: 'probe',
    invocation: spec.invocation,
    cwd: spec.cwd,
    ...(spec.expectedAgentName !== undefined ? { expectedAgentName: spec.expectedAgentName } : {}),
    ...(spec.targetLabel !== undefined ? { targetLabel: spec.targetLabel } : {}),
    selection: spec.selection,
    deadlineAtMs: spec.deadlineAtMs,
    ...(spec.clientInfo ? { clientInfo: spec.clientInfo } : {}),
    ...(spec.cache ? { cache: spec.cache } : {}),
    ...(spec.ledgerDir ? { ledgerDir: spec.ledgerDir } : {}),
    ...(spec.hostEnv ? { hostEnv: spec.hostEnv } : {}),
    ...(signal ? { signal } : {}),
  });
  return out.confirmedSelection;
}

export async function runAcpFixedTask(
  spec: AcpFixedTaskSpec,
  signal?: AbortSignal,
): Promise<AcpFixedTaskResult> {
  const out = await executeHermeticAcpEngine({
    mode: 'fixed_task',
    invocation: spec.invocation,
    cwd: spec.cwd,
    ...(spec.expectedAgentName !== undefined ? { expectedAgentName: spec.expectedAgentName } : {}),
    ...(spec.targetLabel !== undefined ? { targetLabel: spec.targetLabel } : {}),
    selection: spec.selection,
    deadlineAtMs: spec.deadlineAtMs,
    ...(spec.clientInfo ? { clientInfo: spec.clientInfo } : {}),
    ...(spec.mcpServers ? { mcpServers: spec.mcpServers } : {}),
    prompt: spec.prompt,
    ...(spec.awaitReady ? { awaitReady: spec.awaitReady } : {}),
    ...(spec.cache ? { cache: spec.cache } : {}),
    ...(spec.ledgerDir ? { ledgerDir: spec.ledgerDir } : {}),
    ...(spec.hostEnv ? { hostEnv: spec.hostEnv } : {}),
    ...(signal ? { signal } : {}),
  });
  return {
    stopReason: out.stopReason ?? 'unknown',
    finalText: out.finalText ?? '',
    confirmedSelection: out.confirmedSelection,
    ...(out.tokenUsage ? { tokenUsage: out.tokenUsage } : {}),
    notifications: out.notifications,
  };
}

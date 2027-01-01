import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  isHarnessExecutionError,
  type ExecutionStage,
  type HarnessExecutionError,
} from '@hagency/harness-core';
import {
  probeAcpTarget,
  runAcpFixedTask,
  type AcpConfirmedSelection,
} from '@hagency/driver-acp';
import type {
  AgentIdentity,
  AgentResolver,
  AgentResult,
  AgentRuntimeConfig,
  AuxiliaryTask,
  ResolvedAgent,
  SummaryInput,
  TaskResult,
  TokenUsage,
} from '../contracts/agent.js';
import { ModelError } from '../contracts/model-errors.js';
import { validateTask } from '../contracts/tasks.mjs';
import { ArtifactError, validateArtifact } from '../contracts/topics.mjs';
import type { InstanceContext } from '../instance/index.js';
import { errorText } from '../platform/errors.js';
import { modelIdentity, modelValue, prepareBackend, runtimeCache } from './backends.js';
import { reportSkill, reportTaskSkill } from './instructions.js';

const OPENCODE_FREE_LIMIT_RE =
  /^(?:Internal error: )?Free usage limit reached\. Connect a provider or subscribe to OpenCode Go to keep going, or switch models\.$/;

export function agentIdentity(config: InstanceContext['agent']): AgentIdentity {
  if (!config.model) throw new Error('Cache identity requires a resolved model');
  const execution = 'execution' in config ? (config as ResolvedAgent).execution : undefined;
  // Explicit selections without execution metadata belong to injected generators.
  // Native runs always supply the version established by their ACP resolver.
  return {
    backend: config.backend,
    version: execution?.version ?? config.version ?? 'injected',
    model: config.model,
    effort: config.effort,
    ...(execution?.configurationHash ? { configurationHash: execution.configurationHash } : {}),
  };
}

/** Custom generators can use explicit fixture selections without starting a real executable. */
export const configuredAgent: AgentResolver = async (config) => {
  if ('execution' in config) return config as ResolvedAgent;
  if (!config.model) {
    throw new Error('An injected generator needs an explicit model or an injected agent resolver');
  }
  return {
    ...config,
    model: config.model,
    execution: {
      ...agentIdentity(config),
      model: config.model,
      version: config.version ?? 'injected',
    },
  };
};

export function createAgentResolver(resolver: AgentResolver = resolveAgent): AgentResolver {
  const pending = new Map<string, Promise<ResolvedAgent>>();
  return (config, signal) => {
    if ('execution' in config) return Promise.resolve(config as ResolvedAgent);
    const key = JSON.stringify(config);
    let result = pending.get(key);
    if (!result) {
      result = resolver(config, signal).catch((error) => {
        pending.delete(key);
        throw error;
      });
      pending.set(key, result);
    }
    return result;
  };
}

export const resolveAgent: AgentResolver = async (config, signal) => {
  if ('execution' in config) return config as ResolvedAgent;
  return runSession(config, { kind: 'probe' }, signal);
};

export async function generateBatch(
  config: AgentRuntimeConfig,
  input: SummaryInput,
  repair?: string,
  workspace?: string,
  signal?: AbortSignal,
): Promise<AgentResult> {
  return runSession(config, { kind: 'summary', input, repair, workspace }, signal);
}

export async function generateTask(
  config: AgentRuntimeConfig,
  task: AuxiliaryTask,
  input: unknown,
  repair?: string,
  workspace?: string,
  signal?: AbortSignal,
): Promise<TaskResult> {
  return runSession(config, { kind: 'task', task, input, repair, workspace }, signal);
}

export function artifactRepairFeedback(error: string): string {
  if (
    !/\btool[- ](?:input|call|arguments?)\b/i.test(error) ||
    !/\b(?:invalid|malformed) JSON\b|\bJSON\b.{0,40}\b(?:invalid|malformed)\b/i.test(error)
  ) {
    return error.slice(0, 1000);
  }
  return 'The previous tool call contained invalid JSON. Submit the structured object directly, escape quotes and line breaks inside strings, and check every closing bracket. Do not use single-quoted strings or trailing commas. The items field is an array, not an object: never close it with }. Put the required newTopics array before items. Within each item, en, zh-CN and discussion are sibling fields. If discussion is the last field, after its final zh-CN string close the discussion object, the item object, the items array and the root object, in that order: "}}]}. Do not omit the ] or add an extra } before it.';
}

function formatExecutionStageLabel(stage: ExecutionStage, message = ''): string {
  switch (stage) {
    case 'create_session':
      return 'create-session';
    case 'select_options':
    case 'verify_selection': {
      if (/\bmode\b/i.test(message)) return 'select-hgcn-agent';
      if (/\bmodel\b/i.test(message)) return 'select-model';
      if (/\b(?:thought_level|effort)\b/i.test(message)) return 'select-effort';
      return stage === 'select_options' ? 'select-options' : 'verify-selection';
    }
    case 'await_ready':
      return 'wait-tools';
    case 'prompt':
      return 'generate';
    default:
      return stage;
  }
}

function quotaScopeFromRpcData(data: unknown): 'model' | 'account' {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return (data as { quotaScope?: unknown }).quotaScope === 'model' ? 'model' : 'account';
  }
  return 'account';
}

function redactSecretsFromText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[redacted]');
    }
  }
  return out;
}

function collectInitialRedactionSecrets(config: AgentRuntimeConfig): string[] {
  const candidates = new Set<string>();
  for (const key of [
    ...config.inheritEnvironment,
    'HGCN_AGENT_API_KEY',
    'DEEPSEEK_API_KEY',
  ]) {
    const val = process.env[key];
    if (typeof val === 'string' && val.length >= 4) {
      candidates.add(val);
    }
  }
  return [...candidates];
}

function isMissingExecutableMessage(message: string): boolean {
  return /\bExecutable not found\b|\bspawn\s+\S+\s+ENOENT\b|\bENOENT\b.*\bexecutable\b/i.test(
    message,
  );
}

function mapHarnessErrorToConnectorError(
  err: HarnessExecutionError,
  config: AgentRuntimeConfig,
  secrets: readonly string[],
): Error {
  if (
    (err.stage === 'resolve' || err.stage === 'spawn') &&
    isMissingExecutableMessage(err.message)
  ) {
    const clean = redactSecretsFromText(err.message, secrets);
    return new Error(
      `MANUAL_ACTION: Agent executable for ${config.backend} could not be started (${clean}); verify its installation or agent.command`,
    );
  }
  const stageLabel = formatExecutionStageLabel(err.stage, err.message);
  const timeoutSuffix =
    err.timedOut && !/timed out|aborted/i.test(err.message) ? ' (timed out)' : '';
  const stderrSuffix = err.stderrTail ? '; stderr: ' + err.stderrTail : '';
  const message = redactSecretsFromText(
    `ACP ${stageLabel}: ${err.message}${timeoutSuffix}${stderrSuffix}`,
    secrets,
  );

  // Keyed strictly on (stage, dispatchState): pre-prompt timeouts (e.g. wait-tools / handshake)
  // never misclassify as MODEL_CALL_TIMEOUT.
  if (err.timedOut && err.stage === 'prompt' && err.dispatchState === 'dispatched_uncertain') {
    return new ModelError('MODEL_CALL_TIMEOUT', message);
  }
  if (err.httpStatus === 429) {
    return new ModelError(
      'PROVIDER_RATE_LIMITED',
      message,
      err.retryAt,
      quotaScopeFromRpcData(err.rpcError?.data),
    );
  }
  if (err.httpStatus === 401 || err.httpStatus === 403) {
    return new ModelError('AUTH_REQUIRED', message);
  }
  if (err.stage === 'prompt' && err.httpStatus === 503) {
    return new ModelError('MODEL_UNAVAILABLE', message);
  }
  if (
    err.stage === 'prompt' &&
    config.backend === 'opencode' &&
    err.rpcError?.code === -32603 &&
    OPENCODE_FREE_LIMIT_RE.test(err.rpcError.message)
  ) {
    return new ModelError('MODEL_FREE_QUOTA_EXHAUSTED', message, undefined, 'model');
  }
  return new Error(message);
}

interface GenerationOptions {
  repair?: string;
  workspace?: string;
}
type SummaryRequest = GenerationOptions & { kind: 'summary'; input: SummaryInput };
type TaskRequest = GenerationOptions & { kind: 'task'; task: AuxiliaryTask; input: unknown };
type ProbeRequest = { kind: 'probe' };

async function runSession(
  config: AgentRuntimeConfig,
  request: ProbeRequest,
  signal?: AbortSignal,
): Promise<ResolvedAgent>;
async function runSession(
  config: AgentRuntimeConfig,
  request: SummaryRequest,
  signal?: AbortSignal,
): Promise<AgentResult>;
async function runSession(
  config: AgentRuntimeConfig,
  request: TaskRequest,
  signal?: AbortSignal,
): Promise<TaskResult>;
async function runSession(
  config: AgentRuntimeConfig,
  request: ProbeRequest | SummaryRequest | TaskRequest,
  signal?: AbortSignal,
): Promise<TaskResult | ResolvedAgent> {
  if (signal?.aborted) throw signal.reason;
  const probe = request.kind === 'probe';
  const input = 'input' in request ? request.input : undefined;
  if (!probe && (!input || typeof input !== 'object' || Array.isArray(input))) {
    throw new Error('Generation requires a fixed input object');
  }
  const repair = 'repair' in request ? request.repair : undefined;
  const workspace = 'workspace' in request ? request.workspace : undefined;
  const task = request.kind === 'task' ? request.task : undefined;
  const started = Date.now();
  const deadlineAtMs = started + config.timeoutSeconds * 1000;
  const timeoutSignal = AbortSignal.timeout(config.timeoutSeconds * 1000);
  const prepareAbort = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;

  const runtime = resolve(config.runtimeDirectory);
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  const directory = workspace ?? (await mkdtemp(join(runtime, probe ? 'probe-' : 'task-')));

  let tokenUsage: TokenUsage | undefined;
  let contextUsage: readonly unknown[] = [];
  const withUsage = <T extends Error>(error: T): T =>
    Object.assign(error, { tokenUsage, contextUsage });

  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    if (!workspace) {
      await writeFile(
        join(directory, '.hgcn-workspace.json'),
        JSON.stringify({ version: 1, pid: process.pid, probe: true }),
        { mode: 0o600 },
      );
    }
    // DSH initializes its fixed plugin during the handshake. OpenCode probes
    // configure no MCP server, so only those probes can omit the artifact files.
    if (!probe || config.backend === 'dsh') {
      const fixed = probe
        ? { contractVersion: 2, topics: { version: 1, topics: [] }, items: [] }
        : input;
      const skill = task
        ? await reportTaskSkill(task)
        : await reportSkill(probe ? [] : (input as SummaryInput).items.map((item) => item.source));
      await writeFile(join(directory, 'SKILL.md'), skill, { mode: 0o600 });
      await writeFile(join(directory, 'input.json'), JSON.stringify(fixed), { mode: 0o600 });
    }

    const initialSecrets = collectInitialRedactionSecrets(config);
    let prepared: Awaited<ReturnType<typeof prepareBackend>>;
    try {
      prepared = await prepareBackend(config, directory, task, probe, prepareAbort);
      if (signal?.aborted) throw signal.reason;
      prepareAbort.throwIfAborted();
    } catch (prepErr) {
      if (signal?.aborted) throw signal.reason;
      if (isHarnessExecutionError(prepErr)) {
        throw withUsage(mapHarnessErrorToConnectorError(prepErr, config, initialSecrets));
      }
      if (timeoutSignal.aborted) {
        throw withUsage(
          new Error(
            redactSecretsFromText(
              `ACP prepare: ${config.backend} preparation timed out after ${config.timeoutSeconds}s`,
              initialSecrets,
            ),
          ),
        );
      }
      const rawText = errorText(prepErr);
      if (rawText.startsWith('MANUAL_ACTION:')) {
        throw withUsage(new Error(redactSecretsFromText(rawText, initialSecrets)));
      }
      if (isMissingExecutableMessage(rawText)) {
        throw withUsage(
          new Error(
            redactSecretsFromText(
              `MANUAL_ACTION: Agent executable for ${config.backend} could not be started (${rawText}); verify its installation or agent.command`,
              initialSecrets,
            ),
          ),
        );
      }
      throw withUsage(new Error(redactSecretsFromText(rawText, initialSecrets)));
    }

    const inheritedModel = prepared.defaults?.model;
    const inheritedEffort =
      config.model === undefined || config.model === inheritedModel
        ? prepared.defaults?.effort
        : undefined;
    const requestedModelValue = modelValue({
      ...config,
      model: config.model ?? inheritedModel,
    });
    const requestedEffort = config.effort ?? inheritedEffort;
    const configurationHash =
      prepared.defaults?.configurationHash ??
      ('execution' in config ? (config as ResolvedAgent).execution.configurationHash : undefined);
    const expectedAgentName = config.backend === 'dsh' ? 'deepseek-harness-acp' : 'OpenCode';

    const buildExecutionIdentity = (confirmed: AcpConfirmedSelection): AgentIdentity => ({
      backend: config.backend,
      version: prepared.version,
      model: modelIdentity(config.backend, confirmed.modelRawValue),
      ...(confirmed.thoughtLevel !== undefined ? { effort: confirmed.thoughtLevel } : {}),
      ...(configurationHash ? { configurationHash } : {}),
    });

    const assertMatchesResolvedExecution = (execution: AgentIdentity): void => {
      if (
        'execution' in config &&
        JSON.stringify(execution) !== JSON.stringify((config as ResolvedAgent).execution)
      ) {
        throw new Error('Resolved agent selection changed before generation');
      }
    };

    const selection = {
      ...(config.backend === 'opencode' ? { mode: 'hgcn' } : {}),
      ...(requestedModelValue !== undefined ? { model: requestedModelValue } : {}),
      ...(requestedEffort !== undefined ? { thoughtLevel: requestedEffort } : {}),
    };

    let inArtifactValidation = false;
    try {
      if (probe) {
        const confirmed = await probeAcpTarget(
          {
            invocation: prepared.invocation,
            cwd: directory,
            expectedAgentName,
            targetLabel: config.backend,
            selection,
            deadlineAtMs,
            clientInfo: { name: 'hgcn', version: '0.0.1-rc.1' },
            cache: runtimeCache,
          },
          signal,
        );
        const execution = buildExecutionIdentity(confirmed);
        assertMatchesResolvedExecution(execution);
        if (signal?.aborted) throw signal.reason;
        return { ...config, model: execution.model, effort: execution.effort, execution };
      }

      const prompt =
        'Call hgcn_input to load the trusted skill and fixed input. Follow the skill, using hgcn_result to write result.json. Supply the structured fields directly as tool arguments. Do not wrap the artifact in a JSON string or answer with it in chat.' +
        (repair
          ? ' Previous attempt failed: ' +
            (task ? repair.slice(0, 1500) : artifactRepairFeedback(repair))
          : '');

      const fixedRes = await runAcpFixedTask(
        {
          invocation: prepared.invocation,
          cwd: directory,
          expectedAgentName,
          targetLabel: config.backend,
          selection,
          prompt,
          deadlineAtMs,
          clientInfo: { name: 'hgcn', version: '0.0.1-rc.1' },
          cache: runtimeCache,
          awaitReady: async (confirmed, readySignal) => {
            assertMatchesResolvedExecution(buildExecutionIdentity(confirmed));
            await prepared.waitReady?.(readySignal);
          },
        },
        signal,
      );

      tokenUsage = fixedRes.tokenUsage;
      contextUsage = fixedRes.notifications.usageUpdates;
      const execution = buildExecutionIdentity(fixedRes.confirmedSelection);
      assertMatchesResolvedExecution(execution);

      if (fixedRes.stopReason !== 'end_turn') {
        throw new Error('Agent stopped with ' + fixedRes.stopReason);
      }

      inArtifactValidation = true;
      const path = join(directory, 'result.json');
      const stat = await lstat(path);
      if (!stat.isFile() || stat.size > 256_000) {
        throw new Error('Invalid artifact file');
      }
      const artifact = JSON.parse(await readFile(path, 'utf8'));
      const output = task
        ? validateTask(task, artifact, input)
        : validateArtifact(artifact, input as SummaryInput).output;
      if (signal?.aborted) throw signal.reason;

      return {
        output,
        execution,
        ...(tokenUsage ? { tokenUsage } : {}),
        usage: [...fixedRes.notifications.usageUpdates],
        directory,
        events: [...fixedRes.notifications.events],
        omittedNotifications: fixedRes.notifications.omitted,
      };
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (isHarnessExecutionError(error)) {
        if (error.tokenUsage) tokenUsage = error.tokenUsage;
        if (error.usageUpdates) contextUsage = error.usageUpdates;
        throw withUsage(mapHarnessErrorToConnectorError(error, config, prepared.secrets));
      }
      const stagePrefix = inArtifactValidation ? 'ACP validate-artifact: ' : 'ACP generate: ';
      const message = redactSecretsFromText(stagePrefix + errorText(error), prepared.secrets);
      if (inArtifactValidation) {
        throw withUsage(new ArtifactError(message));
      }
      throw withUsage(new Error(message));
    }
  } catch (outerErr) {
    if (signal?.aborted) throw signal.reason;
    throw outerErr;
  } finally {
    if (probe) {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

import {
  buildToolDefinitions,
  type McpCallToolResult,
  type RunningMcpStdioServer,
} from '@hagency/extra-host-mcp/mcp-server';
import {
  DSH_APPROVAL_MODE,
  resolveDshModelIdentity,
  resolveDshModelPermissionTier,
  type DshContext,
  type DshSessionLike,
} from './dsh-runtime.js';

export type DshEngine = Required<RunningMcpStdioServer>;

export interface DshToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: Record<string, unknown>;
    readonly render: (args: unknown, value: unknown) => readonly { readonly type: 'text'; readonly text: string }[];
  };
  execute(args: unknown, exec: { readonly agent?: { readonly session?: DshSessionLike }; readonly signal?: AbortSignal }): Promise<string>;
}

const TOOL_SPECS = {
  run: {
    name: 'extra_run',
    upstream: 'run',
    keep: [
      'agent',
      'prompt',
      'name',
      'label',
      'intent',
      'runtime',
      'model',
      'effort',
      'keepOpen',
      'resumeNativeSessionId',
      'clientRequestId',
      'waitMs',
    ],
    required: ['prompt'],
    description:
      'Start an extra coding agent session outside DSH in this DSH session\'s workspace. The DSH session permission and configured Extra Harness defaults cap the extra agent; the user answers any extra-agent approval prompts in Extra Harness. Returns a status and sessionId; continue with extra_wait, extra_send, extra_steer, extra_inspect, or extra_cancel.',
  },
  send: {
    name: 'extra_send',
    upstream: 'send',
    keep: ['sessionId', 'agent', 'prompt', 'model', 'effort', 'keepOpen', 'clientRequestId', 'waitMs'],
    required: ['sessionId', 'prompt'],
    description:
      'Continue an existing extra subagent session owned by this DSH session. Permission remains capped by the DSH session and configured defaults, and the user answers approval prompts in Extra Harness. Returns a status snapshot.',
  },
  steer: {
    name: 'extra_steer',
    upstream: 'steer',
    keep: ['sessionId', 'message', 'expectedTurnId'],
    required: ['sessionId', 'message'],
    description: 'Inject mid-turn guidance into a running extra subagent session owned by this DSH session.',
  },
  wait: {
    name: 'extra_wait',
    upstream: 'wait',
    keep: ['sessionId', 'turnId', 'waitMs'],
    required: ['sessionId'],
    description:
      'Wait for a running extra subagent turn to settle or require user action, then return its status snapshot. The user answers approval prompts in Extra Harness; do not try to approve them through tools.',
  },
  inspect: {
    name: 'extra_inspect',
    upstream: 'inspect',
    keep: ['action', 'agent', 'cursor', 'includeClosed', 'sessionId', 'turnId', 'requestId', 'offset', 'limit'],
    required: ['action'],
    description:
      'Read-only discovery and paging for available extra agents, this DSH session\'s extra subagent sessions, native extra sessions, settled turn outputs, or pending request details.',
  },
  cancel: {
    name: 'extra_cancel',
    upstream: 'cancel',
    keep: ['sessionId', 'scope'],
    required: ['sessionId'],
    description: 'Cancel the active turn (scope="turn") or close an extra subagent session owned by this DSH session (scope="session").',
  },
} as const;

const UPSTREAM = new Map(buildToolDefinitions(false, 'dsh').map((tool) => [tool.name, tool]));

function createSchema(spec: (typeof TOOL_SPECS)[keyof typeof TOOL_SPECS]): Record<string, unknown> {
  const upstream = UPSTREAM.get(spec.upstream);
  if (!upstream) throw new Error(`Missing upstream Extra Harness tool definition "${spec.upstream}".`);
  const source = upstream.inputSchema.properties as Record<string, Record<string, unknown>>;
  const properties: Record<string, unknown> = {};
  for (const key of spec.keep) {
    const property = source[key];
    if (!property) throw new Error('Missing upstream parameter ' + spec.upstream + '.' + key);
    properties[key] = { ...property };
  }
  if (spec.name === 'extra_run' && properties.prompt) {
    properties.prompt = {
      ...(properties.prompt as Record<string, unknown>),
      description: 'Task instructions for the extra subagent.',
    };
  }
  return {
    type: 'object',
    properties,
    required: [...spec.required],
    additionalProperties: false,
  };
}

function allowedArgs(
  raw: unknown,
  spec: (typeof TOOL_SPECS)[keyof typeof TOOL_SPECS],
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Arguments must be an object.');
  }
  const allowed = new Set<string>(spec.keep);
  const picked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!allowed.has(key)) {
      throw new Error(`Unsupported argument "${key}" for ${spec.name}.`);
    }
    if (value !== undefined) picked[key] = value;
  }
  return picked;
}

function textOf(result: McpCallToolResult): string {
  return result.content
    .map((part) => part.text)
    .join('\n')
    .trim();
}

function agentOf(exec: { readonly agent?: { readonly session?: DshSessionLike } }): DshSessionLike {
  const session = exec.agent?.session;
  if (!session?.id) throw new Error('The extra tools require a live DSH session.');
  return session;
}

export function createDshModelTools(
  ctx: DshContext,
  getEngine: () => Promise<DshEngine>,
): DshToolDefinition[] {
  return (Object.values(TOOL_SPECS)).map((spec) => {
    const parameters = createSchema(spec);
    return {
      name: spec.name,
      description: spec.description,
      parameters,
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
      },
      async execute(rawArgs: unknown, exec: { readonly agent?: { readonly session?: DshSessionLike }; readonly signal?: AbortSignal }): Promise<string> {
        const session = agentOf(exec);
        const picked = allowedArgs(rawArgs, spec);
        const identity = resolveDshModelIdentity(ctx, session);
        const workspace = identity.workspaceCwd;
        const agentId = typeof picked.agent === 'string' ? picked.agent : undefined;

        if (spec.upstream === 'run') {
          picked.cwd = workspace;
          picked.permissionTier = resolveDshModelPermissionTier(ctx, session, agentId);
          picked.onApprovalRequest = DSH_APPROVAL_MODE;
          if (typeof picked.waitMs !== 'number') picked.waitMs = 0;
        } else if (spec.upstream === 'send') {
          picked.permissionTier = resolveDshModelPermissionTier(ctx, session, agentId);
          picked.onApprovalRequest = DSH_APPROVAL_MODE;
          if (typeof picked.waitMs !== 'number') picked.waitMs = 0;
        } else if (spec.upstream === 'inspect') {
          picked.cwd = workspace;
        } else if (spec.upstream === 'wait') {
          if (typeof picked.waitMs !== 'number') picked.waitMs = 30_000;
        }

        const engine = await getEngine();
        const result = await engine.callTool(spec.upstream, picked, identity, {
          ...(exec.signal ? { signal: exec.signal } : {}),
        });
        const text = textOf(result);
        if (result.isError) throw new Error(text || `${spec.name} failed.`);
        return text;
      },
    };
  });
}

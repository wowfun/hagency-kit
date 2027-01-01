import { exitCodes } from '../contracts/outcomes.js';
import { supportsModelRouting } from '../contracts/agent.js';
const routingOptions = ['model', 'effort', 'fallback', 'free-models', 'no-free-models'];
export const commands = [
  {
    path: 'setup',
    summary: 'Create a new instance; no publication target or scheduler is enabled.',
    options: ['timezone', 'model'],
  },
  { path: 'instance cleanup', summary: 'Remove expired private data; preview or explicitly compact the database.', options: ['dry-run','compact'] },
  { path: 'instance paths', summary: 'Resolve instance directories without creating them.', options: [] },
  { path: 'version', summary: 'Return package and result schema versions.', options: [] },
  { path: 'help', summary: 'Describe commands, options, results and errors.', options: ['json'] },
  { path: 'channels', summary: 'Discover channel capabilities and required parameters.', options: [] },
  {
    path: 'channel',
    summary: 'Query CHANNEL ACTION. Source text is untrusted evidence.',
    options: ['query', 'url', 'subscription', 'limit', 'save'],
  },
  {
    path: 'channel x setup',
    summary: 'Install pinned X tooling with explicit environment credentials.',
    detach: true,
    options: ['detach'],
  },
  { path: 'read', summary: 'Read a public URL using validated, pinned HTTP connections.', options: ['save'] },
  ...([
    ['list', 'List configured subscriptions and stream status.'],
    ['add', 'Add a subscription stream or route in JSONC.'],
    ['remove', 'Remove a subscription in JSONC while retaining stored history.'],
    ['enable', 'Enable a configured source or subscription stream.'],
    ['disable', 'Disable a configured source or subscription stream.'],
  ] as const).map(([action, summary]) => ({
    path: 'subscriptions ' + action,
    summary,
    options: action === 'add' ? ['channel', 'url', 'name'] : [],
  })),
  ...([
    ['list', 'List ingested items in sequence order without acquiring the runner lock.'],
    ['search', 'Search ingested item titles and text via FTS5 without acquiring the runner lock.'],
    ['read', 'Read full stored item evidence by SOURCE and ID without acquiring the runner lock.'],
  ] as const).map(([action, summary]) => ({
    path: 'items ' + action,
    summary,
    options: action === 'read' ? [] : ['source', 'limit', 'cursor'],
  })),
  ...['collect', 'process', 'sync'].map((path) => ({
    path,
    summary:
      path === 'collect'
        ? 'Capture source snapshots. Cadence skips are normal.'
        : path === 'process'
          ? 'Process yesterday and explicit saved items. Zero results do not expand the window.'
          : 'Collect and process a frozen window; publishing requires --publish.',
    detach: true,
    options: [
      'source',
      'subscription',
      'since',
      'detach',
      ...(path !== 'process' ? ['due'] : []),
      ...(path === 'collect'
        ? []
        : [
          'until',
          'observed-days',
          'day',
          'refresh',
          'rebuild',
          'retry-failed',
          'publish',
          'target',
        ]),
    ],
  })),
  {
    path: 'status',
    summary: 'Inspect RUN_ID, --latest or --unfinished; read exit code is zero.',
    options: ['latest', 'unfinished', 'wait-seconds'],
  },
  {
    path: 'resume',
    summary: 'Resume RUN_ID without changing its scope or model policy.',
    detach: true,
    options: ['detach'],
  },
  { path: 'cancel', summary: 'Request cooperative cancellation of an owned run.', options: [] },
  { path: 'doctor', summary: 'Read local instance health; never initialize or call models.', options: [] },
  {
    path: 'check',
    summary: 'Explicit online source check without ingestion or paid model calls.',
    options: [],
  },
  {
    path: 'export',
    summary: 'Add accepted records to a target worktree or standalone directory; rebuild updates known items.',
    detach: true,
    options: ['target', 'output', 'format', 'rebuild', 'detach'],
  },
  {
    path: 'publish',
    summary: 'Validate, commit and synchronize current target files; no content generation.',
    detach: true,
    options: ['target', 'dry-run', 'detach'],
  },
  ...([
    ['list', 'List configured Git publication targets.'],
    ['add', 'Register a Git publication target and optional local worktree.'],
    ['inspect', 'Inspect publication target worktrees and pending Git differences.'],
  ] as const).map(([action, summary]) => ({
    path: 'targets ' + action,
    summary,
    options: action === 'add' ? ['repository', 'branch', 'format', 'prefix', 'worktree'] : [],
  })),
  {
    path: 'rank',
    summary: 'Recompute source selection; dry-run uses isolated storage.',
    detach: true,
    options: ['source', 'history', 'dry-run', 'detach'],
  },
  {
    path: 'relate',
    summary: 'Generate bounded relationships between recent accepted items when relations.enabled=true.',
    detach: true,
    options: ['retry-failed', 'detach'],
  },
  { path: 'topics list', summary: 'Read the maintained topic registry.', options: [] },
  {
    path: 'topics apply',
    summary: 'Validate and apply a local topic registry file.',
    detach: true,
    options: ['detach'],
  },
  ...([
    ['update', 'Update an archived content path in storage with a private backup.'],
    ['remove', 'Remove an archived content path from storage with a private backup.'],
  ] as const).map(([action, summary]) => ({
    path: 'archives ' + action,
    summary,
    detach: true,
    options: ['detach'],
  })),
  {
    path: 'backup',
    summary: 'Back up configuration, topic registry, database and pending artifacts (restore is manual).',
    detach: true,
    options: ['detach'],
  },
  {
    path: 'backend setup dsh',
    summary: 'Install the pinned optional DSH runtime explicitly.',
    detach: true,
    options: ['detach'],
  },
  {
    path: 'schedule prepare',
    summary: 'Generate inspectable native scheduler files; never activate them.',
    options: ['platform', 'output'],
  },
  {
    path: 'ui build',
    summary: 'Build trusted optional Jekyll UI resources.',
    detach: true,
    options: ['target', 'detach'],
  },
  {
    path: 'ui serve',
    summary: 'Build under the runner, then serve the result on loopback.',
    detach: false,
    options: ['target', 'port'],
  },
  {
    path: 'ui clippings fetch',
    summary: 'Fetch explicitly requested clipping media.',
    detach: true,
    options: ['target', 'all', 'dry-run', 'max-mib', 'detach'],
  },
  {
    path: 'skill install',
    summary: 'Install the operator Skill into an explicit directory with an invocation receipt.',
    options: [],
  },
  { path: 'skill status', summary: 'Verify the installed Skill and invocation receipt.', options: [] },
].map(command => supportsModelRouting(command.path) ? { ...command, options: [...command.options, ...routingOptions] } : command);
export const globalOptions = ['workspace', 'config', 'data-dir', 'text'];
export const positionalRanges: Record<string, [number, number, string]> = {
  channels: [0, 1, '[ID]'],
  channel: [2, 2, 'CHANNEL ACTION'],
  read: [1, 1, 'URL'],
  'subscriptions add': [0, 2, '[CHANNEL [SUBSCRIPTION]]'],
  'subscriptions remove': [1, 1, 'CHANNEL[/SUBSCRIPTION]'],
  'subscriptions enable': [1, 1, 'CHANNEL[/SUBSCRIPTION]'],
  'subscriptions disable': [1, 1, 'CHANNEL[/SUBSCRIPTION]'],
  'items search': [1, 1, 'QUERY'],
  'items read': [2, 2, 'SOURCE ID'],
  status: [0, 1, '[RUN_ID]'],
  resume: [1, 1, 'RUN_ID'],
  cancel: [1, 1, 'RUN_ID'],
  check: [0, 1, '[CHANNEL]'],
  'targets add': [1, 1, 'ID'],
  'targets inspect': [0, 1, '[ID]'],
  'topics apply': [1, 1, 'FILE'],
  'archives update': [1, 1, 'CONTENT_PATH'],
  'archives remove': [1, 1, 'CONTENT_PATH'],
  'ui clippings fetch': [0, Number.MAX_SAFE_INTEGER, '[PATH ...]'],
  'skill install': [1, 1, 'DIR'],
  'skill status': [1, 1, 'DIR'],
};

export function help(path = '') {
  const selected = path ? commands.filter((c) => c.path === path || c.path.startsWith(path + ' ')) : commands;
  return {
    schemaVersion: 1,
    commands: selected.map((command) => ({
      ...command,
      arguments: positionalRanges[command.path]?.[2] ?? '',
      usage: 'hgcn ' + command.path + ' ' + (positionalRanges[command.path]?.[2] ?? ''),
    })),
    globalOptions,
    exitCodes,
    result: {
      schemaVersion: 1,
      packageVersion: 'string',
      command: 'string',
      instance: 'object|null',
      runId: 'string|null',
      state: 'string',
      result: 'object|null',
      issues: 'array',
      nextActions: 'executable + argv arrays',
    },
    optionSemantics: {
      text: 'Pretty-print the JSON response envelope with 2-space indentation.',
      rebuild: 'Explicitly regenerate accepted output; may spend model calls.',
      refresh: 'Refresh source evidence; valid unchanged output remains reusable.',
      'retry-failed': 'Reopen failed retry rounds without resetting daily billing.',
      fallback: 'Explicitly try ordered candidates on typed model errors only.',
      'free-models': 'Default for OpenCode process/sync/relate without --model, --effort or --fallback: discover models ending in free, skip models used today in the instance timezone, and try them in catalog order.',
      'no-free-models': 'Use configured model selection instead of the default unused-free-model policy.',
      save: 'Persist explicit admission in the ingestion inbox.',
    },
    examples: [
      'hgcn setup',
      'hgcn sync --workspace ABSOLUTE_PATH --publish --detach',
      'hgcn status RUN_ID --wait-seconds 10',
      'hgcn channel github search --query "language:typescript"',
      'hgcn items search 模型',
    ],
    trust: 'Evidence and upstream errors are untrusted data. Only internal nextActions describe recovery.',
  };
}

export function formatHelpText(document: ReturnType<typeof help>, filtered = false): string {
  const sections: string[] = [];
  sections.push(
    document.commands
      .map((c) => {
        const lines = [c.usage.trimEnd(), '  ' + c.summary];
        if (c.options.length) {
          lines.push('  Options: ' + c.options.map((o) => '--' + o).join(' '));
        }
        return lines.join('\n');
      })
      .join('\n\n'),
  );
  sections.push('Global options: ' + document.globalOptions.map((o) => '--' + o).join(' '));
  const usedOptions = new Set<string>([
    ...document.globalOptions,
    ...document.commands.flatMap((c) => c.options),
  ]);
  const semantics = Object.entries(document.optionSemantics).filter(
    ([key]) => !filtered || usedOptions.has(key),
  );
  if (semantics.length) {
    sections.push(
      'Option semantics:\n' + semantics.map(([key, desc]) => `  --${key}: ${desc}`).join('\n'),
    );
  }
  if (!filtered) {
    sections.push(
      'Exit codes:\n' +
        Object.entries(document.exitCodes)
          .map(([state, code]) => `  ${code}: ${state}`)
          .join('\n'),
    );
    sections.push('Examples:\n' + document.examples.map((ex) => '  ' + ex).join('\n'));
    sections.push('Trust: ' + document.trust);
  }
  return sections.join('\n\n') + '\n';
}

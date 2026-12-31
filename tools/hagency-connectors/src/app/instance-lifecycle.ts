import { parse } from 'jsonc-parser';
import { DateTime } from 'luxon';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configSchema } from '../contracts/configuration.js';
import { ConnectorError } from '../contracts/errors.js';
import { editJsonc, instancePaths, type Selection } from '../instance/index.js';
import { atomicWrite } from '../platform/files.js';
import { runnerLock } from '../platform/lock.js';
import { resource } from '../platform/resources.js';
import { initializeInstance, openDatabase } from '../storage/index.js';

export async function setup(selection: Selection, options: { timezone?: string; model?: string } = {}) {
  const paths = instancePaths(selection);
  if (existsSync(paths.configFile) || existsSync(join(paths.dataDir, 'connectors.sqlite')))
    throw new ConnectorError('ALREADY_INITIALIZED', 'Setup creates new instances only');
  const templates = JSON.parse(await readFile(resource('subscriptions.json'), 'utf8'));
  const config = configSchema.parse({
    version: 3,
    instanceId: randomUUID(),
    timezone: options.timezone,
    agent: { model: options.model },
    storage: selection.dataDir ? { dataDir: paths.dataDir } : {},
    sources: templates.filter((s: { id: string }) =>
      ['hackernews', 'openai', 'anthropic', 'github'].includes(s.id),
    ),
  });
  config.feed = {
    topics: join(paths.dataDir, 'topics.json'),
  };
  await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
  for (const path of [paths.dataDir, paths.stateDir, paths.cacheDir]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await atomicWrite(join(path, '.gitignore'), '*\n');
  }
  const store = openDatabase(join(paths.dataDir, 'connectors.sqlite'));
  try {
    initializeInstance(store, config);
    store.setMeta(
      'cutoff',
      DateTime.now().setZone(config.timezone).startOf('day').minus({ days: 7 }).toUTC().toISO()!,
    );
  } finally {
    store.close();
  }
  await copyFile(resource('topics.json'), join(paths.dataDir, 'topics.json'));
  await atomicWrite(
    join(paths.configDir, 'connectors.schema.v3.json'),
    await readFile(resource('schemas/connectors.v3.json'), 'utf8'),
  );
  await atomicWrite(
    paths.configFile,
    JSON.stringify({ ...config, $schema: './connectors.schema.v3.json' }, null, 2) + '\n',
  );
  return { instanceId: config.instanceId, ...paths };
}
export async function editConfig(file: string, path: (string | number)[], value: unknown): Promise<void> {
  const release = await runnerLock(file + '.edit', new AbortController());
  try {
    const input = await readFile(file, 'utf8'),
      output = editJsonc(input, path, value);
    configSchema.parse(parse(output));
    await atomicWrite(file, output);
  } finally {
    await release();
  }
}

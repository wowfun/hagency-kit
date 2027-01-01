import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { InstanceContext } from '../instance/index.js';
import { hash } from '../platform/hash.js';
import { resource } from '../platform/resources.js';

import { parse, stringify } from 'yaml';
import { ConnectorError } from '../contracts/errors.js';
import type { Target } from '../contracts/publishing.js';
import { atomicWrite } from '../platform/files.js';
import { run, validationEnvironment } from '../platform/process/execute.js';
import { completeArtifact, markArtifact, pruneInstanceArtifacts } from '../platform/retention.js';
export async function buildTarget(
  config: InstanceContext,
  target: Target,
  content: string,
  signal?: AbortSignal,
  dryRun = false,
  options: { treeOid?: string; disposableContent?: boolean } = {},
): Promise<string> {
  if (target.format !== 'jekyll') throw new ConnectorError('BAD_INPUT', 'UI requires a Jekyll target');
  // Only schema-validated presentation fields can override the bundled template.
  const [gemfileBody, lockfileBody, rawTemplate] = await Promise.all([
    readFile(resource('ui', 'Gemfile'), 'utf8'),
    readFile(resource('ui', 'Gemfile.lock'), 'utf8'),
    readFile(resource('ui', 'jekyll-obsidian.yml'), 'utf8'),
  ]);
  const template = parse(rawTemplate);
  const { features, ...presentation } = target.ui ?? {};
  Object.assign(template, presentation);
  Object.assign(template.website.features, features);
  const renderedConfig = stringify(template, { version: '1.1' });

  const validationCacheStamp = options.treeOid
    ? join(
        config.paths.cache,
        'ui-validated',
        `${target.id}-${hash({ treeOid: options.treeOid, gemfileBody, lockfileBody, renderedConfig })}.json`,
      )
    : undefined;
  if (validationCacheStamp && existsSync(validationCacheStamp)) {
    return validationCacheStamp;
  }

  const root = join(config.paths.cache, 'ui', target.id + '-' + randomUUID());
  await mkdir(join(root, '.github'), { recursive: true });
  await markArtifact(root, 'ui', config.instanceId, target.id);
  let succeeded = false;
  try {
    const destContent = join(root, 'content');
    if (options.disposableContent) {
      await rename(content, destContent).catch(async (err: NodeJS.ErrnoException) => {
        if (err.code !== 'EXDEV') throw err;
        await cp(content, destContent, { recursive: true, errorOnExist: true });
      });
    } else {
      await cp(content, destContent, { recursive: true, errorOnExist: true });
    }
    await atomicWrite(join(root, 'Gemfile'), gemfileBody);
    await atomicWrite(join(root, 'Gemfile.lock'), lockfileBody);
    await atomicWrite(join(root, '.github', 'jekyll-obsidian.yml'), renderedConfig);
    const env = {
      ...validationEnvironment(),
      BUNDLE_GEMFILE: join(root, 'Gemfile'),
      BUNDLE_APP_CONFIG: join(root, '.bundle'),
      BUNDLE_PATH: join(config.paths.cache, 'gems'),
      BUNDLE_FROZEN: 'true',
    };
    try { await run('bundle', ['check'], root, env, signal); }
    catch { signal?.throwIfAborted(); await run('bundle', ['install'], root, env, signal); }
    await run('bundle', ['exec', 'jekyll-obsidian', 'build'], root, env, signal);
    succeeded = true;
    if (validationCacheStamp && !dryRun) {
      await atomicWrite(validationCacheStamp, JSON.stringify({ treeOid: options.treeOid, validatedAt: new Date().toISOString() }) + '\n');
    }
    return join(root, '.jekyll-obsidian-cache', 'site');
  } finally {
    await completeArtifact(root, succeeded);
    if (dryRun) {
      await rm(root, { recursive: true, force: true }).catch(() => {});
    } else {
      await pruneInstanceArtifacts(config, 'ui');
    }
  }
}

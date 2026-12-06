#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { runWaitCli } from './runtime/dist/wait-cli.js';

const pkg = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
const defaultDriver = pkg.name === 'agy-subagent-codex' ? 'codex' : 'acp';
try {
  await runWaitCli(process.argv.slice(2), { defaultDriver });
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${msg}\n`);
  process.exitCode = 1;
}

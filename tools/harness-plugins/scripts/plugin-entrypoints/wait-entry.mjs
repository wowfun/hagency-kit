#!/usr/bin/env node
import { runWaitCli } from './runtime/dist/wait-cli.js';

try {
  await runWaitCli(process.argv.slice(2));
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${msg}\n`);
  process.exitCode = 1;
}

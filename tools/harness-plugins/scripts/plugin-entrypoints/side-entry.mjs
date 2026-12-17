#!/usr/bin/env node
import { runSideCli } from './runtime/dist/side-cli.js';

try {
  await runSideCli(process.argv.slice(2));
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${msg}\n`);
  process.exitCode = 1;
}

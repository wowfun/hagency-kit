#!/usr/bin/env node
import { host } from './host.mjs';
import { runStopHook } from './runtime/dist/hook-stop.js';

await runStopHook(process.argv.slice(2), host);

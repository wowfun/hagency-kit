#!/usr/bin/env node
import { runStopHook } from './runtime/dist/hook-stop.js';

await runStopHook();

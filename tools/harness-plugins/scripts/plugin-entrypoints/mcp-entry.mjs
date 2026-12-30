#!/usr/bin/env node
import { host } from './host.mjs';
import { runMcpCli } from './runtime/dist/mcp-server.js';

await runMcpCli(process.argv.slice(2), host);
